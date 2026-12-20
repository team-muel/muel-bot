/**
 * Wall-clock schedules for server posts ("오늘의 질문", recurring announcements).
 *
 * A rule is "these weekdays at HH:MM in this time zone". The scheduler only
 * ever asks two questions: which occurrence is due right now (the latest one
 * at or before `now`, if it is still inside the catch-up window), and when is
 * the next one (for previews). Calendar arithmetic is done on UTC dates and
 * converted with Intl, so time zones with DST also resolve correctly.
 */

export const DEFAULT_TIME_ZONE = 'Asia/Seoul';
/** bit 0 = Monday ... bit 6 = Sunday */
export const ALL_DAYS = 0b1111111;
export const WEEKDAYS = 0b0011111;
export const WEEKEND = 0b1100000;
export const DAY_LABELS = ['월', '화', '수', '목', '금', '토', '일'] as const;

export type WeeklyRule = {
  daysMask: number;
  hour: number;
  minute: number;
  timeZone: string;
};

export type ZonedParts = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  /** 0 = Monday ... 6 = Sunday */
  weekday: number;
};

export type Occurrence = {
  atMs: number;
  /** YYYY-MM-DD in the rule's time zone */
  dateKey: string;
  /** YYYY-MM-DDTHH:MM in the rule's time zone */
  key: string;
};

const WEEKDAY_INDEX: Record<string, number> = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 };
const formatters = new Map<string, Intl.DateTimeFormat>();

const formatterFor = (timeZone: string): Intl.DateTimeFormat => {
  let fmt = formatters.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      weekday: 'short',
    });
    formatters.set(timeZone, fmt);
  }
  return fmt;
};

export const isValidTimeZone = (timeZone: string): boolean => {
  try {
    formatterFor(timeZone);
    return true;
  } catch {
    return false;
  }
};

export const zonedParts = (ms: number, timeZone: string): ZonedParts => {
  const parts: Record<string, string> = {};
  for (const part of formatterFor(timeZone).formatToParts(new Date(ms))) parts[part.type] = part.value;
  const hour = Number(parts.hour) % 24;
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour,
    minute: Number(parts.minute),
    weekday: WEEKDAY_INDEX[parts.weekday ?? ''] ?? 0,
  };
};

const pad = (n: number): string => String(n).padStart(2, '0');

export const dateKeyOf = (p: Pick<ZonedParts, 'year' | 'month' | 'day'>): string =>
  `${p.year}-${pad(p.month)}-${pad(p.day)}`;

/** Offset (local - UTC) in ms at the given instant, minute precision. */
const offsetAt = (ms: number, timeZone: string): number => {
  const floored = ms - (((ms % 60_000) + 60_000) % 60_000);
  const p = zonedParts(floored, timeZone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - floored;
};

/** The instant at which the given local wall-clock time occurs. */
export const zonedToInstant = (
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): number => {
  const asUtc = Date.UTC(year, month - 1, day, hour, minute);
  const first = asUtc - offsetAt(asUtc, timeZone);
  return asUtc - offsetAt(first, timeZone);
};

const occurrenceOnDay = (rule: WeeklyRule, base: ZonedParts, dayShift: number): Occurrence | null => {
  const civil = new Date(Date.UTC(base.year, base.month - 1, base.day + dayShift));
  const weekday = (civil.getUTCDay() + 6) % 7;
  if ((rule.daysMask & (1 << weekday)) === 0) return null;
  const y = civil.getUTCFullYear();
  const m = civil.getUTCMonth() + 1;
  const d = civil.getUTCDate();
  const dateKey = dateKeyOf({ year: y, month: m, day: d });
  return {
    atMs: zonedToInstant(y, m, d, rule.hour, rule.minute, rule.timeZone),
    dateKey,
    key: `${dateKey}T${pad(rule.hour)}:${pad(rule.minute)}`,
  };
};

/** Latest occurrence at or before `now`, looking back at most a week. */
export const latestOccurrence = (rule: WeeklyRule, now: number): Occurrence | null => {
  if (!rule.daysMask) return null;
  const base = zonedParts(now, rule.timeZone);
  for (let shift = 0; shift >= -7; shift -= 1) {
    const occ = occurrenceOnDay(rule, base, shift);
    if (occ && occ.atMs <= now) return occ;
  }
  return null;
};

/** First occurrence strictly after `now`. */
export const nextOccurrence = (rule: WeeklyRule, now: number): Occurrence | null => {
  if (!rule.daysMask) return null;
  const base = zonedParts(now, rule.timeZone);
  for (let shift = 0; shift <= 8; shift += 1) {
    const occ = occurrenceOnDay(rule, base, shift);
    if (occ && occ.atMs > now) return occ;
  }
  return null;
};

/** The occurrence to post now, or null when none is due within `catchUpMs`. */
export const dueOccurrence = (rule: WeeklyRule, now: number, catchUpMs: number): Occurrence | null => {
  const occ = latestOccurrence(rule, now);
  if (!occ) return null;
  return now - occ.atMs <= catchUpMs ? occ : null;
};

export const DAY_CHOICES = [
  { name: '매일', value: 'daily', mask: ALL_DAYS },
  { name: '평일', value: 'weekdays', mask: WEEKDAYS },
  { name: '주말', value: 'weekend', mask: WEEKEND },
  ...DAY_LABELS.map((label, index) => ({ name: `${label}요일`, value: `d${index}`, mask: 1 << index })),
] as const;

export const daysMaskFromChoice = (value: string | null | undefined): number | null =>
  DAY_CHOICES.find((choice) => choice.value === value)?.mask ?? null;

export const describeDays = (mask: number): string => {
  if (mask === ALL_DAYS) return '매일';
  if (mask === WEEKDAYS) return '평일';
  if (mask === WEEKEND) return '주말';
  const labels = DAY_LABELS.filter((_, index) => (mask & (1 << index)) !== 0);
  return labels.length === 1 ? `매주 ${labels[0]}요일` : `매주 ${labels.join('·')}`;
};

export const describeTime = (hour: number, minute: number): string => `${pad(hour)}:${pad(minute)}`;

/** "12월 20일 (토) 21:00" in the rule's time zone. */
export const describeInstant = (ms: number, timeZone: string): string => {
  const p = zonedParts(ms, timeZone);
  return `${p.month}월 ${p.day}일 (${DAY_LABELS[p.weekday]}) ${describeTime(p.hour, p.minute)}`;
};

/** "12월 20일" from a YYYY-MM-DD key. */
export const describeDateKey = (dateKey: string): string => {
  const [, m, d] = dateKey.split('-').map(Number);
  return `${m}월 ${d}일`;
};
