import test from 'node:test';
import assert from 'node:assert/strict';
import { MessageFlags } from 'discord.js';
import { normalizeWikiTitle, wikiUrl, namuUrl, wikiApi, parseWikiPage, parseWikiExcerpt,
  WikiSessions, controlId, wikiMove, sectionUrl, loadWiki, loadExcerpt, wikiText } from '../../src/wikiReader.js';
import { renderWiki, wikiManifest, handleWikiCommand, handleWikiControl } from '../../src/wikiHandler.js';
import { countComponents } from '../../src/rendering/discordComponentsV2.js';

const pageFixture={title:'스텔라리스',pageid:1403307,revid:41809720,tocdata:{sections:Array.from({length:40},(_,i)=>({
  index:String(i+1),line:'섹션 '+(i+1),number:String(i+1),anchor:'섹션_'+(i+1)
}))}};
const page=parseWikiPage(pageFixture);
const jsonResponse=(data:unknown)=>new Response(JSON.stringify(data),{headers:{'content-type':'application/json'}});
test('input is an ordinary title, fixed origin, no arbitrary URLs/namespace/path/encoded escapes',()=>{
  assert.equal(normalizeWikiTitle('  스텔라리스  '),'스텔라리스');
  for(const bad of ['https://127.0.0.1','//a','../../a','%2f','Special:foo','a#b','a?x','a\\b','@everyone','x'.repeat(81)])assert.equal(normalizeWikiTitle(bad),null);
  assert.equal(new URL(namuUrl('스텔라리스')).hostname,'namu.wiki');
  assert.equal(new URL(wikiUrl('스텔라리스')).hostname,'ko.wikipedia.org');
  assert.equal(new URL(sectionUrl(page,page.sections[1])).searchParams.get('oldid'),'41809720');
});
test('API uses fixed public HTTPS and manual redirect refusal, bounded body and validation',async()=>{
  let seen:URL|null=null;
  const fetcher:typeof fetch=async(input,init)=>{
    seen=new URL(String(input));assert.equal(init?.redirect,'error');assert.ok(init.signal);
    assert.equal(new Headers(init.headers).has('authorization'),false);
    return jsonResponse({parse:pageFixture});
  };
  const found=await loadWiki('스텔라리스',fetcher);
  assert.equal(found.sections.length,41);
  assert.equal(seen!.origin,'https://ko.wikipedia.org');
  assert.equal(seen!.pathname,'/w/api.php');
  assert.equal(seen!.searchParams.get('page'),'스텔라리스');
  await assert.rejects(wikiApi({},async()=>new Response(null,{status:302,headers:{location:'https://evil.invalid'}})));
  await assert.rejects(wikiApi({},async()=>new Response('<html></html>',{headers:{'content-type':'text/html'}})));
  await assert.rejects(wikiApi({},async()=>new Response('x'.repeat(263000),{headers:{'content-type':'application/json'}})));
  await assert.rejects(wikiApi({},async()=>jsonResponse({error:{code:'missingtitle'}})));
});
test('selected section is pinned to revision, only short sanitized paragraph, no external links or copied table',async()=>{
  const html='<table><tr><td><p>TABLE SECRET WORDS SHOULD NOT SHOW</p></td></tr></table>'+
    '<p>공개 게임 소개 <a href="/wiki/초광속">초광속</a> @everyone &lt;script&gt; <a href="https://evil.invalid">외부</a> '+
    '<sup>PRIVATE_REF</sup> 추가 내용 추가 내용 추가 내용 추가 내용 추가 내용 추가 내용 추가 내용 추가 내용.</p>';
  const excerpt=await loadExcerpt(page,1,async(input)=>{
    const url=new URL(String(input));assert.equal(url.searchParams.get('oldid'),'41809720');
    assert.equal(url.searchParams.get('section'),'1');assert.equal(url.searchParams.has('page'),false);
    return jsonResponse({parse:{pageid:page.pageId,revid:page.revision,text:html}});
  });
  assert.equal(excerpt.table,true);assert.equal(excerpt.available,true);
  assert.ok(excerpt.text.length<=601);assert.ok(!excerpt.text.includes('TABLE')&&!excerpt.text.includes('PRIVATE_REF')&&!excerpt.text.includes('@everyone')&&!excerpt.text.includes('<script>'));
  assert.equal(excerpt.links.length,1);assert.equal(new URL(excerpt.links[0].url).hostname,'ko.wikipedia.org');
  assert.throws(()=>parseWikiExcerpt({pageid:page.pageId,revid:1,text:html},page));
  assert.equal(parseWikiExcerpt({pageid:page.pageId,revid:page.revision,text:'<script><p>untrusted words more words</p></script>'},page).available,false);
});
test('owner, message, TTL, revision and in-flight lock are enforced',()=>{
  const sessions=new WikiSessions(),s=sessions.create('owner','스텔라리스',page,null,0);
  const id=controlId(s,'next');assert.equal(sessions.claim(id,'owner','msg',1),null);
  s.message='msg';assert.equal(sessions.claim(id,'other','msg',1),null);assert.equal(sessions.claim(id,'owner','other',1),null);
  assert.ok(sessions.claim(id,'owner','msg',1));assert.equal(sessions.claim(id,'owner','msg',1),null);
  sessions.release(s);s.revision++;assert.equal(sessions.claim(id,'owner','msg',1),null);
  assert.equal(sessions.claim(controlId(s,'next'),'owner','msg',600001),null);
});
test('TOC paginates all 41 sections, validates selection and prev/next boundaries; V2 payload bounded',()=>{
  const s=new WikiSessions().create('owner','스텔라리스',page,null);
  const first=renderWiki(s), wire=first.components.map(x=>x.toJSON());
  assert.equal(first.flags,MessageFlags.IsComponentsV2);assert.ok(countComponents(wire)<=40);
  assert.ok(JSON.stringify(wire).includes('한국어 위키백과'));
  assert.equal(wikiMove(s,'prev'),null);assert.equal(wikiMove(s,'select','20'),null);
  assert.deepEqual(wikiMove(s,'tocnext'),{selected:0,toc:1});
  s.toc=2;assert.deepEqual(wikiMove(s,'select','40'),{selected:40,toc:2});
  s.selected=40;assert.equal(wikiMove(s,'next'),null);assert.doesNotThrow(()=>renderWiki(s).components.map(x=>x.toJSON()));
  const fallback=renderWiki(new WikiSessions().create('owner','스텔라리스',null,null));
  assert.match(JSON.stringify(fallback.components.map(x=>x.toJSON())),/나무위키 본문/);
  assert.ok(!wikiText('<@123> [click](https://evil.invalid)').includes('<@'));
  assert.equal(wikiManifest().name,'위키');assert.equal(wikiManifest().options?.length,2);
});

test('gateway Namu reply always defers ephemeral; forged controls rejected privately without update',async()=>{
  let deferred=false, edits=0, refused=0, customId='';
  await handleWikiCommand({
    user:{id:'u1'},options:{getString:(name:string)=>name==='문서'?'스텔라리스':null},
    deferReply:async(opts:any)=>{assert.equal(opts.flags,MessageFlags.Ephemeral);deferred=true;},
    editReply:async(opts:any)=>{edits++;assert.ok(deferred);assert.equal(opts.flags,MessageFlags.IsComponentsV2);
      const json=opts.components[0].toJSON();customId=JSON.stringify(json).match(/wiki:v1:[a-f0-9-]+:0:fallback/)![0];
      return {id:'m1'};},
    reply:async()=>{assert.fail('unexpected public reply');},
  } as any);
  assert.equal(edits,1);
  await handleWikiControl({user:{id:'attacker'},customId,message:{id:'m1',flags:{has:()=>true}},
    reply:async(opts:any)=>{assert.ok(opts.flags.includes(MessageFlags.Ephemeral));refused++;},
    deferUpdate:async()=>{assert.fail('unauthorized update');},
  } as any);
  assert.equal(refused,1);
});

test('bare command presents private usage card with no network or required action', async()=>{
  const manifest=wikiManifest();
  assert.ok(manifest.options?.every(x=>!('required' in x)||x.required!==true));
  let seen=false;
  await handleWikiCommand({ user:{id:'u1'}, options:{getString:()=>null}, reply:async(opts:any)=>{
    assert.ok(opts.flags.includes(MessageFlags.Ephemeral));assert.ok(opts.flags.includes(MessageFlags.IsComponentsV2));
    assert.match(JSON.stringify(opts.components.map((x:any)=>x.toJSON())),/스텔라리스/);seen=true;
  },deferReply:async()=>assert.fail('bare command should not fetch')} as any);
  assert.ok(seen);
});
test('authorized fallback and next/select edit same ephemeral original; stale and failed source paths remain private',async()=>{
 const sessions=new WikiSessions();
 const requests:URL[]=[];
 const fetcher:typeof fetch=async(input)=>{
   const url=new URL(String(input));requests.push(url);
   if(url.searchParams.has('page'))return jsonResponse({parse:pageFixture});
   if(url.searchParams.get('section')==='2')return new Response(null,{status:404});
   return jsonResponse({parse:{pageid:page.pageId,revid:page.revision,text:'<p>첫 문단의 여러 내용은 서로 다르고 충분히 읽을 수 있는 짧은 문장으로 구성되어 있다.</p>'}});
 };
 const first=async(title:string)=>{const p=await loadWiki(title,fetcher);return {page:p,excerpt:await loadExcerpt(p,0,fetcher)};};
 const deps={sessions,first,section:(p:typeof page,i:number)=>loadExcerpt(p,i,fetcher)};
 let current: any, edits=0,deferred=0,refusals=0,failEdit=false;
 const wire=(opts:any)=>JSON.stringify(opts.components.map((x:any)=>x.toJSON()));
 const edit=async(opts:any)=>{if(failEdit){failEdit=false;throw new Error('edit unavailable');}assert.equal(opts.flags,MessageFlags.IsComponentsV2);current=opts;edits++;return{id:'original'};};
 const command={user:{id:'owner'},options:{getString:(name:string)=>name==='문서'?'스텔라리스':null},
  deferReply:async(opts:any)=>assert.equal(opts.flags,MessageFlags.Ephemeral),editReply:edit};
 await handleWikiCommand(command as any,deps);
 const id=(action:string)=>wire(current).match(new RegExp('wiki:v1:[a-f0-9-]+:[0-9]+:'+action))![0];
 const act=async(customId:string,value?:string)=>handleWikiControl({
   customId, user:{id:'owner'},message:{id:'original',flags:{has:(flag:number)=>flag===MessageFlags.Ephemeral}},
   isButton:()=>value===undefined,isStringSelectMenu:()=>value!==undefined,values:value===undefined?[]:[value],
   deferUpdate:async()=>{deferred++;},editReply:edit,
   reply:async(opts:any)=>{assert.ok(opts.flags.includes(MessageFlags.Ephemeral));refusals++;},
   followUp:async(opts:any)=>{assert.ok(opts.flags.includes(MessageFlags.Ephemeral));refusals++;},get deferred(){return true;},
 } as any,deps);
 const old=id('fallback');await act(old);
 assert.equal(edits,2);assert.equal(deferred,1);assert.match(wire(current),/한국어 위키백과/);
 assert.equal(requests[0].searchParams.get('page'),'스텔라리스');assert.equal(requests[1].searchParams.get('section'),'0');
 await act(old);assert.equal(refusals,1);assert.equal(edits,2);
 const next=id('next');failEdit=true;await act(next);assert.equal(edits,2);assert.equal(refusals,2);
 // Failed edit does not consume original revision; retry same control.
 await act(next);assert.equal(edits,3);assert.match(wire(current),/짧은 발췌/);
 assert.equal(requests.at(-1)?.searchParams.get('oldid'),'41809720');assert.equal(requests.at(-1)?.searchParams.get('section'),'1');
 await act(id('select'),'2');assert.equal(edits,4);assert.match(wire(current),/안전하게 표시할 수 없어/);
 assert.equal(requests.at(-1)?.searchParams.get('section'),'2');assert.equal(refusals,2);
});
