import { preflight, jsonResponse } from "../_shared/cors.ts";
import { badRequest, conflict, forbidden, withErrorHandling } from "../_shared/errors.ts";
import { requireGameAuth } from "../_shared/jwt.ts";
import { getSupabaseAdmin } from "../_shared/supabase-admin.ts";
import {
  getMatch,
  readJsonObject,
  readRequiredString,
  toPlayerSummary,
} from "../_shared/game.ts";

// Host-only atomic mercenary admission; old one-player API remains supported.
Deno.serve((req: Request) => {
  return withErrorHandling(req, async () => {
    const origin = req.headers.get("Origin");
    const pre = preflight(req);
    if (pre) return pre;

    if (req.method !== "POST") {
      return jsonResponse(
        { error: { code: "method_not_allowed", message: "POST only." } },
        { status: 405, origin },
      );
    }

    const claims = await requireGameAuth(req);
    const body = readJsonObject(await req.json().catch(() => null));
    const matchId = readRequiredString(body, "matchId");
    const count = body.count === undefined ? 1 : body.count;
    if (typeof count !== "number" || !Number.isInteger(count) || count < 1 || count > 11) {
      throw badRequest("invalid_count", "count 는 1 이상의 정수여야 합니다.");
    }

    const match = await getMatch(matchId);
    if (match.status !== "lobby") {
      throw conflict("invalid_status", "로비 상태에서만 AI를 영입할 수 있습니다.");
    }
    if (match.hostUserId !== claims.sub) {
      throw forbidden("not_host", "방장만 AI를 영입할 수 있습니다.");
    }

    const supabase = getSupabaseAdmin();

    const { data: added, error } = await supabase.rpc("invite_mercenaries", {
      p_match_id: matchId, p_actor_id: claims.sub, p_count: count,
    });
    if (error) throw error;
    const players = ((added ?? []) as Record<string, unknown>[]).map(toPlayerSummary);
    if (!players.length) throw conflict("ai_limit", "빈자리 또는 영입 가능한 용병이 없습니다.");
    return jsonResponse({ player: players[0], players }, { origin });
  });
});
