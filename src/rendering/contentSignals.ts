/**
 * Deterministic reading of a source post: which dates, links and images it
 * carries. Pure functions, no model call and no I/O.
 *
 * Precision over recall: a wrong date on a card is worse than no schedule
 * block, so anything ambiguous (unknown time zone, weekday that does not match
 * the date, plain mention of a past date) is dropped rather than guessed.
 */

export type ScheduleSignal = {
  kind: 'range' | 'deadline' | 'start';
  /** Short Korean label from the source line, or null when it has none. */
  label: string | null;
  /** The dates exactly as the source wrote them. */
  text: string;
  /** Unix seconds. Date-only values are the start/end of that day in KST. */
  startAt: number | null;
  endAt: number | null;
  /** The source gives a clock time for the start, not only a day. */
  startTimed: boolean;
  /**
   * - labelled: "기간: A ~ B", complete on its own, so a card may move it
   * - listed: a bare date, or a date with a trailing name; it leans on the
   *   lines around it, so it must stay where it is
   * - prose: dates inside a sentence
   */
  form: 'labelled' | 'listed' | 'prose';
  /** Trimmed source line, used to find it in the body. */
  line: string;
};

export type LinkSignal = {
  url: string;
  label: string;
  /** Higher is more useful to act on. */
  score: number;
  /** The line holds nothing but a label and this URL. */
  standalone: boolean;
  line: string;
};

export type ContentSignals = {
  schedules: ScheduleSignal[];
  links: LinkSignal[];
  imageCount: number;
  length: number;
};

const MAX_SCHEDULES = 4;
const DAY = 86_400;
const KST_OFFSET = 9 * 3_600;
// KST and JST are both UTC+9 with no daylight saving. Any other zone is skipped.
const OTHER_ZONE_RE = /\b(?:UTC|GMT|P[SD]?T|E[SD]?T|C[SD]T|M[SD]T|BST|CEST|CET|SGT|HKT|CST)\b/;
const EAST_ASIAN_RE = /[가-힣ぁ-ヿ]|\b(?:KST|JST)\b/;

const DATE = String.raw`(?:(?:(?<Y>20\d{2})\s*[년年./-]\s*)?(?<M>\d{1,2})\s*(?<S>[월月/.-])\s*(?<D>\d{1,2})(?:\s*[일日])?)`;
const WEEKDAY = String.raw`(?:\s*\(\s*(?<W>[월화수목금토일月火水木金土日]|Mon|Tue|Wed|Thu|Fri|Sat|Sun)[.a-z]*\s*\))?`;
const TIME = String.raw`(?:\s*(?<P>오전|오후|午前|午後)?\s*(?<h>\d{1,2})(?::(?<m>\d{2})|\s*[시時](?![간間])(?:\s*(?<m2>\d{1,2})\s*[분分])?))?`;

const named = (source: string, suffix: string): string => source.replace(/\(\?<([A-Za-z]\d?)>/g, `(?<$1${suffix}>`);
const POINT_RE = new RegExp(named(DATE + WEEKDAY + TIME, 'a'), 'gu');
// "11월 6일(금) ~ 8일(일)": the end day borrows the start month.
const DAY_ONLY_END_RE = new RegExp(String.raw`^\s*(?<D>\d{1,2})\s*[일日]` + WEEKDAY + TIME, 'u');
// Text right after a date that still states a time, such as "저녁 6시", "18:xx"
// or "자정": reading the date alone would invent an end of day.
const UNREAD_TIME_RE = /^\s*(?:오전|오후|午前|午後|새벽|아침|낮|저녁|밤|정오|자정|正午|深夜|\d{1,2}\s*(?:[:：]|[시時](?![간間])))/u;
// Text right after a clock time that would change it, such as "18:00:30".
const UNREAD_CLOCK_TAIL_RE = /^[:：\d분초分秒]/u;
// "6시반에": after an hour without minutes, 반 is half past, whatever follows.
const HALF_PAST_RE = /^\s*[반半]/u;

const WEEKDAY_INDEX: Record<string, number> = {
  일: 0, 월: 1, 화: 2, 수: 3, 목: 4, 금: 5, 토: 6,
  日: 0, 月: 1, 火: 2, 水: 3, 木: 4, 金: 5, 土: 6,
  Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6,
};

type Day = { year: number; month: number; day: number };
type Point = { day: Day; minutes: number | null; index: number; end: number };

const dayStart = ({ year, month, day }: Day): number =>
  Date.UTC(year, month - 1, day) / 1_000 - KST_OFFSET;

const validDay = (value: Day, weekday: string | undefined): boolean => {
  const date = new Date(Date.UTC(value.year, value.month - 1, value.day));
  if (date.getUTCMonth() !== value.month - 1 || date.getUTCDate() !== value.day) return false;
  return !weekday || date.getUTCDay() === WEEKDAY_INDEX[weekday];
};

/** Year from the source, or the one that puts the date nearest to `now`. */
const resolveDay = (
  year: string | undefined, month: number, day: number, weekday: string | undefined, now: number,
): Day | null => {
  if (year) {
    const value = { year: Number(year), month, day };
    return validDay(value, weekday) ? value : null;
  }
  const current = new Date((now + KST_OFFSET) * 1_000).getUTCFullYear();
  const nearest = [current - 1, current, current + 1]
    .map((candidate) => ({ year: candidate, month, day }))
    .sort((a, b) => Math.abs(dayStart(a) - now) - Math.abs(dayStart(b) - now))[0]!;
  return validDay(nearest, weekday) ? nearest : null;
};

const toMinutes = (period: string | undefined, hour: string | undefined, minute: string | undefined): number | null => {
  if (hour === undefined) return null;
  let h = Number(hour);
  const m = Number(minute ?? 0);
  if ((period === '오후' || period === '午後') && h < 12) h += 12;
  if ((period === '오전' || period === '午前') && h === 12) h = 0;
  return h <= 24 && m < 60 ? h * 60 + m : null;
};

/** Minutes of the day, null for a date alone, undefined when a stated time cannot be trusted. */
const readClock = (
  period: string | undefined, hour: string | undefined, minute: string | undefined, rest: string,
): number | null | undefined => {
  if (hour === undefined) return UNREAD_TIME_RE.test(rest) ? undefined : null;
  if (period && Number(hour) > 12) return undefined;
  const minutes = toMinutes(period, hour, minute);
  if (minutes === null || minutes > 24 * 60 || UNREAD_CLOCK_TAIL_RE.test(rest)) return undefined;
  return minute === undefined && HALF_PAST_RE.test(rest) ? undefined : minutes;
};

/** Every date on the line, or null when one of them cannot be trusted. */
const readPoints = (line: string, now: number): Point[] | null => {
  const points: Point[] = [];
  for (const match of line.matchAll(POINT_RE)) {
    const g = match.groups!;
    // "1.5" or "3-2" is a number or a score, not a date, unless a year leads it.
    if (!g.Ya && (g.Sa === '.' || g.Sa === '-')) continue;
    const before = line[match.index - 1];
    if (before && /[\d/.]/.test(before)) continue;
    const slashOnly = !g.Ya && g.Sa === '/';
    const day = resolveDay(g.Ya, Number(g.Ma), Number(g.Da), g.Wa, now);
    // "6/7" with no weekday, time or range is as likely a fraction; the caller
    // still requires a range, deadline or time before it uses the point.
    if (!day) {
      if (slashOnly && !g.Wa) continue;
      return null;
    }
    const minutes = readClock(g.Pa, g.ha, g.ma ?? g.m2a, line.slice(match.index + match[0].length));
    if (minutes === undefined) return null;
    points.push({
      day,
      minutes,
      index: match.index,
      end: match.index + match[0].length,
    });
  }
  return points;
};

const at = (point: Point, edge: 'start' | 'end'): number =>
  dayStart(point.day) + (point.minutes === null ? (edge === 'end' ? DAY - 1 : 0) : point.minutes * 60);

const DECORATION_RE = /^[^\p{L}\p{N}[(【「『~〜∼]+/u;
const RANGE_RE = /^\s*(?:점검 후|부터|から)?\s*[~〜∼–—-]\s*/u;
const FROM_RE = /^\s*(?:부터|から)\s*/u;
const UNTIL_RE = /^\s*(?:\((?:KST|JST)\)|KST|JST)?\s*(?:까지|まで)/u;
// Opening hours after a date, as in "12/12 ~ 12/13 10:00~19:00".
const HOURS_TAIL_RE = /^\s*[~〜∼-]\s*\d{1,2}:\d{2}/u;
const LEADING_TILDE_RE = /[~〜∼]\s*$/u;
const LABEL_RE = /^(?=.{2,20}$)[\p{L}\p{N}\s·×'’!-]+$/u;

const cleanLabel = (raw: string): string | null => {
  const label = raw.replace(DECORATION_RE, '').replace(/[\s:：|/~〜∼(（[【-]+$/u, '').trim();
  return LABEL_RE.test(label) && /[가-힣]/.test(label) ? label : null;
};

const readSchedule = (rawLine: string, now: number): ScheduleSignal | null => {
  const line = rawLine.trim();
  if (!line || line.length > 200 || OTHER_ZONE_RE.test(line) || !EAST_ASIAN_RE.test(line)) return null;
  const points = readPoints(line, now);
  // More than two dates is a list; picking a pair from it would be a guess.
  if (!points || points.length === 0 || points.length > 2) return null;

  const [first, second] = points as [Point, Point | undefined];
  const between = second ? line.slice(first.end, second.index) : '';
  const after = line.slice(first.end);
  let kind: ScheduleSignal['kind'];
  let startAt: number | null = null;
  let endAt: number | null = null;
  let tailFrom = first.end;

  if (second) {
    const joined = RANGE_RE.exec(between) ?? FROM_RE.exec(between);
    if (!joined || joined[0].length !== between.length) return null;
    kind = 'range';
    startAt = at(first, 'start');
    const hours = HOURS_TAIL_RE.exec(line.slice(second.end));
    endAt = at(hours ? { ...second, minutes: null } : second, 'end');
    tailFrom = second.end + (hours?.[0].length ?? 0);
  } else {
    const range = RANGE_RE.exec(after);
    const dayEnd = range ? DAY_ONLY_END_RE.exec(after.slice(range[0].length)) : null;
    if (range && dayEnd) {
      const g = dayEnd.groups!;
      const end = { ...first.day, day: Number(g.D) };
      if (!validDay(end, g.W)) return null;
      const endIndex = first.end + range[0].length + dayEnd[0].length;
      const minutes = readClock(g.P, g.h, g.m ?? g.m2, line.slice(endIndex));
      if (minutes === undefined) return null;
      const hours = HOURS_TAIL_RE.exec(line.slice(endIndex));
      kind = 'range';
      startAt = at(first, 'start');
      endAt = dayStart(end) + (hours || minutes === null ? DAY - 1 : minutes * 60);
      tailFrom = endIndex + (hours?.[0].length ?? 0);
    } else if (LEADING_TILDE_RE.test(line.slice(0, first.index)) || UNTIL_RE.test(after)) {
      kind = 'deadline';
      endAt = at(first, 'end');
    } else if (first.minutes !== null) {
      kind = 'start';
      startAt = at(first, 'start');
      tailFrom += HOURS_TAIL_RE.exec(after)?.[0].length ?? 0;
    } else {
      return null;
    }
  }
  if (startAt !== null && endAt !== null && endAt <= startAt) return null;
  // Already over: a countdown to the past is noise.
  if ((endAt ?? startAt)! <= now) return null;

  const head = line.slice(0, first.index);
  const until = UNTIL_RE.exec(line.slice(tailFrom))
    ?? /^\s*(?:\((?:KST|JST)\)|KST|JST)/u.exec(line.slice(tailFrom));
  const datesEnd = tailFrom + (until?.[0].length ?? 0);
  const tail = line.slice(datesEnd).replace(/^[\s)\]】」]+$/u, '').trim();
  const headLabel = /[:：|]\s*$/.test(head) ? cleanLabel(head) : null;
  const tailLabel = /^[-–|:：]\s*/.test(tail) ? cleanLabel(tail.replace(/^[-–|:：]\s*/, '')) : null;
  const bareHead = head.replace(DECORATION_RE, '').trim() === '';
  const form = headLabel && tail === '' ? 'labelled'
    : bareHead && (tail === '' || tailLabel) ? 'listed'
    : 'prose';
  // "12월 4일까지 행사를 진행하는 가운데" mentions a date; it does not announce one.
  if (form === 'prose' && kind === 'deadline' && first.minutes === null && !LEADING_TILDE_RE.test(head)) return null;

  return {
    kind,
    label: form === 'labelled' ? headLabel : form === 'listed' ? tailLabel : null,
    text: line.slice(first.index, datesEnd).trim(),
    startAt, endAt, startTimed: first.minutes !== null, form, line,
  };
};

export const extractSchedules = (content: string, now: number = Math.floor(Date.now() / 1_000)): ScheduleSignal[] => {
  const found: ScheduleSignal[] = [];
  const seen = new Set<string>();
  for (const line of content.split('\n')) {
    const schedule = readSchedule(line, now);
    if (!schedule) continue;
    const key = `${schedule.startAt}:${schedule.endAt}:${schedule.label ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    found.push(schedule);
  }
  // Prose repeats what a dedicated line already states.
  const dedicated = found.filter((item) => item.form !== 'prose');
  return (dedicated.length > 0 ? dedicated : found.slice(0, 1)).slice(0, MAX_SCHEDULES);
};

const URL_RE = /https?:\/\/[^\s<>"'）)」』】\]]+/gu;
const CREDIT_RE = /기획|편집|제작|디자인|작가|축전|촬영|artist|illust|credit|photo|イラスト|共同|공동/iu;
const ACTION_RE = /상세|자세|공지|안내|이벤트|참여|신청|지원하기|예약|구매|바로가기|페이지|보러|詳細|参加|応募|特設|details?|join|more info/iu;
// Bullets and emoji only: quotes and brackets belong to the label.
const LINK_BULLET_RE = /^(?:[\s*•·・▶►➡→☞-]|\p{Extended_Pictographic}|\uFE0F)+/u;
const PROFILE_HOST_RE = /(?:^|\.)(?:instagram\.com|x\.com|twitter\.com|facebook\.com|tiktok\.com|threads\.net|pixiv\.net)$/i;
const YOUTUBE_HOST_RE = /(?:^|\.)(?:youtube\.com|youtu\.be)$/i;

const parseUrl = (raw: string): URL | null => {
  // YouTube shortens long links in the visible text; those do not resolve.
  if (/(?:\.{3}|…)$/.test(raw)) return null;
  try {
    const url = new URL(raw.replace(/[.,!?。、]+$/u, ''));
    return url.username || url.password || !url.hostname.includes('.') ? null : url;
  } catch {
    return null;
  }
};

export const extractLinks = (content: string): LinkSignal[] => {
  const lines = content.split('\n').map((line) => line.trim());
  const found = new Map<string, LinkSignal>();
  lines.forEach((line, index) => {
    const urls = line.match(URL_RE) ?? [];
    for (const raw of urls) {
      const url = parseUrl(raw);
      if (!url || url.href.length > 512 || found.has(url.href)) continue;
      const head = line.slice(0, line.indexOf(raw));
      const rest = line.slice(line.indexOf(raw) + raw.length).trim();
      const own = head.replace(LINK_BULLET_RE, '').replace(/(?:[\s:：|☞(（·-]|\p{Extended_Pictographic}|\uFE0F)+$/u, '').trim();
      const previous = own ? '' : [...lines.slice(0, index)].reverse().find(Boolean) ?? '';
      const context = own || (previous.length <= 60 ? previous : '');
      if (CREDIT_RE.test(own)) continue;

      const video = YOUTUBE_HOST_RE.test(url.hostname);
      const action = ACTION_RE.test(context);
      // Text that itself looks like an address could misstate the destination.
      const usable = own.length >= 2 && own.length <= 30 && /[가-힣]/.test(own) && !/[\w-]+\.[a-z]{2,}/i.test(own);
      const label = usable
        ? own
        : own === 'GIF' ? 'GIF 보기'
        : video ? '영상 보기' : action ? '자세히 보기' : url.hostname.replace(/^www\./, '');
      found.set(url.href, {
        url: url.href,
        label,
        score: (action ? 3 : 0) + (usable || own === 'GIF' ? 1 : 0) + (video ? 1 : 0) - (PROFILE_HOST_RE.test(url.hostname) ? 2 : 0),
        standalone: urls.length === 1 && rest === '' && (own === '' || own.length <= 40),
        line,
      });
    }
  });
  return [...found.values()];
};

export const analyzeContent = (
  content: string,
  options: { imageCount?: number; now?: number } = {},
): ContentSignals => {
  const text = content.replace(/\r\n?/g, '\n').trim();
  return {
    schedules: extractSchedules(text, options.now),
    links: extractLinks(text),
    imageCount: options.imageCount ?? 0,
    length: text.length,
  };
};
