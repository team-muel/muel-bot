import pg from 'pg';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const socket=process.env.FIXTURE_SOCKET;
assert(socket?.startsWith('/tmp/hr286-pg17.')&&!process.env.DATABASE_URL,'isolated fixture only');
const clients=new Set();
const open=async(db,user='supabase_admin')=>{const c=new pg.Client({host:socket,port:5432,database:db,user,application_name:'mue136-scoped-fixture'});await c.connect();clients.add(c);return c};
const close=async(c)=>{await c.end();clients.delete(c)};
const q=async(c,s,v)=>c.query(s,v);
const one=async(c,s,v)=>(await q(c,s,v)).rows[0];
const deny=async(c,s,code,v)=>{await assert.rejects(q(c,s,v),e=>e.code===code,'expected '+code)};
const pause=ms=>new Promise(r=>setTimeout(r,ms));
let passed=0;
const pass=s=>{passed++; console.log('PASS',s)};
const inputs={
 pending:{table:'muel_admin_oauth_transactions',id:'handle_hash',limit:4096,scope:4,globalCode:'MUA03',scopeCode:'MUA04',byteCode:'MUA01',duration:4},
 session:{table:'muel_admin_sessions',id:'session_id_hash',limit:8192,scope:2,globalCode:'MUA05',scopeCode:'MUA06',byteCode:'MUA02',duration:29}
};
const hash=i=>i.toString(16).padStart(64,'0');
const state=hash(9999);
const call=(c,k,i,scope,body='synthetic')=>k==='pending'
 ? q(c,"select fixture_auth_api.admit_pending($1,$2,$3,$4,now()+interval '4 minutes') admitted",[hash(i),state,body,scope])
 : q(c,"select fixture_auth_api.admit_session($1,$2,$3,now()+interval '29 minutes') admitted",[hash(i),body,scope]);
async function success(c,k,i,s,b){assert.equal((await call(c,k,i,s,b)).rows[0].admitted,true)}
async function duplicate(c,k,i,s,b){assert.equal((await call(c,k,i,s,b)).rows[0].admitted,false)}
async function reject(c,k,i,s,code,b){await assert.rejects(call(c,k,i,s,b),e=>e.code===code,'expected '+code)}
async function count(o,k,n){const {table}=inputs[k];assert.equal((await one(o,'select count(*)::int n from public.'+table)).n,n);assert.equal((await one(o,'select used from fixture_auth_private.global_count where kind=$1',[k])).used,n);assert.equal((await one(o,'select coalesce(sum(used),0)::int n from fixture_auth_private.scope_count where kind=$1',[k])).n,n);assert.equal((await one(o,'select count(*)::int n from fixture_auth_private.scope_count where kind=$1 and used<=0',[k])).n,0)}
async function clear(a,o,k){await q(a,'delete from public.'+inputs[k].table);await count(o,k,0);assert.equal((await one(o,'select count(*)::int n from fixture_auth_private.scope_count where kind=$1',[k])).n,0)}
async function waitBlocked(o,a,b){const pa=(await one(a,'select pg_backend_pid() n')).n; // a is not blocked
 for(let i=0;i<100;i++){const row=await one(o,'select $1::int=any(pg_blocking_pids($2::int)) b',[pa,b]);if(row.b)return;await pause(20)}throw Error('expected concurrent lock barrier missing')}
async function race(o,a,b,k,i,j,sa,sb,code){const pid=(await one(b,'select pg_backend_pid() n')).n;await q(a,'BEGIN');await success(a,k,i,sa);const competing=call(b,k,j,sb).then(r=>({r}),e=>({e}));await waitBlocked(o,a,pid);await q(a,'COMMIT');const result=await competing;assert.equal(result.e?.code,code,result.e?.message??'unexpected second admission')}
const init=await open('postgres');
try{
 const ver=await one(init,"select version() version,current_setting('max_connections') max");
 assert.match(ver.version,/PostgreSQL 17\.6/);assert.equal(ver.max,'60');console.log(ver);
 await q(init,"create role postgres login inherit bypassrls; create role anon nologin inherit; create role authenticated nologin inherit; create role service_role nologin inherit bypassrls; create role authenticator login noinherit; grant anon,authenticated,service_role to authenticator with inherit false; grant anon,authenticated,service_role to authenticator with set true; grant anon,authenticated,service_role,authenticator to postgres with admin true;");
 for(const creator of ['postgres','supabase_admin']){
  const db='scoped_'+creator;await q(init,'create database '+db+' owner postgres');
  const o=await open(db),owner=await open(db,creator);
  await q(o,'grant usage on schema public to anon,authenticated,service_role,authenticator; grant create on schema public to postgres');
  for(const cr of ['postgres','supabase_admin'])await q(o,'alter default privileges for role '+cr+' in schema public grant all on tables to anon,authenticated,service_role; alter default privileges for role '+cr+' in schema public grant execute on functions to anon,authenticated,service_role');
  for(const name of ['005_admin_settings.sql','006_admin_auth_sessions.sql','candidate-acl-retention.sql','candidate-scoped-admission.sql'])await q(owner,readFileSync(name,'utf8'));
  const a=await open(db,'authenticator'),b=await open(db,'authenticator');
  for(const c of [a,b])await q(c,"set role service_role; set lock_timeout='3s'; set statement_timeout='8s'");
  const auth=await open(db,'authenticator');
  for(const role of ['anon','authenticated','authenticator']){
   if(role!=='authenticator')await q(auth,'SET ROLE '+role);
   await deny(auth,"select fixture_auth_api.admit_pending('x','x','x','fixture-x',now())",'42501');
   await deny(auth,'select * from fixture_auth_private.global_count','42501');
   await q(auth,'RESET ROLE');
  }
  for(const k of Object.keys(inputs)){
   const d=inputs[k],t='public.'+d.table;
   await deny(a,'insert into '+t+' default values','42501');
   await deny(a,'update '+t+" set fixture_scope='fixture-bypass'",'42501');
   await deny(a,'truncate '+t,'42501');
   await deny(a,'select fixture_scope from '+t,'42501');
   await deny(a,'select * from fixture_auth_private.scope_count','42501');
   pass(creator+' '+k+' direct INSERT/UPDATE/TRUNCATE/scope read denied; unauthorized RPC/counters denied');
   await reject(a,k,1,'not-a-fixture','MUA07');
   await success(a,k,1,'fixture-bytes','x'.repeat(d.limit));
   await reject(a,k,2,'fixture-bytes',d.byteCode,'x'.repeat(d.limit+1));
   await reject(a,k,3,'fixture-bytes',d.byteCode,'가'.repeat(Math.floor(d.limit/3)+1));
   // Independent DB CHECK even for creator bypass of API (synthetic admin only).
   const insert=k==='pending'
    ? "insert into "+t+"(handle_hash,state_hash,payload,expires_at,fixture_scope) values($1,$2,$3,now()+interval '4 minutes','fixture-dbcheck')"
    : "insert into "+t+"(session_id_hash,payload,expires_at,fixture_scope) values($1,$2,now()+interval '29 minutes','fixture-dbcheck')";
   await deny(owner,insert,'23514',k==='pending'?[hash(4),state,'x'.repeat(d.limit+1)]:[hash(4),'x'.repeat(d.limit+1)]);
   await count(o,k,1);await duplicate(a,k,1,'fixture-other');await count(o,k,1);
   await deny(owner,'update '+t+" set fixture_scope='fixture-new'",'MUA08');await deny(owner,'truncate '+t,'MUA08');await count(o,k,1);await clear(a,o,k);
   pass(creator+' '+k+' exact byte boundary, UTF8 overage, distinct typed byte error, independent CHECK and duplicate no burn');
   for(let i=1;i<d.scope;i++)await success(a,k,i,'fixture-same');
   await race(o,a,b,k,20,21,'fixture-same','fixture-same',d.scopeCode);
   await count(o,k,d.scope);
   // scope denial must roll back attempted global charge, and no active eviction.
   assert.equal((await one(o,'select count(*)::int n from '+t+' where '+d.id+'=$1',[hash(20)])).n,1);
   await reject(a,k,22,'fixture-same',d.scopeCode);
   await count(o,k,d.scope);await duplicate(a,k,20,'fixture-same');await count(o,k,d.scope);
   await clear(a,o,k);pass(creator+' '+k+' concurrent last scoped slot: exactly one winner, no eviction, no charge for duplicates');
   for(let i=1;i<=63;i++)await success(a,k,i,'fixture-'+i);
   await race(o,a,b,k,100,101,'fixture-last','fixture-otherlast',d.globalCode);
   await count(o,k,64);await reject(a,k,102,'fixture-another',d.globalCode);await duplicate(a,k,100,'fixture-last');
   await count(o,k,64);
   // A failed mutation inside an explicit transaction restores all counters.
   await q(a,'BEGIN');assert.equal((await q(a,'delete from '+t+' where '+d.id+'=$1',[hash(100)])).rowCount,1);
   await success(a,k,103,'fixture-replacement');await q(a,'ROLLBACK');await count(o,k,64);
   assert.equal((await one(o,'select count(*)::int n from '+t+' where '+d.id+'=$1',[hash(100)])).n,1);
   assert.equal((await one(o,'select count(*)::int n from '+t+' where '+d.id+'=$1',[hash(103)])).n,0);
   await clear(a,o,k);
   pass(creator+' '+k+' 63→64 concurrent global slot, typed global refusal, duplicate at full, rollback and no active eviction');
   // Expired physical rows count until committed removal. Test seeds are privileged
   // historical rows, not a client-supplied created_at path.
   for(let i=1;i<=63;i++)await success(a,k,i,'fixture-'+i);
   if(k==='pending')await q(owner,"insert into "+t+"(handle_hash,state_hash,payload,expires_at,created_at,fixture_scope) values($1,$2,'expired',now()-interval '1 minute',now()-interval '2 minutes','fixture-expired')",[hash(100),state]);
   else await q(owner,"insert into "+t+"(session_id_hash,payload,expires_at,created_at,fixture_scope) values($1,'expired',now()-interval '1 minute',now()-interval '2 minutes','fixture-expired')",[hash(100)]);
   await count(o,k,64);await reject(a,k,101,'fixture-new',d.globalCode);
   await q(a,'BEGIN');await q(a,"select * from public.cleanup_muel_admin_auth_expired()");await q(a,'ROLLBACK');await count(o,k,64);
   const result=await one(a,"select * from public.cleanup_muel_admin_auth_expired()");
   assert.equal(Number(result[k==='pending'?'transactions_removed':'sessions_removed']),1);
   await count(o,k,63);await success(a,k,101,'fixture-new');await count(o,k,64);
   // Incorrect/no-op deletion does not free capacity.
   assert.equal((await q(a,'delete from '+t+' where '+d.id+'=$1',[hash(800)])).rowCount,0);await count(o,k,64);
   await clear(a,o,k);
   pass(creator+' '+k+' physical expiry counts until committed bounded cleanup; rollback/no-op deletion free no slot');
   // Creator-only synthetic multi-row insertion rollback (direct service unavailable):
   for(let i=1;i<=63;i++)await success(a,k,i,'fixture-'+i);
   const multi=k==='pending'
    ? "insert into "+t+"(handle_hash,state_hash,payload,expires_at,fixture_scope) values($1,$3,'a',now()+interval '4 minutes','fixture-multi1'),($2,$3,'b',now()+interval '4 minutes','fixture-multi2')"
    : "insert into "+t+"(session_id_hash,payload,expires_at,fixture_scope) values($1,'a',now()+interval '29 minutes','fixture-multi1'),($2,'b',now()+interval '29 minutes','fixture-multi2')";
   await deny(owner,multi,d.globalCode,k==='pending'?[hash(100),hash(101),state]:[hash(100),hash(101)]);
   await count(o,k,63);await clear(a,o,k);
   pass(creator+' '+k+' creator multi-row final-slot failure rolls back whole statement and both counters');
   // Counter corruption yields separate invariant refusal, then transaction rollback.
   await success(a,k,1,'fixture-invariant');
   await q(owner,'BEGIN');await q(owner,'delete from fixture_auth_private.scope_count where kind=$1',[k]);
   await deny(owner,'delete from '+t+' where '+d.id+'=$1','MUA08',[hash(1)]);
   await q(owner,'ROLLBACK');await count(o,k,1);await clear(a,o,k);
   pass(creator+' '+k+' separate invariant error and rollback');
   await success(a,k,1,'fixture-delete');
   if(k==='pending'){assert.equal((await q(a,'delete from '+t+' where handle_hash=$1 and state_hash=$2 returning payload',[hash(1),hash(800)])).rowCount,0);await count(o,k,1)}
   const del='delete from '+t+' where '+d.id+'=$1'; const bp=(await one(b,'select pg_backend_pid() n')).n;
   await q(a,'BEGIN');assert.equal((await q(a,del,[hash(1)])).rowCount,1);
   const second=q(b,del,[hash(1)]).then(r=>({r}),e=>({e}));await waitBlocked(o,a,bp);await q(a,'COMMIT');
   assert.equal((await second).r?.rowCount,0);await count(o,k,0);pass(creator+' '+k+' concurrent same-row deletion frees global and scope once');
  }
  for(const c of [auth,a,b,owner,o])await close(c);
 }
 console.log('TOTAL GROUP PASS',passed);
}finally{for(const c of clients)await c.end().catch(()=>{});}
