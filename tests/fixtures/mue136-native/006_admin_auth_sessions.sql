-- Admin dashboard auth store (web login, /admin): pending OAuth
-- transactions and server-side sessions.
--
-- IMPORTANT: per supabase/migrations/README.md this folder is NOT the
-- Supabase CLI migration history. The canonical migration for these
-- tables belongs in muel-bot's supabase/migrations/. This file is the
-- idempotent SQL-Editor copy so the shape can be reviewed and applied
-- deliberately; it has NOT been applied by adding it here. Until it is
-- applied, admin login fails closed with a setup state — there is no
-- cookie-held-token fallback.
--
-- The browser holds only opaque ids. Rows are keyed by the SHA-256 hash
-- of the opaque handle/session id (and, for transactions, the state),
-- and the payload column is AES-256-GCM sealed with the server secret:
-- a database read alone exposes neither the PKCE verifier nor the
-- Discord access token. No refresh token is stored anywhere; sessions
-- expire absolutely at min(30 minutes, Discord expires_in).
--
-- Pending transactions are consumed with a single atomic
-- DELETE ... RETURNING filtered by handle hash + state hash + expiry,
-- so exactly one callback across all instances can obtain the verifier.
-- Sessions are invalidated independently of the browser by deleting
-- the row (logout, expiry, or operator action).

create table if not exists public.muel_admin_oauth_transactions (
  handle_hash text primary key,
  state_hash text not null,
  payload text not null,
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  constraint muel_admin_oauth_transactions_hash_check
    check (
      handle_hash ~ '^[0-9a-f]{64}$'
      and state_hash ~ '^[0-9a-f]{64}$'
    )
);

create table if not exists public.muel_admin_sessions (
  session_id_hash text primary key,
  payload text not null,
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  constraint muel_admin_sessions_hash_check
    check (session_id_hash ~ '^[0-9a-f]{64}$')
);

alter table public.muel_admin_oauth_transactions enable row level security;
alter table public.muel_admin_sessions enable row level security;

-- Server-only tables: intentionally no anon/authenticated policies.
-- muel-tree accesses them with the service role behind the admin route
-- guard; the browser never reads or writes them directly.

create index if not exists muel_admin_oauth_transactions_expires_idx
  on public.muel_admin_oauth_transactions (expires_at);

create index if not exists muel_admin_sessions_expires_idx
  on public.muel_admin_sessions (expires_at);
