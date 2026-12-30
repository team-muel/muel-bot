import { isPrivateArchiveMessage } from '../../src/archivist/privacyIngress.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PermissionFlagsBits } from 'discord.js';
import { supportScope, supportScopeMatches,supportOperator,sealSupport,openSupport,supportActor,supportReceipt,supportFormKind,supportText,buildSupportCommand } from '../../src/supportInbox.js';
const guild='100000000000000001', role='100000000000000002', actor='100000000000000003';
const s={enabled:true,guild,role,key:'b'.repeat(64),owned:guild,http:false};
const scoped=supportScope(s)!;
test('default-off, wrong guild, everyone role, missing key, HTTP all fail closed',()=>{
  for(const override of [{enabled:false},{owned:'100000000000000009'},{role:guild},{key:''},{http:true}])
    assert.equal(supportScope({...s,...override}),null);
  assert.equal(supportScopeMatches(scoped,null,actor),false);
  assert.equal(supportScopeMatches(scoped,'100000000000000009',actor),false);
  assert.equal(supportScopeMatches(scoped,guild,actor),true);
});
test('operator requires explicit role AND current ManageGuild',()=>{
  const member=(hasRole:boolean,hasPermission:boolean)=>({roles:{cache:{has:(id:string)=>id===role&&hasRole}},permissions:{has:(id:bigint)=>id===PermissionFlagsBits.ManageGuild&&hasPermission}} as Parameters<typeof supportOperator>[0]);
  assert.equal(supportOperator(member(true,true),role),true);
  assert.equal(supportOperator(member(true,false),role),false);
  assert.equal(supportOperator(member(false,true),role),false);
});
test('encrypted body bound to guild and receipt, pseudonymous actor and deterministic dedupe',()=>{
  const ticket=supportReceipt(scoped,actor,'event1'), text='합성 신고 @everyone';
  const cipher=sealSupport(scoped,ticket,text);
  assert.notEqual(cipher,text);
  assert.notEqual(sealSupport(scoped,ticket,text),cipher);
  assert.equal(openSupport(scoped,ticket,cipher),text);
  assert.throws(()=>openSupport(scoped,'a'.repeat(32),cipher));
  const other=supportScope({...s,guild:'100000000000000009',owned:'100000000000000009'})!;
  assert.throws(()=>openSupport(other,ticket,cipher));
  assert.notEqual(supportActor(scoped,actor),actor);
  assert.notEqual(supportActor(scoped,actor),supportActor(other,actor));
  assert.equal(supportReceipt(scoped,actor,'event1'),ticket);
  assert.notEqual(supportReceipt(scoped,actor,'event2'),ticket);
});
test('modal actor and time bound, reporting data cannot ping and manifests have no body options',()=>{
  assert.equal(supportFormKind('muel-support:report:'+actor+':'+role+':1000',actor,role,2000),'report');
  assert.equal(supportFormKind('muel-support:report:'+actor+':'+role+':1000','100000000000000005',role,2000),null);
  assert.equal(supportFormKind('muel-support:report:'+actor+':'+role+':1000',actor,role,1000000),null);
  assert.equal(supportFormKind('muel-support:report:'+actor+':'+role+':1000',actor,guild,2000),null);
  assert(!supportText('<@123> @everyone').includes('@everyone'));
  const manifest=buildSupportCommand();
  assert.equal(manifest.name,'지원');
  assert.deepEqual(manifest.options?.map(o=>o.name),['신고','문의','상태','철회','목록','열기','종료']);
});

test('ephemeral response is explicitly excluded from archive ingress',()=>{
  assert.equal(isPrivateArchiveMessage({flags:{bitfield:64}}),true);
  assert.equal(isPrivateArchiveMessage({flags:{bitfield:32832n}}),true);
  assert.equal(isPrivateArchiveMessage({flags:{bitfield:32768}}),false);
  assert.equal(isPrivateArchiveMessage({flags:undefined}),false);
});

test('support remains a separate owned-guild command, with standard semantics in its descriptions and conditional help', async()=>{
  const { commandHelp } = await import('../../src/commandHelp.js');
  const options=buildSupportCommand().options!;
  assert.deepEqual(options.map(o=>o.description.split(' ')[0]),['추가:','추가:','보기:','삭제:','보기(운영자):','보기(운영자):','종료(운영자):']);
  assert.match(options[6].description,/처리 완료 및 본문 삭제/);
  assert.doesNotMatch(commandHelp('https://example.invalid'),/\/지원/);
  assert.doesNotMatch(commandHelp('https://example.invalid',true,true),/\/지원/);
  assert.match(commandHelp('https://example.invalid',false,true),/\/지원 신고/);
  assert.doesNotMatch(commandHelp('https://example.invalid',false,true),/\/지원 도움말/);
});

test('scoped support registration verifies all seven actions and nested receipt options', async t=>{
  const {config}=await import('../../src/config.js');
  const {registerMuelSupportCommand}=await import('../../src/discordCommandRegistry.js');
  const prior={supportEnabled:config.supportEnabled,supportGuildId:config.supportGuildId,supportOperatorRoleId:config.supportOperatorRoleId,
    supportKey:config.supportKey,ownedGuildId:config.ownedGuildId,enableHttpInteractions:config.enableHttpInteractions};
  t.after(()=>Object.assign(config,prior));
  Object.assign(config,{supportEnabled:true,supportGuildId:guild,supportOperatorRoleId:role,supportKey:'b'.repeat(64),ownedGuildId:guild,enableHttpInteractions:false});
  const manifest=buildSupportCommand(), app='100000000000000008';
  let posts=0;
  await registerMuelSupportCommand(app,{post:async(route:string,params:any)=>{posts++;assert.equal(route,'/applications/'+app+'/guilds/'+guild+'/commands');assert.deepEqual(params.body,manifest);return {...manifest,type:1};}} as any);
  assert.equal(posts,1);
  const changed=structuredClone(manifest) as any;
  changed.options.find((o:any)=>o.name==='종료').options[0].required=false;
  await assert.rejects(registerMuelSupportCommand(app,{post:async()=>({...changed,type:1})} as any),/failed or unverified/);
  config.enableHttpInteractions=true;
  await assert.rejects(registerMuelSupportCommand(app,{post:async()=>assert.fail('must not register HTTP support')} as any),/scope unavailable/);
});
