// MUE-85 — Supabase Edge Function invocation budget guards.
//
// Two structural invariants keep the Gomdori scheduler from burning the
// organization's invocation quota while nothing is being played:
//   1. match-heartbeat must be a pure last_seen refresh (no lobby GC fan-out).
//   2. the pg_cron tick must gate its HTTP calls on the existence of a live
//      match, so an idle project produces zero scheduler invocations.
import assert from 'node:assert/strict';
import { verifyCronHeader } from '../../supabase/functions/_shared/cron-auth.ts';
import { createHash } from 'node:crypto';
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

// Broad discovery is deliberate: quoted identifiers, an unqualified target
// (whose search_path would need review), or a definition on the same line as
// another SQL statement must not leave the fixture pinned to an older migration.
// This is a conservative source guard, not a full SQL parser.
const candidatePattern = String.raw`\bcreate\s+(?:or\s+replace\s+)?function\s+(?:(?:"public"|public)\s*\.\s*)?(?:"run_phase_advance_tick"|run_phase_advance_tick)\s*\(\s*\)`;
const qualifiedPattern = String.raw`\bcreate\s+(?:or\s+replace\s+)?function\s+(?:"public"|public)\s*\.\s*(?:"run_phase_advance_tick"|run_phase_advance_tick)\s*\(\s*\)`;
const hasCandidate = (source: string): boolean =>
  new RegExp(candidatePattern, 'i').test(withoutSqlComments(source));
function newestTickMigration(names: string[], read: (name: string) => string): string {
  const migrations = names.filter((name) => name.endsWith('.sql')).sort()
    .filter((name) => hasCandidate(read(name)));
  assert.ok(migrations.length > 0, 'expected a migration defining run_phase_advance_tick');
  return migrations[migrations.length - 1];
}
const latestTickName = newestTickMigration(readdirSync(migrationsRoot),
  (name) => readFileSync(join(migrationsRoot, name), 'utf8'));
const latestTick = readFileSync(join(migrationsRoot, latestTickName), 'utf8');

function assertIdleGate(source: string): void {
  const uncommented = withoutSqlComments(source);
  const candidates = Array.from(uncommented.matchAll(new RegExp(candidatePattern, 'gi')));
  assert.ok(candidates.length > 0, 'scheduler definition must exist');
  const definitions = Array.from(uncommented.matchAll(new RegExp(
    qualifiedPattern + String.raw`[\s\S]*?\bas\s+(\$[a-zA-Z_0-9]*\$)([\s\S]*?)\1\s*;`, 'gi',
  )));
  assert.equal(definitions.length, candidates.length,
    'every candidate must be an explicitly public, dollar-quoted definition; review ambiguous or unsupported forms');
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
function assertFixtureMigration(fixture: string, latest: string): void {
  const includes = fixture.split(/\r?\n/).map((line) => line.trim()).filter((line) => /^\\i(?:r)?\s/.test(line));
  assert.deepEqual(includes, ['\\ir ../../supabase/migrations/' + latest],
    'isolated PostgreSQL fixture must apply exactly the newest scheduler definition');
}
const dbFixture = readFileSync(join(process.cwd(), 'tests', 'regression', 'gomdori-invocation-budget-db.sql'), 'utf8');
assertFixtureMigration(dbFixture, latestTickName);

// Prove discovery and fixture linkage for newer definitions that the original
// line-start/unquoted discovery would miss.
const newerName = '99999999999999_gate.sql';
const quoted = latestTick.replace(/create or replace function public\.run_phase_advance_tick\(\)/i,
  'CREATE OR REPLACE FUNCTION "public" . "run_phase_advance_tick" ()');
const sameLine = latestTick.replace(/create or replace function public\.run_phase_advance_tick\(\)/i,
  'select 1; CREATE OR REPLACE FUNCTION public.run_phase_advance_tick()');
for (const [variant, source] of [['quoted identifiers', quoted], ['same-line definition', sameLine]] as const) {
  assert.notEqual(source, latestTick, 'discovery mutation must change source: ' + variant);
  const read = (name: string) => name === newerName ? source : latestTick;
  const newest = newestTickMigration([newerName, latestTickName], read);
  assert.equal(newest, newerName, 'must discover newer ' + variant);
  assert.throws(() => assertFixtureMigration(dbFixture, newest), assert.AssertionError,
    'old fixture must not pass for newer ' + variant);
  const newFixture = dbFixture.replace(latestTickName, newest);
  assertFixtureMigration(newFixture, newest);
  assert.throws(() => assertFixtureMigration(newFixture + '\n\\ir ../../supabase/migrations/' + latestTickName, newest),
    assert.AssertionError, 'stale migration must not be applied after the newer definition');
  assertIdleGate(source);
  assert.throws(() => assertIdleGate(source.replace(/if not has_live_match then\s*return;\s*end if;/i, '')),
    assert.AssertionError, 'must reject missing gate in newer ' + variant);
}
assert.throws(() => assertIdleGate(latestTick + "\ncreate or replace function public.run_phase_advance_tick() returns void language sql as 'select null';"),
  assert.AssertionError, 'unsupported newer definition must not silently validate the previous one');
assert.throws(() => assertIdleGate(latestTick.replace(/function public\.run_phase_advance_tick\(\)/i, 'function run_phase_advance_tick()')),
  assert.AssertionError, 'unqualified candidate must fail closed');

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

console.log('Results: heartbeat/GC and latest gate assertions passed; 8/8 negative gate mutations rejected; quoted/same-line discovery, stale fixture and ambiguous definition checks passed.');

// MUE-53: focused contract checks (not a DB concurrency proof).
const aiSource = readFileSync(join(functionsRoot, 'match-ai-act', 'index.ts'), 'utf8');
const phaseSource = readFileSync(join(functionsRoot, 'phase-advance', 'index.ts'), 'utf8');
for (const source of [aiSource,phaseSource]) {
  assert.match(source, /verifyCronHeader\(req.headers.get\("x-cron-key"\)/);
  assert.match(source, /rpc\("verify_phase_advance_cron_digest", \{ p_digest: digest \}\).abortSignal\(signal\)/);
  assert.doesNotMatch(source, /PHASE_ADVANCE_CRON_SECRET/);
  assert.ok(source.indexOf('await verifyCronHeader') < source.indexOf('const supabase = getSupabaseAdmin();', source.indexOf('Deno.serve')));
}
const testHeader = 'a'.repeat(64); // synthetic only
let called = 0;
const expectedDigest = createHash('sha256').update(testHeader).digest('hex');
const verifying = async (digest: string) => {
  called += 1;
  assert.equal(digest, expectedDigest);
  assert.notEqual(digest, testHeader);
  return {data:true,error:null};
};
for (const invalid of [null,'','g'.repeat(64),'a'.repeat(63),'a'.repeat(65),'A'.repeat(64),testHeader+'\n']) {
  assert.equal(await verifyCronHeader(invalid,verifying),false);
}
assert.equal(called,0);
assert.equal(await verifyCronHeader(testHeader,verifying),true);
assert.equal(called,1);
assert.equal(await verifyCronHeader(testHeader,async()=>({data:false,error:null})),false);
assert.equal(await verifyCronHeader(testHeader,async()=>({data:true,error:new Error('synthetic')})),false);
assert.equal(await verifyCronHeader(testHeader,async()=>({data:'true',error:null})),false);
assert.equal(await verifyCronHeader(testHeader,async()=>{throw new Error('synthetic')}),false);
assert.equal(await verifyCronHeader(testHeader,async(_digest, signal)=>new Promise(resolve=>signal.addEventListener('abort',()=>resolve({data:true,error:null}))),10),false);

assert.match(aiSource, /allPlayers.filter\(\(p\) => p.is_ai\).length <= 3/);
const inviteSource = readFileSync(join(functionsRoot, 'match-invite-ai', 'index.ts'), 'utf8');
assert.match(inviteSource, /rpc\("invite_mercenaries"/);
const removeSource = readFileSync(join(functionsRoot, 'match-remove-ai', 'index.ts'), 'utf8');
assert.match(removeSource, /rpc\("remove_mercenaries"/);
const migration = readFileSync(join(migrationsRoot, '20270102100000_gomdori_solo_mercenaries.sql'), 'utf8');
assert.match(migration, /for update/i);
assert.match(migration, /revoke all on function mafia.invite_mercenaries\(uuid,uuid,integer\) from public,anon,authenticated/i);
for (const reason of ['manifest_execution','savage_roar','annihilation','deepsleep']) assert.ok(migration.includes(reason));

// Local dialogue: deterministic cap/pacing, public human context, no repeated text.
const { dialogueEnabled, planDialogue, DIALOGUE_LIMITS } = await import("../../supabase/functions/_shared/ai-dialogue.ts");
assert.equal(dialogueEnabled({}), true);
assert.equal(dialogueEnabled({aiDialogue:false}), false);
assert.equal(dialogueEnabled({aiDialogue:"true"}), false);
const seats = [{ user_id:"human", display_name:"Human", alive:true,is_ai:false }, ...Array.from({length:11}, (_,i)=>({user_id:"bot"+i,display_name:"용병 "+(i+1),alive:true,is_ai:true}))];
const epoch=Date.parse("2027-01-01T00:00:00Z");
type Chat = {sender_user_id:string,message:string,created_at:string};
const msg=(sender_user_id:string,message:string,ms:number): Chat=>({sender_user_id,message,created_at:new Date(epoch+ms).toISOString()});
const simulate=(multi:boolean,chatty:boolean)=>{
  const roster=multi?[...seats,{user_id:"human2",display_name:"Human 2",alive:true,is_ai:false}]:seats;
  const town:Chat[]=[];const spoken=new Set<string>();const times:number[]=[];const lines:string[]=[];
  for(let ms=0;ms<=180000;ms+=2000){
    if(chatty && ms%6000===0)town.push(msg("human","투표 근거부터 볼까요?",ms));
    const res=planDialogue(roster,town,spoken,2,epoch,epoch+ms);
    if(res){spoken.add(res.speaker);town.push(msg(res.speaker,res.line,ms));times.push(ms);lines.push(res.line);}
  }
  assert.equal(new Set(lines).size,lines.length);
  assert.ok(times.every((x,i)=>i===0||x-times[i-1]>=DIALOGUE_LIMITS.betweenMs));
  assert.ok(times.length<=3);
  return times;
};
assert.deepEqual(simulate(false,false),[26000,52000]);
assert.deepEqual(simulate(true,false),[26000]);
assert.equal(simulate(false,true).length,3);
assert.equal(simulate(true,true).length,3);
const secret="SECRET_SYNTHETIC_123";
const human=msg("human","용병 5 투표할까? "+secret,1000);
assert.equal(planDialogue(seats,[human],new Set(),1,epoch,epoch+3999),null);
const reply=planDialogue(seats,[human],new Set(),1,epoch,epoch+4000);
assert.equal(reply?.speaker,"bot4");
assert.match(reply?.line??"",/표|찬반/);
assert.ok(!reply?.line.includes(secret));
const noAiPrompt=planDialogue(seats,[msg("bot1","밤에 죽었어",0),human],new Set(),1,epoch,epoch+8000);
assert.equal(noAiPrompt?.line,reply?.line);
assert.equal(planDialogue(seats,[msg("unknown","용병 5",1000)],new Set(),1,epoch,epoch+4000),null);
const used=msg("bot4",reply!.line,4000);
assert.equal(planDialogue(seats,[human,used],new Set(["bot4"]),1,epoch,epoch+12000),null);
assert.doesNotMatch(aiSource,/generateChatLine/);
assert.match(aiSource,/eq\("channel", "town"\)/);
assert.match(aiSource,/rpc\("append_match_ai_dialogue"/);
console.log("Local public dialogue pacing tests passed.");
