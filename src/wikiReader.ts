import { previewWikiTable, type WikiTablePreview } from './wikiTable.js';
import { randomUUID } from 'node:crypto';

export const WIKI_COMMAND = '위키';
export const WIKI_TITLE = '문서';
export const WIKI_SOURCE = '출처';
export const WIKI_PREFIX = 'wiki:v1:';
const API = 'https://ko.wikipedia.org/w/api.php';
const MAX_RESPONSE = 256 * 1024;
const MAX_SECTIONS = 120;
export const PAGE_SIZE = 20;
export const SEARCH_PAGE_SIZE=5;
const MAX_SEARCH_OFFSET=25;
const SESSION_TTL = 10 * 60_000;
const MAX_SESSIONS = 64;

// Only ordinary article titles; no URL, namespace, path or query fragment.
export function normalizeWikiTitle(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const title = raw.normalize('NFC').trim().replace(/\s+/g, ' ');
  return title.length > 0 && title.length <= 80 && /^(?=.*[\p{L}\p{N}])[\p{L}\p{N}\p{M} _.,()\-·'’]+$/u.test(title)
    && encodeURIComponent(title).length <= 320 ? title : null;
}
/** Obvious credentials and private identifiers. A heuristic, not a PII detector. */
export function unsafeWikiQuery(raw:string):boolean{
  const s=raw.normalize('NFKC');
  return /[^\s@]+@[^\s@]+\.[^\s@]+/i.test(s)
    || /\b(?:sk|pk|rk|sess|api|ghp|gho|ghu|ghs|ghr|github_pat|xox[baprs])[-_][A-Za-z0-9_-]{12,}/i.test(s)
    || /\b(?:AKIA[A-Z0-9]{16}|AIza[A-Za-z0-9_-]{25,}|eyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{8,})\b/.test(s)
    || /\b(?:bearer)\s+\S{8,}/i.test(s)
    || /(?:api[ _-]?key|access[ _-]?token|secret|password|비밀번호|토큰|인증키)\s*[:=]\s*\S+/i.test(s)
    || /\d{10,}/.test(s)
    || /(?:^|[^\d])(?:\+?\d{1,3}[ .-]?)?(?:\(?\d{2,4}\)?[ .-]?)\d{3,4}[ .-]?\d{4}(?:$|[^\d])/.test(s)
    || /\b(?=[A-Za-z0-9_-]{32,}\b)(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]+\b/.test(s);
}
export function normalizeWikiQuery(raw:unknown):string|null {
  if(typeof raw!=='string'||/[\p{Cc}\p{Cf}]/u.test(raw))return null;
  const query=raw.normalize('NFC').trim().replace(/\s+/g,' ');
  if(!query||query.length>80||unsafeWikiQuery(query)||!/[\p{L}\p{N}]/u.test(query)||/https?:\/\/|www\.|<@|<:|discord\.gg/i.test(query))return null;
  try{return encodeURIComponent(query).length<=320?query:null;}catch{return null;}
}
const resultTitle=(raw:unknown):string|null=>{
  if(typeof raw!=='string'||/[\p{Cc}\p{Cf}]/u.test(raw))return null;
  const title=raw.normalize('NFC').trim();
  if(!title||title.length>120)return null;
  try{return encodeURIComponent(title).length<=720?title:null;}catch{return null;}
};
export const namuSearchUrl=(query:string)=>'https://namu.wiki/Search?q='+encodeURIComponent(query);
export const wikiSearchUrl=(query:string)=>'https://ko.wikipedia.org/w/index.php?search='+encodeURIComponent(query);
export const namuUrl = (title: string) => 'https://namu.wiki/w/' + encodeURIComponent(title);
export const wikiUrl = (title: string) => 'https://ko.wikipedia.org/wiki/' + encodeURIComponent(title.replace(/ /g, '_'));
const revisionUrl = (revision: number, anchor = '') => 'https://ko.wikipedia.org/w/index.php?oldid=' + revision
  + (anchor ? '#' + encodeURIComponent(anchor) : '');
export const LICENSE_URL = 'https://creativecommons.org/licenses/by-sa/4.0/';

// No source-supplied Markdown syntax, mentions, HTML or clickable URLs.
export const wikiText = (raw: string, max = 600): string => raw
  .replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim()
  .replace(/[<>@\[\]\\`*_~|#]/g, (c) => ({
    '<':'＜', '>':'＞', '@':'＠', '[':'［', ']':'］', '\\':'＼', '`':'｀', '*':'＊', '_':'＿', '~':'～', '|':'｜', '#':'＃',
  } as Record<string,string>)[c] ?? c).replace(/:\/\//g, '：／／').replace(/www\./gi, 'www．')
  .slice(0, max).replace(/[\uD800-\uDBFF]$/, '');
const decoded = (s: string) => s.replace(/&(?:amp|lt|gt|quot|apos|nbsp|#\d{1,7}|#x[0-9a-fA-F]{1,6});/g, (entity) => {
  const named: Record<string, string> = {'&amp;':'&','&lt;':'<','&gt;':'>','&quot;':'"','&apos;':"'",'&nbsp;':' '};
  if (named[entity]) return named[entity];
  const n = entity.startsWith('&#x') ? Number.parseInt(entity.slice(3,-1),16) : Number.parseInt(entity.slice(2,-1),10);
  return Number.isInteger(n) && n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : '';
});
const plain = (s: string, max: number) => wikiText(decoded(s.replace(/<[^<>]*>/g, ' ')), max);
type Obj = Record<string, unknown>;
const object = (v: unknown): Obj => v && typeof v === 'object' && !Array.isArray(v) ? v as Obj : {};
const positive = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;

let busy = false;
let cooldownUntil = 0;
/** On-demand official API, never follows redirects, no credentials or retries. */
async function wikiRequest(action:'parse'|'query', params:Record<string,string>,fetcher:typeof fetch):Promise<Obj> {
  const url = new URL(API);
  url.search = new URLSearchParams({ ...params, action, format:'json', formatversion:'2', maxlag:'5' }).toString();
  const response = await fetcher(url, { redirect:'error', signal:AbortSignal.timeout(4_000),
    headers:{accept:'application/json', 'user-agent':'MuelBot/0.1 (https://github.com/team-muel; on-demand wiki viewer)'} });
  if (!response.ok || response.redirected || (response.url && response.url !== url.href)) {
    if (response.status === 429 || response.status === 503) cooldownUntil = Date.now() + 60_000;
    await response.body?.cancel().catch(()=>{});
    throw new Error('wiki unavailable');
  }
  if (!/^application\/json(?:;|$)/i.test(response.headers.get('content-type') ?? '')
    || Number(response.headers.get('content-length')) > MAX_RESPONSE || !response.body) {
    await response.body?.cancel().catch(()=>{});
    throw new Error('wiki response rejected');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal:true });
  let size=0, body='';
  try {
    for (;;) {
      const {done,value} = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE) throw new Error('wiki response too large');
      body += decoder.decode(value, {stream:true});
    }
    body += decoder.decode();
  } finally {
    await reader.cancel().catch(()=>{});
    reader.releaseLock();
  }
  const data = object(JSON.parse(body));
  if (data.error) {
    if (object(data.error).code === 'maxlag') cooldownUntil = Date.now() + 60_000;
    throw new Error('wiki unavailable');
  }
  return data;
}
export async function wikiApi(params:Record<string,string>,fetcher:typeof fetch=fetch):Promise<Obj>{
  return object((await wikiRequest('parse',params,fetcher)).parse);
}
export type WikiSearchResult={pageId:number;title:string;snippet:string};
export type WikiSearchPage={query:string;offset:number;nextOffset:number|null;total:number;results:WikiSearchResult[]};
export async function searchWiki(raw:string,offset=0,fetcher:typeof fetch=fetch):Promise<WikiSearchPage>{
  const query=normalizeWikiQuery(raw);
  if(!query||!Number.isSafeInteger(offset)||offset<0||offset>MAX_SEARCH_OFFSET||offset%SEARCH_PAGE_SIZE!==0)throw new Error('wiki search rejected');
  const data=await wikiRequest('query',{list:'search',srsearch:query,srnamespace:'0',srlimit:String(SEARCH_PAGE_SIZE),sroffset:String(offset),srprop:'snippet'},fetcher);
  const payload=object(data.query),rawRows=payload.search,total=object(payload.searchinfo).totalhits;
  if(!Array.isArray(rawRows)||typeof total!=='number'||!Number.isSafeInteger(total)||total<0)throw new Error('wiki search unavailable');
  const results:WikiSearchResult[]=[],seen=new Set<number>();
  for(const item of rawRows.slice(0,SEARCH_PAGE_SIZE)){
    const row=object(item),title=resultTitle(row.title);
    if(row.ns!==0||!positive(row.pageid)||!title||seen.has(row.pageid))continue;
    seen.add(row.pageid);
    // The source marks matches with spans. Do not interpret any other markup;
    // reject unknown markup, clip short attributed snippets and neutralize links.
    const rawSnippet=typeof row.snippet==='string'?row.snippet.replace(/<span class="searchmatch">|<\/span>/g,''):'';
    const clean=rawSnippet.includes('<')||rawSnippet.includes('>')||unsafeWikiQuery(decoded(rawSnippet))?'':wikiText(decoded(rawSnippet),180).replace(/\b([a-z0-9-]+)\.([a-z]{2,})\b/gi,'$1．$2');
    const words=clean.split(' ').filter(Boolean),snippet=words.slice(0,18).join(' ');
    results.push({pageId:row.pageid,title,snippet:snippet?snippet+'…':''});
  }
  const next=object(data.continue).sroffset;
  return {query,offset,total,results,nextOffset:typeof next==='number'&&next===offset+SEARCH_PAGE_SIZE&&next<=MAX_SEARCH_OFFSET?next:null};
}
export async function loadWikiById(pageId:number,fetcher:typeof fetch=fetch):Promise<WikiPage>{
  if(!positive(pageId))throw new Error('invalid wiki page ID');
  const page=parseWikiPage(await wikiApi({pageid:String(pageId),prop:'revid|tocdata'},fetcher));
  if(page.pageId!==pageId)throw new Error('wiki page mismatch');
  return page;
}
export type WikiSection = { index:string; label:string; anchor:string };
export type WikiPage = { title:string; revision:number; pageId:number; sections:WikiSection[]; truncated:boolean };
export type WikiExcerpt = { text:string; links:Array<{title:string;url:string}>; table:boolean; tablePreview?:WikiTablePreview|null; available:boolean };
export function parseWikiPage(data: Obj): WikiPage {
  const title = resultTitle(data.title);
  if (!title || !positive(data.pageid) || !positive(data.revid)) throw new Error('wiki page unavailable');
  const raw = object(data.tocdata).sections;
  if (raw !== undefined && !Array.isArray(raw)) throw new Error('invalid wiki toc');
  const sections: WikiSection[] = [{ index:'0', label:'문서 소개', anchor:'' }];
  const seen = new Set(['0']);
  for (const item of (Array.isArray(raw) ? raw.slice(0,MAX_SECTIONS) : [])) {
    const row = object(item);
    if (typeof row.index !== 'string' || !/^\d{1,4}$/.test(row.index) || seen.has(row.index)
      || typeof row.line !== 'string' || typeof row.anchor !== 'string' || !row.anchor
      || row.anchor.length > 100 || /[\uD800-\uDFFF]/u.test(row.anchor) || encodeURIComponent(row.anchor).length > 320
      || /[\p{Cc}\p{Cf}]/u.test(row.anchor)) continue;
    const label = plain((typeof row.number === 'string' && /^\d+(?:\.\d+)*$/.test(row.number) ? row.number+' ' : '') + row.line,90);
    if (!label) continue;
    sections.push({index:row.index,label,anchor:row.anchor});
    seen.add(row.index);
  }
  return { title, revision:data.revid, pageId:data.pageid, sections, truncated:Array.isArray(raw) && raw.length > MAX_SECTIONS };
}
const internalLink = (href: string): {title:string;url:string} | null => {
  if (!href.startsWith('/wiki/') || /[?#]/.test(href)) return null;
  try {
    const title = normalizeWikiTitle(decodeURIComponent(href.slice(6)).replace(/_/g,' '));
    return title ? {title,url:wikiUrl(title)} : null;
  } catch { return null; }
};
// Deliberately conservative text-only extraction. No active HTML is returned.
// Only paragraph text with simple inline markup, outside tables, figures,
// script/style/template, references and other blocked structures is accepted.
// Unknown/nested block tags discard the paragraph instead of guessing.
export function parseWikiExcerpt(data: Obj, page: WikiPage): WikiExcerpt {
  if (data.revid !== page.revision || data.pageid !== page.pageId || typeof data.text !== 'string') throw new Error('wiki revision mismatch');
  const html = data.text;
  const blocked = new Set(['table','script','style','template','svg','math','figure','iframe','object','noscript','sup','ol','ul','dl']);
  const inline = new Set(['a','span','b','strong','i','em','small','br','code','s','del','ins','sub','abbr','cite','mark']);
  const stack:string[] = [];
  let p:string|null=null, first='', invalid=false, table=false;
  let links:Array<{title:string;url:string}> = [], pLinks:typeof links=[];
  // Bounded response ensures linear tokenization with no unbounded regex backtracking.
  for (const token of html.match(/<[^<>]*>|[^<>]+|[<>]/g) ?? []) {
    if (!token.startsWith('<')) {
      if (p !== null && stack.length === 0 && !invalid) p += decoded(token);
      continue;
    }
    if (token.startsWith('<!--')) continue;
    const match = /^<\s*(\/?)([a-z][a-z0-9-]*)(?:\s|\/?>)/i.exec(token);
    if (!match) { if(p!==null)invalid=true; continue; }
    const name=match[2].toLowerCase(), close=!!match[1];
    if(name==='table'&&!close)table=true;
    if (blocked.has(name)) {
      if (close) { if(stack.at(-1)===name) stack.pop(); else if(p!==null)invalid=true; }
      else if(!token.endsWith('/>')) stack.push(name);
      continue;
    }
    if (stack.length) continue;
    if (name==='p') {
      if (close) {
        if (p!==null && !invalid && !first && p.trim().length>2) { first=p.trim(); links=pLinks; }
        p=null; invalid=false; pLinks=[];
      } else { p=''; invalid=false; pLinks=[]; }
      continue;
    }
    if (p===null) continue;
    if (!inline.has(name)) {invalid=true; continue;}
    if (name==='br') p+=' ';
    if (name==='a'&&!close&&pLinks.length<2) {
      const href=/\shref="([^"]+)"/i.exec(token)?.[1];
      const link=href ? internalLink(decoded(href)) : null;
      if(link&&!pLinks.some(x=>x.url===link.url))pLinks.push(link);
    }
  }
  // Short attributed quote only, never transcribe the entire selected section.
  const words=first.replace(/\s+/g,' ').trim().split(' ').filter(Boolean);
  const count=Math.min(40,Math.floor(words.length/2));
  const clipped=wikiText(words.slice(0,count).join(' '), 600);
  return { text:clipped ? clipped+'…' : '', links:clipped?links.filter(x=>clipped.includes(wikiText(x.title,80))):[], table, tablePreview:table?previewWikiTable(html):null, available:!!clipped };
}
export const sectionUrl = (page:WikiPage, section:WikiSection) => revisionUrl(page.revision,section.anchor);
export async function loadWiki(title:string, fetcher=fetch): Promise<WikiPage> {
  if (!normalizeWikiTitle(title)) throw new Error('invalid title');
  return parseWikiPage(await wikiApi({page:title,prop:'revid|tocdata'},fetcher));
}
export async function loadExcerpt(page:WikiPage, index:number, fetcher=fetch): Promise<WikiExcerpt> {
  const section=page.sections[index];
  if(!section) throw new Error('invalid section');
  return parseWikiExcerpt(await wikiApi({oldid:String(page.revision),section:section.index,prop:'text|revid'},fetcher),page);
}
export async function withWikiRequest<T>(work:()=>Promise<T>):Promise<T>{
  if(busy || Date.now()<cooldownUntil)throw new Error('wiki busy');
  busy=true;
  try{return await work();} finally{busy=false;cooldownUntil=Math.max(cooldownUntil,Date.now()+1500);}
}

export type WikiHistory={title:string;page:WikiPage|null;selected:number;toc:number;excerpt:WikiExcerpt|null};
export type WikiSession={ id:string; owner:string; message:string; title:string; page:WikiPage|null; selected:number; toc:number;
  excerpt:WikiExcerpt|null; expiry:number; revision:number; busy:boolean; history:WikiHistory[]; search:WikiSearchPage|null; searchMode:'namu'|'wikipedia'|'consent' };
export class WikiSessions {
  private rows = new Map<string,WikiSession>();
  private timers = new Map<string,ReturnType<typeof setTimeout>>();
  private remove(id:string):void {
    this.rows.delete(id); const timer=this.timers.get(id); if(timer)clearTimeout(timer); this.timers.delete(id);
  }
  create(owner:string,title:string,page:WikiPage|null,excerpt:WikiExcerpt|null,now=Date.now()):WikiSession {
    for(const [id,s] of this.rows)if(s.expiry<=now||s.owner===owner)this.remove(id);
    if(this.rows.size>=MAX_SESSIONS) this.remove(this.rows.keys().next().value!);
    const s={id:randomUUID(),owner,message:'',title,page,selected:0,toc:0,excerpt,expiry:now+SESSION_TTL,revision:0,busy:false,history:[],search:null,searchMode:'namu' as const};
    this.rows.set(s.id,s);
    const timer=setTimeout(()=>this.remove(s.id),SESSION_TTL);timer.unref();this.timers.set(s.id,timer);
    return s;
  }
  claim(customId:string,owner:string,message:string,now=Date.now()):{s:WikiSession;action:string}|null {
    const m=/^wiki:v1:([a-f0-9-]{36}):(\d{1,5}):([a-z]+)$/.exec(customId);
    if(!m)return null;
    const s=this.rows.get(m[1]);
    if(!s||s.expiry<=now||s.owner!==owner||!s.message||s.message!==message||s.busy||s.revision!==Number(m[2]))return null;
    s.busy=true;return {s,action:m[3]};
  }
  release(s:WikiSession):void{s.busy=false;}
}
export const controlId=(s:WikiSession,action:string)=>WIKI_PREFIX+s.id+':'+s.revision+':'+action;
export function wikiMove(s: WikiSession, action:string,value?:string):{selected:number;toc:number}|null{
  if(!s.page)return null;
  const last=s.page.sections.length-1;
  if(action==='footnote'){
    const selected=s.page.sections.findIndex(x=>x.label.replace(/^\d+(?:\.\d+)* /,'')==='각주');
    if(selected>=0)return {selected,toc:Math.floor(selected/PAGE_SIZE)};
  }
  if(action==='prev'&&s.selected>0)return {selected:s.selected-1,toc:Math.floor((s.selected-1)/PAGE_SIZE)};
  if(action==='next'&&s.selected<last)return {selected:s.selected+1,toc:Math.floor((s.selected+1)/PAGE_SIZE)};
  if(action==='tocprev'&&s.toc>0)return {selected:s.selected,toc:s.toc-1};
  if(action==='tocnext'&&(s.toc+1)*PAGE_SIZE<=last)return {selected:s.selected,toc:s.toc+1};
  if(action==='select'&&typeof value==='string'&&/^\d{1,3}$/.test(value)){
    const selected=Number(value);
    if(selected>=s.toc*PAGE_SIZE&&selected<Math.min((s.toc+1)*PAGE_SIZE,last+1))return {selected,toc:s.toc};
  }
  return null;
}
