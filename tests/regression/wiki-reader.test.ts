import { inflateSync } from 'node:zlib';
import { previewWikiTable, renderWikiTable, wikiTableAlt } from '../../src/wikiTable.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { MessageFlags } from 'discord.js';
import { normalizeWikiTitle, wikiUrl, namuUrl, wikiApi, parseWikiPage, parseWikiExcerpt,
  WikiSessions, controlId, wikiMove, sectionUrl, loadWiki, loadWikiById, loadExcerpt, wikiText, searchWiki, normalizeWikiQuery, namuSearchUrl } from '../../src/wikiReader.js';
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
  assert.match(JSON.stringify(fallback.components.map(x=>x.toJSON())),/나무위키 검색 결과/);
  assert.ok(!wikiText('<@123> [click](https://evil.invalid)').includes('<@'));
  assert.equal(wikiManifest().name,'위키');assert.equal(wikiManifest().options?.length,3);
});

test('gateway Namu reply always defers ephemeral; forged controls rejected privately without update',async()=>{
  let deferred=false, edits=0, refused=0, customId='';
  await handleWikiCommand({
    user:{id:'u1'},options:{getString:(name:string)=>name==='문서'?'스텔라리스':name==='출처'?'namu':null},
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
   if(url.searchParams.get('action')==='query')return jsonResponse({query:{searchinfo:{totalhits:1},search:[{ns:0,pageid:page.pageId,title:page.title,snippet:'<span class="searchmatch">스텔라리스</span> 공개 검색 발췌'}]}});
   if(url.searchParams.has('page')||url.searchParams.has('pageid'))return jsonResponse({parse:pageFixture});
   if(url.searchParams.get('section')==='2')return new Response(null,{status:404});
   return jsonResponse({parse:{pageid:page.pageId,revid:page.revision,text:'<p>첫 문단의 여러 내용은 서로 다르고 충분히 읽을 수 있는 짧은 문장으로 구성되어 있다.</p>'}});
 };
 const first=async(title:string)=>{const p=await loadWiki(title,fetcher);return {page:p,excerpt:await loadExcerpt(p,0,fetcher)};};
 const deps={sessions,first,search:(query:string,offset:number)=>searchWiki(query,offset,fetcher),byId:async(id:number)=>{const p=await loadWikiById(id,fetcher);return {page:p,excerpt:await loadExcerpt(p,0,fetcher)};},section:(p:typeof page,i:number)=>loadExcerpt(p,i,fetcher)};
 let current: any, edits=0,deferred=0,refusals=0,failEdit=false;
 const wire=(opts:any)=>JSON.stringify(opts.components.map((x:any)=>x.toJSON()));
 const edit=async(opts:any)=>{if(failEdit){failEdit=false;throw new Error('edit unavailable');}assert.equal(opts.flags,MessageFlags.IsComponentsV2);current=opts;edits++;return{id:'original'};};
 const command={user:{id:'owner'},options:{getString:(name:string)=>name==='문서'?'스텔라리스':name==='출처'?'namu':null},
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
 assert.equal(requests[0].searchParams.get('srsearch'),'스텔라리스');assert.equal(requests.length,1);assert.match(wire(current),/검색 결과/);
 await act(old);assert.equal(refusals,1);assert.equal(edits,2);
 await act(id('searchselect'),'0');assert.equal(edits,3);assert.equal(requests[1].searchParams.get('pageid'),'1403307');assert.equal(requests[2].searchParams.get('section'),'0');
 const next=id('next');failEdit=true;await act(next);assert.equal(edits,3);assert.equal(refusals,2);
 // Failed edit does not consume original revision; retry same control.
 await act(next);assert.equal(edits,4);assert.match(wire(current),/짧은 발췌/);
 assert.equal(requests.at(-1)?.searchParams.get('oldid'),'41809720');assert.equal(requests.at(-1)?.searchParams.get('section'),'1');
 await act(id('select'),'2');assert.equal(edits,5);assert.match(wire(current),/안전하게 표시할 수 없어/);
 assert.equal(requests.at(-1)?.searchParams.get('section'),'2');assert.equal(refusals,2);
});

test('actual-shaped Stellaris infobox yields a bounded factual excerpt and real PNG, no images or full table',()=>{
 const html='<table class="infobox"><tbody><tr><th colspan="2">스텔라리스</th></tr>'+
  '<tr><th scope="row">개발사</th><td><a href="/wiki/패러독스">패러독스 개발 스튜디오</a></td></tr>'+
  '<tr><th>배급사</th><td>패러독스 인터랙티브<img src="https://external.invalid/secret"></td></tr>'+
  '<tr><th>엔진</th><td>클라우제비츠 엔진</td></tr>'+
  '<tr><th>출시일</th><td>2016년 5월 9일</td></tr><tr><th>장르</th><td>4X</td></tr>'+
  '<tr><th>모드</th><td>싱글 플레이</td></tr></tbody></table><p>게임 소개에 관하여 짧고 충분한 문단으로 구성된 내용이다.</p>';
 const table=previewWikiTable(html)!;assert.equal(table.totalRows,6);assert.equal(table.rows.length,3);
 assert.deepEqual(table.rows[0],['개발사','패러독스 개발 스튜디오']);
 assert.ok(!wikiTableAlt(table).includes('external.invalid'));assert.ok(!wikiTableAlt(table).includes('출시일'));
 const png=renderWikiTable(table,41809720)!;assert.deepEqual([...png.subarray(0,8)],[137,80,78,71,13,10,26,10]);
 const width=png.readUInt32BE(16),height=png.readUInt32BE(20);assert.equal(width,1248);assert.equal(height,422);
 const idatLength=png.readUInt32BE(33);assert.equal(png.toString('ascii',37,41),'IDAT');
 assert.equal(inflateSync(png.subarray(41,41+idatLength)).length,(width*3+1)*height);
 assert.ok(png.length<100000);
 const excerpt=parseWikiExcerpt({pageid:page.pageId,revid:page.revision,text:html},page);
 const s=new WikiSessions().create('owner',page.title,page,excerpt);
 const payload=renderWiki(s);assert.equal(payload.files.length,1);assert.deepEqual(payload.attachments,[]);
 const wire=JSON.stringify(payload.components.map(x=>x.toJSON()));
 assert.match(wire,/attachment:\/\/wiki-table.png/);assert.match(wire,/개발사/);assert.match(wire,/CC BY-SA 4.0/);
 s.excerpt=null;const clear=renderWiki(s);assert.equal(clear.files.length,0);assert.deepEqual(clear.attachments,[]);
 assert.equal(previewWikiTable('<!--<table><tr><td>A</td><td>hidden</td></tr><tr><td>B</td><td>hidden</td></tr></table>-->'),null);
 assert.equal(previewWikiTable('<script><table><tr><td>A</td><td>secret</td></tr><tr><td>B</td><td>secret</td></tr></table></script>'),null);
 assert.equal(previewWikiTable('<table><tbody hidden><tr><td>A</td><td>10</td></tr><tr><td>B</td><td>20</td></tr></tbody></table>'),null);
 assert.equal(previewWikiTable('<table><tr><td>A</td><td><del>10</del>20</td></tr><tr><td>B</td><td>m<sup>2</sup></td></tr><tr><td>C</td><td>1</td></tr></table>'),null);
 assert.equal(previewWikiTable('<table><tr><th>Header</th><th>Value</th></tr><tr><td>A</td><td>&lt;10</td></tr><tr><td>B</td><td>20</td></tr></table>'),null);
 assert.equal(previewWikiTable('<table><tr><td>A</td><td colspan="2">B</td></tr><tr><td>C</td><td>D</td></tr></table>'),null);
});
test('explicit internal link and back stay one private message; footnote moves to source revision',async()=>{
 const sessions=new WikiSessions();let current:any, edits=0, firstCalls=0, searchCalls=0,lastSection=-1;
 const p={...page,sections:[{index:'0',label:'문서 소개',anchor:''},{index:'1',label:'1 각주',anchor:'각주'}]};
 const target={...p,title:'초광속',pageId:77,revision:100};
 const ex={text:'초광속 설명…',links:[{title:'초광속',url:wikiUrl('초광속')}],table:false,available:true};
 const noLinks={text:'다른 공개 문서 내용…',links:[],table:false,available:true};
 const deps={sessions,first:async(title:string)=>{firstCalls++;return {page:title==='초광속'?target:p,excerpt:title==='초광속'?noLinks:ex};},search:async(query:string,offset:number)=>{searchCalls++;return {query,offset,total:1,nextOffset:null,results:[{pageId:p.pageId,title:p.title,snippet:'공개 발췌'}]};},byId:async(id:number)=>{assert.equal(id,p.pageId);return {page:p,excerpt:ex};},
 section:async(_page:typeof p,index:number)=>{lastSection=index;return noLinks;}};
 const edit=async(o:any)=>{assert.equal(o.flags,MessageFlags.IsComponentsV2);current=o;edits++;return{id:'msg'};};
 await handleWikiCommand({user:{id:'owner'},options:{getString:(n:string)=>n==='문서'?'스텔라리스':n==='출처'?'wikipedia':n==='동작'?'view':null},deferReply:async(o:any)=>assert.equal(o.flags,MessageFlags.Ephemeral),editReply:edit} as any,deps);
 const wire=()=>JSON.stringify(current.components.map((x:any)=>x.toJSON()));
 const act=async(action:string,value?:string)=>{const id=wire().match(new RegExp('wiki:v1:[a-f0-9-]+:[0-9]+:'+action))![0];
  await handleWikiControl({customId:id,user:{id:'owner'},message:{id:'msg',flags:{has:()=>true}},isButton:()=>value===undefined,isStringSelectMenu:()=>value!==undefined,values:value===undefined?[]:[value],deferUpdate:async()=>{},editReply:edit,followUp:async()=>assert.fail('unexpected followup')} as any,deps);};
 assert.equal(searchCalls,1);await act('searchselect','0');assert.equal(edits,2);
 await act('linka');assert.equal(edits,3);assert.match(wire(),/초광속/);assert.equal(firstCalls,1);
 await act('back');assert.equal(edits,4);assert.match(wire(),/스텔라리스/);assert.equal(firstCalls,1);
 await act('footnote');assert.equal(edits,5);assert.equal(lastSection,1);assert.match(wire(),/각주/);
});

test('default arbitrary query shows candidate previews first, paginates and opens only selected numeric ID',async()=>{
 const sessions=new WikiSessions();const requests:URL[]=[];
 const fetcher:typeof fetch=async(input)=>{
  const url=new URL(String(input));requests.push(url);
  assert.equal(url.origin,'https://ko.wikipedia.org');assert.equal(url.pathname,'/w/api.php');
  if(url.searchParams.get('action')==='query'){
    assert.equal(url.searchParams.get('srnamespace'),'0');assert.equal(url.searchParams.get('srlimit'),'5');
    const off=Number(url.searchParams.get('sroffset'));
    return jsonResponse({continue:off===0?{sroffset:5}:undefined,query:{searchinfo:{totalhits:6},search:[
      {ns:0,pageid:1403307,title:'스텔라리스',snippet:'<span class="searchmatch">스텔라리스</span> 게임 설명'},
      {ns:0,pageid:42,title:'C++ (게임)',snippet:'<script>bad</script>'},
      {ns:1,pageid:99,title:'잘못된 분류',snippet:'NO'},
    ]}});
  }
  if(url.searchParams.get('pageid')==='42')return jsonResponse({parse:{...pageFixture,title:'C++ (게임)',pageid:42}});
  return jsonResponse({parse:{pageid:42,revid:page.revision,text:'<p>공개 내용 여러 단어를 가진 충분한 문장이다.</p>'}});
 };
 const deps={sessions,first:async()=>{throw new Error('not called');},search:(q:string,o:number)=>searchWiki(q,o,fetcher),
  byId:async(id:number)=>{const p=await loadWikiById(id,fetcher);return {page:p,excerpt:await loadExcerpt(p,0,fetcher)};},section:(p:typeof page,i:number)=>loadExcerpt(p,i,fetcher)};
 let current:any,edits=0,refusals=0;
 const edit=async(o:any)=>{assert.equal(o.flags,MessageFlags.IsComponentsV2);current=o;edits++;return{id:'original'};};
 const query='스텔라리스 + 게임';
 await handleWikiCommand({user:{id:'owner'},options:{getString:(n:string)=>n==='문서'?query:null},deferReply:async(o:any)=>assert.equal(o.flags,MessageFlags.Ephemeral),editReply:edit} as any,deps);
 const wire=()=>JSON.stringify(current.components.map((x:any)=>x.toJSON()));
 const id=(action:string)=>wire().match(new RegExp('wiki:v1:[a-f0-9-]+:[0-9]+:'+action))![0];
 const act=async(customId:string,value?:string,owner='owner')=>handleWikiControl({customId,user:{id:owner},message:{id:'original',flags:{has:()=>true}},
 isButton:()=>value===undefined,isStringSelectMenu:()=>value!==undefined,values:value===undefined?[]:[value],deferUpdate:async()=>{},editReply:edit,
 reply:async(o:any)=>{assert.ok(o.flags.includes(MessageFlags.Ephemeral));refusals++;},followUp:async()=>assert.fail('unexpected followUp')} as any,deps);
 assert.equal(requests.length,0);assert.match(wire(),/기본 검색 출처/);
 await act(id('fallback'));assert.equal(requests.length,1);assert.equal(requests[0].searchParams.get('srsearch'),query);
 assert.match(wire(),/검색 결과/);assert.match(wire(),/C\+\+/);assert.doesNotMatch(wire(),/<script>|잘못된 분류/);
 const firstSelect=id('searchselect');await act(firstSelect,'1','attacker');assert.equal(refusals,1);assert.equal(requests.length,1);
 await act(firstSelect,'4');assert.equal(refusals,2);assert.equal(requests.length,1);
 await act(id('searchnext'));assert.equal(requests[1].searchParams.get('sroffset'),'5');
 await act(firstSelect,'1');assert.equal(refusals,3);assert.equal(requests.length,2);
 await act(id('searchselect'),'1');assert.equal(requests[2].searchParams.get('pageid'),'42');assert.equal(requests[3].searchParams.get('section'),'0');
 assert.match(wire(),/C\+\+/);assert.match(wire(),/리비전/);
 await act(id('searchback'));assert.equal(requests.length,4);assert.match(wire(),/검색 결과/);
 assert.equal(edits,5);assert.equal(normalizeWikiQuery('C++:'),'C++:');assert.equal(normalizeWikiQuery('https://bad.invalid'),null);
 assert.equal(new URL(namuSearchUrl('a & b')).searchParams.get('q'),'a & b');
});

test('obvious private identifiers never fetch, enter a source link, or appear in generic error',async()=>{
 const bad=['person@example.com','010-1234-5678','+82 10 1234 5678','123456789012345678','sk-proj-abcdefghijklmnopqrstuvwxyz1234567890','api key: ABCXYZsecret','Bearer abcdefghiJKL','ghp_abcdefghijklmnopqrstuvwxyz','비밀번호: example'];
 for(const query of bad){
  assert.equal(normalizeWikiQuery(query),null,query);
  let calls=0;await assert.rejects(searchWiki(query,0,async()=>{calls++;throw new Error('unexpected fetch');}));assert.equal(calls,0);
  let replied=false,deferred=0;
  await handleWikiCommand({user:{id:'owner'},options:{getString:(n:string)=>n==='문서'?query:n==='출처'?'wikipedia':null},reply:async(o:any)=>{
    assert.ok(o.flags.includes(MessageFlags.Ephemeral));const text=JSON.stringify(o.components.map((x:any)=>x.toJSON()));
    assert.ok(!text.includes(query));assert.ok(!text.includes('https://'));replied=true;
  },deferReply:async()=>{deferred++;throw new Error('invalid query must not defer');}} as any);
  assert.ok(replied);assert.equal(deferred,0);
 }
 for(const q of ['C++','2026년','Unity 6000.3.19f1','스텔라리스 2.5.1','김성범 교수'])assert.equal(normalizeWikiQuery(q),q);
});


// Home pilot: explicit valid exact scope; no IDs or search data in telemetry.
import { DiscordAPIError } from 'discord.js';
import { APPROVED_HOME_GUILD, APPROVED_HOME_CHANNEL } from '../../src/memberLeft.js';
import { deliverWikiLayout, homeLayoutMode, measureLayout } from '../../src/rendering/homeLayout.js';
test('Home pilot fails closed outside the exact scoped channel, and shadow stays fixed', async()=>{
  const guildId=APPROVED_HOME_GUILD,channelId=APPROVED_HOME_CHANNEL;
  const env={MUEL_MEMBER_LEFT_HOME_GUILD_ID:guildId,MUEL_MEMBER_LEFT_HOME_CHANNEL_ID:channelId,
    DISCORD_ADAPTIVE_HOME_ENABLED:'true',DISCORD_ADAPTIVE_LAYOUT:'shadow',DISCORD_COMPONENTS_V2:'cards'};
  assert.equal(homeLayoutMode({guildId,channelId},env),'on');
  assert.equal(homeLayoutMode({guildId,channelId:'333333333333333333'},env),'off');
  assert.equal(homeLayoutMode({guildId:null,channelId},env),'off');
  assert.equal(homeLayoutMode({guildId:'111111111111111111',channelId:'222222222222222222'},{...env,MUEL_MEMBER_LEFT_HOME_GUILD_ID:'111111111111111111',MUEL_MEMBER_LEFT_HOME_CHANNEL_ID:'222222222222222222'}),'off');
  assert.equal(homeLayoutMode({guildId,channelId},{...env,MUEL_MEMBER_LEFT_HOME_CHANNEL_ID:''}),'off');
  assert.equal(homeLayoutMode({guildId,channelId},{...env,DISCORD_ADAPTIVE_LAYOUT:'off'}),'off');
  assert.equal(homeLayoutMode({guildId,channelId},{...env,DISCORD_ADAPTIVE_LAYOUT:' OFF '}),'off');
  assert.equal(homeLayoutMode({guildId,channelId},{...env,DISCORD_COMPONENTS_V2:'off'}),'off');
  assert.equal(homeLayoutMode({guildId,channelId},{...env,DISCORD_ADAPTIVE_HOME_ENABLED:'false'}),'shadow');
  const s=new WikiSessions().create('owner',page.title,page,{text:'짧은 공개 발췌',links:[],table:false,available:true});
  const fixed=()=>renderWiki(s),candidate=()=>renderWiki(s,undefined,true);
  const normal=fixed(),collapsed=candidate();
  assert.ok(measureLayout(collapsed.components).components>measureLayout(normal.components).components);
  assert.match(JSON.stringify(collapsed.components.map(x=>x.toJSON())),/짧은 발췌 펼치기/);
  assert.match(JSON.stringify(collapsed.components.map(x=>x.toJSON())),/CC BY-SA 4.0/);
  assert.deepEqual(collapsed.allowedMentions,normal.allowedMentions);
  const seen:string[]=[],observations:unknown[]=[];
  const edit=async(payload:ReturnType<typeof renderWiki>)=>{seen.push(payload===normal?'normal':JSON.stringify(payload.components.map(x=>x.toJSON())).includes('짧은 발췌 펼치기')?'collapsed':'fixed');return 'ok';};
  await deliverWikiLayout({mode:'shadow',fixed,candidate,edit,observe:x=>observations.push(x)});
  assert.deepEqual(seen,['fixed']);assert.match(JSON.stringify(observations),/"actual":"fixed"/);
  seen.length=0;
  await deliverWikiLayout({mode:'on',fixed,candidate,edit,observe:x=>observations.push(x)});
  assert.deepEqual(seen,['collapsed']);
  for(const status of [400,403,429,500]){
    let calls=0;const error=new DiscordAPIError({code:50035,message:'Invalid form body'},50035,status,'PATCH','https://discord.test',{});
    const result=deliverWikiLayout({mode:'on',fixed,candidate,edit:async()=>{if(++calls===1)throw error;return 'ok';}});
    if(status===400){assert.equal(await result,'ok');assert.equal(calls,2);}
    else{await assert.rejects(result,error);assert.equal(calls,1);}
  }
});

test('Home command edits only its private original; uncertain new detail edit never replays old payload',async()=>{
  const names=['DISCORD_ADAPTIVE_HOME_ENABLED','MUEL_MEMBER_LEFT_HOME_GUILD_ID','MUEL_MEMBER_LEFT_HOME_CHANNEL_ID','DISCORD_ADAPTIVE_LAYOUT','DISCORD_COMPONENTS_V2'] as const;
  const prior=names.map(name=>process.env[name]);
  const guildId=APPROVED_HOME_GUILD,channelId=APPROVED_HOME_CHANNEL;
  Object.assign(process.env,{DISCORD_ADAPTIVE_HOME_ENABLED:'true',MUEL_MEMBER_LEFT_HOME_GUILD_ID:guildId,
    MUEL_MEMBER_LEFT_HOME_CHANNEL_ID:channelId,DISCORD_ADAPTIVE_LAYOUT:'shadow',DISCORD_COMPONENTS_V2:'cards'});
  try{
    const sessions=new WikiSessions();
    const excerpt={text:'검증용 공개 문단',available:true,table:false,links:[]};
    const deps={sessions,first:async()=>({page,excerpt}),byId:async()=>({page,excerpt}),
       section:async()=>excerpt,search:async()=>({query:'공개 주제',offset:0,total:1,nextOffset:null,
          results:[{pageId:page.pageId,title:page.title,snippet:'검증용 공개 내용'}]})};
    let current:any, edits=0, attempts=0, notifications=0;
    const wire=(o:any)=>JSON.stringify(o.components.map((x:any)=>x.toJSON()));
    const edit=async(o:any)=>{assert.equal(o.flags,MessageFlags.IsComponentsV2);current=o;edits++;return{id:'original'};};
    await handleWikiCommand({guildId,channelId,user:{id:'owner'},options:{getString:(n:string)=>n==='문서'?'공개 주제':n==='출처'?'wikipedia':null},
      deferReply:async(o:any)=>assert.equal(o.flags,MessageFlags.Ephemeral),editReply:edit} as any,deps);
    assert.equal(edits,1);
    const id=wire(current).match(/wiki:v1:[a-f0-9-]+:0:searchselect/)![0];
    const select={guildId,channelId,user:{id:'owner'},customId:id,message:{id:'original',flags:{has:(flag:number)=>flag===MessageFlags.Ephemeral}},
      isButton:()=>false,isStringSelectMenu:()=>true,values:['0'],deferUpdate:async()=>{},get deferred(){return true;},
      followUp:async(o:any)=>{assert.ok(o.flags.includes(MessageFlags.Ephemeral));notifications++;},
      reply:async()=>assert.fail('unexpected reply')};
    await handleWikiControl({...select,editReply:async(o:any)=>{attempts++;assert.match(wire(o),/짧은 발췌 펼치기/);throw new Error('ambiguous transport error');}} as any,deps);
    assert.equal(attempts,1);assert.equal(edits,1);assert.equal(notifications,1);
    // Original control remains valid; a fresh user selection may retry.
    await handleWikiControl({...select,editReply:async(o:any)=>{assert.match(wire(o),/짧은 발췌 펼치기/);return edit(o);}} as any,deps);
    assert.equal(edits,2);
  }finally{for(const [index,name] of names.entries()){const value=prior[index];if(value===undefined)delete process.env[name];else process.env[name]=value;}}
});

test('wiki explicit view needs a valid query; malformed action/source never fetches or creates a session', async()=>{
  for(const fields of [
    {'동작':'view'}, {'동작':'delete','문서':'스텔라리스','출처':'wikipedia'},
    {'출처':'wikipedia'}, {'동작':'view','문서':'스텔라리스','출처':'unknown'},
  ]){
    let replies=0;
    await handleWikiCommand({user:{id:'owner'},options:{getString:(name:string)=>(fields as Record<string,string>)[name]??null},
      reply:async(o:any)=>{replies++; assert.ok(o.flags.includes(MessageFlags.Ephemeral)); assert.ok(o.flags.includes(MessageFlags.IsComponentsV2));
        assert.doesNotMatch(JSON.stringify(o.components.map((c:any)=>c.toJSON())),/https:\/\/ko\.wikipedia\.org/);},
      deferReply:async()=>assert.fail('must not fetch or create session'),
    } as any);
    assert.equal(replies,1);
  }
});
