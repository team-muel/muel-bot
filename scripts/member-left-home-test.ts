// MUE-133, operator-operated only. No gateway/login, DB, admin setting or
// production target change. Never run automatically, even in CI.
import {PermissionFlagsBits} from 'discord.js';
import {defaultMemberLeftSettings,renderSyntheticMemberLeft,snowflake,MEMBER_LEFT_MARKER,APPROVED_HOME_GUILD,APPROVED_HOME_CHANNEL} from '../src/memberLeft.js';

const HOME_GUILD=APPROVED_HOME_GUILD;
const HOME_CHANNEL=APPROVED_HOME_CHANNEL;
const args=process.argv.slice(2);
const payload=renderSyntheticMemberLeft(defaultMemberLeftSettings(HOME_CHANNEL));
const embeds=payload.embeds!.map(embed=>'toJSON' in embed?embed.toJSON():embed);
const body={embeds,allowed_mentions:{parse:[],users:[],roles:[],replied_user:false},
  nonce:'MUE133HOME20261227',enforce_nonce:true};
if(args.length===1&&args[0]==='--dry-run'){
  console.log(JSON.stringify({homeGuild:HOME_GUILD,homeChannel:HOME_CHANNEL,synthetic:true,body},null,2));
  process.exit(0);
}
if(args.length!==1||args[0]!=='--confirm-home'){
  console.error('Use --dry-run or --confirm-home; no default remote action.');
  process.exit(1);
}
const token=process.env.DISCORD_BOT_TOKEN?.trim();
const expected=process.env.DISCORD_APPLICATION_ID?.trim();
if(!token||!expected||!snowflake.safeParse(expected).success){
  console.error('BLOCKED: verified Muel bot token and application identity must already be available in operator-authorized runtime. No send.');
  process.exit(1);
}
let dispatched=false;
const request=async(path:string,method:'GET'|'POST'='GET',data?:unknown):Promise<any>=>{
  const response=await fetch('https://discord.com/api/v10'+path,{
    method,headers:{Authorization:'Bot '+token,'Content-Type':'application/json'},
    ...(data===undefined?{}:{body:JSON.stringify(data)}),signal:AbortSignal.timeout(15_000),redirect:'error',
  });
  if(!response.ok)throw new Error('Discord HTTP '+response.status);
  return response.json();
};
const has=(bits:bigint,flag:bigint)=> (bits&flag)===flag;
const bit=(x:unknown):bigint=>{
  if(typeof x!=='string'||!/^\d+$/.test(x))throw new Error('invalid permission evidence');
  return BigInt(x);
};
try{
  const bot=await request('/users/@me');
  if(bot?.id!==expected||bot?.bot!==true)throw new Error('bot identity mismatch');
  const [guild,channel,member,roles]=await Promise.all([
    request('/guilds/'+HOME_GUILD),request('/channels/'+HOME_CHANNEL),
    request('/guilds/'+HOME_GUILD+'/members/'+bot.id),request('/guilds/'+HOME_GUILD+'/roles'),
  ]);
  if(guild?.id!==HOME_GUILD||channel?.id!==HOME_CHANNEL||channel?.guild_id!==HOME_GUILD||
      ![0,5].includes(channel?.type)||member?.user?.id!==bot.id||!Array.isArray(member?.roles)||
      !Array.isArray(roles)||!Array.isArray(channel?.permission_overwrites))throw new Error('Home scope not verified');
  const every=roles.find(r=>r.id===HOME_GUILD);
  if(!every)throw new Error('missing everyone role');
  let bits=bit(every.permissions);
  const roleIds=new Set<string>(member.roles);
  for(const id of roleIds){
    const role=roles.find(r=>r.id===id);
    if(!role)throw new Error('missing current role');
    bits|=bit(role.permissions);
  }
  if(guild.owner_id!==bot.id&&!has(bits,PermissionFlagsBits.Administrator)){
    const everyone=channel.permission_overwrites.find((o:any)=>o.type===0&&o.id===HOME_GUILD);
    if(everyone)bits=(bits&~bit(everyone.deny))|bit(everyone.allow);
    let deny=0n,allow=0n;
    for(const o of channel.permission_overwrites){
      if(o.type===0&&roleIds.has(o.id)){deny|=bit(o.deny);allow|=bit(o.allow);}
    }
    bits=(bits&~deny)|allow;
    const own=channel.permission_overwrites.find((o:any)=>o.type===1&&o.id===bot.id);
    if(own)bits=(bits&~bit(own.deny))|bit(own.allow);
    for(const p of [PermissionFlagsBits.ViewChannel,PermissionFlagsBits.SendMessages,PermissionFlagsBits.EmbedLinks]){
      if(!has(bits,p))throw new Error('missing bot channel permission');
    }
  }
  // Only one explicit POST. Fixed nonce is supplemental Discord-side
  // dedupe, not a guarantee outside its documented short time window.
  dispatched=true;
  const result=await request('/channels/'+HOME_CHANNEL+'/messages','POST',body);
  if(!snowflake.safeParse(result?.id).success||result?.channel_id!==HOME_CHANNEL||
      result?.author?.id!==bot.id||result?.content!==''||result?.embeds?.length!==1||
      !result.embeds[0]?.footer?.text?.startsWith(MEMBER_LEFT_MARKER+' · '))throw new Error('unexpected receipt');
  console.log('Home synthetic test receipt verified:',result.id);
}catch(error){
  const message=error instanceof Error?error.message:'unavailable';
  // Never print arbitrary network error paths/response bodies/credentials.
  const safe=/^(Discord HTTP \d{3}|bot identity mismatch|Home scope not verified|missing everyone role|missing current role|invalid permission evidence|missing bot channel permission|unexpected receipt)$/.test(message)?message:'unavailable';
  console.error(dispatched?'UNKNOWN SEND OUTCOME — DO NOT RETRY AUTOMATICALLY:':'BLOCKED PRE-SEND:',safe);
  process.exitCode=dispatched?2:1;
}
