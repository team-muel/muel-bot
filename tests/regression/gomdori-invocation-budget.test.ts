// MUE-85 — Supabase Edge Function invocation budget guards.
//
// Two structural invariants keep the Gomdori scheduler from burning the
// organization's invocation quota while nothing is being played:
//   1. match-heartbeat must be a pure last_seen refresh (no lobby GC fan-out).
//   2. the pg_cron tick must gate its HTTP calls on the existence of a live
//      match, so an idle project produces zero scheduler invocations.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const functionsRoot = join(process.cwd(), 'supabase', 'functions');
const migrationsRoot = join(process.cwd(), 'supabase', 'migrations');

const heartbeatSource = readFileSync(join(functionsRoot, 'match-heartbeat', 'index.ts'), 'utf8');
assert.doesNotMatch(
  heartbeatSource,
  /reconcileLobbyPresence/,
  'match-heartbeat must not run lobby presence GC on every beat (MUE-85)',
);
assert.match(heartbeatSource, /last_seen_at: new Date\(\)\.toISOString\(\)/);
assert.match(heartbeatSource, /requireGameAuth\(req\)/, 'heartbeat must stay authenticated');

// GC still has owners: entry/read paths and the scheduler sweep.
assert.match(readFileSync(join(functionsRoot, 'match-join', 'index.ts'), 'utf8'), /reconcileLobbyPresence\(/);
assert.match(readFileSync(join(functionsRoot, 'match-list', 'index.ts'), 'utf8'), /reconcileLobbyPresence\(/);
assert.match(readFileSync(join(functionsRoot, 'phase-advance', 'index.ts'), 'utf8'), /performPresenceSweep\(supabase\)/);

// MUE-101: inspect the newest actual definition, not a file that just mentions
// the function. Keep this deliberately narrow structural check paired with the
// isolated PostgreSQL fixture: a regex alone cannot prove PL/pgSQL behavior.
function withoutSqlComments(source: string): string {
  // Preserve quoted strings (including doubled SQL quotes), rather than
  // treating comment-like text inside a string as a comment.
  return source.replace(/'(?:''|[^'])*'|"(?:\"\"|[^"])*"|\/\*[\s\S]*?\*\/|--[^\r\n]*/g,
    (token) => token.startsWith('--') || token.startsWith('/*') ? ' ' : token);
}

const definition = /(?:^|\n)\s*create\s+(?:or\s+replace\s+)?function\s+public\.run_phase_advance_tick\s*\(\s*\)/i;
const tickMigrations = readdirSync(migrationsRoot)
  .filter((name) => name.endsWith('.sql'))
  .sort()
  .filter((name) => definition.test(withoutSqlComments(readFileSync(join(migrationsRoot, name), 'utf8'))));
assert.ok(tickMigrations.length > 0, 'expected a migration defining run_phase_advance_tick');
const latestTickName = tickMigrations[tickMigrations.length - 1];
const latestTick = readFileSync(join(migrationsRoot, latestTickName), 'utf8');

function assertIdleGate(source: string): void {
  const uncommented = withoutSqlComments(source);
  assert.match(uncommented, definition, 'scheduler definition must exist');
  const definitions = Array.from(uncommented.matchAll(
    /(?:^|\n)\s*create\s+(?:or\s+replace\s+)?function\s+public\.run_phase_advance_tick\s*\(\s*\)[\s\S]*?\bas\s+(\$[a-zA-Z_0-9]*\$)([\s\S]*?)\1\s*;/gi,
  ));
  assert.ok(definitions.length > 0, 'expected dollar-quoted scheduler function body');
  const body = definitions[definitions.length - 1][2];
  const begin = body.search(/\bbegin\b/i);
  assert.ok(begin >= 0, 'expected scheduler BEGIN');
  const statements = body.slice(begin);
  // The live-match query, assignment and actual RETURN must be first in BEGIN;
  // a missing or commented-out gate is not a negative index that can pass.
  const gate = statements.match(/^begin\s+select\s+exists\s*\(\s*select\s+1\s+from\s+mafia\.matches\s+where\s+status\s+not\s+in\s*\(\s*'aborted'\s*,\s*'ended'\s*\)\s*\)\s+into\s+has_live_match\s*;\s*if\s+not\s+has_live_match\s+then\s+return\s*;\s*end\s+if\s*;/i);
  assert.ok(gate, 'scheduler must query live matches, assign the result and return on idle before other statements');
  const posts = Array.from(statements.matchAll(/\bnet\.http_post\s*\(/gi));
  assert.equal(posts.length, 2, 'expected both scheduler HTTP requests');
  assert.ok(posts.every((post) => post.index! >= gate[0].length), 'every HTTP request must follow the idle gate');
}

assertIdleGate(latestTick);

// The PG fixture applies this migration. Fail rather than silently validate
// an old function when another migration supersedes it.
const dbFixture = readFileSync(join(process.cwd(), 'tests', 'regression', 'gomdori-invocation-budget-db.sql'), 'utf8');
assert.ok(dbFixture.split(/\r?\n/).some((line) => line.trim() === '\\ir ../../supabase/migrations/' + latestTickName),
  'isolated PostgreSQL fixture must apply the newest scheduler definition');

const gateBlock = /if not has_live_match then\s*return;\s*end if;/i;
const mutations = [
  ['removed gate', latestTick.replace(gateBlock, '')],
  ['missing return', latestTick.replace(gateBlock, 'if not has_live_match then null; end if;')],
  ['commented gate', latestTick.replace(gateBlock, '/* $& */')],
  ['line-commented gate', latestTick.replace(gateBlock, (block) => block.split('\n').map((line) => '-- ' + line).join('\n'))],
  ['missing assignment', latestTick.replace(/\)\s+into\s+has_live_match\s*;/i, ');')],
  ['request before gate', latestTick.replace(/\bbegin\b/i, "begin\n  perform net.http_post(url := 'https://gomdori.invalid');")],
  ['missing request', latestTick.replace(/perform\s+net\.http_post\s*\([\s\S]*?\);/i, '')],
  ['wrong predicate', latestTick.replace("status not in ('aborted', 'ended')", "status in ('aborted', 'ended')")],
] as const;
for (const [name, mutated] of mutations) {
  assert.notEqual(mutated, latestTick, 'test mutation must change the actual source: ' + name);
  assert.throws(() => assertIdleGate(mutated), assert.AssertionError, 'must reject: ' + name);
}

console.log('Results: heartbeat/GC and latest gate assertions passed; 8/8 negative gate mutations rejected.');
