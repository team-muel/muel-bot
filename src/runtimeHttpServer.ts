import http from 'node:http';
import type { Client } from 'discord.js';
import { config } from './config.js';
import { handleDiscordInteractions } from './discordInteractions.js';
import {
  getCommandRegistrationStatus,
  registerMuelCommands,
} from './discordCommandRegistry.js';
import { timingSafeEqual } from 'node:crypto';
import {
  getArchiveOpenApiDocument,
  handleArchivePersonalRequest,
} from './archivist/personalAccess.js';
import { requestYouTubeMonitorSync } from './youtubeMonitor.js';
import { handleYouTubeWebSubRequest } from './youtubeWebSub.js';
import { getDiscordRetryAt } from './discordConnection.js';
import type { RuntimeStatus } from './runtimeStatus.js';

type RuntimeHttpServerDependencies = {
  client: Client;
  gomdoriClient: Client | null;
  getRuntimeStatus: () => RuntimeStatus;
};

const writeJson = (
  response: http.ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void => {
  response.writeHead(status, { 'content-type': 'application/json', ...headers });
  response.end(JSON.stringify(body));
};

// Preserve monitoring signals without serializing internal state, IDs or
// exception text. New fields are private until explicitly added here.
const publicStatus = (state: RuntimeStatus) => ({
  ok: state.ok,
  degradedReasons: state.degradedReasons,
  youtubeMonitor: {
    running: state.youtubeMonitor.running,
    lastTickStatus: state.youtubeMonitor.lastTickStatus,
    lastTickChecked: state.youtubeMonitor.lastTickChecked,
    lastTickFailed: state.youtubeMonitor.lastTickFailed,
  },
  jobWorker: { running: state.jobWorker.running, currentDelayMs: state.jobWorker.currentDelayMs },
  archivist: {
    ready: state.archivist.ready,
    retryScheduled: state.archivist.retryScheduled,
    backfillRunning: Boolean(state.archivist.backfill?.running),
    backfillFailed: Boolean(state.archivist.backfill?.lastError),
  },
  supabaseRestriction: {
    active: state.supabaseRestriction.active,
    nextProbeAt: state.supabaseRestriction.nextProbeAt,
  },
});

const adminAuthorized = (request: http.IncomingMessage): boolean => {
  const token = process.env.MUEL_ADMIN_TOKEN?.trim();
  if (!token) return false;
  const expected = Buffer.from('Bearer ' + token);
  const supplied = Buffer.from(request.headers.authorization ?? '');
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
};

export const createRuntimeHttpServer = (
  dependencies: RuntimeHttpServerDependencies,
): http.Server => {
  const {
    client,
    gomdoriClient,
    getRuntimeStatus,
  } = dependencies;

  return http.createServer((request, response) => {
    response.setHeader('cache-control', 'private, no-store');
    const path = request.url?.split('?', 1)[0];
    if (path === '/live') {
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end('OK');
      return;
    }

    if (path === '/health') {
      const muelReady = client.isReady();
      const gomdoriReady = !gomdoriClient || gomdoriClient.isReady();
      if (muelReady && gomdoriReady) {
        response.writeHead(200, { 'content-type': 'text/plain' });
        response.end('OK');
      } else {
        const muelRetryAt = muelReady ? null : getDiscordRetryAt('muel');
        const gomdoriRetryAt = gomdoriReady ? null : getDiscordRetryAt('gomdori');
        // Let discord.js honor Discord's deadline. Restarting a healthy waiting
        // process only repeats discovery requests and can prolong a restriction.
        const waitingAsRequested = (muelReady || Boolean(muelRetryAt))
          && (gomdoriReady || Boolean(gomdoriRetryAt));
        writeJson(response, waitingAsRequested ? 200 : 503, {
          ok: false,
          muelReady,
          gomdoriReady,
          waitingForDiscord: waitingAsRequested,
          muelRetryAt,
          gomdoriRetryAt,
        });
      }
      return;
    }

    if (path === '/ready' || path === '/') {
      const runtime = getRuntimeStatus();
      writeJson(response, path === '/' || runtime.ok ? 200 : 503, publicStatus(runtime));
      return;
    }

    if (request.url?.startsWith('/youtube/websub')) {
      void handleYouTubeWebSubRequest(request, response, () => {
        if (client.isReady()) requestYouTubeMonitorSync(client, 'websub');
      });
      return;
    }

    if (request.url === '/discord/interactions' && request.method === 'POST') {
      void handleDiscordInteractions(request, response);
      return;
    }

    if (request.url === '/archive/openapi.json' && request.method === 'GET') {
      writeJson(response, 200, getArchiveOpenApiDocument(request), {
        'cache-control': 'public, max-age=300',
      });
      return;
    }

    if (request.url?.startsWith('/archive/')) {
      void handleArchivePersonalRequest(request, response);
      return;
    }

    if (request.url === '/admin/reregister-commands' && request.method === 'POST') {
      void (async () => {
        if (!adminAuthorized(request)) {
          writeJson(response, 403, { error: 'forbidden' });
          return;
        }
        if (!client.isReady()) {
          writeJson(response, 503, { error: 'client not ready' });
          return;
        }

        try {
          await registerMuelCommands(client);
          const commands = getCommandRegistrationStatus();
          writeJson(response, 200, {
            ok: true,
            lastRegisteredAt: commands.lastRegisteredAt,
            lastRegisteredCommandNames: commands.registered,
          });
        } catch {
          writeJson(response, 500, {
            ok: false,
            error: 'registration_failed',
          });
        }
      })();
      return;
    }

    writeJson(response, 404, { error: 'not_found' });
  });
};

export const startRuntimeHttpServer = (
  dependencies: RuntimeHttpServerDependencies,
): http.Server => {
  const server = createRuntimeHttpServer(dependencies);
  server.listen(config.port, () => {
    console.log(`[http] listening on ${config.port}`);
  });
  return server;
};
