/**
 * 대화 맥락 윈도우 — 기억 시스템 축소판. RAG/임베딩이 아니다.
 *
 * 설계 (2026-12-28 Kim 지시: "기억 시스템은 RAG보다 축소해 현재 대화 맥락을
 * 컨텍스트 윈도우 정도로 쪼갤 수 있는지"):
 * - 스코프(채널/DM)별 단기 원문 윈도우: 최근 N개 + T시간 이내만 유지.
 * - 요약 윈도우: 오래된 원문을 요약 1개로 접고(compact) 최근 원문만 남긴다.
 *   요약 생성 자체는 호출자가 주입한 함수 몫 — 이 모듈은 LLM을 부르지 않는다.
 * - 주제 윈도우: 같은 스코프 안에서도 topic별로 원문/요약을 분리한다.
 * - TTL·삭제·옵트아웃: 만료분은 읽기 시점에 제거, 유저/스코프 단위 삭제와
 *   옵트아웃(기록 거부 + 기존분 파기)을 제공한다.
 * - privacyHold fail-closed: hold 중에는 기록·요약·검색·스냅샷 전부 차단.
 *   삭제/옵트아웃만 hold 중에도 허용한다(지우는 권리는 막지 않는다).
 * - 원문은 프로세스 메모리에만 둔다. 요약은 exportSummary/restoreSummary로 내보내고
 *   되살릴 수 있으며, 어디에 얼마나 저장할지는 conversationWindow.ts 가 정한다.
 *
 * DM 직전 기록 참조 연결점: `buildDmPreviousContextSection()` — hold가 풀리고
 * 동의/보존 정책이 확정된 뒤 mentionHandler의 DM 경로에서 호출하면 된다.
 * 실제 배선은 conversationWindow.ts 가 맡는다(단계별 해제 전에는 동작 변화 없음).
 *
 * 삭제 불변식: 지운 사람의 말은 원문뿐 아니라 그 말이 섞인 요약, 그 사람에게 한
 * Muel 답변에서도 사라져야 하고, 진행 중이던 요약이 지운 내용을 되살리면 안 된다.
 */

import { isPrivacyStageReleased } from './privacyHold.js';

export type MemoryWindowScopeKind = 'channel' | 'dm';

export type MemoryWindowScope = {
  kind: MemoryWindowScopeKind;
  /** Discord channel id (kind='channel') 또는 상대 user id (kind='dm'). */
  id: string;
};

export const channelScope = (channelId: string): MemoryWindowScope => ({ kind: 'channel', id: channelId });
export const dmScope = (userId: string): MemoryWindowScope => ({ kind: 'dm', id: userId });

export type MemoryWindowEntry = {
  authorId: string;
  authorName: string;
  role: 'user' | 'assistant';
  text: string;
  /** epoch ms */
  at: number;
  topic?: string;
  /** Discord message id — 메시지가 삭제·수정되면 여기로 찾아 지운다. */
  messageId?: string;
  /** assistant 답변이 향한 유저와 메시지. 그 유저/메시지가 지워지면 답변도 지운다. */
  replyToUserId?: string;
  replyToMessageId?: string;
};

export type MemoryWindowSummary = {
  text: string;
  /** 요약이 접은 원문 개수(누적). */
  foldedEntries: number;
  updatedAt: number;
  /** 접힌 원문 중 가장 오래된 시각. 계속 갱신되는 요약이 영원히 남지 않게 한다. */
  startedAt: number;
};

export type MemoryWindowSnapshotStatus = 'ok' | 'empty' | 'privacy-hold' | 'opted-out';

export type MemoryWindowSnapshot = {
  status: MemoryWindowSnapshotStatus;
  scope: MemoryWindowScope;
  topic: string | null;
  summary: MemoryWindowSummary | null;
  /** 오래된 순 → 최신 순. */
  recent: MemoryWindowEntry[];
};

export type MemoryWindowOptions = {
  /** 원문 윈도우 개수 상한(스코프×주제당). 기본 30. */
  maxRawEntries?: number;
  /** 원문 TTL(ms). 기본 6시간. */
  rawTtlMs?: number;
  /** 요약 TTL(ms). 기본 24시간. */
  summaryTtlMs?: number;
  /** 요약에 담긴 가장 오래된 내용의 최대 수명(ms). 갱신돼도 넘기지 못한다. 기본 72시간. */
  summaryMaxAgeMs?: number;
  /** compact 후 남길 최근 원문 개수. 기본 8. */
  keepRecentOnCompact?: number;
  /** 윈도우(스코프×주제) 총 개수 상한 — 초과 시 가장 오래 안 쓴 윈도우부터 제거. 기본 200. */
  maxWindows?: number;
  /** 엔트리 텍스트 길이 상한(초과분 절단). 기본 2000자. */
  maxEntryChars?: number;
  /** 테스트용 시계 주입. */
  now?: () => number;
  /** 테스트용 hold 게이트 주입. 기본은 실제 단계별 해제 상태(DM=L2, 채널=L3, fail-closed). */
  isPrivacyHoldActive?: (scope: MemoryWindowScope) => boolean;
};

export type RecordResult =
  | { recorded: true }
  | { recorded: false; reason: 'privacy-hold' | 'opted-out' | 'empty-text' };

export type CompactResult =
  | { compacted: true; foldedEntries: number; keptRecent: number }
  | { compacted: false; reason: 'privacy-hold' | 'opted-out' | 'nothing-to-fold' | 'summarizer-failed' | 'superseded' };

/** 호출자가 주입하는 요약기. 이전 요약 + 접을 원문을 받아 새 요약 1개를 돌려준다. */
export type MemoryWindowSummarizer = (input: {
  scope: MemoryWindowScope;
  topic: string | null;
  previousSummary: string | null;
  entries: MemoryWindowEntry[];
}) => Promise<string>;

type WindowState = {
  scope: MemoryWindowScope;
  topic: string | null;
  entries: MemoryWindowEntry[];
  summary: MemoryWindowSummary | null;
  lastTouchedAt: number;
  /** 요약에 말이 섞인 유저·메시지. 삭제 때 요약을 버릴지 판단하는 용도로만 쓴다. */
  summaryUserIds: Set<string>;
  summaryMessageIds: Set<string>;
  /** 삭제가 일어날 때마다 증가 — 진행 중이던 요약 결과를 무효로 만든다. */
  revision: number;
  compacting: boolean;
};

const DEFAULTS = {
  maxRawEntries: 30,
  rawTtlMs: 6 * 60 * 60_000,
  summaryTtlMs: 24 * 60 * 60_000,
  summaryMaxAgeMs: 72 * 60 * 60_000,
  keepRecentOnCompact: 8,
  maxWindows: 200,
  maxEntryChars: 2_000,
} as const;

const windowKey = (scope: MemoryWindowScope, topic: string | null): string =>
  `${scope.kind}:${scope.id}:${topic ?? ''}`;

const entryUserId = (entry: MemoryWindowEntry): string => entry.replyToUserId ?? entry.authorId;

const dropSummary = (state: WindowState): void => {
  state.summary = null;
  state.summaryUserIds.clear();
  state.summaryMessageIds.clear();
};

export class MemoryWindowStore {
  private readonly windows = new Map<string, WindowState>();
  private readonly optedOutUsers = new Set<string>();
  private readonly optedOutScopes = new Set<string>();
  private readonly opts: Required<Omit<MemoryWindowOptions, 'now' | 'isPrivacyHoldActive'>>;
  private readonly now: () => number;
  private readonly holdActive: (scope: MemoryWindowScope) => boolean;

  constructor(options: MemoryWindowOptions = {}) {
    this.opts = {
      maxRawEntries: options.maxRawEntries ?? DEFAULTS.maxRawEntries,
      rawTtlMs: options.rawTtlMs ?? DEFAULTS.rawTtlMs,
      summaryTtlMs: options.summaryTtlMs ?? DEFAULTS.summaryTtlMs,
      summaryMaxAgeMs: options.summaryMaxAgeMs ?? DEFAULTS.summaryMaxAgeMs,
      keepRecentOnCompact: options.keepRecentOnCompact ?? DEFAULTS.keepRecentOnCompact,
      maxWindows: options.maxWindows ?? DEFAULTS.maxWindows,
      maxEntryChars: options.maxEntryChars ?? DEFAULTS.maxEntryChars,
    };
    this.now = options.now ?? Date.now;
    this.holdActive = options.isPrivacyHoldActive
      ?? ((scope) => !isPrivacyStageReleased(scope.kind === 'dm' ? 'L2' : 'L3'));
  }

  private isOptedOut(scope: MemoryWindowScope, authorId?: string): boolean {
    if (this.optedOutScopes.has(`${scope.kind}:${scope.id}`)) return true;
    if (authorId && this.optedOutUsers.has(authorId)) return true;
    if (scope.kind === 'dm' && this.optedOutUsers.has(scope.id)) return true;
    return false;
  }

  /** 만료된 원문/요약을 제거한다. 비게 된 윈도우는 통째로 지운다. */
  private prune(state: WindowState, now: number): void {
    const rawCutoff = now - this.opts.rawTtlMs;
    state.entries = state.entries.filter((entry) => entry.at >= rawCutoff);
    if (state.summary && (now - state.summary.updatedAt > this.opts.summaryTtlMs
      || now - state.summary.startedAt > this.opts.summaryMaxAgeMs)) {
      dropSummary(state);
    }
  }

  private getOrCreate(scope: MemoryWindowScope, topic: string | null, now: number): WindowState {
    const key = windowKey(scope, topic);
    let state = this.windows.get(key);
    if (!state) {
      if (this.windows.size >= this.opts.maxWindows) {
        let oldestKey: string | null = null;
        let oldestAt = Infinity;
        for (const [candidateKey, candidate] of this.windows) {
          if (candidate.lastTouchedAt < oldestAt) {
            oldestAt = candidate.lastTouchedAt;
            oldestKey = candidateKey;
          }
        }
        if (oldestKey) this.windows.delete(oldestKey);
      }
      state = {
        scope, topic, entries: [], summary: null, lastTouchedAt: now,
        summaryUserIds: new Set(), summaryMessageIds: new Set(), revision: 0, compacting: false,
      };
      this.windows.set(key, state);
    }
    return state;
  }

  /**
   * 원문 1건을 윈도우에 넣는다. hold 중·옵트아웃 유저/스코프는 기록하지 않는다.
   * 개수 상한을 넘으면 가장 오래된 원문부터 버린다(요약으로 접는 건 compact 몫).
   */
  record(scope: MemoryWindowScope, entry: Omit<MemoryWindowEntry, 'at'> & { at?: number }): RecordResult {
    if (this.holdActive(scope)) return { recorded: false, reason: 'privacy-hold' };
    if (this.isOptedOut(scope, entry.authorId)) return { recorded: false, reason: 'opted-out' };
    const text = entry.text.trim();
    if (!text) return { recorded: false, reason: 'empty-text' };

    const now = this.now();
    const topic = entry.topic?.trim() || null;
    const state = this.getOrCreate(scope, topic, now);
    this.prune(state, now);
    state.entries.push({
      authorId: entry.authorId,
      authorName: entry.authorName,
      role: entry.role,
      text: text.slice(0, this.opts.maxEntryChars),
      at: entry.at ?? now,
      ...(topic ? { topic } : {}),
      ...(entry.messageId ? { messageId: entry.messageId } : {}),
      ...(entry.replyToUserId ? { replyToUserId: entry.replyToUserId } : {}),
      ...(entry.replyToMessageId ? { replyToMessageId: entry.replyToMessageId } : {}),
    });
    state.entries.sort((a, b) => a.at - b.at);
    if (state.entries.length > this.opts.maxRawEntries) {
      state.entries.splice(0, state.entries.length - this.opts.maxRawEntries);
    }
    state.lastTouchedAt = now;
    return { recorded: true };
  }

  /**
   * 요약 윈도우로 접기: 최근 keepRecentOnCompact개를 뺀 원문을 요약 1개로
   * 교체한다. hold 중에는 요약기를 호출조차 하지 않는다.
   */
  async compact(
    scope: MemoryWindowScope,
    summarize: MemoryWindowSummarizer,
    topic?: string,
    keepRecent = this.opts.keepRecentOnCompact,
  ): Promise<CompactResult> {
    if (this.holdActive(scope)) return { compacted: false, reason: 'privacy-hold' };
    if (this.isOptedOut(scope)) return { compacted: false, reason: 'opted-out' };

    const normalizedTopic = topic?.trim() || null;
    const state = this.windows.get(windowKey(scope, normalizedTopic));
    if (!state) return { compacted: false, reason: 'nothing-to-fold' };

    const now = this.now();
    this.prune(state, now);
    const foldCount = state.entries.length - keepRecent;
    if (foldCount <= 0 || state.compacting) return { compacted: false, reason: 'nothing-to-fold' };

    const folding = state.entries.slice(0, foldCount);
    const revision = state.revision;
    let summaryText: string;
    state.compacting = true;
    try {
      summaryText = (await summarize({
        scope,
        topic: normalizedTopic,
        previousSummary: state.summary?.text ?? null,
        entries: folding,
      })).trim();
    } catch {
      // 요약 실패 시 원문을 그대로 둔다 — 접기에 실패했다고 맥락을 잃지 않는다.
      return { compacted: false, reason: 'summarizer-failed' };
    } finally {
      state.compacting = false;
    }
    // 요약을 기다리는 동안 삭제·옵트아웃·hold가 있었으면 결과를 버린다.
    if (state.revision !== revision || this.windows.get(windowKey(scope, normalizedTopic)) !== state
      || this.holdActive(scope) || this.isOptedOut(scope)) {
      return { compacted: false, reason: 'superseded' };
    }
    if (!summaryText) return { compacted: false, reason: 'summarizer-failed' };

    // 시각은 요약이 끝난 때가 아니라 접기 시작한 때를 쓴다(보존 기간을 늘리지 않는다).
    state.summary = {
      text: summaryText.slice(0, this.opts.maxEntryChars * 2),
      foldedEntries: (state.summary?.foldedEntries ?? 0) + folding.length,
      updatedAt: now,
      startedAt: Math.min(state.summary?.startedAt ?? Infinity, folding[0]!.at),
    };
    for (const entry of folding) {
      state.summaryUserIds.add(entryUserId(entry));
      if (entry.messageId) state.summaryMessageIds.add(entry.messageId);
    }
    // 기다리는 사이 새 원문이 들어왔을 수 있으니 위치가 아니라 접은 항목 자체를 뺀다.
    const folded = new Set(folding);
    state.entries = state.entries.filter((entry) => !folded.has(entry));
    state.lastTouchedAt = now;
    return { compacted: true, foldedEntries: folding.length, keptRecent: state.entries.length };
  }

  /** 저장용 요약. 그 요약에 섞인 메시지 id를 함께 준다(삭제 때 찾기 위해). */
  exportSummary(scope: MemoryWindowScope, topic: string): (MemoryWindowSummary & { messageIds: string[] }) | null {
    if (this.snapshot(scope, topic).status !== 'ok') return null;
    const state = this.windows.get(windowKey(scope, topic))!;
    return state.summary ? { ...state.summary, messageIds: [...state.summaryMessageIds] } : null;
  }

  /** 저장해 둔 요약을 되살린다. 시각을 그대로 넘겨받으므로 보존 기간이 늘지 않는다. */
  restoreSummary(
    scope: MemoryWindowScope, topic: string, userId: string,
    { messageIds, ...summary }: MemoryWindowSummary & { messageIds: string[] },
  ): void {
    if (this.holdActive(scope) || this.isOptedOut(scope)) return;
    const state = this.getOrCreate(scope, topic, this.now());
    state.summary = summary;
    state.summaryUserIds = new Set([userId]);
    state.summaryMessageIds = new Set(messageIds);
  }

  /** 요약 1개 + 최근 원문 스냅샷. hold/옵트아웃이면 내용 없이 상태만 돌려준다. */
  snapshot(scope: MemoryWindowScope, topic?: string): MemoryWindowSnapshot {
    const normalizedTopic = topic?.trim() || null;
    const empty: MemoryWindowSnapshot = {
      status: 'empty', scope, topic: normalizedTopic, summary: null, recent: [],
    };
    if (this.holdActive(scope)) return { ...empty, status: 'privacy-hold' };
    if (this.isOptedOut(scope)) return { ...empty, status: 'opted-out' };

    const key = windowKey(scope, normalizedTopic);
    const state = this.windows.get(key);
    if (!state) return empty;
    const now = this.now();
    this.prune(state, now);
    if (!state.summary && state.entries.length === 0) {
      this.windows.delete(key);
      return empty;
    }
    state.lastTouchedAt = now;
    return {
      status: 'ok',
      scope,
      topic: normalizedTopic,
      summary: state.summary ? { ...state.summary } : null,
      recent: state.entries.map((entry) => ({ ...entry })),
    };
  }

  /**
   * 윈도우 안 부분 문자열 검색(의미 검색 아님). hold 중에는 빈 결과.
   * topic을 주지 않으면 스코프의 모든 주제 윈도우를 가로질러 찾는다.
   */
  search(scope: MemoryWindowScope, query: string, topic?: string): MemoryWindowEntry[] {
    if (this.holdActive(scope) || this.isOptedOut(scope)) return [];
    const needle = query.trim().toLowerCase();
    if (!needle) return [];
    const normalizedTopic = topic?.trim() || null;
    const now = this.now();
    const hits: MemoryWindowEntry[] = [];
    for (const state of this.windows.values()) {
      if (state.scope.kind !== scope.kind || state.scope.id !== scope.id) continue;
      if (topic !== undefined && state.topic !== normalizedTopic) continue;
      this.prune(state, now);
      for (const entry of state.entries) {
        if (entry.text.toLowerCase().includes(needle)) hits.push({ ...entry });
      }
    }
    return hits.sort((a, b) => a.at - b.at);
  }

  /** 스코프에 존재하는 주제 목록(기본 윈도우는 null). hold 중에는 빈 목록. */
  listTopics(scope: MemoryWindowScope): Array<string | null> {
    if (this.holdActive(scope) || this.isOptedOut(scope)) return [];
    const now = this.now();
    const topics: Array<string | null> = [];
    for (const state of this.windows.values()) {
      if (state.scope.kind !== scope.kind || state.scope.id !== scope.id) continue;
      this.prune(state, now);
      if (state.summary || state.entries.length > 0) topics.push(state.topic);
    }
    return topics;
  }

  /** 스코프(전 주제) 삭제. hold 중에도 허용. 지운 윈도우 수를 돌려준다. */
  deleteScope(scope: MemoryWindowScope): number {
    let removed = 0;
    for (const [key, state] of this.windows) {
      if (state.scope.kind === scope.kind && state.scope.id === scope.id) {
        state.revision += 1;
        this.windows.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  /** 특정 유저의 원문, 그 유저에게 한 답변, 그 말이 섞인 요약을 모든 윈도우에서 제거. hold 중에도 허용. */
  deleteUserEntries(userId: string): number {
    let removed = 0;
    for (const state of this.windows.values()) {
      const kept = state.entries.filter((entry) => entryUserId(entry) !== userId);
      if (kept.length === state.entries.length && !state.summaryUserIds.has(userId)) continue;
      removed += state.entries.length - kept.length;
      state.entries = kept;
      // 요약에서 한 사람 말만 도려낼 수 없으니 그 사람 말이 섞인 요약은 통째로 버린다.
      if (state.summaryUserIds.has(userId)) dropSummary(state);
      state.revision += 1;
    }
    // DM 스코프 자체가 그 유저와의 대화이므로 요약까지 포함해 통째로 지운다.
    this.deleteScope(dmScope(userId));
    return removed;
  }

  /** Discord에서 지워졌거나 수정된 메시지와 그 답변을 제거. hold 중에도 허용. */
  deleteMessage(messageId: string): boolean {
    let removed = false;
    for (const state of this.windows.values()) {
      const kept = state.entries.filter((entry) =>
        entry.messageId !== messageId && entry.replyToMessageId !== messageId);
      const inSummary = state.summaryMessageIds.has(messageId);
      if (kept.length === state.entries.length && !inSummary) continue;
      state.entries = kept;
      if (inSummary) dropSummary(state);
      state.revision += 1;
      removed = true;
    }
    return removed;
  }

  /** 주제 하나만 삭제(접어 둔 주제 수 상한용). */
  deleteTopic(scope: MemoryWindowScope, topic: string): void {
    const key = windowKey(scope, topic.trim() || null);
    const state = this.windows.get(key);
    if (state) state.revision += 1;
    this.windows.delete(key);
  }

  /** 아무도 읽지 않는 윈도우도 보존 기간이 지나면 메모리에서 지운다. */
  sweep(): void {
    const now = this.now();
    for (const [key, state] of this.windows) {
      this.prune(state, now);
      if (!state.summary && state.entries.length === 0) this.windows.delete(key);
    }
  }

  /** 유저 옵트아웃: 이후 기록 거부 + 기존 원문/DM 윈도우 파기. hold 중에도 허용. */
  optOutUser(userId: string): void {
    this.optedOutUsers.add(userId);
    this.deleteUserEntries(userId);
  }

  optInUser(userId: string): void {
    this.optedOutUsers.delete(userId);
  }

  /** 스코프 옵트아웃(예: 채널 단위 끄기): 이후 기록 거부 + 기존 윈도우 파기. */
  optOutScope(scope: MemoryWindowScope): void {
    this.optedOutScopes.add(`${scope.kind}:${scope.id}`);
    this.deleteScope(scope);
  }

  optInScope(scope: MemoryWindowScope): void {
    this.optedOutScopes.delete(`${scope.kind}:${scope.id}`);
  }

  isUserOptedOut(userId: string): boolean {
    return this.optedOutUsers.has(userId);
  }
}

/**
 * 스냅샷을 프롬프트 섹션 텍스트로. 내용이 없으면 빈 문자열.
 * 화자 표기는 channelBuffer.formatForContext와 같은 규약(앞 이름=화자).
 */
export const formatMemoryWindowSection = (snapshot: MemoryWindowSnapshot): string => {
  if (snapshot.status !== 'ok') return '';
  const lines: string[] = ['--- Recent Conversation Window (요약 + 최근 원문, 앞 이름=화자) ---'];
  if (snapshot.summary) {
    lines.push(`[이전 대화 요약] ${snapshot.summary.text}`);
  }
  for (const entry of snapshot.recent) {
    lines.push(`${entry.authorName}: ${entry.text}`);
  }
  if (lines.length === 1) return '';
  lines.push('--- End Window ---');
  return lines.join('\n');
};

/**
 * DM 직전 기록 참조 인터페이스. DM 경로가 hold 해제 후 이 섹션을
 * buildMuelContextWindow의 channelActivity 자리(또는 별도 섹션)에 넣으면 된다.
 * hold 중·옵트아웃·기록 없음이면 빈 문자열이라 지금 배선해도 동작이 바뀌지 않는다.
 */
export const buildDmPreviousContextSection = (
  store: MemoryWindowStore,
  userId: string,
  topic?: string,
): string => formatMemoryWindowSection(store.snapshot(dmScope(userId), topic));
