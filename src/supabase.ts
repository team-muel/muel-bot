import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import WebSocket from 'ws';
import { config } from './config.js';
import { createTimeoutFetch } from './utils/deadline.js';

let client: SupabaseClient | null = null;

export const getSupabaseClient = (): SupabaseClient => {
  if (!config.supabaseUrl || !config.supabaseServiceRoleKey) {
    throw new Error('Supabase is not configured. Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.');
  }

  client ??= createClient(config.supabaseUrl, config.supabaseServiceRoleKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
    realtime: {
      transport: WebSocket as never,
    },
    global: {
      // Every REST/RPC/storage call gets a hard ceiling so a stalled socket
      // fails loudly instead of hanging its caller (and the job queue) forever.
      fetch: createTimeoutFetch(config.supabaseFetchTimeoutMs),
    },
  });

  return client;
};
