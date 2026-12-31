import { commandHelp } from './commandHelp.js';
import { privacyCard } from './privacyCard.js';
import { commandCard, commandCardJson, failCard, type CommandCardPayload } from './commandReply.js';
import { createPublicKey, verify } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { config } from './config.js';
import { createGameModeStore, gameModeGate, gameModeCard, type GameModeStore } from './fakeAiModeGate.js';
import { MAILBOX_COMMAND, httpMailboxScope, mailboxGate,
  mailboxBlockedCard, handleMailboxAction, handleMailboxOnControl, isMailboxOnControl, isMailboxOffControl, parseMailboxAction, createSupabaseMailboxStore, type StoreFactory } from './mailboxMode.js';
import { getSupabaseClient } from './supabase.js';
import { enqueueJob } from './muelJobs.js';
import {
  OPTION_ACTION,
  OPTION_KIND,
  OPTION_LINK,
  SUBSCRIBE_ACTION_ADD,
  SUBSCRIBE_ACTION_LIST,
  SUBSCRIBE_ACTION_REMOVE,
} from './subscribe.js';
import { getDeferredEphemeralInteractionResponse } from './jobWorker.js';
import { ARCHIVE_POLICY_COMMAND_NAME, buildArchivePolicyHttpResponse } from './archivist/policy.js';

const INTERACTION_PING = 1;
const INTERACTION_APPLICATION_COMMAND = 2;
const INTERACTION_MESSAGE_COMPONENT = 3;
const EPHEMERAL_FLAG = 1 << 6;

const readRawBody = async (request: IncomingMessage): Promise<Buffer> => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
};

const json = (response: ServerResponse, status: number, payload: Record<string, unknown>) => {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(payload));
};

const toEd25519SpkiDer = (hexKey: string): Buffer =>
  Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(hexKey, 'hex')]);

const verifyDiscordSignature = (body: Buffer, signature: string, timestamp: string): 'muel' | 'gomdori' | 'ambiguous' | null => {
  const seconds = Number(timestamp);
  if (!/^[0-9]{1,12}$/.test(timestamp) || !Number.isSafeInteger(seconds)
    || Math.abs(Date.now() / 1000 - seconds) > 300 || !/^[0-9a-f]{128}$/i.test(signature)) return null;
  const message = Buffer.concat([Buffer.from(timestamp, 'utf8'), body]);
  const signatureBytes = Buffer.from(signature, 'hex');
  const verified = (publicKeyHex: string | null | undefined): boolean => {
    if (!publicKeyHex || !/^[0-9a-f]{64}$/i.test(publicKeyHex)) return false;
    try {
      const keyObject = createPublicKey({ key: toEd25519SpkiDer(publicKeyHex), format: 'der', type: 'spki' });
      return verify(null, message, keyObject, signatureBytes);
    } catch { return false; }
  };
  const muel = verified(config.discordApplicationPublicKey);
  const gomdori = verified(config.gomdoriApplicationPublicKey);
  return muel && gomdori ? 'ambiguous' : muel ? 'muel' : gomdori ? 'gomdori' : null;
};

const getStringOption = (interaction: any, optionName: string): string | null => {
  const options = Array.isArray(interaction.data?.options) ? interaction.data.options : [];
  const match = options.find((option: any) => option?.name === optionName);
  return typeof match?.value === 'string' ? match.value.trim() : null;
};

const httpCard = (card: CommandCardPayload) => ({ ...commandCardJson(card), flags: EPHEMERAL_FLAG });

export const handleDiscordInteractions = async (request: IncomingMessage, response: ServerResponse,
  store: StoreFactory = () => createSupabaseMailboxStore(getSupabaseClient()),
  gameStore: GameModeStore = (actor,eventId)=>createGameModeStore(getSupabaseClient())(actor,eventId)) => {
  if (!config.enableHttpInteractions) {
    json(response, 404, { error: 'http_interactions_disabled' });
    return;
  }

  const signature = request.headers['x-signature-ed25519'];
  const timestamp = request.headers['x-signature-timestamp'];
  if (typeof signature !== 'string' || typeof timestamp !== 'string') {
    json(response, 401, { error: 'missing_signature' });
    return;
  }

  const rawBody = await readRawBody(request);
  const signer = verifyDiscordSignature(rawBody, signature, timestamp);
  if (!signer) {
    json(response, 401, { error: 'invalid_signature' });
    return;
  }

  let interaction: any;
  try {
    interaction = JSON.parse(rawBody.toString('utf8'));
  } catch {
    json(response, 400, { error: 'invalid_json' });
    return;
  }
  if (interaction.type === INTERACTION_PING) {
    json(response, 200, { type: 1 });
    return;
  }

  const scope = httpMailboxScope(config.opsOperatorDiscordUserId, interaction.user?.id,
    interaction.guild_id, interaction.context, signer === 'muel', signer === 'ambiguous', interaction.channel);
  const commandName = interaction.data?.name;
  // The game itself is gateway-only. Never let an active scoped Muel player
  // reach HTTP commands or jobs; signed Gomdori and guild paths remain unchanged.
  if (signer === 'muel' || signer === 'ambiguous') {
    const gate=await gameModeGate(scope,gameStore,typeof interaction.id==='string'?interaction.id:'invalid');
    if(gate!=='pass'){
      json(response,200,interaction.type===4?{type:8,data:{choices:[]}}:{type:4,data:httpCard(gameModeCard(gate))});
      return;
    }
  }
  if (interaction.type === INTERACTION_APPLICATION_COMMAND && commandName === MAILBOX_COMMAND) {
    const card = await handleMailboxAction(scope, parseMailboxAction(interaction.data?.options), interaction.id, store);
    json(response, 200, { type: 4, data: httpCard(card) });
    return;
  }
  if (interaction.type === INTERACTION_MESSAGE_COMPONENT && interaction.data?.component_type === 2
    && isMailboxOnControl(interaction.data?.custom_id)) {
    const card = await handleMailboxOnControl(scope, interaction.data.custom_id, interaction.id, store);
    json(response, 200, { type: 4, data: httpCard(card) });
    return;
  }
  if (interaction.type === INTERACTION_MESSAGE_COMPONENT && interaction.data?.component_type === 2
    && isMailboxOffControl(interaction.data?.custom_id)) {
    const card = await handleMailboxAction(scope, 'disable', interaction.id, store);
    json(response, 200, { type: 4, data: httpCard(card) });
    return;
  }
  // Older signed DM payloads without context are uncertain: gate the owner if
  // active, but do not authorize a mode toggle outside explicit BOT_DM.
  const gate = await mailboxGate(scope, store);
  if (gate !== 'pass') {
    // Discord autocomplete has its own response type.
    json(response, 200, interaction.type === 4
      ? { type: 8, data: { choices: [] } }
      : { type: 4, data: httpCard(mailboxBlockedCard(gate)) });
    return;
  }

  if (interaction.type !== INTERACTION_APPLICATION_COMMAND) {
    json(response, 200, {
      type: 4,
      data: httpCard(failCard('아직 못 쓰는 기능이야', '`/도움말`을 확인해 줘.')),
    });
    return;
  }

  if (commandName === 'ping') {
    json(response, 200, { type: 4, data: httpCard(commandCard('연결 확인', '응, 여기 있어.')) });
    return;
  }

  if (commandName === '개인정보') {
    const owned = Boolean(config.ownedGuildId && config.ownedGuildId === interaction.guild_id);
    json(response, 200, { type: 4, data: httpCard(privacyCard(owned)) });
    return;
  }

  if (commandName === '도움말') {
    json(response, 200, { type: 4, data: httpCard(commandCard('Muel 사용법', commandHelp(config.hubUrl, true))) });
    return;
  }

  if (commandName === ARCHIVE_POLICY_COMMAND_NAME) {
    json(response, 200, {
      type: 4,
      data: buildArchivePolicyHttpResponse(interaction.guild_id),
    });
    return;
  }

  if (commandName === '게임') {
    // /게임 은 Gomdori 의 Activity entry point command (type=4, handler=2) 로
    // 등록돼 Discord 가 자동으로 Activity 를 띄운다. 정상 등록 시 이 분기까지
    // 들어오지 않는다. 그러나 entry point 등록 실패·구버전 클라이언트 등
    // 예외 상황을 위한 fallback 만 남겨둔다.
    json(response, 200, {
      type: 4,
      data: httpCard(commandCard('Gomdori 마피아 게임', `${config.hubUrl}/game`)),
    });
    return;
  }

  if (commandName === '뮤엘') {
    // /뮤엘 은 Muel 의 Activity entry point command (type=4, handler=2) 로 등록돼
    // Discord 가 자동으로 Activity 를 띄운다. 정상 등록 시 이 분기까지 들어오지
    // 않으며, entry point 등록 실패·구버전 클라이언트용 fallback 만 남긴다.
    json(response, 200, {
      type: 4,
      data: httpCard(commandCard('Muel', config.hubUrl)),
    });
    return;
  }

  if (commandName === '구독') {
    const action = getStringOption(interaction, OPTION_ACTION);
    const kind = getStringOption(interaction, OPTION_KIND);
    const link = getStringOption(interaction, OPTION_LINK);

    const normalizedAction =
      action === SUBSCRIBE_ACTION_ADD || action === SUBSCRIBE_ACTION_REMOVE || action === SUBSCRIBE_ACTION_LIST
        ? action
        : SUBSCRIBE_ACTION_LIST;

    await enqueueJob(
      getSupabaseClient(),
      'discord_interaction_subscribe',
      {
        applicationId: interaction.application_id,
        token: interaction.token,
        guildId: interaction.guild_id ?? null,
        channelId: interaction.channel_id ?? null,
        userId: interaction.member?.user?.id ?? interaction.user?.id ?? '',
        action: normalizedAction,
        kind: kind === 'videos' || kind === 'posts' ? kind : undefined,
        link: link || undefined,
      },
      `discord_interaction_subscribe:${interaction.id}`,
    );

    json(response, 200, getDeferredEphemeralInteractionResponse());
    return;
  }

  if (['메모', '허브', '롤링페이퍼', '환영', '오늘의질문', '반복공지', '가짜ai', '위키'].includes(commandName)) {
    // 메모/허브는 게이트웨이(InteractionCreate)에서 처리한다. HTTP 상호작용
    // 모드(enableHttpInteractions=true)에서는 아직 미구현이므로, 혼동을 주는
    // 일반 fallback 대신 명시적으로 안내한다.
    json(response, 200, {
      type: 4,
      data: httpCard(failCard(`/${commandName}`, '지금 연결 방식에서는 쓸 수 없어. (HTTP 상호작용 모드 미지원)')),
    });
    return;
  }

  json(response, 200, {
    type: 4,
    data: httpCard(failCard('지금은 없는 명령어야', '`/도움말`, `/개인정보`, `/구독`, `/ping`을 쓸 수 있어.')),
  });
};
