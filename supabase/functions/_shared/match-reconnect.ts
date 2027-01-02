// Read-only reconnect: instance IDs are launch-specific hints; channel and
// authenticated membership are the fence. Never create or join a running match.
export const LIVE_STATUSES = ["role_assign", "night", "night_suspect", "night_deduce", "night_resolve", "day", "vote", "verdict"] as const;
export const OPEN_STATUSES = ["lobby", ...LIVE_STATUSES];
export type ReconnectQuery = { userId: string; channelId: string; instanceId: string | null; liveOnly: boolean };
export type ReconnectRow = Record<string, unknown>;
export class ReconnectConflict extends Error {}

export async function resolveReconnect(
  userId: string,
  channelId: string,
  instanceId: string | null,
  lookup: (query: ReconnectQuery) => Promise<ReconnectRow[]>,
): Promise<ReconnectRow | null> {
  if (!userId || !channelId) throw new ReconnectConflict("Missing authenticated channel.");
  async function unique(instance: string | null, liveOnly: boolean) {
    const rows = await lookup({userId, channelId, instanceId: instance, liveOnly});
    if (rows.length > 1) throw new ReconnectConflict("Multiple active matches. Reopen the original Activity.");
    if (!rows.length) return null;
    const row = rows[0];
    const statuses: readonly string[] = liveOnly ? LIVE_STATUSES : OPEN_STATUSES;
    const membership = row.match_players;
    if (typeof row.id !== "string" || row.context_type !== "discord_voice" ||
        row.context_id !== channelId || (instance && row.instance_id !== instance) ||
        row.ended_at !== null || typeof row.status !== "string" || !statuses.includes(row.status) ||
        !Array.isArray(membership) || membership.length !== 1 ||
        membership[0]?.user_id !== userId) {
      throw new ReconnectConflict("Match membership or context could not be verified.");
    }
    return row;
  }
  // Keep exact-instance lobby and live resumes. An older client without an
  // instance can only resolve a unique open match in its channel.
  const exact = await unique(instanceId, false);
  if (exact || !instanceId) return exact;
  // Fresh Activity launch: only an existing running match may be resumed.
  // Never silently switch to some other lobby in the same channel.
  return unique(null, true);
}
