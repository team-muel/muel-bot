import {
  ChannelType, PermissionFlagsBits, type Client, type Guild, type GuildMember,
  type PartialGuildMember, type TextChannel, type NewsChannel, type MessageCreateOptions,
} from 'discord.js';
import type { SupabaseClient } from '@supabase/supabase-js';
import { config } from './config.js';
import { getSupabaseClient } from './supabase.js';
import { isSupabaseDataApiRestricted } from './serviceRestriction.js';
import {
  APPROVED_HOME_GUILD, APPROVED_HOME_CHANNEL, departureDedupeKey, departureMembershipKey, memberLeftConfigSchema, memberLeftScope, mayPostDeparture,
  renderMemberLeft, snowflake, type MemberLeftConfig, type MemberLeftScope, type MemberLeftSnapshot,
} from './memberLeft.js';

export const MEMBER_LEFT_CONFIG_COLUMNS = 'guild_id,channel_id,enabled,message_template,show_nickname,show_joined_at,show_created_at,show_banner,dyno_disabled_confirmed,alrohang_disabled_confirmed,updated_at';
export const configuredMemberLeftScope = (id:string) => memberLeftScope(id, config.ownedGuildId,
  config.memberLeftHomeGuildId===APPROVED_HOME_GUILD ? config.memberLeftHomeGuildId : null,
  config.memberLeftHomeChannelId===APPROVED_HOME_CHANNEL ? config.memberLeftHomeChannelId : null,
  config.memberLeftGodakGuildId);
export const memberLeftSecret = () => config.supabaseServiceRoleKey; // HMAC key kept server-side; rotation may end the dedupe window.
export const loadMemberLeftConfig = async(db:SupabaseClient,guildId:string):Promise<MemberLeftConfig|null> => {
  const {data,error}=await db.from('muel_member_left_configs').select(MEMBER_LEFT_CONFIG_COLUMNS).eq('guild_id',guildId).maybeSingle();
  if(error) throw new Error('member-left config unavailable');
  return data === null ? null : memberLeftConfigSchema.parse(data);
};

export const resolveMemberLeftChannel = async(guild:Guild,channelId:string):Promise<TextChannel|NewsChannel|null> => {
  try {
    const channel=await guild.channels.fetch(channelId,{force:true});
    if(!channel || channel.guildId!==guild.id || (channel.type!==ChannelType.GuildText && channel.type!==ChannelType.GuildAnnouncement))return null;
    const me=await guild.members.fetchMe({force:true});
    const p=channel.permissionsFor(me);
    return p?.has([PermissionFlagsBits.ViewChannel,PermissionFlagsBits.SendMessages,PermissionFlagsBits.EmbedLinks]) ? channel : null;
  } catch {return null;}
};

export type DeliveryStatus = 'sent'|'failed'|'uncertain';
export const settleMemberLeftDelivery = async(db:SupabaseClient,guildId:string,id:string,status:DeliveryStatus,messageId?:string):Promise<boolean> => {
  if(status==='sent' && !snowflake.safeParse(messageId).success) return false;
  const patch=status==='sent'? {status,message_id:messageId,sent_at:new Date().toISOString()}:{status};
  const {data,error}=await db.from('muel_member_left_deliveries').update(patch)
    .eq('guild_id',guildId).eq('id',id).eq('status','claimed').select('id').maybeSingle();
  return !error && Boolean(data);
};

type DepartureDeps = {
  load():Promise<MemberLeftConfig|null>;
  channel():Promise<{send(payload:MessageCreateOptions):Promise<{id:string}>}|null>;
  claim(revision:string):Promise<string|null>;
  settle(id:string,state:DeliveryStatus,messageId?:string):Promise<boolean>;
};
export type DepartureOutcome='disabled'|'unavailable'|'duplicate'|'sent'|'uncertain'|'failed';
/** Atomic durable admission before any network send. Never retries uncertain sends. */
export const processMemberDeparture = async(scope:MemberLeftScope,snapshot:MemberLeftSnapshot,deps:DepartureDeps):Promise<DepartureOutcome> => {
  if(scope.name!=='godak' || snapshot.test || !snowflake.safeParse(snapshot.id).success)return 'disabled';
  let row:MemberLeftConfig|null;
  let channel:Awaited<ReturnType<DepartureDeps['channel']>>;
  let id:string|null;
  let payload:MessageCreateOptions;
  try {
    row=await deps.load();
    if(!row || !mayPostDeparture(scope,row))return 'disabled';
    channel=await deps.channel();
    if(!channel)return 'unavailable';
    payload=renderMemberLeft(snapshot,row);
    id=await deps.claim(row.updated_at);
    if(!id)return 'duplicate';
  } catch {return 'unavailable';}

  try {
    // Configuration may have been disabled while we waited on the DB or
    // channel lookup. Refuse to send a previous revision after revalidation.
    const fresh=await deps.load();
    if(!fresh || !row || fresh.updated_at!==row.updated_at || !mayPostDeparture(scope,fresh)) {
      await deps.settle(id,'failed');
      return 'failed';
    }
  } catch {
    await deps.settle(id,'failed').catch(()=>false);
    return 'failed';
  }
  try {
    const message=await channel.send(payload);
    return await deps.settle(id,'sent',message.id) ? 'sent' : 'uncertain';
  } catch {
    await deps.settle(id,'uncertain').catch(()=>false);
    return 'uncertain';
  }
};

const optionalImage=(read:()=>string|null|undefined):string|null=>{try{return read()??null;}catch{return null;}};
export const snapshotDepartingMember=(member:GuildMember|PartialGuildMember,now=Date.now()):MemberLeftSnapshot=>{
  const user=member.user;
  // A partial user can leave before it was cached. No network lookup of the
  // departed user, no fabricated nickname/join date, and no AI enrichment.
  return {
    id:member.id,username:user?.username??null,discriminator:user?.discriminator??null,
    bot:user && !user.partial && typeof user.bot==='boolean'?user.bot:null,
    nickname:member.nickname??null,joinedAt:member.joinedTimestamp??null,
    createdAt:user?.createdTimestamp??null,avatar:optionalImage(()=>member.displayAvatarURL({size:128})),
    banner:optionalImage(()=>user?.bannerURL({size:512})),
    guildName:member.guild.name,memberCount:member.guild.memberCount??null,departedAt:now,
  };
};

export const postMemberLeftIfConfigured=async(member:GuildMember|PartialGuildMember,client:Client):Promise<void>=>{
  if(!config.memberLeftEnabled || !client.isReady() || isSupabaseDataApiRestricted())return;
  const scope=configuredMemberLeftScope(member.guild.id);
  const secret=memberLeftSecret();
  if(!scope || scope.name!=='godak' || !secret || !snowflake.safeParse(member.id).success)return;
  // Capture before awaits; no long-lived raw member snapshot is stored.
  const snapshot=snapshotDepartingMember(member);
  try {
    const db=getSupabaseClient();
    const result=await processMemberDeparture(scope,snapshot,{
      load:()=>loadMemberLeftConfig(db,scope.guildId),
      channel:()=>resolveMemberLeftChannel(member.guild,scope.channelId),
      claim:async revision=>{
        const {data,error}=await db.rpc('muel_member_left_claim_departure',{
          p_guild_id:scope.guildId,p_key:departureDedupeKey(secret,scope.guildId,member.id),
          p_membership_key:departureMembershipKey(secret,scope.guildId,member.id,snapshot.joinedAt),p_revision:revision,
        });
        if(error)throw new Error('member-left admission unavailable');
        return typeof data==='string' && /^\d+$/.test(data)?data:null;
      },
      settle:(id,status,messageId)=>settleMemberLeftDelivery(db,scope.guildId,id,status,messageId),
    });
    // No identifiers, exception payload, card content or raw names in logs.
    if(result==='unavailable'||result==='uncertain'||result==='failed')console.warn('[member-left] result:',result);
  } catch {console.warn('[member-left] processing unavailable');}
};
