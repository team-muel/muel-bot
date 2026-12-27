import { createHmac } from 'node:crypto';
import { PermissionFlagsBits, type Client, type MessageCreateOptions } from 'discord.js';
import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import { config } from './config.js';
import { isSupabaseDataApiRestricted } from './serviceRestriction.js';
import {
  allowedSettings, defaultMemberLeftSettings, memberLeftReadSchema, memberLeftSaveSchema,
  memberLeftTestSchema, renderMemberLeft, snowflake, type MemberLeftConfig,
  type MemberLeftScope, type MemberLeftSettings,
} from './memberLeft.js';
import {
  configuredMemberLeftScope, loadMemberLeftConfig, memberLeftSecret, resolveMemberLeftChannel,
  settleMemberLeftDelivery, type DeliveryStatus,
} from './memberLeftRuntime.js';

const requestSchema=z.object({
  id:z.uuid(), guild_id:snowflake, actor_id:snowflake, operation:z.enum(['read','save','test']),
  payload:z.unknown(), state:z.literal('claimed'), created_at:z.string(), expires_at:z.string(),
  result:z.null(),completed_at:z.null(),
}).strict();
type RequestRow=z.infer<typeof requestSchema>;
type Recent={kind:'departure'|'test';status:'claimed'|'sent'|'failed'|'uncertain';created_at:string;sent_at:string|null};
type AllowedChannel={id:string;name:string;send(payload:MessageCreateOptions):Promise<{id:string}>};
type AdminDeps={
  scope(guildId:string):MemberLeftScope|null;
  authorize(scope:MemberLeftScope,actorId:string):Promise<AllowedChannel|null>;
  load(guildId:string):Promise<MemberLeftConfig|null>;
  recent(guildId:string):Promise<Recent[]>;
  save(guildId:string,settings:MemberLeftSettings,expected:string|null,requestId:string,actorId:string):Promise<boolean>;
  claimTest(guildId:string,requestId:string,actorId:string,channelId:string):Promise<string|null>;
  settle(guildId:string,claimId:string,state:DeliveryStatus,messageId?:string):Promise<boolean>;
  runtimeEnabled:boolean;
  now():number;
};
type AdminResult={state:'done';result:Record<string,unknown>}|{state:'denied'|'failed';result:null};
const denied=():AdminResult=>({state:'denied',result:null});
const failed=():AdminResult=>({state:'failed',result:null});
const done=(result:Record<string,unknown>):AdminResult=>({state:'done',result});
const liveRequest=(r:RequestRow,now:number):boolean=>{
  const created=Date.parse(r.created_at),expiry=Date.parse(r.expires_at);
  return Number.isFinite(created)&&Number.isFinite(expiry)&&created<=now&&expiry>now&&expiry-created<=60_000;
};
const recentSchema=z.array(z.object({kind:z.enum(['departure','test']),status:z.enum(['claimed','sent','failed','uncertain']),created_at:z.string(),sent_at:z.string().nullable()}).strict()).max(20);

/** Called only after the durable atomic claim; Tree never calls Discord directly.
 * The Tree must get actor identity from its server-validated Discord session.
 * Treat stored request fields as proposals and independently authorize at use.
 */
export const processMemberLeftAdminRequest=async(raw:unknown,deps:AdminDeps):Promise<AdminResult>=>{
  const parsed=requestSchema.safeParse(raw);
  if(!parsed.success)return denied();
  const r=parsed.data;
  const scope=deps.scope(r.guild_id);
  if(!scope || !liveRequest(r,deps.now()))return denied();
  // We never disclose channel names or configuration until an authorized,
  // freshly verified user can also view the specific destination.
  const authorize=async()=>{
    if(!liveRequest(r,deps.now()))return null;
    const channel=await deps.authorize(scope,r.actor_id);
    return liveRequest(r,deps.now())&&channel?.id===scope.channelId?channel:null;
  };
  try {
    const channel=await authorize();
    if(!channel)return denied();
    if(r.operation==='read') {
      if(!memberLeftReadSchema.safeParse(r.payload).success)return denied();
      const stored=await deps.load(scope.guildId);
      // Never return malformed/cross-channel legacy rows; fail closed.
      if(stored && (stored.guild_id!==scope.guildId || stored.channel_id!==scope.channelId))return failed();
      const recent=recentSchema.parse(await deps.recent(scope.guildId));
      const fresh=await authorize();
      if(!fresh)return denied();
      return done({guild_id:scope.guildId,scope:scope.name,config:stored,
        channels:[{id:fresh.id,name:fresh.name}],recent,runtime_enabled:deps.runtimeEnabled,
        test_allowed:scope.name==='home'});
    }
    if(r.operation==='save') {
      const save=memberLeftSaveSchema.safeParse(r.payload);
      if(!save.success)return denied();
      const {expected_updated_at,...settings}=save.data;
      if(!allowedSettings(scope,settings)||settings.enabled&&!deps.runtimeEnabled)return denied();
      if(!await authorize())return denied();
      return await deps.save(scope.guildId,settings,expected_updated_at,r.id,r.actor_id)?done({ok:true}):failed();
    }
    const test=memberLeftTestSchema.safeParse(r.payload);
    if(!test.success || scope.name!=='home' || test.data.channel_id!==scope.channelId)return denied();
    const stored=await deps.load(scope.guildId);
    if(stored && (stored.guild_id!==scope.guildId || stored.channel_id!==scope.channelId))return denied();
    const settings=stored??defaultMemberLeftSettings(scope.channelId);
    const payload=renderMemberLeft({
      id:null,username:'Muel Test',discriminator:'0000',bot:false,nickname:'가상 멤버',
      joinedAt:Date.UTC(2025,1,1),createdAt:Date.UTC(2024,1,1),
      avatar:'https://cdn.discordapp.com/embed/avatars/0.png',banner:null,guildName:'가상 서버',
      memberCount:42,departedAt:deps.now(),test:true,
    },settings);
    const fresh=await authorize();
    if(!fresh)return denied();
    const claim=await deps.claimTest(scope.guildId,r.id,r.actor_id,scope.channelId);
    if(!claim)return failed();
    try {
      const rechecked=await authorize();
      if(!rechecked) {
        await deps.settle(scope.guildId,claim,'failed');
        return denied();
      }
      // At most one send. A lost response is not evidence that it didn't send.
      const sent=await rechecked.send(payload);
      return await deps.settle(scope.guildId,claim,'sent',sent.id)?done({ok:true}):failed();
    }catch {
      await deps.settle(scope.guildId,claim,'uncertain').catch(()=>false);
      return failed();
    }
  }catch{return failed();}
};

const authorize=async(client:Client<true>,scope:MemberLeftScope,actorId:string):Promise<AllowedChannel|null>=>{
  if(!client.isReady() || !client.guilds.cache.has(scope.guildId))return null;
  try {
    // Refresh guild metadata and role permissions; fresh member lookup must
    // succeed even if an identify-only Tree session has an old cached guild ID.
    const guild=await client.guilds.fetch({guild:scope.guildId,force:true});
    if(!guild.available || guild.id!==scope.guildId)return null;
    await guild.roles.fetch();
    const member=await guild.members.fetch({user:actorId,force:true,cache:false});
    if(member.id!==actorId || member.guild.id!==scope.guildId || !member.permissions.has(PermissionFlagsBits.ManageGuild))return null;
    const channel=await resolveMemberLeftChannel(guild,scope.channelId);
    if(!channel || !channel.permissionsFor(member)?.has([PermissionFlagsBits.ViewChannel,PermissionFlagsBits.ReadMessageHistory]))return null;
    return {id:channel.id,name:channel.name,send:(payload)=>channel.send(payload)};
  }catch{return null;}
};

const dependencies=(client:Client<true>,db:SupabaseClient):AdminDeps=>({
  scope:configuredMemberLeftScope,
  authorize:(scope,actorId)=>authorize(client,scope,actorId),
  load:(guildId)=>loadMemberLeftConfig(db,guildId),
  recent:async guildId=>{
    const {data,error}=await db.from('muel_member_left_deliveries')
      .select('kind,status,created_at,sent_at').eq('guild_id',guildId)
      .gte('created_at',new Date(Date.now()-7*86400_000).toISOString()).order('created_at',{ascending:false}).limit(20);
    if(error)throw new Error('recent unavailable');
    return recentSchema.parse(data);
  },
  save:async(guildId,settings,expected,requestId,actorId)=>{
    // The exact unexpired claimed request is checked inside the DB transaction,
    // in addition to Node's fresh authorization and CAS revision.
    const {data,error}=await db.rpc('muel_member_left_save_config',{
      p_request_id:requestId,p_guild_id:guildId,p_actor_id:actorId,p_settings:settings,p_expected_updated_at:expected,
    });
    return !error&&data===true;
  },
  claimTest:async(guildId,requestId,actorId,channelId)=>{
    const secret=memberLeftSecret();
    if(!secret)return null;
    const key=createHmac('sha256',secret).update('muel-member-left-test-v1\0'+guildId+'\0'+requestId).digest('hex');
    const {data,error}=await db.rpc('muel_member_left_claim_test',{
      p_request_id:requestId,p_guild_id:guildId,p_actor_id:actorId,p_channel_id:channelId,p_key:key,
    });
    return !error&&typeof data==='string'&&/^\d+$/.test(data)?data:null;
  },
  settle:(guildId,id,state,messageId)=>settleMemberLeftDelivery(db,guildId,id,state,messageId),
  runtimeEnabled:config.memberLeftEnabled,
  now:Date.now,
});

/** No new public HTTP endpoint, no new Discord scope, no raw actor/card logs.
 * Default off. At most one request in flight; no recovery/replay on restart.
 */
export const startMemberLeftAdminBridge=(client:Client<true>,db:SupabaseClient):void=>{
  if(!config.memberLeftAdminBridgeEnabled)return;
  const deps=dependencies(client,db);
  let delay=2_000;
  const tick=async()=>{
    try {
      if(!client.isReady()||isSupabaseDataApiRestricted())return;
      const {data,error}=await db.rpc('muel_member_left_claim_request');
      if(error) {delay=10_000;console.warn('[member-left-admin] claim unavailable');return;}
      const raw=Array.isArray(data)?data[0]:null;
      if(!raw){delay=Math.min(10_000,delay*2);return;}
      delay=2_000;
      const parsed=requestSchema.safeParse(raw);
      if(!parsed.success)return;
      const result=await processMemberLeftAdminRequest(raw,deps);
      const {error:finishError}=await db.from('muel_member_left_admin_requests')
        .update({...result,completed_at:new Date().toISOString()})
        .eq('id',parsed.data.id).eq('guild_id',parsed.data.guild_id).eq('actor_id',parsed.data.actor_id)
        .eq('state','claimed').gt('expires_at',new Date().toISOString());
      if(finishError)console.warn('[member-left-admin] result commit unavailable');
    }catch{console.warn('[member-left-admin] tick unavailable');}
    finally{setTimeout(()=>void tick(),delay).unref();}
  };
  void tick();
};
