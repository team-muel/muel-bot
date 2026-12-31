import { Client, Events } from 'discord.js';
import { config } from './config.js';
import { registerMuelCommands, registerMuelSupportCommand, registerMuelMailboxCommand, mailboxRegistrationRequested, registerMuelWikiCommand, wikiRegistrationRequested, registerMuelFakeAiCommand, fakeAiRegistrationRequested } from './discordCommandRegistry.js';
import { startRuntimeServices } from './runtimeServices.js';
import { onceSafeDiscordEvent } from './discordEventSafety.js';
import type { DiscordConnectionState } from './discordRuntimeState.js';

export const registerMuelClientLifecycle = (
  client: Client,
  connection: DiscordConnectionState,
): void => {
  onceSafeDiscordEvent(client, Events.ClientReady, async (readyClient) => {
    connection.readyAt = new Date().toISOString();
    console.log(`[discord] online as ${readyClient.user.tag}`);

    await startRuntimeServices(readyClient);

    if (config.registerDiscordCommandsOnReady) {
      try {
        await registerMuelCommands(readyClient);
      } catch (error) {
        console.error('[discord] command registration failed', error);
      }
    } else if (!config.enableHttpInteractions && process.env.REGISTER_MUEL_SUPPORT_COMMAND_ON_READY==='true') {
      try { await registerMuelSupportCommand(readyClient.application.id); }
      catch { console.error('[discord] support command registration failed or unverified'); }
    } else if (!config.enableHttpInteractions && wikiRegistrationRequested(process.env.REGISTER_MUEL_WIKI_COMMAND_ON_READY)) {
      try { await registerMuelWikiCommand(readyClient.application.id); }
      catch { console.error('[discord] wiki command registration failed or unverified'); }
    } else if (mailboxRegistrationRequested(process.env.REGISTER_MUEL_MAILBOX_COMMAND_ON_READY)) {
      try {
        await registerMuelMailboxCommand(readyClient.application.id);
      } catch {
        console.error('[discord] mailbox command registration failed or unverified');
      }
    } else if (!config.enableHttpInteractions && fakeAiRegistrationRequested(process.env.REGISTER_MUEL_FAKE_AI_COMMAND_ON_READY)) {
      try { await registerMuelFakeAiCommand(readyClient.application.id); }
      catch { console.error('[discord] fake AI command registration failed or unverified'); }
    } else {
      console.info('[discord] automatic command registration disabled');
    }
  });

  client.on(Events.Error, (error) => {
    console.error('[discord] client error', error);
  });
};
