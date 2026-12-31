import pg from 'pg';
import {createCipheriv,createHash,randomBytes} from 'node:crypto';
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
const {Client}=pg;
const socket=process.env.FIXTURE_SOCKET;
assert(socket?.startsWith('/tmp/hr286-pg17.') && !process.env.DATABASE_URL, 'fixture only; do not point at any real DB');
const roles=['anon','authenticated','service_role'];
const tables=['muel_admin_oauth_transactions','muel_admin_sessions','muel_admin_settings'];
const ops=['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER','MAINTAIN'];
let passes=0;
const pass=(label)=>{passes++;console.log('PASS',label)};
const clients=new Set();
const connect=async(database,user='supabase_admin',application_name='mue136-fixture')=>{const c=new Client({host:socket,port:5432,database,user,application_name});await c.connect();clients.add(c);return c};
const close=async(c)=>{await c.end();clients.delete(c)};
const q=async(c,sql,values)=>await c.query(sql,values);
const one=async(c,sql,values)=>(await q(c,sql,values)).rows[0];
const denied=async(c,sql,code='42501')=>{try{await q(c,sql);assert.fail('unexpectedly allowed '+sql)}catch(e){assert.equal(e.code,code,e.message)}};
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function waitForLock(observer, blockerPid, waiterPid){for(let i=0;i<100;i++){const row=await one(observer,'select $1::int=any(pg_blocking_pids($2::int)) as blocked',[blockerPid,waiterPid]);if(row.blocked)return;await sleep(20)}throw Error('missing expected lock barrier')}
const init=await connect('postgres');
try{
const ver=await one(init,"select version() version,current_setting('max_connections') max_connections");console.log(JSON.stringify(ver));assert.equal(ver.max_connections,'60');assert.match(ver.version,/PostgreSQL 17\.6/);pass('native PG17.6 and max_connections 60');
await q(init,`create role postgres login inherit bypassrls; create role anon nologin inherit; create role authenticated nologin inherit; create role service_role nologin inherit bypassrls; create role authenticator login noinherit; grant anon, authenticated, service_role to authenticator with inherit false; grant anon, authenticated, service_role to authenticator with set true; grant anon, authenticated, service_role, authenticator to postgres with admin true; grant anon, authenticated, service_role, authenticator to postgres with inherit true; grant anon, authenticated, service_role, authenticator to postgres with set true; grant pg_monitor, pg_signal_backend, pg_read_all_data, pg_create_subscription to postgres with admin true;`);
// Only roles relevant to admin surface. Unrelated platform roles excluded.
const memberships=await q(init,`select m.rolname member,g.rolname granted, a.inherit_option inherit,a.set_option "set",a.admin_option admin from pg_auth_members a join pg_roles m on m.oid=a.member join pg_roles g on g.oid=a.roleid where m.rolname in ('postgres','authenticator') and g.rolname in ('anon','authenticated','service_role','authenticator') order by 1,2`);assert.equal(memberships.rowCount,7);for(const row of memberships.rows){assert(row.set);assert.equal(row.inherit,row.member==='postgres');assert.equal(row.admin,row.member==='postgres')}pass('synthetic relevant membership inheritance, SET and ADMIN flags');
for(const creator of ['postgres','supabase_admin']){
 const name='fixture_'+creator;await q(init,`create database ${name} owner postgres`);const observer=await connect(name);await q(observer,`grant usage on schema public to anon,authenticated,service_role,authenticator; grant create on schema public to postgres;`);
 for(const owner of ['postgres','supabase_admin']){
  await q(observer,`alter default privileges for role ${owner} in schema public grant all on tables to anon,authenticated,service_role${owner==='supabase_admin'?',postgres':''}; alter default privileges for role ${owner} in schema public grant execute on functions to anon,authenticated,service_role${owner==='supabase_admin'?',postgres':''}; alter default privileges for role ${owner} in schema public grant all on sequences to anon,authenticated,service_role${owner==='supabase_admin'?',postgres':''};`);
 }
 const owner=await connect(name,creator);
 for(const f of ['005_admin_settings.sql','006_admin_auth_sessions.sql'])await q(owner,readFileSync(f,'utf8'));
 const owners=await q(observer,`select relname,pg_get_userbyid(relowner) owner from pg_class where relname=any($1::text[])`,[tables]);assert.equal(owners.rowCount,3);assert(owners.rows.every(x=>x.owner===creator));pass(creator+' objects actually created by specified role');
 for(const t of tables){assert.equal((await one(observer,`select has_table_privilege('anon',$1,'TRUNCATE') v`,['public.'+t])).v,true)}pass(creator+' permissive default ACL baseline');
 await q(owner,readFileSync('candidate-acl-retention.sql','utf8'));
 const auth=await connect(name,'authenticator');
 for(const t of tables){for(const role of ['anon','authenticated','authenticator']){for(const op of ops){assert.equal((await one(observer,'select has_table_privilege($1,$2,$3) v',[role,'public.'+t,op])).v,false,`${creator}/${role}/${t}/${op}`)}}const row=await one(observer,"select relrowsecurity r,(select count(*)::int from pg_policy where polrelid=c.oid) policies from pg_class c where oid=$1::regclass",['public.'+t]);assert.deepEqual(row,{r:true,policies:0})}pass(creator+' effective grants 3 tables x 3 roles x 8 ops denied + RLS/no policies');
 for(const role of ['anon','authenticated','service_role','authenticator']){
  if(role!=='authenticator')await q(auth,'SET ROLE '+role);
  if(role==='service_role'){
   assert.equal((await one(auth,"select has_function_privilege(current_user,'public.cleanup_muel_admin_auth_expired()','execute') ok")).ok,true);
   for(const t of tables){await denied(auth,'truncate public.'+t)}
  }else{
   for(const t of tables){await denied(auth,'select * from public.'+t);await denied(auth,'truncate public.'+t)}
   await denied(auth,'select * from public.cleanup_muel_admin_auth_expired()');
  }
  await denied(auth,'select public.touch_muel_admin_settings_updated_at()');
  await q(auth,'RESET ROLE');
 }
 for(const f of ['touch_muel_admin_settings_updated_at()','cleanup_muel_admin_auth_expired()']){const a=await one(observer,`select count(*)::int n from pg_proc p, lateral aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a where p.oid=$1::regprocedure and a.grantee=0 and a.privilege_type='EXECUTE'`,['public.'+f]);assert.equal(a.n,0)}pass(creator+' authenticator SET ROLE enforcement and PUBLIC cleanup/trigger EXECUTE revoked');
 // PostgreSQL ordinary connections, not pglite. Access and cleanup use same server role, separate sessions.
 const A=await connect(name,'authenticator','fixture-A'),B=await connect(name,'authenticator','fixture-B');
 for(const c of [A,B]){await q(c,"set role service_role; set lock_timeout='1500ms'; set statement_timeout='5s'")}
 const pids=await Promise.all([A,B].map(c=>one(c,'select pg_backend_pid() pid')));assert.notEqual(pids[0].pid,pids[1].pid);
 await q(A,"insert into public.muel_admin_oauth_transactions (handle_hash,state_hash,payload,expires_at) values (repeat('a',64),repeat('b',64),'synthetic',now()+interval '4 min')");
 const consume="delete from public.muel_admin_oauth_transactions where handle_hash=repeat('a',64) and state_hash=repeat('b',64) and expires_at>now() returning payload";
 await q(A,'BEGIN');assert.equal((await q(A,consume)).rowCount,1);const rival=q(B,consume);await waitForLock(observer,pids[0].pid,pids[1].pid);await q(A,'COMMIT');assert.equal((await rival).rowCount,0);pass(creator+' two concurrent callback consumers exactly one obtains payload');
 // Bound payload/row caps separately. Candidate only enforces TTL, no payload/total cap.
 await q(A,"insert into public.muel_admin_oauth_transactions select lpad(to_hex(i),64,'0'),repeat('b',64),'synthetic',now()-interval '1 min',now()-interval '2 min' from generate_series(1,105)i; insert into public.muel_admin_sessions select lpad(to_hex(i),64,'0'),'synthetic',now()-interval '1 min',now()-interval '2 min' from generate_series(1,105)i; insert into public.muel_admin_sessions(session_id_hash,payload,expires_at) values (repeat('f',64),'synthetic',now()+interval '29 min')");
 // A holds one stale session row; B bounded delete waits but must time out and roll back the entire cleanup statement.
 await q(A,'BEGIN');await q(A,"delete from public.muel_admin_sessions where session_id_hash=lpad(to_hex(1),64,'0')");
 const fail=q(B,'select * from public.cleanup_muel_admin_auth_expired()').then(result=>({result}),error=>({error}));
 await waitForLock(observer,pids[0].pid,pids[1].pid);
 const activity=await one(observer,`select count(*)::int n from pg_stat_activity where datname=current_database() and application_name='fixture-B' and backend_type='client backend'`);assert.equal(activity.n,1);
 const locks=await q(observer,`select distinct l.locktype,l.mode,coalesce(c.relname,'') relation,l.granted from pg_locks l left join pg_class c on c.oid=l.relation where l.pid=$1 and (l.locktype not in ('relation','extend','page','tuple') or c.relname=any($2::text[])) order by 1,2,3,4`,[pids[1].pid,tables]);console.log('LOCK TRACE',creator,JSON.stringify(locks.rows));assert(!locks.rows.some(x=>x.granted&&x.locktype==='relation'&&x.mode==='AccessExclusiveLock')); assert(locks.rows.some(x=>x.granted&&x.mode==='RowExclusiveLock'&&x.relation==='muel_admin_sessions'));
 const outcome=await fail;await q(A,'ROLLBACK');assert.equal(outcome.error?.code,'55P03',outcome.error?.message??'cleanup did not time out');
 for(const t of tables.slice(0,2))assert.equal((await one(observer,'select count(*)::int n from public.'+t+' where expires_at<=now()')).n,105);pass(creator+' contention observed: one cleanup backend, lock timeout 55P03, full rollback');
 // An independent active-session SELECT succeeds while cleanup transaction holds relation-level locks.
 await q(B,'BEGIN');const batch=await one(B,'select transactions_removed::int tx,sessions_removed::int ss from public.cleanup_muel_admin_auth_expired()');assert.deepEqual(batch,{tx:100,ss:100});assert.equal((await one(A,"select count(*)::int n from public.muel_admin_sessions where session_id_hash=repeat('f',64)")).n,1);await q(B,'COMMIT');
 for(const expected of [5,0])assert.deepEqual(await one(B,'select transactions_removed::int tx,sessions_removed::int ss from public.cleanup_muel_admin_auth_expired()'),{tx:expected,ss:expected});pass(creator+' bounded cleanup 100/5/0, active read under cleanup and retained session');
 await q(A,"insert into public.muel_admin_settings(guild_id,scope_type,scope_id,module_key,setting_key,value,updated_by) values ('111111111111111','guild','111111111111111','notifications','enabled','false','222222222222222'); update public.muel_admin_settings set value='true'");assert.equal((await one(A,'select value from public.muel_admin_settings')).value,true);pass(creator+' settings trigger works after EXECUTE revoke');

 // Only the new review-only candidate gate. No production numeric policy.
 await q(A,'delete from public.muel_admin_oauth_transactions; delete from public.muel_admin_sessions');
 await q(owner,readFileSync('candidate-admission.sql','utf8'));
 for(const role of ['anon','authenticated','authenticator','service_role']){
  for(const op of ops)assert.equal((await one(observer,"select has_table_privilege($1,'public.fixture_auth_cap',$2) v",[role,op])).v,false);
  assert.equal((await one(observer,"select has_function_privilege($1,'public.fixture_count_auth_cap()','EXECUTE') v",[role])).v,false);
 }
 await denied(A,'select * from public.fixture_auth_cap');
 await denied(A,'select public.fixture_count_auth_cap()');
 pass(creator+' synthetic counters protected from server/direct and client roles');
 const seal=(obj)=>{const iv=randomBytes(12);const c=createCipheriv('aes-256-gcm',createHash('sha256').update('fixture-only').digest(),iv);const body=Buffer.concat([c.update(JSON.stringify(obj),'utf8'),c.final()]);return [iv,c.getAuthTag(),body].map(x=>x.toString('base64url')).join('.')};
 const boundary=new Map();
 for(let i=0;i<300;i++){const payload=seal({name:'한글"\\\n',returnTo:'/admin/'+ 'x'.repeat(i)});const len=Buffer.byteLength(payload,'utf8');if(len===255||len===256)boundary.set(len,payload)}
 assert(boundary.has(255)&&boundary.has(256));
 const id=i=>i.toString(16).padStart(64,'0');
 for(const [table,key,kind,ttl] of [['muel_admin_oauth_transactions','handle_hash','tx','4 minutes'],['muel_admin_sessions','session_id_hash','ss','29 minutes']]){
  const full='public.'+table;const isTx=kind==='tx';
  const insert=(c,i,payload,expired=false,conflict=false)=>q(c,`insert into ${full}(${key},${isTx?'state_hash,':''}payload,expires_at,created_at) values ($1,${isTx?"repeat('b',64),":""}$2,${expired?"now()-interval '1 minute'":`now()+interval '${ttl}'`},${expired?"now()-interval '2 minutes'":"now()"}) ${conflict?'on conflict do nothing':''}`,[id(i),payload]);
  const state=async()=>{const c=(await one(observer,'select used from public.fixture_auth_cap where kind=$1',[kind])).used;const n=(await one(observer,'select count(*)::int n from '+full)).n;assert.equal(c,n);return n};
  const reject=async(p,sqlstate)=>{let error;try{await p}catch(e){error=e}assert.equal(error?.code,sqlstate,error?.message??'unexpected success')};
  await insert(A,1,boundary.get(255));await reject(insert(A,2,boundary.get(256)),'23514');
  // Raw UTF-8 non-ASCII payload 85*3=255; 86*3=258. Not a valid seal,
  // but DB byte boundary must reject directly supplied over-limit payload.
  await insert(A,2,'한'.repeat(85));await reject(insert(A,3,'한'.repeat(86)),'23514');assert.equal(await state(),2);
  await insert(A,2,'duplicate',false,true);assert.equal(await state(),2);
  await q(A,'BEGIN');await insert(A,3,'rollback');await q(A,'ROLLBACK');assert.equal(await state(),2);
  await insert(A,3,'expired still stored',true);assert.equal(await state(),3);
  await q(A,'BEGIN');await insert(A,4,'winner');const result=insert(B,5,'rival').then(ok=>({ok}),error=>({error}));
  await waitForLock(observer,pids[0].pid,pids[1].pid);await q(A,'COMMIT');
  assert.equal((await result).error?.code,'23514');assert.equal(await state(),4);
  await reject(insert(A,6,'full'),'23514');
  // Wrong-state/no-op deletion cannot release capacity.
  assert.equal((await q(A,`delete from ${full} where ${key}=$1`,[id(99)])).rowCount,0);assert.equal(await state(),4);
  // Rollback of a successful deletion must restore capacity.
  await q(A,'BEGIN');assert.equal((await q(A,`delete from ${full} where ${key}=$1`,[id(4)])).rowCount,1);await q(A,'ROLLBACK');assert.equal(await state(),4);
  // Scheduled invocation is not proven; this only invokes the existing bounded function.
  const removed=await one(B,'select transactions_removed::int tx,sessions_removed::int ss from public.cleanup_muel_admin_auth_expired()');
  assert.equal(removed[kind],1);assert.equal(await state(),3);await insert(A,7,'after cleanup');assert.equal(await state(),4);
  // Existing row conflict must not burn a slot even when full.
  await insert(A,7,'duplicate at cap',false,true);assert.equal(await state(),4);
  await q(A,'BEGIN');await q(A,`delete from ${full} where ${key}=$1`,[id(7)]);const d=q(B,`delete from ${full} where ${key}=$1`,[id(7)]);await waitForLock(observer,pids[0].pid,pids[1].pid);await q(A,'COMMIT');assert.equal((await d).rowCount,0);assert.equal(await state(),3);
  await q(A,'delete from '+full);assert.equal(await state(),0);
  // One statement attempting 5 actual inserts cannot partially commit.
  await reject(q(A,`insert into ${full}(${key},${isTx?'state_hash,':''}payload,expires_at) select lpad(to_hex(i),64,'0'),${isTx?"repeat('b',64),":""}'synth', now()+interval '${ttl}' from generate_series(1,5)i`),'23514');assert.equal(await state(),0);
  for(let i=1;i<=3;i++)await insert(A,i,'rr setup');
  await q(B,'BEGIN ISOLATION LEVEL REPEATABLE READ');await one(B,'select count(*) from '+full);
  await insert(A,4,'RR winner');
  await reject(insert(B,5,'RR rival'),'40001');await q(B,'ROLLBACK');assert.equal(await state(),4);
  await q(A,'delete from '+full);assert.equal(await state(),0);
  pass(creator+' '+kind+' sealed byte N/N+1, raw UTF8 byte cap, duplicate/rollback, expired counts, concurrent last slot winner, no-op and concurrent delete, bounded cleanup capacity, multirow atomic rejection, RR serialization');
 }

 await close(A);await close(B);await close(auth);await close(owner);await close(observer);
}
console.log('TOTAL PASS',passes);console.log('NOT TESTED: production ACL exhaustiveness, cron scheduling/idle cleanup, production numerical caps, settings aggregate caps, app cutover, live Discord or application deployment.');
} finally {for(const c of [...clients])await close(c).catch(()=>{})}
