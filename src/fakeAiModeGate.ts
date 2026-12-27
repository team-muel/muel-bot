import { commandCard, type CommandCardPayload } from './commandReply.js';
import { FAKE_AI_CARD_PREFIX, fakeAiCohort } from './fakeAiSecurity.js';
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
    const {data,error}=await db.rpc('fake_ai_mode_active',{p_actor:actor,p_event:eventId??null});
    if(error)return error.code==='PGRST202'||error.code==='42883'?'absent':'unknown';
    return data===true?'active':data===false?'inactive':'unknown';
  }catch{return 'unknown';}
};
async function read(store:GameModeStore,actor:string,eventId?:string):Promise<ModeRead>{
  try{return await withDeadline(store(actor,eventId),1000,'game mode read');}catch{return 'unknown';}
}
// Retain the exact cohort through an emergency feature pause; turning the
// feature off is not consent withdrawal. Retain enrolled IDs through beta even after Off
// so delayed historical events remain guarded; removal needs a durable former-player filter.
export const gameModeConfigured=(actor:string,cohort=process.env.FAKE_AI_TEST_USER_IDS)=>fakeAiCohort(cohort).has(actor);
/** No lookups outside the explicitly configured private cohort. Unknown means no normal AI. */
export async function gameModeGate(scope:Scope,store:GameModeStore,configured=gameModeConfigured,eventId?:string):Promise<GameGate>{
  if(!(scope.botDm||scope.uncertainDm)||!isSnowflake(scope.userId)||!configured(scope.userId))return 'pass';
  const state=await read(store,scope.userId,eventId);
  return state==='active'?'block':state==='inactive'?'pass':'unavailable';
}
/** Only for the existing owner transcript. Historical protection survives Off/cohort change.
 * Missing gate schema is compatible solely before beta is configured; once configured
 * it never permits user text. Temporary failures always discard/skip capture.
 */
export async function gameTranscriptGate(actor:string,eventId:string,store:GameModeStore,configured=gameModeConfigured):Promise<GameGate>{
  if(!isSnowflake(actor)||!isSnowflake(eventId))return 'unavailable';
  const state=await read(store,actor,eventId);
  return state==='active'?'block':state==='inactive'||(state==='absent'&&!configured(actor))?'pass':'unavailable';
}
export async function gameGateInstalled(actor:string,store:GameModeStore):Promise<boolean>{
  const state=await read(store,actor);return state==='active'||state==='inactive';
}
export function gameModeCard(state:Exclude<GameGate,'pass'>):CommandCardPayload{
  return commandCard(FAKE_AI_CARD_PREFIX+'비공개 전용',state==='block'
    ?'가짜AI 참여 중이야. 질문·답변은 일반 메시지가 아니라 /가짜ai 메뉴에서만 입력해. 일반 기능으로 돌아가려면 /가짜ai 동작:끄기를 선택해.'
    :'게임 참여 상태를 확인하지 못했어. 일반 대화와 명령은 처리하지 않았어. 잠시 뒤 /가짜ai 동작:끄기를 다시 시도해.',{footer:'가짜AI · private-game/v1'});
}
