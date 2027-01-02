import { preflight, jsonResponse } from "../_shared/cors.ts";
import { badRequest, conflict, forbidden, withErrorHandling } from "../_shared/errors.ts";
import { requireGameAuth } from "../_shared/jwt.ts";
import { getSupabaseAdmin } from "../_shared/supabase-admin.ts";
import { getMatch, readJsonObject, readRequiredString } from "../_shared/game.ts";

// match-remove-ai (ADR-005): 호스트가 로비에서 영입한 AI 용병을 내보낸다.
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
    const removeAll = body.all === true;
    const userId = removeAll ? null : readRequiredString(body, "userId");

    const match = await getMatch(matchId);
    if (match.status !== "lobby") {
      throw conflict("invalid_status", "로비 상태에서만 AI를 내보낼 수 있습니다.");
    }
    if (match.hostUserId !== claims.sub) {
      throw forbidden("not_host", "방장만 AI를 내보낼 수 있습니다.");
    }

    const supabase = getSupabaseAdmin();

    const { data: removed, error } = await supabase.rpc("remove_mercenaries", {
      p_match_id: matchId, p_actor_id: claims.sub, p_user_id: userId,
    });
    if (error) throw error;
    if (!removed) throw badRequest("not_ai_player", "내보낼 수 있는 AI 참가자가 아닙니다.");
    return jsonResponse({ success: true, removed }, { origin });
  });
});
