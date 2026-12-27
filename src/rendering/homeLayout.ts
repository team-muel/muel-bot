import { DiscordAPIError } from 'discord.js';
import { APPROVED_HOME_GUILD, APPROVED_HOME_CHANNEL } from '../memberLeft.js';

/** Explicit opt-in, exact Home destination. Never infer scope from a guild name. */
type Env = Readonly<Record<string, string | undefined>>;
export type LayoutMode = 'off' | 'shadow' | 'on';
export type Destination = { guildId?: string | null; channelId?: string | null };
const snowflake = (value: string | undefined): value is string => Boolean(value && /^[1-9][0-9]{16,19}$/.test(value));

export function homeLayoutMode(destination: Destination, env: Env = process.env): LayoutMode {
  if (env.DISCORD_COMPONENTS_V2?.trim().toLowerCase() === 'off' || env.DISCORD_ADAPTIVE_LAYOUT?.trim().toLowerCase() === 'off') return 'off';
  const guildId = env.MUEL_MEMBER_LEFT_HOME_GUILD_ID?.trim();
  const channelId = env.MUEL_MEMBER_LEFT_HOME_CHANNEL_ID?.trim();
  if (!snowflake(guildId) || !snowflake(channelId) || guildId !== APPROVED_HOME_GUILD || channelId !== APPROVED_HOME_CHANNEL || destination.guildId !== guildId || destination.channelId !== channelId) return 'off';
  return env.DISCORD_ADAPTIVE_HOME_ENABLED === 'true' ? 'on' : 'shadow';
}

export type LayoutSize = { components: number; textCharacters: number };
/** Count nested Collapsible items; galleries/options are data, not components. */
export function measureLayout(value: unknown): LayoutSize {
  const result: LayoutSize = { components: 0, textCharacters: 0 };
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) { node.forEach(visit); return; }
    if (!node || typeof node !== 'object') return;
    const record = node as Record<string, unknown>;
    if (typeof record.toJSON === 'function') { visit(record.toJSON()); return; }
    if (typeof record.type === 'number') result.components++;
    if (typeof record.content === 'string') result.textCharacters += record.content.length;
    visit(record.components); visit(record.accessory); visit(record.component);
    if (Array.isArray(record.items)) for (const item of record.items) {
      if (item && typeof item === 'object') visit((item as { components?: unknown }).components);
    }
  };
  visit(value);
  return result;
}

type Trial = { usable: boolean; size?: LayoutSize };
type Outcome = 'accepted' | 'uncertain' | 'refused_then_accepted' | 'refused_then_uncertain';
export type WikiLayoutObservation = { mode: LayoutMode; trial: Trial; outcome: Outcome; actual: 'fixed' | 'collapsible' };

/** Only an explicit 400 proves the adaptive edit was refused. Never retry an
 * uncertain edit using a new payload. All results stay in the same original
 * ephemeral response. Logging is deliberately content-free. */
export async function deliverWikiLayout<T, P extends { components: unknown }>(args: {
  mode: LayoutMode;
  fixed: () => P;
  candidate?: () => P;
  edit: (payload: P) => Promise<T>;
  observe?: (record: WikiLayoutObservation) => void;
}): Promise<T> {
  if (args.mode === 'off' || !args.candidate) return args.edit(args.fixed());
  let candidate: P | undefined;
  let trial: Trial = { usable: false };
  try {
    candidate = args.candidate();
    const size = measureLayout(candidate.components);
    if (size.components > 40 || size.textCharacters > 4000) throw new Error('candidate exceeds limits');
    trial = { usable: true, size };
  } catch { candidate = undefined; }
  const observe = (outcome: Outcome, actual: 'fixed' | 'collapsible') => {
    try { args.observe?.({ mode: args.mode, trial, outcome, actual }); } catch { /* observation cannot affect send */ }
  };
  let refused = false;
  if (args.mode === 'on' && candidate) {
    try {
      const result = await args.edit(candidate);
      observe('accepted', 'collapsible');
      return result;
    } catch (error) {
      if (!(error instanceof DiscordAPIError) || error.status !== 400) {
        observe('uncertain', 'collapsible');
        throw error;
      }
      refused = true;
    }
  }
  try {
    const result = await args.edit(args.fixed());
    observe(refused ? 'refused_then_accepted' : 'accepted', 'fixed');
    return result;
  } catch (error) {
    observe(refused ? 'refused_then_uncertain' : 'uncertain', 'fixed');
    throw error;
  }
}
