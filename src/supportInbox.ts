import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import {
  ActionRowBuilder, ModalBuilder, TextInputBuilder, TextInputStyle, MessageFlags,
  SlashCommandBuilder, PermissionFlagsBits, escapeMarkdown,
  type ChatInputCommandInteraction, type ModalSubmitInteraction, type GuildMember,
} from 'discord.js';
import { config } from './config.js';
import { getSupabaseClient } from './supabase.js';
import { commandCard, respondCard } from './commandReply.js';

export const SUPPORT_COMMAND = '지원';
const MODAL_PREFIX = 'muel-support:';
const SNOWFLAKE = /^[1-9][0-9]{16,19}$/;
const RECEIPT = /^[a-f0-9]{32}$/;
type Kind = 'report' | 'support';
type Action = 'submit' | 'status' | 'withdraw' | 'read' | 'close';
type Settings = { enabled: boolean; guild?: string | null; role?: string | null; key?: string | null; owned?: string | null; http: boolean };
export type SupportScope = { guild: string; role: string; key: Buffer };
export const supportScope = (s: Settings): SupportScope | null => {
  if (!s.enabled || s.http || !s.guild || s.guild !== s.owned || !SNOWFLAKE.test(s.guild)
    || !s.role || !SNOWFLAKE.test(s.role) || s.role === s.guild || !s.key || !/^[a-fA-F0-9]{64}$/.test(s.key)) return null;
  return { guild: s.guild, role: s.role, key: Buffer.from(s.key, 'hex') };
};
export const configuredSupportScope = () => supportScope({
  enabled: config.supportEnabled, guild: config.supportGuildId, role: config.supportOperatorRoleId,
  key: config.supportKey, owned: config.ownedGuildId, http: config.enableHttpInteractions,
});
export const supportScopeMatches = (s:SupportScope|null,guild:string|null,actor:string) =>
  s !== null && s.guild === guild && SNOWFLAKE.test(actor);
export const supportOperator = (member: Pick<GuildMember,'roles'|'permissions'>, role:string) =>
  member.roles.cache.has(role) && member.permissions.has(PermissionFlagsBits.ManageGuild);

export const buildSupportCommand = () => new SlashCommandBuilder()
  .setName(SUPPORT_COMMAND).setDescription('운영자 비공개 신고·지원 접수 및 상태 확인')
  .addSubcommand(c=>c.setName('신고').setDescription('추가: 운영팀에 신고 접수'))
  .addSubcommand(c=>c.setName('문의').setDescription('추가: 운영팀에 지원 요청'))
  .addSubcommand(c=>c.setName('상태').setDescription('보기: 내 접수 상태 확인')
    .addStringOption(o=>o.setName('번호').setDescription('32자리 접수 번호').setRequired(true).setMinLength(32).setMaxLength(32)))
  .addSubcommand(c=>c.setName('철회').setDescription('삭제: 내 접수 철회 및 본문 삭제')
    .addStringOption(o=>o.setName('번호').setDescription('32자리 접수 번호').setRequired(true).setMinLength(32).setMaxLength(32)))
  .addSubcommand(c=>c.setName('목록').setDescription('보기(운영자): 최근 미처리 접수 번호'))
  .addSubcommand(c=>c.setName('열기').setDescription('보기(운영자): 접수 본문 열기')
    .addStringOption(o=>o.setName('번호').setDescription('32자리 접수 번호').setRequired(true).setMinLength(32).setMaxLength(32)))
  .addSubcommand(c=>c.setName('종료').setDescription('종료(운영자): 처리 완료 및 본문 삭제')
    .addStringOption(o=>o.setName('번호').setDescription('32자리 접수 번호').setRequired(true).setMinLength(32).setMaxLength(32)))
  .toJSON();

const derivedKey=(s:SupportScope,purpose:string)=>createHmac('sha256',s.key).update('muel-support-v1:'+purpose).digest();
const hmac=(s:SupportScope,domain:string,value:string)=>createHmac('sha256',derivedKey(s,'identity')).update(domain+'\0'+s.guild+'\0'+value).digest('hex');
export const supportActor=(s:SupportScope, actor:string)=>hmac(s,'actor',actor);
export const supportRecipient=(s:SupportScope)=>hmac(s,'recipient',s.role);
export const supportReceipt=(s:SupportScope, actor:string, event:string)=>hmac(s,'receipt',actor+'\0'+event).slice(0,32);
export const sealSupport=(s:SupportScope, receipt:string, body:string)=>{
  const nonce=randomBytes(12);
  const c=createCipheriv('aes-256-gcm',derivedKey(s,'cipher'),nonce);
  c.setAAD(Buffer.from('muel-support-v1\0'+s.guild+'\0'+receipt));
  const ciphertext=Buffer.concat([c.update(body,'utf8'),c.final()]);
  return Buffer.concat([nonce,c.getAuthTag(),ciphertext]).toString('base64');
};
export const openSupport=(s:SupportScope,receipt:string,encoded:string)=>{
  if(encoded.length>8192)throw new Error('invalid ciphertext');
  const b=Buffer.from(encoded,'base64');
  if(b.length<28)throw new Error('invalid ciphertext');
  const d=createDecipheriv('aes-256-gcm',derivedKey(s,'cipher'),b.subarray(0,12));
  d.setAAD(Buffer.from('muel-support-v1\0'+s.guild+'\0'+receipt));
  d.setAuthTag(b.subarray(12,28));
  return Buffer.concat([d.update(b.subarray(28)),d.final()]).toString('utf8');
};
export const supportText=(v:string)=>escapeMarkdown(v).replace(/@/g,'@\u200b').replace(/</g,'‹').replace(/>/g,'›').replace(/:/g,':\u200b');
export const isSupportForm=(id:string)=>id.startsWith(MODAL_PREFIX);
export const supportFormKind=(id:string,actor:string,recipient:string,now:number):Kind|null=>{
  const [prefix,kind,owner,role,at,extra]=id.split(':');
  const t=Number(at);
  return prefix==='muel-support' && extra===undefined && (kind==='report'||kind==='support') && owner===actor && role===recipient
    && Number.isSafeInteger(t) && t<=now && now-t<=15*60_000 ? kind : null;
};
const messages:Record<string,string> = {
  open:'미처리',closed:'처리 종료 (본문 삭제)',withdrawn:'철회됨 (본문 삭제)',
  rate_limited:'접수 제한에 도달했어. 잠시 후 다시 시도해 줘.',unavailable:'접수 번호를 확인할 수 없어.',
};
const callSupport=async(s:SupportScope,actor:string,action:Action,receipt:string,kind:Kind|null=null,cipher:string|null=null)=>{
  const {data,error}=await getSupabaseClient().rpc('muel_support_action',{
    p_guild:s.guild,p_actor:supportActor(s,actor),p_recipient:supportRecipient(s),p_action:action,p_receipt:receipt,p_kind:kind,p_cipher:cipher,
  });
  if(error||!data||typeof data.code!=='string')throw new Error('support storage unavailable');
  return data as {code:string;kind?:Kind;cipher?:string};
};
const scopeMember=async(i:ChatInputCommandInteraction|ModalSubmitInteraction,s:SupportScope):Promise<GuildMember|null>=>{
  if (!i.guild || i.guild.id!==s.guild || i.user.bot) return null;
  try { return await i.guild.members.fetch({user:i.user.id,force:true}); } catch {return null;}
};
const title='Muel · 신고 및 지원';
const form=(kind:Kind,actor:string,roleName:string,roleId:string)=>new ModalBuilder()
  .setCustomId(MODAL_PREFIX+kind+':'+actor+':'+roleId+':'+Date.now())
  .setTitle('비공개 접수 · 운영역할만 열람')
  .addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(new TextInputBuilder()
    .setCustomId('body').setLabel('민감정보 제외 · 7일 열람 후 정리')
    .setStyle(TextInputStyle.Paragraph).setRequired(true).setMinLength(10).setMaxLength(700)
    .setPlaceholder(('열람: '+roleName.slice(0,28)+' + 서버 관리 권한. 외부 AI·공개 전송 없음. 7일 만료(시간별 정리), 철회 가능.').slice(0,100))));
const sameScope=(s:SupportScope)=>{ const fresh=configuredSupportScope();return fresh?.guild===s.guild && fresh.role===s.role && fresh.key.equals(s.key); };

export const handleSupportInteraction=async(i:ChatInputCommandInteraction|ModalSubmitInteraction):Promise<void>=>{
  const reply=(text:string)=>respondCard(i,commandCard(title,text));
  try{
    const s=configuredSupportScope();
    if(!s||!supportScopeMatches(s,i.guildId,i.user.id)){await reply('이 서버에서 지원 모듈이 활성화되지 않았어.');return;}
    if(i.isChatInputCommand()){
      const sub=i.options.getSubcommand();
      if(sub==='신고'||sub==='문의'){
        // Modal itself discloses storage, operator role and no AI before final submit.
        if(!await scopeMember(i,s)||!sameScope(s)){await reply('현재 서버에서 접수할 수 없어.');return;}
        const role=await i.guild?.roles.fetch(s.role,{force:true});
        if(!role||!sameScope(s)){await reply('운영 역할을 확인할 수 없어.');return;}
        await i.showModal(form(sub==='신고'?'report':'support',i.user.id,role.name,s.role));return;
      }
      await i.deferReply({flags:MessageFlags.Ephemeral});
      const member=await scopeMember(i,s);
      const operator=['목록','열기','종료'].includes(sub);
      if(!member||!sameScope(s)||(operator&&!supportOperator(member,s.role))){await reply('현재 접수에 접근할 수 없어.');return;}
      if(sub==='목록'){
        const {data,error}=await getSupabaseClient().from('muel_support_tickets').select('receipt,kind')
          .eq('guild_id',s.guild).eq('recipient_digest',supportRecipient(s)).eq('state','open').gt('created_at',new Date(Date.now()-7*86400_000).toISOString())
          .order('created_at',{ascending:true}).limit(15);
        if(error)throw new Error('support storage unavailable');
        const fresh=await scopeMember(i,s);
        if(!fresh||!sameScope(s)||!supportOperator(fresh,s.role)){await reply('현재 접수에 접근할 수 없어.');return;}
        await reply(data.length?data.map(r=>r.receipt+' · '+(r.kind==='report'?'신고':'문의')).join('\n'):'미처리 접수가 없어.');
        return;
      }
      const action:Action|undefined=({상태:'status',철회:'withdraw',열기:'read',종료:'close'} as Record<string,Action>)[sub];
      const receipt=i.options.getString('번호',true).trim();
      if(!action||!RECEIPT.test(receipt)){await reply('접수 번호를 확인해 줘.');return;}
      const result=await callSupport(s,i.user.id,action,receipt);
      if(action==='read'&&result.code==='open'&&result.cipher){
        const fresh=await scopeMember(i,s);
        if(!fresh||!sameScope(s)||!supportOperator(fresh,s.role)){await reply('현재 접수에 접근할 수 없어.');return;}
        await reply('접수 '+receipt+' · '+(result.kind==='report'?'신고':'문의')+'\n\n'+supportText(openSupport(s,receipt,result.cipher)));
      } else await reply(messages[result.code]??'요청을 처리하지 못했어.');
      return;
    }
    await i.deferReply({flags:MessageFlags.Ephemeral});
    const kind=supportFormKind(i.customId,i.user.id,s.role,Date.now());
    const member=kind?await scopeMember(i,s):null;
    if(!kind||!member||!sameScope(s)){await reply('만료되었거나 접수할 수 없는 양식이야.');return;}
    const body=i.fields.getTextInputValue('body').trim();
    if(body.length<10||body.length>700||!SNOWFLAKE.test(i.id)){await reply('내용은 10~700자로 작성해 줘.');return;}
    const ready=await getSupabaseClient().rpc('muel_support_retention_ready');
    if(ready.error||ready.data!==true||!sameScope(s)){await reply('개인정보 정리 작업 확인 전에는 접수할 수 없어.');return;}
    const role=await i.guild?.roles.fetch(s.role,{force:true});
    if(!role||!sameScope(s)){await reply('운영 역할을 확인할 수 없어.');return;}
    const receipt=supportReceipt(s,i.user.id,i.id);
    const outcome=await callSupport(s,i.user.id,'submit',receipt,kind,sealSupport(s,receipt,body));
    await reply(outcome.code==='submitted'||outcome.code==='duplicate'
      ? '비공개 접수 번호: '+receipt+'\n/지원 상태 또는 철회에서 사용할 수 있어. 운영자가 목록에서 직접 확인하며 자동 알림은 보내지 않아.'
      :messages[outcome.code]??'접수 여부를 확인할 수 없어.');
  } catch{
    // Never emit interaction payloads, raw errors, text, or identity in logs.
    console.warn('[support] interaction unavailable');
    try{await reply('처리 상태를 확인할 수 없어. 잠시 후 확인해 줘.');}catch{/* no raw error */}
  }
};
