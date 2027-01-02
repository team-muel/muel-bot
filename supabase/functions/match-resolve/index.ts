import { preflight, jsonResponse } from "../_shared/cors.ts";
import { badRequest, withErrorHandling } from "../_shared/errors.ts";
import { requireGameAuth } from "../_shared/jwt.ts";
import {
  findMyActiveMatch,
  readJsonObject,
} from "../_shared/game.ts";

// Resolve an open match for the caller's Discord Activity context.
// Authenticated member + Discord channel are required; exact instance is preferred.
// A fresh instance can resume a unique existing running match in that channel.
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
    const instanceId =
      typeof body.instanceId === "string" && body.instanceId.trim() ? body.instanceId.trim() : null;
    const discordChannelId =
      typeof body.discordChannelId === "string" && body.discordChannelId.trim()
        ? body.discordChannelId.trim()
        : null;

    if (!discordChannelId) {
      throw badRequest("missing_field", "discordChannelId 가 필요합니다.");
    }

    const match = await findMyActiveMatch(claims.sub, discordChannelId, instanceId);

    return jsonResponse(match, { origin });
  });
});
