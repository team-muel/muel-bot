import { createCipheriv, createDecipheriv, createHmac, hkdfSync, timingSafeEqual, randomBytes } from 'node:crypto';

export const FAKE_AI_CARD_PREFIX = '가짜AI · ';
export function isFakeAiCard(message: { embeds?: unknown[] }): boolean {
  return (message.embeds ?? []).some(embed => {
    const e = embed as { title?: unknown; footer?:{text?:unknown}; data?: { title?: unknown; footer?:{text?:unknown} } } | null;
    const title = e?.title ?? e?.data?.title;
    const footer=e?.footer?.text??e?.data?.footer?.text;
    return typeof title === 'string' && title.startsWith(FAKE_AI_CARD_PREFIX) && typeof footer==='string' && footer.endsWith(' · private-game/v1');
  });
}
export function fakeAiKey(): Buffer | null {
  const value = process.env.FAKE_AI_ENC_KEY?.trim();
  return value && /^[0-9a-fA-F]{64}$/.test(value) ? Buffer.from(value, 'hex') : null;
}
export function validateFakeAiText(value: string): string | null {
  const normalized = value.normalize('NFKC').trim();
  if (!normalized || normalized.length > 800 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/u.test(normalized)) return null;
  // Reject obvious links/mentions/contact details; cannot guarantee anonymity for free text.
  if (/(?:@|<[#@]|(?:https?|ftp):|www\.|discord(?:app)?\.com|discord\.gg|\]\s*\(|\b[a-z0-9-]+\.(?:com|net|org|io|kr|gg|me|co|jp|dev|app)\b|\d{17,20}|(?:\+?\d[\s().-]*){7,})/iu.test(normalized)) return null;
  return normalized;
}
export type PayloadPurpose = 'question' | 'answer';
export function encryptFakeAi(text: string, key: Buffer, id: string, purpose: PayloadPurpose): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from('muel-fake-ai:v1:' + purpose + ':' + id, 'utf8'));
  const encrypted = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  return Buffer.concat([Buffer.from([1]), iv, cipher.getAuthTag(), encrypted]).toString('base64');
}
export function decryptFakeAi(envelope: string, key: Buffer, id: string, purpose: PayloadPurpose): string {
  const b = Buffer.from(envelope, 'base64');
  if (b.length < 30 || b[0] !== 1) throw new Error('Invalid game payload');
  const decipher = createDecipheriv('aes-256-gcm', key, b.subarray(1, 13));
  decipher.setAAD(Buffer.from('muel-fake-ai:v1:' + purpose + ':' + id, 'utf8'));
  decipher.setAuthTag(b.subarray(13, 29));
  return Buffer.concat([decipher.update(b.subarray(29)), decipher.final()]).toString('utf8');
}

type BareGameModel={model:any;provider:string};
type FreshGroqRequest={model:any;instructions:string;prompt:string;maxRetries:0;maxOutputTokens:number;timeout:{totalMs:number}};
/** Only the explicit fresh-modal path may call this; never pass a stored question. */
export async function requestFakeAiGroq(currentText:string, model:BareGameModel|null,
  generate:(options:FreshGroqRequest)=>Promise<{text:string}>):Promise<string> {
  const prompt=validateFakeAiText(currentText);
  if(!prompt||model?.provider!=='groq')throw new Error('Game fallback unavailable');
  const result=await generate({
    model:model.model,
    instructions:'가상의 놀이에서 새로 입력된 질문에 한국어로 짧게 답하세요. 개인정보, 링크, 멘션이나 다른 참가자의 정보를 제공하지 마세요.',
    prompt,maxRetries:0,maxOutputTokens:240,timeout:{totalMs:20000},
  });
  const text=validateFakeAiText(result.text);
  if(!text)throw new Error('Game fallback unsafe');
  return text;
}


const ROUND=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const EPOCH=/^[0-9]{1,20}$/;
const controlMac=(key:Buffer,actor:string,action:string,epoch:string,round:string)=>
  createHmac('sha256',Buffer.from(hkdfSync('sha256',key,Buffer.alloc(0),'muel-fake-ai:control:v2',32)))
    .update(actor+':'+action+':'+epoch+':'+round).digest('hex').slice(0,16);
export function bindFakeAiControl(key:Buffer,actor:string,action:string,epoch:string,round='-'):string {
  if(!/^[a-z]{1,12}$/.test(action)||!EPOCH.test(epoch)||(round!=='-'&&!ROUND.test(round)))throw new Error('Invalid game control');
  return 'fake-ai:'+action+':'+epoch+':'+round+':'+controlMac(key,actor,action,epoch,round);
}
export function readFakeAiControl(key:Buffer,actor:string,id:string):{action:string;epoch:string;round?:string}|null {
  const parts=id.split(':');const [prefix,action,epoch,round,tag]=parts;
  if(parts.length!==5||prefix!=='fake-ai'||!/^[a-z]{1,12}$/.test(action!)||!EPOCH.test(epoch!)||(round!=='-'&&!ROUND.test(round!))||!/^[0-9a-f]{16}$/.test(tag!))return null;
  return timingSafeEqual(Buffer.from(tag!,'hex'),Buffer.from(controlMac(key,actor,action!,epoch!,round!),'hex'))?{action:action!,epoch:epoch!,round:round==='-'?undefined:round}:null;
}
/** Cleanup needs neither encryption key nor guild lookup. Absent schema means stop polling; transient errors retry. */
export async function probeFakeAiCleanup(run:()=>Promise<{error?:{code?:string}|null}>):Promise<'installed'|'absent'|'retry'> {
  try {const {error}=await run();return !error?'installed':error.code==='PGRST202'||error.code==='42883'?'absent':'retry';}catch{return 'retry';}
}

export function fakeAiCohort(raw:string|undefined):Set<string>{
  const ids=(raw??'').split(',').map(s=>s.trim()).filter(Boolean);
  if(ids.some(id=>!/^[1-9][0-9]{16,19}$/.test(id)))return new Set();
  return new Set(ids);
}

/** Context is mandatory for new game actions; legacy unknown context never qualifies. */
export function explicitGameBotDm(context:unknown,guildId:unknown,channelType:unknown,recipientId:unknown,actor:string):boolean {
  return context===1&&!guildId&&(channelType==null||channelType===1)&&(recipientId==null||recipientId===actor);
}
export type GameControlSnapshot={answer_round?:string|null;cancel_round?:string|null;report_round?:string|null;round?:string};
export function bindDisplayedGameRound(state:GameControlSnapshot, shown:{round:string;kind:'question'|'result'|'queued'|'answered'|'timeout'}):GameControlSnapshot {
  // Never rebind a displayed question to a newly assigned different round.
  return {...state,round:shown.round,
    answer_round:shown.kind==='question'&&state.answer_round===shown.round?shown.round:null,
    cancel_round:(shown.kind==='question'||shown.kind==='queued')?shown.round:null,
    report_round:shown.kind==='timeout'?null:shown.round,
  };
}

/** Never render a body after its exact live round/consent validation failed. */
export function guardedFakeAiText(text:string,allowed:boolean):string {
  return allowed?text:'이전 거래가 끝났거나 동의 상태가 바뀌어 내용을 표시하지 않았어. 새 상태를 확인해 줘.';
}
