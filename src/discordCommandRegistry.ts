import { SUPPORT_COMMAND, configuredSupportScope, buildSupportCommand } from './supportInbox.js';
import { WIKI_ACTION, WIKI_VIEW, wikiManifest } from './wikiHandler.js';
import {
  Client,
  REST,
  Routes,
  SlashCommandBuilder,
  type RESTPostAPIApplicationCommandsJSONBody,
} from 'discord.js';
import { config } from './config.js';
import { buildMailboxCommand, MAILBOX_ACTION_OPTION, MAILBOX_ACTION_CHOICES } from './mailboxMode.js';
import {
  OPTION_ACTION,
  OPTION_KIND,
  OPTION_LINK,
  SUBSCRIBE_ACTION_ADD,
  SUBSCRIBE_ACTION_LIST,
  SUBSCRIBE_ACTION_REMOVE,
  SUBSCRIBE_COMMAND_NAME,
} from './subscribe.js';
import { buildHubSlashCommand } from './conciergeHandler.js';
import { buildMemoSlashCommand } from './memoHandler.js';
import { buildRollingSlashCommand } from './rollingPaperHandler.js';
import { buildWelcomeSlashCommand } from './welcomeHandler.js';
import { buildQotdSlashCommand } from './qotdHandler.js';
import { buildAnnouncementSlashCommand } from './announcementHandler.js';
import {
  ARCHIVE_POLICY_COMMAND_NAME,
  buildArchivePolicyCommand,
} from './archivist/policy.js';
import { buildCodexSlashCommand } from './gomdoriCodexHandler.js';
import { buildFakeAiSlashCommand, FAKE_AI_COMMAND_NAME } from './fakeAiGame.js';

export type CommandRegistrationStatus = {
  lastRegisteredAt: string | null;
  registered: string[];
  lastError: string | null;
  legacyGuildCleanup: {
    lastCleanedAt: string | null;
    cleaned: string[];
  };
};

// discord-api-types currently omits the optional description accepted by
// Discord for primary entry-point commands. Keep the wire contract explicit
// without weakening the rest of the registry to `any`.
type PrimaryEntryPointCommand = {
  name: string;
  description: string;
  type: 4;
  handler: 2;
  integration_types: [0, 1];
  contexts: [0, 1, 2];
};

type ApplicationCommandPayload =
  | RESTPostAPIApplicationCommandsJSONBody
  | PrimaryEntryPointCommand;

const registrationStatus: CommandRegistrationStatus = {
  lastRegisteredAt: null,
  registered: [],
  lastError: null,
  legacyGuildCleanup: {
    lastCleanedAt: null,
    cleaned: [],
  },
};

const pingCommand = new SlashCommandBuilder()
  .setName('ping')
  .setDescription('연결 확인');

const helpCommand = new SlashCommandBuilder()
  .setName('도움말')
  .setDescription('Muel 사용법');

const subscribeCommand = new SlashCommandBuilder()
  .setName(SUBSCRIBE_COMMAND_NAME)
  .setDescription('유튜브 새 영상과 게시글 알림 관리')
  .addStringOption((option) =>
    option
      .setName(OPTION_ACTION)
      .setDescription('비우면 보기')
      .setRequired(false)
      .addChoices(
        { name: '보기', value: SUBSCRIBE_ACTION_LIST },
        { name: '추가', value: SUBSCRIBE_ACTION_ADD },
        { name: '삭제', value: SUBSCRIBE_ACTION_REMOVE },
      ),
  )
  .addStringOption((option) =>
    option
      .setName(OPTION_KIND)
      .setDescription('영상 또는 게시글')
      .setRequired(false)
      .addChoices(
        { name: '영상', value: 'videos' },
        { name: '게시글', value: 'posts' },
      ),
  )
  .addStringOption((option) =>
    option
      .setName(OPTION_LINK)
      .setDescription('YouTube 채널 링크 또는 UC 채널 ID')
      .setRequired(false),
  );

const withEveryDiscordContext = (
  command: RESTPostAPIApplicationCommandsJSONBody,
): RESTPostAPIApplicationCommandsJSONBody => ({
  ...command,
  integration_types: [0, 1],
  contexts: [0, 1, 2],
});

export const LEGACY_GUILD_HUB_COMMAND_NAMES = new Set([
  '허브활성화',
  '허브비활성화',
  '허브목록',
  '허브상태',
  '허브-활성화',
  '허브-비활성화',
  '허브-목록',
  '허브-상태',
  '허브_활성화',
  '허브_비활성화',
  '허브_목록',
  '허브_상태',
  'hub-activate',
  'hub-deactivate',
  'hub-list',
  'hub-status',
  '일기',
]);

export const buildMuelGlobalCommands = (): ApplicationCommandPayload[] => [
  helpCommand.toJSON(),
  ...(config.enableHttpInteractions ? [] : [buildFakeAiSlashCommand()]),
  buildMailboxCommand(),
  ...(config.enableHttpInteractions ? [] : [wikiManifest()]),
  withEveryDiscordContext(new SlashCommandBuilder().setName('개인정보').setDescription('개인정보 처리와 제한 모드 안내').toJSON()),
  withEveryDiscordContext(subscribeCommand.toJSON()),
  pingCommand.toJSON(),
  withEveryDiscordContext(buildMemoSlashCommand().toJSON()),
  buildHubSlashCommand(),
  buildRollingSlashCommand().toJSON(),
  buildWelcomeSlashCommand().toJSON(),
  buildQotdSlashCommand().toJSON(),
  buildAnnouncementSlashCommand().toJSON(),
  {
    name: '뮤엘',
    description: '내가 보는 우리',
    type: 4,
    handler: 2,
    integration_types: [0, 1],
    contexts: [0, 1, 2],
  },
];

export const buildGomdoriGlobalCommands = (): ApplicationCommandPayload[] => [
  new SlashCommandBuilder()
    .setName('ping')
    .setDescription('연결 확인')
    .toJSON(),
  {
    name: '게임',
    description: 'Gomdori 게임 시작',
    type: 4,
    handler: 2,
    integration_types: [0, 1],
    contexts: [0, 1, 2],
  },
  buildCodexSlashCommand().toJSON(),
];

const cleanupLegacyGuildCommands = async (
  readyClient: Client<true>,
  rest: REST,
): Promise<void> => {
  const cleanedNames: string[] = [];
  let guilds: Array<{ id: string }>;

  try {
    const guildManager = await readyClient.guilds.fetch();
    guilds = [...guildManager.values()];
  } catch (error) {
    console.warn('[discord] guilds.fetch failed, fallback to cache', error);
    guilds = [...readyClient.guilds.cache.values()];
  }

  for (const guild of guilds) {
    try {
      const rows = await rest.get(
        Routes.applicationGuildCommands(readyClient.application.id, guild.id),
      );
      if (!Array.isArray(rows)) continue;

      for (const row of rows as Array<{ id?: string; name?: string }>) {
        if (!row.id || !row.name || !LEGACY_GUILD_HUB_COMMAND_NAMES.has(row.name)) continue;
        await rest.delete(
          Routes.applicationGuildCommand(readyClient.application.id, guild.id, row.id),
        );
        cleanedNames.push(`${guild.id}:${row.name}`);
      }
    } catch (error) {
      console.warn('[discord] legacy guild command cleanup failed', {
        guildId: guild.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (cleanedNames.length > 0) {
    registrationStatus.legacyGuildCleanup = {
      lastCleanedAt: new Date().toISOString(),
      cleaned: cleanedNames,
    };
    console.log('[discord] cleaned legacy guild commands', {
      count: cleanedNames.length,
      names: cleanedNames,
    });
  } else {
    console.log('[discord] no legacy guild commands found', { scannedGuilds: guilds.length });
  }
};

const cleanupLegacyGlobalCommands = async (
  readyClient: Client<true>,
  rest: REST,
): Promise<void> => {
  try {
    const rows = await rest.get(Routes.applicationCommands(readyClient.application.id));
    if (!Array.isArray(rows)) return;

    const cleanedNames: string[] = [];
    for (const row of rows as Array<{ id?: string; name?: string }>) {
      if (!row.id || !row.name || !LEGACY_GUILD_HUB_COMMAND_NAMES.has(row.name)) continue;
      await rest.delete(Routes.applicationCommand(readyClient.application.id, row.id));
      cleanedNames.push(row.name);
    }
    if (cleanedNames.length > 0) {
      console.log('[discord] cleaned legacy global commands', {
        count: cleanedNames.length,
        names: cleanedNames,
      });
    }
  } catch (error) {
    console.warn('[discord] legacy global command cleanup failed', error);
  }
};

export const registerMuelCommands = async (readyClient: Client<true>): Promise<void> => {
  const rest = new REST({ version: '10' }).setToken(config.discordBotToken);
  const commands = buildMuelGlobalCommands();
  const intendedNames = commands.map((command) => command.name);
  console.log('[discord] registering global commands', {
    count: commands.length,
    names: intendedNames,
  });

  try {
    await cleanupLegacyGlobalCommands(readyClient, rest);
    const result = await rest.put(Routes.applicationCommands(readyClient.application.id), {
      body: commands,
    });
    const registeredNames = Array.isArray(result)
      ? (result as Array<{ name?: string }>).flatMap((row) => row.name ? [row.name] : [])
      : [];
    registrationStatus.lastRegisteredAt = new Date().toISOString();
    registrationStatus.registered = registeredNames.length > 0 ? registeredNames : intendedNames;
    registrationStatus.lastError = null;
    console.log('[discord] replaced global commands', {
      attempted: intendedNames,
      registered: registeredNames,
      note: 'Discord 글로벌 명령은 client UI 캐시 갱신에 최대 1시간까지 걸릴 수 있음',
    });

    await cleanupLegacyGuildCommands(readyClient, rest);
    if (config.ownedGuildId) {
      await rest.put(
        Routes.applicationGuildCommands(readyClient.application.id, config.ownedGuildId),
        { body: [buildArchivePolicyCommand(), ...(configuredSupportScope() ? [buildSupportCommand()] : [])] },
      );
      console.log('[archivist] replaced owned-guild commands', {
        guildId: config.ownedGuildId,
        commands: [ARCHIVE_POLICY_COMMAND_NAME, ...(configuredSupportScope() ? [SUPPORT_COMMAND] : [])],
      });
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    registrationStatus.lastError = detail;
    console.error('[discord] command registration failed', {
      attempted: intendedNames,
      detail,
      responseBody: (error as { rawError?: unknown }).rawError,
    });
    throw error;
  }
};

/** Opt-in single-command rollout; never bulk overwrite or clean up other commands. */
export const mailboxRegistrationRequested = (value: string | undefined): boolean => value?.trim() === 'true';

export const registerMuelMailboxCommand = async (
  applicationId: string,
  rest: Pick<REST, 'post'> = new REST({ version: '10' }).setToken(config.discordBotToken),
): Promise<void> => {
  const manifest = buildMailboxCommand();
  try {
    // POST with an existing name/type is Discord's single global command upsert.
    // No GET/PUT/DELETE, guild command cleanup, or Gomdori client/token involved.
    const result = await rest.post(Routes.applicationCommands(applicationId), { body: manifest });
    const row = result as {
      name?: unknown; type?: unknown; contexts?: unknown; integration_types?: unknown;
      options?: Array<{ name?: unknown; type?: unknown; required?: unknown; choices?: Array<{name?: unknown; value?: unknown}> }>;
    } | null;
    const contexts = row?.contexts;
    const integrations = row?.integration_types;
    const option = Array.isArray(row?.options) && row.options.length === 1 ? row.options[0] : null;
    if (row?.name !== manifest.name || row.type !== 1
      || !Array.isArray(contexts) || contexts.length !== 1 || contexts[0] !== 1
      || !Array.isArray(integrations) || integrations.length !== 2
      || !integrations.includes(0) || !integrations.includes(1)
      || option?.name !== MAILBOX_ACTION_OPTION || option.type !== 3
      || (option.required !== undefined && option.required !== false)
      || option.choices?.length !== MAILBOX_ACTION_CHOICES.length
      || !MAILBOX_ACTION_CHOICES.every(choice => option.choices?.some(actual => actual.name === choice.name && actual.value === choice.value))) {
      throw new Error('mailbox registration response did not match the approved manifest');
    }
    registrationStatus.lastRegisteredAt = new Date().toISOString();
    registrationStatus.registered = [...new Set([...registrationStatus.registered, manifest.name])];
    registrationStatus.lastError = null;
    console.info('[discord] mailbox command registered', {
      name: manifest.name, contexts: [1], integrationTypes: [0, 1],
      option: MAILBOX_ACTION_OPTION, optionType: 3, required: false,
    });
  } catch {
    // Do not log raw API payloads/headers or credentials.
    registrationStatus.lastError = 'mailbox command registration failed or unverified';
    throw new Error(registrationStatus.lastError);
  }
};

/** Isolated Muel gateway-only upsert; no bulk PUT/cleanup or Gomdori changes. */
export const wikiRegistrationRequested = (value: string | undefined): boolean => value?.trim() === 'true';
export const registerMuelWikiCommand = async (
  applicationId: string,
  rest: Pick<REST, 'post'> = new REST({ version: '10' }).setToken(config.discordBotToken),
): Promise<void> => {
  try {
    const manifest = wikiManifest();
    const result = await rest.post(Routes.applicationCommands(applicationId), {body:manifest});
    const row = result as {name?:unknown;description?:unknown;type?:unknown;contexts?:unknown;integration_types?:unknown;
      options?:Array<{name?:unknown;description?:unknown;type?:unknown;required?:unknown;max_length?:unknown;choices?:Array<{name?:unknown;value?:unknown}>}>}|null;
    const c=row?.contexts, i=row?.integration_types, opts=row?.options;
    if(row?.name!==manifest.name||row.description!==manifest.description||row.type!==1||!Array.isArray(c)||c.length!==3||![0,1,2].every(x=>c.includes(x))
      ||!Array.isArray(i)||i.length!==2||![0,1].every(x=>i.includes(x))||!Array.isArray(opts)||opts.length!==3
      ||opts[0].name!==WIKI_ACTION||opts[0].description!==manifest.options?.[0]?.description||opts[0].type!==3||opts[0].required===true
      ||opts[0].choices?.length!==1||opts[0].choices[0]?.value!==WIKI_VIEW||opts[0].choices[0]?.name!=='보기'
      ||opts[1].name!=='문서'||opts[1].description!==manifest.options?.[1]?.description||opts[1].type!==3||opts[1].required===true||opts[1].max_length!==80
      ||opts[2].name!=='출처'||opts[2].description!==manifest.options?.[2]?.description||opts[2].type!==3||opts[2].required===true
      ||opts[2].choices?.length!==2||!opts[2].choices.some(y=>y.value==='namu'&&y.name==='나무위키 (검색 링크만)')||!opts[2].choices.some(y=>y.value==='wikipedia'&&y.name==='한국어 위키백과 (검색어 전송)')) {
      throw new Error('wiki registration response mismatch');
    }
    registrationStatus.lastRegisteredAt=new Date().toISOString();
    registrationStatus.registered=[...new Set([...registrationStatus.registered,manifest.name])];
    registrationStatus.lastError=null;
    console.info('[discord] wiki command registered', {name:manifest.name,contexts:[0,1,2],integrationTypes:[0,1],searchDefault:'wikipedia-confirmation',disclosureVerified:true});
  }catch{
    registrationStatus.lastError='wiki command registration failed or unverified';
    throw new Error(registrationStatus.lastError);
  }
};

/** Explicit gateway-only global upsert for Fake AI. Never touches another command. */
export const fakeAiRegistrationRequested = (value: string | undefined): boolean => value?.trim() === 'true';

const commandRecord = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;

const noLocalizations = (value: unknown): boolean => {
  const row = commandRecord(value);
  return value == null || (row !== null && Object.keys(row).length === 0);
};
const noExtraList = (value: unknown): boolean => value == null || (Array.isArray(value) && value.length === 0);
const optionalFalse = (value: unknown): boolean => value === undefined || value === false;

// Compare the approved semantic manifest rather than Discord's server-assigned
// metadata (id/version). Also pin the allowed context/action independently of
// the builder, so a future builder drift cannot broaden the narrow rollout.
const matchesFakeAiManifest = (value: unknown, manifest: RESTPostAPIApplicationCommandsJSONBody): boolean => {
  const row = commandRecord(value);
  const expected = commandRecord(manifest);
  const expectedOption = Array.isArray(expected?.options) && expected.options.length === 1
    ? commandRecord(expected.options[0]) : null;
  const option = Array.isArray(row?.options) && row.options.length === 1 ? commandRecord(row.options[0]) : null;
  const choice = Array.isArray(option?.choices) && option.choices.length === 1 ? commandRecord(option.choices[0]) : null;
  return !!row && !!expected && !!expectedOption && !!option && !!choice
    && row.name === FAKE_AI_COMMAND_NAME && row.name === expected.name
    && row.description === expected.description && row.type === 1
    && Array.isArray(row.contexts) && row.contexts.length === 1 && row.contexts[0] === 1
    && Array.isArray(row.integration_types) && row.integration_types.length === 1 && row.integration_types[0] === 0
    && row.default_member_permissions == null && optionalFalse(row.nsfw)
    && (row.dm_permission == null || row.dm_permission === true)
    && noLocalizations(row.name_localizations) && noLocalizations(row.description_localizations)
    && option.name === '동작' && option.name === expectedOption.name
    && option.description === expectedOption.description && option.type === 3
    && optionalFalse(option.required) && optionalFalse(option.autocomplete)
    && option.min_length == null && option.max_length == null
    && option.min_value == null && option.max_value == null
    && noExtraList(option.options) && noExtraList(option.channel_types)
    && noLocalizations(option.name_localizations) && noLocalizations(option.description_localizations)
    && choice.name === '끄기' && choice.value === 'off' && noLocalizations(choice.name_localizations);
};

export const registerMuelFakeAiCommand = async (
  applicationId: string,
  rest: Pick<REST, 'post'> = new REST({ version: '10' }).setToken(config.discordBotToken),
): Promise<void> => {
  try {
    // Fake AI has no HTTP interaction handler. Guard direct callers as well as
    // the ready hook. The general manifest also omits it in HTTP mode.
    if (config.enableHttpInteractions) throw new Error('Fake AI requires Gateway interactions');
    const manifest = buildFakeAiSlashCommand();
    if (!matchesFakeAiManifest(manifest, manifest)) throw new Error('Fake AI outgoing manifest mismatch');
    // POST with an existing name/type is Discord's single-command upsert.
    // This path must not enumerate, replace or delete other commands.
    const row = commandRecord(await rest.post(Routes.applicationCommands(applicationId), { body: manifest }));
    if (!row || row.application_id !== applicationId || row.guild_id != null
      || typeof row.id !== 'string' || !/^\d{15,22}$/.test(row.id)
      || !matchesFakeAiManifest(row, manifest)) {
      throw new Error('Fake AI registration response mismatch');
    }
    registrationStatus.lastRegisteredAt = new Date().toISOString();
    registrationStatus.registered = [...new Set([...registrationStatus.registered, manifest.name])];
    registrationStatus.lastError = null;
    console.info('[discord] fake AI command registered', {
      name: manifest.name, contexts: [1], integrationTypes: [0],
      option: '동작', optionType: 3, required: false, action: 'off',
    });
  } catch {
    // Never log raw API payloads, headers or credentials.
    registrationStatus.lastError = 'fake AI command registration failed or unverified';
    throw new Error(registrationStatus.lastError);
  }
};

// Explicit single owned-guild upsert: no bulk/global commands or external recipient.
export const registerMuelSupportCommand = async (
  applicationId:string, rest:Pick<REST,'post'>=new REST({version:'10'}).setToken(config.discordBotToken),
):Promise<void>=>{
  const scope=configuredSupportScope();
  if(!scope)throw new Error('support scope unavailable');
  const manifest=buildSupportCommand();
  try{
    const row=await rest.post(Routes.applicationGuildCommands(applicationId,scope.guild),{body:manifest}) as {name?:unknown;type?:unknown;options?:unknown}|null;
    // Validate the actual nested response, including permission-separated names and the required receipt schema.
    const matches = (expected: unknown, actual: unknown): boolean => {
      if (!Array.isArray(expected) || !Array.isArray(actual) || expected.length !== actual.length) return false;
      return expected.every((e,i) => {
        const a = actual[i];
        if (!e || !a || e.name !== a.name || e.type !== a.type || e.description !== a.description
          || (e.required === true) !== (a.required === true)
          || e.min_length !== a.min_length || e.max_length !== a.max_length) return false;
        return matches(e.options ?? [], a.options ?? []);
      });
    };
    if(row?.name!==manifest.name||row.type!==1||!matches(manifest.options,row.options))throw new Error('support registration mismatch');
    registrationStatus.registered=[...new Set([...registrationStatus.registered,manifest.name])];
    registrationStatus.lastRegisteredAt=new Date().toISOString();
    registrationStatus.lastError=null;
  }catch{
    registrationStatus.lastError='support command registration failed or unverified';
    throw new Error(registrationStatus.lastError);
  }
};

export const registerGomdoriCommands = async (
  readyClient: Client<true>,
  botToken: string,
): Promise<void> => {
  const rest = new REST({ version: '10' }).setToken(botToken);
  await rest.put(Routes.applicationCommands(readyClient.application.id), {
    body: buildGomdoriGlobalCommands(),
  });
};

export const getCommandRegistrationStatus = (): CommandRegistrationStatus => ({
  ...registrationStatus,
  registered: [...registrationStatus.registered],
  legacyGuildCleanup: {
    ...registrationStatus.legacyGuildCleanup,
    cleaned: [...registrationStatus.legacyGuildCleanup.cleaned],
  },
});
