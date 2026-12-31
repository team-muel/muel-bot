import { randomUUID } from 'node:crypto';
import { generateText } from 'ai';
import { getPrivateChatModel } from './modelRegistry.js';
import { gatewayMailboxScope } from './mailboxMode.js';
import { withDeadline } from './utils/deadline.js';
import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ModalBuilder,
  TextInputBuilder, TextInputStyle, MessageFlags, SlashCommandBuilder,
  type ButtonInteraction, type ChatInputCommandInteraction, type ModalSubmitInteraction, type Client, type Interaction, type RESTPostAPIApplicationCommandsJSONBody,
} from 'discord.js';
import { config } from './config.js';
import { commandCard, respondCard } from './commandReply.js';
import { getSupabaseClient } from './supabase.js';
import { createGameModeStore, gameGateInstalled } from './fakeAiModeGate.js';
import { FAKE_AI_CARD_PREFIX, fakeAiKey, validateFakeAiText, encryptFakeAi, decryptFakeAi, requestFakeAiGroq, bindFakeAiControl, readFakeAiControl, probeFakeAiCleanup, fakeAiCohort, fakeAiOpenBeta, fakeAiEligibleActor, formatFakeAiTiming, explicitGameBotDm, bindDisplayedGameRound, guardedFakeAiText } from './fakeAiSecurity.js';

export const FAKE_AI_COMMAND_NAME = '가짜ai';
const PREFIX = 'fake-ai:';
export const isFakeAiControl = (id: string) => id.startsWith(PREFIX);
const enabled = () => process.env.FAKE_AI_ENABLED === 'true' && !!fakeAiKey() && !!config.ownedGuildId && (fakeAiOpenBeta() || fakeAiCohort(process.env.FAKE_AI_TEST_USER_IDS).size>0) && !config.enableHttpInteractions;
// Public beta is human-to-human only, even if an old optional Groq flag remains set.
const groqEnabled = () => enabled() && !fakeAiOpenBeta() && process.env.FAKE_AI_GROQ_ENABLED === 'true' && config.chatProvider === 'groq' && !!config.groqApiKey;
export const buildFakeAiSlashCommand = (): RESTPostAPIApplicationCommandsJSONBody => ({
  ...new SlashCommandBuilder().setName(FAKE_AI_COMMAND_NAME)
    .setDescription('사람끼리 익명 질문과 답변을 교대하는 비공개 놀이')
    .addStringOption(o => o.setName('동작').setDescription('비우면 게임 안내').addChoices({name:'끄기',value:'off'})).toJSON(),
  integration_types: [0],
  contexts: [1], // BOT_DM only; no guild or private/group DM registration
});

type GameInteraction = ChatInputCommandInteraction | ButtonInteraction | ModalSubmitInteraction;
type GameResult = { code: string; opted_in?: boolean; credits?: number; shift?: boolean; round?: string; partner?: string; cipher?: string; epoch?:string; cancel_round?:string|null; report_round?:string|null; answer_round?:string|null; receipt?:string; report_queued?:boolean };
type ActionInput = { round?: string; partner?: string; cipher?: string; epoch?:string };
const NOTICE = '실제 사람이 질문과 답을 읽는 익명 놀이야. 다른 사람에게 보일 수 있으니 이름, 주소, 연락처, 비밀, 링크, 멘션은 보내지 마. 텍스트만, 가상 크레딧은 돈이 아니고 현금화·구매가 불가능해. 다른 사람에게 직접 DM을 보내지 않고 이 메뉴에서 질문/답변을 확인해. 참여 중 일반 DM과 다른 명령은 처리하지 않아. 게임은 언제든 끌 수 있어.';
const SAFETY = () => '개인정보가 포함된 질문에는 답하지 말고 신고해 줘. 모든 개인정보를 필터링할 수는 없어. 완료 답변은 응답자가 끄더라도 질문자에게 15분 열람 가능하고, 거래·신고 메타데이터는 최대 7일 보관돼(정리 지연 가능). 끈 뒤에도 계정 ID·크레딧·동의 변경 번호는 중복 지급 방지를 위해 보관돼. 참여 중 일반 DM의 뒤늦은 기록을 막기 위해 동의 시작·종료 번호도 보관돼. 상대는 계정 ID를 볼 수 없지만 권한 있는 DB 관리자는 제한된 기록을 열람할 수 있어. 신고하면 등록된 운영자에게 접수 번호만 비공개 알림으로 남을 수 있고, 그 접수 번호는 기존 운영자 기록에 7일보다 오래 남을 수 있어. 식별자와 본문은 알림에 포함하지 않아. 이미 전달된 내용은 되돌릴 수 없지만 끄기로 이후 행동은 중지할 수 있어. 결과를 재전송·공개하지 마.'+(groqEnabled()?' 만료 후 명시적으로 새 질문을 Groq에 보내면 추가 가상 크레딧 차감은 없으며 이미 시작한 제공자 요청은 되돌릴 수 없어.':' 외부 AI로 질문이나 답변을 보내지 않아.');
/** A refreshed consent control must never be displayed without its complete notice. */
export function withFakeAiConsentNotice(text:string):string {
  const safety=SAFETY();
  return [text,...(text.includes(NOTICE)?[]:[NOTICE]),...(text.includes(safety)?[]:[safety])].join('\n\n');
}
const desc: Record<string,string> = {
  queued:'질문을 접수했어. 매칭은 최대 240초, 매칭 뒤 답변은 최대 240초야. 결과 버튼으로 확인해. 기한 만료 시 예약된 1 크레딧이 돌아와.',
  on:'게임 참여에 동의했어. 처음에는 가상 크레딧 1개가 제공돼.',
  off:'게임을 껐어. 진행 중인 질문·답변을 취소하고 예약 크레딧을 반환했어.',
  shift:'15분 출근했어. 질문 받기를 눌러 상대의 익명 질문을 확인해.',
  unshift:'퇴근했어. 미완료 답변은 취소되고 질문 크레딧은 환불돼.',
  answered:'답변을 등록했고 가상 크레딧 1개를 받았어. 질문자는 결과에서 확인해.',
  cancel:'진행 중 거래를 취소했어. 예약 크레딧은 한 번만 환불돼.',
  report:'신고를 비공개로 기록했어. 진행 중 거래는 취소하고 예약 크레딧은 환불했어.',
  insufficient:'크레딧이 부족해. 출근해서 다른 사람의 질문에 답해 봐.',
  pending:'이미 진행 중인 거래가 있어. 결과를 확인하거나 취소해.',
  waiting:'아직 매칭을 기다리고 있어(최대 240초). 나중에 결과 버튼을 눌러 줘.',
  claimed:'응답자가 배정됐어. 답변 기한은 배정 시점부터 240초야.',
  empty:'현재 받을 질문이나 확인할 결과가 없어. 출근·질문·결과 메뉴를 확인해.',
  match_timeout:'240초 안에 매칭되지 않아 크레딧이 반환됐어. 새 질문을 입력할 수 있어. 결과·상태 새로고침으로 확인해 줘.',
  answer_timeout:'배정 뒤 240초 안에 답변이 없어 크레딧이 반환됐어. 새 질문을 입력할 수 있어. 결과·상태 새로고침으로 확인해 줘.',
  cancelled:'거래가 취소됐고 예약 크레딧은 반환됐어.',
  reported:'거래가 신고되어 중단됐고 예약 크레딧은 반환됐어.',
  result_expired:'결과 열람 기간이 지나 본문이 지워졌어.',
  consent_required:'먼저 참여 동의를 해야 해.',
  unavailable:'지금 이 거래를 처리할 수 없어. 자격·시간을 다시 확인하거나 취소해.',
  invalid:'잘못된 요청이야.',
  state_unchanged:'더 최신 모드 전환이 있어 이 요청으로 상태를 바꾸지 않았어. 상태 버튼에서 다시 확인해 줘.',
  fallback_used:'이 거래의 명시적 Groq AI 시도는 이미 처리됐어. 폴백 자체에 추가 가상 크레딧은 없지만, 새 인간 질문은 정상적으로 1 크레딧을 예약해.',
};

function controls(actor:string,active:boolean,allow:boolean,state?:GameResult,fallback=false) {
  const key=fakeAiKey(),epoch=state?.epoch;
  const button=(action:string,label:string,style=ButtonStyle.Secondary,round?:string)=>new ButtonBuilder()
    .setCustomId(action==='off'?PREFIX+'off':bindFakeAiControl(key!,actor,action,epoch!,round)).setLabel(label).setStyle(style);
  if(!allow||!key||!epoch)return [new ActionRowBuilder<ButtonBuilder>().addComponents(button('off','끄기',ButtonStyle.Danger))];
  if(!active)return [new ActionRowBuilder<ButtonBuilder>().addComponents(button('on','사람 상대 참여 동의',ButtonStyle.Success),button('off','끄기',ButtonStyle.Danger))];
  return [
    new ActionRowBuilder<ButtonBuilder>().addComponents(button('ask','질문',ButtonStyle.Primary),button('result','결과·새로고침'),button('shift','출근'),button('receive','질문 받기'),...(state?.answer_round?[button('answer','답변',ButtonStyle.Secondary,state.answer_round)]:[])),
    new ActionRowBuilder<ButtonBuilder>().addComponents(button('unshift','퇴근'),
      ...(state?.cancel_round?[button('cancel','취소',ButtonStyle.Secondary,state.cancel_round)]:[]),
      ...(state?.report_round?[button('report','신고',ButtonStyle.Secondary,state.report_round)]:[]),
      button('status','상태·새로고침'),button('off','끄기',ButtonStyle.Danger)),
    ...(fallback&&state?.round?[new ActionRowBuilder<ButtonBuilder>().addComponents(button('groq','Groq AI로 질문(명시)',ButtonStyle.Primary,state.round))]:[]),
  ];
}
async function card(interaction:GameInteraction,text:string,_active=false,allow=enabled(),fallback=false,expectedEpoch?:string,shown?:{round:string;kind:'question'|'result'|'queued'|'answered'|'timeout'}) {
  let state:GameResult|undefined;
  let timingField:string|null=null;
  if(expectedEpoch!==undefined&&!allow)text='게임이 비활성화되어 이전 거래 내용을 표시하지 않았어.';
  if(allow){
    state=await rpc(interaction.user.id,'status',interaction.id);
    if(expectedEpoch!==undefined&&(!state.opted_in||state.epoch!==expectedEpoch))text='게임 동의 상태가 바뀌어 이전 거래 내용을 표시하지 않았어.';
    if(shown&&state.opted_in&&state.epoch===expectedEpoch)state={...state,...bindDisplayedGameRound(state,shown)};
    // Show only the exact current/displayed round; a delayed status card must not
    // attach a different round's timer. The clock RPC reveals only participant
    // scoped metadata and rechecks consent epoch/deadline.
    const timingRound=shown
      ? (shown.kind==='queued'||shown.kind==='question' ? shown.round : null)
      : state.cancel_round;
    if(state.opted_in&&state.epoch&&timingRound&&(expectedEpoch===undefined||state.epoch===expectedEpoch)){
      const timing=await readRoundTiming(interaction.user.id,state.epoch,timingRound);
      timingField=timing??'현재 마감시간을 확인하지 못했어. 상태·결과 새로고침으로 확인해 줘.';
    }
    if(fallback&&state.opted_in&&groqEnabled()){
      const r=await rpc(interaction.user.id,'fallback_peek',interaction.id,{epoch:state.epoch});
      if(r.code==='fallback_available'&&(!shown||shown.round===r.round))state.round=r.round;
      else state.round=undefined;
    }
  }
  // For a body-read card, recheck the same live round immediately before
  // rendering. Do not send stale decrypted text if the asker withdrew or the
  // result retention/report state changed during the earlier RPC.
  if(shown&&(shown.kind==='question'||shown.kind==='result')){
    const allowed=!!(allow&&state?.opted_in&&state.epoch===expectedEpoch&&expectedEpoch&&
      (await rpc(interaction.user.id,shown.kind==='question'?'confirm_question':'confirm_result',interaction.id,{round:shown.round,epoch:expectedEpoch})).code==='content_allowed');
    text=guardedFakeAiText(text,allowed);
    if(!allowed)timingField=null;
  }
  // Stale or failed authenticated actions can otherwise produce an inactive
  // account's fresh On button without the notice that the status path includes.
  if(allow&&state?.epoch&&!state.opted_in&&fakeAiKey())text=withFakeAiConsentNotice(text);
  await respondCard(interaction,commandCard(FAKE_AI_CARD_PREFIX+'비공개 놀이',text,{
    fields:timingField?[{name:'서버 확인 마감',value:timingField}]:[],
    footer:text.startsWith('AI fallback (Groq)')?'가짜AI · Groq AI 응답 / 텍스트 전용 · private-game/v1':'가짜AI · 인간 참여 놀이 / 가상 크레딧 / 텍스트 전용 · private-game/v1',
    components:controls(interaction.user.id,!!state?.opted_in,allow,state,fallback&&groqEnabled()),
  }));
}
async function rpc(actor:string, action:string, request:string, input:ActionInput = {}):Promise<GameResult> {
  const {data,error} = await getSupabaseClient().rpc('fake_ai_action',{
    p_actor:actor,p_action:action,p_request:request,p_round:input.round ?? null,p_partner:input.partner ?? null,p_cipher:input.cipher ?? null,p_epoch:input.epoch ?? null,p_notify_report:action==='report'&&/^[1-9][0-9]{16,19}$/.test(config.opsOperatorDiscordUserId??''),
  });
  if(error || !data || typeof data !== 'object' || typeof (data as GameResult).code !== 'string') throw new Error('Game operation failed');
  return data as GameResult;
}
async function readRoundTiming(actor:string,epoch:string,round:string):Promise<string|null>{
  try {
    const {data,error}=await withDeadline(Promise.resolve(getSupabaseClient().rpc('fake_ai_round_timing',{
      p_actor:actor,p_epoch:epoch,p_round:round,
    }).abortSignal(AbortSignal.timeout(900))),1000,'game timing metadata');
    return error ? null : formatFakeAiTiming(data);
  }catch{return null;}
}
// Only the actual configured owned guild is consulted. Force refresh instead of
// trusting a guild ID/role supplied in a DM, a cache, or a second guild.
export async function verifyFakeAiMember(client:Client,id:string,
  ownedGuildId=config.ownedGuildId, eligible=fakeAiEligibleActor):Promise<boolean> {
  if(!ownedGuildId || !eligible(id)) return false;
  try {
    const guild=await client.guilds.fetch(ownedGuildId);
    if(guild.id!==ownedGuildId) return false;
    const m=await guild.members.fetch({user:id,force:true});
    return m.id===id && !m.user.bot && m.guild.id===ownedGuildId && !m.pending;
  } catch { return false; }
}
const dmContext = (interaction:Interaction) => {
  const channel=interaction.channel as {type?:unknown;recipientId?:unknown}|null;
  return !interaction.user.bot && explicitGameBotDm(interaction.context,interaction.guildId,channel?.type,channel?.recipientId,interaction.user.id)
    && gatewayMailboxScope(config.opsOperatorDiscordUserId,interaction.user.id,interaction.guildId,channel,interaction.context).botDm;
};
// Narrow safety escape: only Off, no content/receipt/provider operation. Allows
// withdrawal even when owner mailbox mode is blocking all game content.
export const isFakeAiOffInteraction=(interaction:Interaction):boolean =>
  dmContext(interaction)&&((interaction.isChatInputCommand()&&interaction.commandName===FAKE_AI_COMMAND_NAME&&interaction.options.getString('동작')==='off')
    ||(interaction.isButton()&&interaction.customId===PREFIX+'off'));

export async function handleFakeAiInteraction(client:Client, interaction:GameInteraction):Promise<void> {
  // Never read text options or call a DB in guild/group-DM contexts.
  if(!dmContext(interaction)){
    await respondCard(interaction,commandCard(FAKE_AI_CARD_PREFIX+'비공개 전용','봇과의 1:1 DM에서만 사용할 수 있어.'));
    return;
  }
  const actor=interaction.user.id;
  const keyAtEntry=fakeAiKey();
  const control=interaction.isChatInputCommand()||interaction.customId===PREFIX+'off'||!keyAtEntry?null:readFakeAiControl(keyAtEntry,actor,interaction.customId);
  const action=interaction.isChatInputCommand()?(interaction.options.getString('동작')==='off'?'off':'status')
    : interaction.customId===PREFIX+'off'?'off':control?.action??'invalid';
  try {
    // Off survives a stale card, missing key/config, or a lost guild membership.
    if(action==='off'){
      await interaction.deferReply({flags:MessageFlags.Ephemeral});
      const r=await rpc(actor,'off',interaction.id);
      await card(interaction,desc[r.code] ?? '게임 해제를 확인하지 못했어.',false,false);return;
    }
    const modalAction=interaction.isButton()&&['ask','answer','groq'].includes(action);
    const installed=()=>gameGateInstalled(actor,(id,eventId)=>createGameModeStore(getSupabaseClient())(id,eventId));
    if(!enabled() || (!modalAction&&!await installed())){
      await card(interaction,'현재 이 게임은 비활성 상태야. '+NOTICE,false,false);return;
    }
    if(interaction.isButton() && modalAction){
      if(!control||!keyAtEntry)return;
      // A modal cannot be deferred. Bound the live membership check and each
      // metadata read so an unavailable check never opens a question input.
      const [modeReady,eligible]=await Promise.all([installed(),withDeadline(verifyFakeAiMember(client,actor),800,'game modal member').catch(()=>false)]);
      if(!modeReady||!eligible){await respondCard(interaction,commandCard(FAKE_AI_CARD_PREFIX+'비공개 전용','현재 참여 자격 또는 개인정보 보호 상태를 확인할 수 없어. 다시 시도하거나 끄기를 사용해 줘.',{footer:'가짜AI · private-game/v1'}));return;}
      if(action==='groq'&&!groqEnabled()){await card(interaction,'Groq AI 폴백 비활성 상태야.',false,false);return;}
      const status=await withDeadline(rpc(actor,'status',interaction.id),650,'game modal mode');
      if(!status.opted_in||status.epoch!==control.epoch){await card(interaction,'이전 게임 화면이야. 새 상태에서 다시 열어 줘.',false,false);return;}
      let round=control.round;
      if(action==='answer'||action==='groq'){
        const lookup=await withDeadline(rpc(actor,action==='answer'?'peek':'fallback_peek',interaction.id,{epoch:control.epoch}),650,'game modal');
        if(!lookup.round||lookup.code!==(action==='answer'?'claimed':'fallback_available')||((action==='groq'||action==='answer')&&round!==lookup.round)){
          await respondCard(interaction,commandCard(FAKE_AI_CARD_PREFIX+'비공개 전용','유효한 거래가 없어. /가짜ai에서 현재 상태를 다시 확인해 줘.',{footer:'가짜AI · private-game/v1'}));return;
        }
        round=lookup.round;
      }
      const modalId=bindFakeAiControl(keyAtEntry,actor,action==='ask'?'sq':action==='answer'?'sa':'sg',control.epoch,round);
      const modal=new ModalBuilder().setCustomId(modalId)
        .setTitle(action==='groq'?'Groq AI에 전송할 새 질문(동의)':action==='ask'?'다른 사람에게 전달할 질문':'다른 사람에게 전달할 답변')
        .addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(
          new TextInputBuilder().setCustomId('text').setLabel(action==='groq'?'Groq 제공사에 새 입력 전송에 동의':'개인정보·멘션·링크 없이 입력').setStyle(TextInputStyle.Paragraph).setMinLength(1).setMaxLength(800).setRequired(true),
        ));
      await interaction.showModal(modal); return;
    }
    await interaction.deferReply({flags:MessageFlags.Ephemeral});
    if(!await verifyFakeAiMember(client,actor)){ await card(interaction,'현재 고닥 소속 자격을 확인할 수 없어. 게임 이용은 중지돼. 끄기는 언제든 가능해.',false,false);return; }
    const key=fakeAiKey();
    if(!key){await card(interaction,'안전한 저장 설정이 없습니다.',false,false);return;}
    if(action==='status'){
      const r=await rpc(actor,'status',interaction.id);
      await card(interaction,NOTICE+'\n\n'+SAFETY()+(r.opted_in?'\n\n크레딧: '+r.credits+' / '+(r.shift?'출근 중':'퇴근 상태'):'\n\n동의하면 실제 사람과 교대할 수 있어.'),!!r.opted_in);return;
    }
    const state=await rpc(actor,'status',interaction.id);
    if(!control||control.epoch!==state.epoch){await card(interaction,'이전 게임 화면이야. 새 상태로 다시 시도해 줘.',!!state.opted_in);return;}
    const epoch=control.epoch;
    if(action==='on'){
      const r=await rpc(actor,'on',interaction.id,{epoch});
      await card(interaction,desc[r.code]??'참여하지 못했어.',r.code==='on');return;
    }
    if(!state.opted_in){await card(interaction,NOTICE,false);return;}
    let result:GameResult;
    if(interaction.isModalSubmit()&&(action==='sq'||action==='sa'||action==='sg')){
      const boundRound=control.round;
      if(action!=='sq'&&!boundRound){await card(interaction,'이전 화면 또는 다른 거래의 양식이야. 다시 열어 줘.',true);return;}
      const input=validateFakeAiText(interaction.fields.getTextInputValue('text'));
      if(input===null){await card(interaction,'개인정보·연락처·링크·멘션이 의심되거나 길이가 잘못됐어. 내용을 다시 입력해 줘. 원문은 저장하지 않았어.',true);return;}
      if(action==='sg'){
        if(!groqEnabled()){await card(interaction,'Groq AI 폴백 비활성. 기존 환불 상태를 유지해.',true);return;}
        const model=getPrivateChatModel();
        if(!model||model.provider!=='groq'){await card(interaction,'직접 Groq 모델을 확인하지 못했어. 다른 제공자에게 보내지 않았어.',true);return;}
        const gate=await rpc(actor,'fallback',interaction.id,{round:boundRound!,epoch});
        if(gate.code!=='fallback_ready'){await card(interaction,desc[gate.code]??desc.unavailable!,true);return;}
        try {
          const latest=await rpc(actor,'status',interaction.id);
          if(!latest.opted_in||latest.epoch!==epoch){await card(interaction,'동의 상태가 바뀌어 Groq 요청을 시작하지 않았어.',false);return;}
          const text=await requestFakeAiGroq(input,model,opts=>generateText(opts));
          await card(interaction,'AI fallback (Groq) · 인간의 답변이 아님\n\n'+text+'\n\n이 질문에 별도 가상 크레딧을 차감하지 않았어.',true,enabled(),false,epoch);
        } catch {await card(interaction,'명시한 Groq AI 요청을 완료하지 못했어. 다른 제공자로 보내지 않으며 기존 크레딧은 환불 상태야. 새 인간 질문을 제출할 수 있어.',true);}
        return;
      }
      if(action==='sq'){
        const id=randomUUID();
        result=await rpc(actor,'ask',interaction.id,{round:id,epoch,cipher:encryptFakeAi(input,key,id,'question')});
      } else {
        const peek=await rpc(actor,'peek',interaction.id,{epoch});
        if(peek.code!=='claimed'||!peek.round||peek.round!==boundRound||!peek.partner||!await verifyFakeAiMember(client,peek.partner)){
          await card(interaction,'유효한 답변 거래 또는 상대 자격을 확인할 수 없어. 취소하거나 기한 만료 환불을 기다려 줘.',true);return;
        }
        result=await rpc(actor,'answer',interaction.id,{round:peek.round,partner:peek.partner,epoch,cipher:encryptFakeAi(input,key,peek.round,'answer')});
      }
    } else if(action==='receive'){
      const peek=await rpc(actor,'peek',interaction.id,{epoch});
      if(!peek.round||!peek.partner||!await verifyFakeAiMember(client,peek.partner)){await card(interaction,'현재 받을 수 있는 안전한 질문이 없어.',true);return;}
      if(peek.code==='waiting'){
        const claim=await rpc(actor,'claim',interaction.id,{round:peek.round,partner:peek.partner,epoch});
        if(claim.code!=='claimed'){await card(interaction,desc[claim.code]??desc.unavailable!,true);return;}
      }
      result=await rpc(actor,'question',interaction.id,{round:peek.round,partner:peek.partner,epoch});
      if(result.code==='question'&&result.cipher&&result.round){
        const text=decryptFakeAi(result.cipher,key,result.round,'question');
        await card(interaction,'익명 인간의 질문 · 배정 뒤 240초 안에 답변\n\n'+text+'\n\n'+SAFETY(),true,enabled(),false,epoch,{round:result.round,kind:'question'});return;
      }
    } else if(action==='result'){
      result=await rpc(actor,'result',interaction.id,{epoch});
      if(result.code==='result'&&result.cipher&&result.round){
        await card(interaction,'다른 인간 이용자의 답변\n\n'+decryptFakeAi(result.cipher,key,result.round,'answer'),true,enabled(),false,epoch,{round:result.round,kind:'result'});return;
      }
    } else if(['shift','unshift','cancel','report'].includes(action)){
      result=await rpc(actor,action,interaction.id,{epoch,round:control.round});
    } else {await card(interaction,'유효하지 않은 게임 메뉴야.',true);return;}
    const expired=result.code==='match_timeout'||result.code==='answer_timeout';
    await card(interaction,(desc[result.code]??'요청을 처리하지 못했어. 상태를 확인해 줘.')+(result.receipt?'\n신고 접수 번호: '+result.receipt+(result.report_queued?'\n운영자 알림 등록(실제 전송 미확인)':''):'')+(expired?(groqEnabled()?' 조건이 맞으면 Groq AI 버튼에서 새 질문을 명시적으로 입력할 수 있어.':' 현재는 인간 참여 모드이며 외부 AI로 자동 전환하지 않아.'):''),true,enabled(),expired,epoch,result.round?{round:result.round,kind:expired?'timeout':result.code==='answered'?'answered':'queued'}:undefined);
  } catch {
    // Deliberately do not log exception, option values, IDs, ciphertext or partner.
    try { await card(interaction,'게임 요청의 최종 처리 상태를 확인하지 못했어. 크레딧/동의 상태를 다시 확인해 줘. 자동 재시도하거나 다른 AI 제공자로 전환하지 않아.',false,false); } catch { /* no raw logging */ }
  }
}
let maintenanceStarted=false;
export function startFakeAiMaintenance():void {
  if(maintenanceStarted)return;
  maintenanceStarted=true;
  // Configuration presence only; never log key bytes, actor/guild IDs, contents,
  // or falsely label provider/DB reachability as readiness.
  console.info('[fake-ai] configuration', {
    enabledFlag:process.env.FAKE_AI_ENABLED==='true',
    openBeta:fakeAiOpenBeta(),
    guardMode:'durable-private-always',
    ownedGuildConfigured:!!config.ownedGuildId,
    cohortConfigured:fakeAiCohort(process.env.FAKE_AI_TEST_USER_IDS).size>0,
    gatewayMode:!config.enableHttpInteractions,
    keyValid:!!fakeAiKey(),
    enrollmentConfigReady:enabled(),
    groqAllowed:groqEnabled(),
  });
  const sweep=async()=>{
    const state=await probeFakeAiCleanup(async()=>await getSupabaseClient().rpc('fake_ai_cleanup'));
    if(state==='absent')return;
    const timer=setTimeout(()=>void sweep(),30000);timer.unref();
  };
  void sweep();
}
