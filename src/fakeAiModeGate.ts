import { commandCard, type CommandCardPayload } from './commandReply.js';
import { FAKE_AI_CARD_PREFIX } from './fakeAiSecurity.js';
import { withDeadline } from './utils/deadline.js';
import type { SupabaseClient } from '@supabase/supabase-js';

export type GameGate = 'pass' | 'block' | 'unavailable';
type ModeRead = 'active' | 'inactive' | 'absent' | 'unknown';
export type GameModeStore = (actor:string,eventId?:string)=>Promise<ModeRead>;
type Scope = { userId?:string|null;botDm:boolean;uncertainDm?:boolean };
const isSnowflake=(v:unknown):v is string=>typeof v==='string'&&/^[1-9][0-9]{16,19}$/.test(v);

export const createGameModeStore=(db:SupabaseClient):GameModeStore=>async(actor,eventId)=>{
  if(!isSnowflake(actor)||(eventId!==undefined&&!isSnowflake(eventId)))return 'unknown';
  try{
    const {data,error}=await db.rpc('fake_ai_mode_active',{p_actor:actor,p_event:eventId??null}).abortSignal(AbortSignal.timeout(900));
    if(error)return error.code==='PGRST202'||error.code==='42883'?'absent':'unknown';
    return data===true?'active':data===false?'inactive':'unknown';
  }catch{return 'unknown';}
};
async function read(store:GameModeStore,actor:string,eventId?:string):Promise<ModeRead>{
  try{return await withDeadline(store(actor,eventId),1000,'game mode read');}catch{return 'unknown';}
}
// Public beta means a mutable cohort cannot safely identify former participants.
 // Query the durable mode/history record for every BOT_DM or uncertain private
 // Muel context, even with enrollment OFF, key loss, or a changed cohort.
 // Healthy false passes (including never players); outage/absent/malformed
 // response deliberately blocks private handling, not guild or group routes.
export async function gameModeGate(scope:Scope,store:GameModeStore,eventId?:string):Promise<GameGate>{
  if(!(scope.botDm||scope.uncertainDm))return 'pass';
  if(!isSnowflake(scope.userId))return 'unavailable';
  const state=await read(store,scope.userId,eventId);
  return state==='active'?'block':state==='inactive'?'pass':'unavailable';
}
/** Owner transcript must not treat missing schema as never-player after public enrollment.
 * Durable historical boundaries also protect edits/restart backfill after Off.
 */
export async function gameTranscriptGate(actor:string,eventId:string,store:GameModeStore):Promise<GameGate>{
  if(!isSnowflake(actor)||!isSnowflake(eventId))return 'unavailable';
  const state=await read(store,actor,eventId);
  return state==='active'?'block':state==='inactive'?'pass':'unavailable';
}
export async function gameGateInstalled(actor:string,store:GameModeStore):Promise<boolean>{
  const state=await read(store,actor);return state==='active'||state==='inactive';
}
export function gameModeCard(state:Exclude<GameGate,'pass'>):CommandCardPayload{
  return commandCard(FAKE_AI_CARD_PREFIX+'비공개 전용',state==='block'
    ?'가짜AI 참여 중이야. 질문·답변은 일반 메시지가 아니라 /가짜ai 메뉴에서만 입력해. 일반 기능으로 돌아가려면 /가짜ai 동작:끄기를 선택해.'
    :'개인 DM의 개인정보 보호 상태를 확인하지 못해 일반 대화와 명령을 잠시 막았어. 조금 뒤 다시 시도해 줘. 게임 참여자는 /가짜ai 동작:끄기로 철회를 시도할 수 있어.',{footer:'가짜AI · private-game/v1'});
}
