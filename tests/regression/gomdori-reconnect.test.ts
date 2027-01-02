import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { LIVE_STATUSES, OPEN_STATUSES, resolveReconnect, type ReconnectQuery } from "../../supabase/functions/_shared/match-reconnect.ts";

type Fixture = { id: string; status: string; context_type: string; context_id: string; instance_id: string; ended_at: string | null; match_players: {user_id: string}[] };
const make = (id: string, options: Partial<Fixture> = {}): Fixture => ({id,status:"day",context_type:"discord_voice",context_id:"home",instance_id:"old",ended_at:null,match_players:[{user_id:"human"}],...options});
function fixture(rows: Fixture[], calls: ReconnectQuery[] = []) {
  return async (q: ReconnectQuery) => {
    calls.push(q);
    return rows.filter(r => r.context_type === "discord_voice" && r.context_id === q.channelId &&
      r.match_players.some(p=>p.user_id===q.userId) && r.ended_at === null &&
      (q.liveOnly ? [...LIVE_STATUSES] : OPEN_STATUSES).some(s=>s===r.status) &&
      (!q.instanceId || r.instance_id===q.instanceId)).slice(0,2);
  };
}
test("same instance reload, and new instance after reconnect", async () => {
  const row = make("active"), calls: ReconnectQuery[] = [];
  assert.equal(await resolveReconnect("human","home","old",fixture([row],calls)),row);
  assert.equal(calls.length,1);
  assert.equal(await resolveReconnect("human","home","new",fixture([row],calls)),row);
  assert.deepEqual(calls.slice(1).map(q=>[q.instanceId,q.liveOnly]),[["new",false],[null,true]]);
});
test("fallback excludes another member, channel, context, lobby, ended/aborted and closed dates", async () => {
  const bad = [
    make("otherUser",{match_players:[{user_id:"other"}]}),make("otherChannel",{context_id:"other"}),
    make("otherContext",{context_type:"toss_group"}),make("lobby",{status:"lobby"}),
    make("ended",{status:"ended"}),make("aborted",{status:"aborted"}),make("closed",{ended_at:"2027-01-02"})
  ];
  assert.equal(await resolveReconnect("human","home","new",fixture(bad)),null);
  assert.equal(await resolveReconnect("human","home","old",fixture([bad[1]])),null);
  const own=make("own");
  assert.equal(await resolveReconnect("human","home","new",fixture([...bad,own])),own);
});
test("ambiguity and transport errors fail closed", async () => {
  const rows=[make("a"),make("b",{instance_id:"older"})];
  await assert.rejects(resolveReconnect("human","home","new",fixture(rows)),/Multiple active matches/);
  await assert.rejects(resolveReconnect("human","home","old",fixture([make("a"),make("b")])),/Multiple active matches/);
  await assert.rejects(resolveReconnect("human","home",null,fixture(rows)),/Multiple active matches/);
  await assert.rejects(resolveReconnect("human","home","new",async()=>{throw new Error("DB failure")}),/DB failure/);
  await assert.rejects(resolveReconnect("human","","old",fixture(rows)),/Missing authenticated channel/);
  await assert.rejects(resolveReconnect("human","home","old",async()=>[make("bad",{context_id:"other"})]),/could not be verified/);
});
test("existing lobby exact and legacy unique are preserved, no arbitrary fallback lobby", async () => {
  const lobby=make("lobby",{status:"lobby"});
  assert.equal(await resolveReconnect("human","home","old",fixture([lobby])),lobby);
  assert.equal(await resolveReconnect("human","home",null,fixture([lobby])),lobby);
  assert.equal(await resolveReconnect("human","home","new",fixture([lobby])),null);
});
test("HTTP adapter passes authenticated sub and exact channel; server query projects only non-role fields", () => {
  const route=readFileSync("supabase/functions/match-resolve/index.ts","utf8");
  const shared=readFileSync("supabase/functions/_shared/game.ts","utf8").split("export async function findMyActiveMatch")[1].split("export async function getNextTableNumber")[0];
  assert.match(route,/requireGameAuth\(req\)/);
  assert.match(route,/if \(!discordChannelId\)/);
  assert.match(route,/findMyActiveMatch\(claims.sub, discordChannelId, instanceId\)/);
  for (const pattern of [/\.eq\("context_type", "discord_voice"\)/,/\.eq\("context_id", scope.channelId\)/,/\.eq\("match_players.user_id", scope.userId\)/,/\.is\("ended_at", null\)/,/\.in\("status", scope.liveOnly/,/query.limit\(2\)/]) assert.match(shared,pattern);
  const select=shared.match(/\.select\("([^"]+)"\)/)?.[1];
  assert.ok(select);
  assert.doesNotMatch(select,/\*|engine_state|role|faction/);
  assert.match(select,/match_players!inner\(user_id\)/);
});
