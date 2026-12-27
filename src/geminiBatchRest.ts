import { createHash } from 'node:crypto';
import { BATCH_MODEL, syntheticPromptForFixture, type BatchIdentity, type BatchMatch, type BatchProvider, type BatchResult, type Fixture } from './geminiBatch.js';
import { withDeadline } from './utils/deadline.js';
import { isPrivacyHoldActive } from './privacyHold.js';

// Standalone, intentionally disconnected from production modelRegistry (which
// has standard-generation routing/fallback). No credentials or fetch default.
const BASE = 'https://generativelanguage.googleapis.com/v1beta/';
const MODEL_RESOURCE = 'models/' + BATCH_MODEL;
const NAME = /^batches\/[A-Za-z0-9_-]{1,128}$/;
const DISPLAY = /^muel-synthetic-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_BODY_BYTES = 256 * 1024;
const PAGE_LIMIT = 5;
const PAGE_SIZE = 20;
const READ_TIMEOUT = 13_000;
const LIVE_BATCH_ENABLED = false; // No env bypass; activation requires separate review.
const MOCK_KEY = 'synthetic-fixture-only';
type Obj = Record<string, unknown>;
type Action = 'submit' | 'reconcile' | 'poll' | 'cancel';
type Admission = { action: Action; displayName: string; name?: string };
type Options = {
  enabled?: boolean;
  // A separately controlled project is mandatory for list reconciliation:
  // Developer API does not support a display-name filter.
  isolatedSyntheticProject?: boolean;
  apiKey: string;
  fetch: typeof fetch;
  authorize: (request: Admission) => Promise<boolean>;
};
const invalid = () => new Error('Gemini Batch invalid or incomplete provider evidence');
const object = (v: unknown): Obj => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw invalid();
  return v as Obj;
};
const isName = (v: unknown): v is string => typeof v === 'string' && NAME.test(v);
const isDisplay = (v: unknown): v is string => typeof v === 'string' && DISPLAY.test(v);
const isKey = (v: unknown): v is Fixture => syntheticPromptForFixture(v) !== null;
const exactModel = (model: unknown): boolean => model === MODEL_RESOURCE || model === BATCH_MODEL;
const validKeys = (keys: unknown): keys is Fixture[] => Array.isArray(keys) && keys.length >= 1 && keys.length <= 2 && keys.every(isKey) && new Set(keys).size === keys.length;
export const syntheticBatchFingerprint = (displayName:string,key:Fixture): string => createHash('sha256').update(JSON.stringify([displayName,BATCH_MODEL,key,syntheticPromptForFixture(key)])).digest('hex');
const sameKeys = (actual: readonly string[], expected: readonly string[]) => actual.length === expected.length && new Set(actual).size === actual.length && expected.every(k => actual.includes(k));
const checkIdentity = (expected: BatchIdentity) => {
  if (!isDisplay(expected.displayName) || !validKeys(expected.keys)) throw invalid();
};
function parseMatch(operation: Obj): BatchMatch {
  const meta = object(operation.metadata);
  if (!isName(operation.name) || !isDisplay(meta.displayName) || !exactModel(meta.model)
    || (meta.name !== undefined && meta.name !== operation.name)) throw invalid();
  const input = object(meta.inputConfig);
  const rows = object(input.requests).requests;
  if (input.fileName !== undefined || !Array.isArray(rows)) throw invalid();
  const metadata = rows.map(x => object(object(x).metadata));
  const keys=metadata.map(m=>m.key);
  if (!validKeys(keys) || metadata.some((m,i)=>m.fingerprint!==syntheticBatchFingerprint(meta.displayName as string,keys[i]!))) throw invalid();
  return { name: operation.name, displayName: meta.displayName, model: MODEL_RESOURCE, keys };
}
function verifyMatch(operation: Obj, expected: BatchIdentity, name?: string): BatchMatch {
  checkIdentity(expected);
  const match = parseMatch(operation);
  if (match.displayName !== expected.displayName || !sameKeys(match.keys,expected.keys) || (name !== undefined && match.name !== name)) throw invalid();
  return match;
}
function getPhase(operation: Obj): 'pending' | 'success' | 'failed' | 'canceled' {
  const value = object(operation.metadata).state;
  if (typeof value !== 'string' || !/^(?:BATCH|JOB)_STATE_/.test(value)) throw invalid();
  const state = value.replace(/^(?:BATCH|JOB)_STATE_/,'');
  if (['PENDING','RUNNING','QUEUED'].includes(state) && operation.done !== true && operation.error === undefined && operation.response === undefined) return 'pending';
  if (operation.done !== true) throw invalid();
  if (state === 'SUCCEEDED' && operation.error === undefined && operation.response !== undefined) return 'success';
  if (state === 'FAILED' || state === 'EXPIRED') return 'failed';
  if (state === 'CANCELLED') return 'canceled';
  throw invalid();
}
function parseResultRows(operation: Obj,expected:BatchIdentity): BatchResult[] {
  const response = object(operation.response);
  // Current method reference wraps output; the guide also documents direct
  // response.inlinedResponses, both with the nested repeated response field.
  if (response.output !== undefined && response.inlinedResponses !== undefined) throw invalid();
  const output = response.output === undefined ? response : object(response.output);
  if (output.responsesFile !== undefined) throw invalid(); // no file reads
  const rows = object(output.inlinedResponses).inlinedResponses;
  if (!Array.isArray(rows) || rows.length > 4) throw invalid();
  return rows.map(raw => {
    const row = object(raw), metadata=object(row.metadata), rawKey = metadata.key;
    if (typeof rawKey !== 'string') throw invalid();
    const key = isKey(rawKey) ? rawKey : '__unexpected__';
    if (key !== '__unexpected__' && metadata.fingerprint!==syntheticBatchFingerprint(expected.displayName,key)) return {key,failed:true};
    // The engine will quarantine an unexpected key rather than applying a subset.
    if (row.error !== undefined && row.response === undefined) return {key, failed:true};
    if (row.error !== undefined || row.response === undefined) return {key, failed:true};
    const response = object(row.response);
    const candidates = response.candidates;
    if (!exactModel(response.modelVersion) || !Array.isArray(candidates) || candidates.length !== 1) return {key, failed:true};
    const candidate = object(candidates[0]);
    if (candidate.finishReason !== 'STOP') return {key, failed:true};
    const parts = object(candidate.content).parts;
    if (!Array.isArray(parts)) return {key, failed:true};
    // Only a small single visible text part; no tool calls, media or thought text.
    const visible = parts.map(object).filter(part => part.thought !== true);
    if (visible.length !== 1 || typeof visible[0]?.text !== 'string' || visible[0].text.length > 64
      || Object.keys(visible[0]).some(k => !['text','thought','thoughtSignature'].includes(k))) return {key,failed:true};
    return {key,text:visible[0].text};
  });
}
async function boundedJson(response: Response): Promise<Obj> {
  if (!response.ok) {
    // Never include the provider's error body or request contents in logs.
    void response.body?.cancel().catch(()=>{});
    throw new Error(`Gemini Batch HTTP ${response.status}`);
  }
  if (!response.body) throw invalid();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const {done,value} = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_BODY_BYTES) throw invalid();
      chunks.push(value);
    }
    const bytes = new Uint8Array(length); let offset=0;
    for (const chunk of chunks) { bytes.set(chunk,offset); offset+=chunk.length; }
    try { return object(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes))); }
    catch { throw invalid(); }
  } finally {
    void reader.cancel().catch(()=>{});
    reader.releaseLock();
  }
}

// No call site exists in the running bot. Enabling requires reviewed durable
// spend allowance + a dedicated key/project + scope authority, not just a flag.
function createProvider(options: Options, mode:'live'|'fixture'): BatchProvider {
  const request = async (admission: Admission, path: string, method: 'GET'|'POST', signal: AbortSignal, body?: Obj) => {
    if (mode==='live' && (!LIVE_BATCH_ENABLED || isPrivacyHoldActive())) throw new Error('Gemini Batch live REST adapter disabled by privacy/activation gate');
    if (mode==='fixture' && (options.apiKey!==MOCK_KEY || options.fetch===globalThis.fetch)) throw new Error('Mock transport required');
    if (options.enabled !== true || options.isolatedSyntheticProject !== true || !options.apiKey || !isDisplay(admission.displayName)) throw new Error('Gemini Batch REST adapter disabled');
    let authorized = false;
    try { authorized = await withDeadline(options.authorize(admission),2_000,'Gemini Batch authorization'); } catch { /* fail closed */ }
    if (!authorized || signal.aborted) throw new Error('Gemini Batch request not authorized');
    const boundedSignal = AbortSignal.any([signal,AbortSignal.timeout(READ_TIMEOUT)]);
    return withDeadline((async () => {
      let response: Response;
      try {
        response = await options.fetch(BASE+path,{method,headers:{'x-goog-api-key':options.apiKey,'content-type':'application/json'},
          redirect:'error',signal:boundedSignal,...(body ? {body:JSON.stringify(body)} : {})});
      } catch { throw new Error('Gemini Batch transport failure'); }
      return boundedJson(response);
    })(),READ_TIMEOUT+500,'Gemini Batch REST');
  };
  const get = async (name:string,expected:BatchIdentity,signal:AbortSignal,action:'poll'|'cancel') => {
    checkIdentity(expected); if (!isName(name)) throw invalid();
    const op=await request({action,displayName:expected.displayName,name},name,'GET',signal);
    verifyMatch(op,expected,name);
    return op;
  };
  return {
    submit:async (input,signal) => {
      if (input.model!==BATCH_MODEL || !isDisplay(input.displayName) || !Array.isArray(input.items)
        || !validKeys(input.items.map(x=>x.key)) || input.items.some(x=>Object.keys(x).sort().join(',')!=='key,prompt' || x.prompt!==syntheticPromptForFixture(x.key))) throw invalid();
      const expected={displayName:input.displayName,keys:input.items.map(x=>x.key)};
      const body={batch:{model:MODEL_RESOURCE,displayName:input.displayName,inputConfig:{requests:{requests:input.items.map(item=>({
        metadata:{key:item.key,fingerprint:syntheticBatchFingerprint(input.displayName,item.key)},request:{contents:[{role:'user',parts:[{text:syntheticPromptForFixture(item.key)}]}],
          generationConfig:{candidateCount:1,maxOutputTokens:32,thinkingConfig:{thinkingLevel:'MINIMAL'}}}
      }))}}}};
      // One transport invocation, no retries, redirects, alternate model or fallback.
      return verifyMatch(await request({action:'submit',displayName:input.displayName},MODEL_RESOURCE+':batchGenerateContent','POST',signal,body),expected);
    },
    reconcile:async (displayName,signal) => {
      if (!isDisplay(displayName)) throw invalid();
      const found:BatchMatch[]=[];const seen=new Set<string>(); let token:string|undefined;
      for(let page=0;page<PAGE_LIMIT;page++){
        // Official developer API list has page tokens but no filter. Projection
        // minimizes returned metadata; dedicated synthetic project is mandatory.
        const query=new URLSearchParams({pageSize:String(PAGE_SIZE),fields:'nextPageToken,operations(name,metadata(name,displayName,model,inputConfig(requests(requests(metadata)))) )'.replaceAll(' ','')});
        if(token)query.set('pageToken',token);
        const data=await request({action:'reconcile',displayName},'batches?'+query.toString(),'GET',signal);
        const rows=data.operations??[];
        if(!Array.isArray(rows)||rows.length>PAGE_SIZE)throw invalid();
        for(const raw of rows){
          const op=object(raw),meta=object(op.metadata);
          if(typeof meta.displayName!=='string')throw invalid(); // cannot prove complete search
          if(meta.displayName===displayName)found.push(parseMatch(op));
        }
        if(data.nextPageToken===undefined || data.nextPageToken==='')return found;
        if(typeof data.nextPageToken!=='string'||data.nextPageToken.length>2048||seen.has(data.nextPageToken))throw invalid();
        token=data.nextPageToken;seen.add(token);
      }
      throw invalid(); // exhausted page budget, no partial match accepted
    },
    poll:async (name,expected,signal)=>{
      const op=await get(name,expected,signal,'poll'),phase=getPhase(op);
      return phase==='success'?{phase,items:parseResultRows(op,expected)}:{phase};
    },
    cancel:async (name,expected,signal)=>{
      const op=await get(name,expected,signal,'cancel');
      if(getPhase(op)!=='pending')throw invalid();
      await request({action:'cancel',displayName:expected.displayName,name},name+':cancel','POST',signal,{});
    },
  };
}

/** Production entry is hard-disabled while privacy hold/approval remain. */
export function createGeminiBatchRestProvider(options: Options): BatchProvider {
  return createProvider(options,'live');
}
/** Fixture harness: cannot accept a real credential or the global transport.
 * Keep this out of all production call sites. Tests supply an in-memory fetch.
 */
export function createGeminiBatchRestFixtureProvider(options: Pick<Options,'fetch'|'authorize'>): BatchProvider {
  return createProvider({...options,enabled:true,isolatedSyntheticProject:true,apiKey:MOCK_KEY},'fixture');
}
