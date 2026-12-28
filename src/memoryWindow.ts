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
 * - 저장소는 프로세스 메모리뿐이다. 재시작하면 사라지는 것이 의도된 상한이며,
 *   영속화가 필요해지면 이 인터페이스 뒤에 어댑터를 붙인다.
 *
 * DM 직전 기록 참조 연결점: `buildDmPreviousContextSection()` — hold가 풀리고
 * 동의/보존 정책이 확정된 뒤 mentionHandler의 DM 경로에서 호출하면 된다.
 * 지금은 어디에도 배선하지 않는다(hold 중 동작 변화 없음).
 */

import { isPrivacyHoldActive } from './privacyHold.js';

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
};

export type MemoryWindowSummary = {
  text: string;
  /** 요약이 접은 원문 개수(누적). */
  foldedEntries: number;
  updatedAt: number;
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
  /** compact 후 남길 최근 원문 개수. 기본 8. */
  keepRecentOnCompact?: number;
  /** 윈도우(스코프×주제) 총 개수 상한 — 초과 시 가장 오래 안 쓴 윈도우부터 제거. 기본 200. */
  maxWindows?: number;
  /** 엔트리 텍스트 길이 상한(초과분 절단). 기본 2000자. */
  maxEntryChars?: number;
  /** 테스트용 시계 주입. */
  now?: () => number;
  /** 테스트용 hold 게이트 주입. 기본은 실제 privacyHold(fail-closed). */
  isPrivacyHoldActive?: () => boolean;
};

export type RecordResult =
  | { recorded: true }
  | { recorded: false; reason: 'privacy-hold' | 'opted-out' | 'empty-text' };

export type CompactResult =
  | { compacted: true; foldedEntries: number; keptRecent: number }
  | { compacted: false; reason: 'privacy-hold' | 'opted-out' | 'nothing-to-fold' | 'summarizer-failed' };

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
};

const DEFAULTS = {
  maxRawEntries: 30,
  rawTtlMs: 6 * 60 * 60_000,
  summaryTtlMs: 24 * 60 * 60_000,
  keepRecentOnCompact: 8,
  maxWindows: 200,
  maxEntryChars: 2_000,
} as const;

const windowKey = (scope: MemoryWindowScope, topic: string | null): string =>
  `${scope.kind}:${scope.id}:${topic ?? ''}`;

export class MemoryWindowStore {
  private readonly windows = new Map<string, WindowState>();
  private readonly optedOutUsers = new Set<string>();
  private readonly optedOutScopes = new Set<string>();
  private readonly opts: Required<Omit<MemoryWindowOptions, 'now' | 'isPrivacyHoldActive'>>;
  private readonly now: () => number;
  private readonly holdActive: () => boolean;

  constructor(options: MemoryWindowOptions = {}) {
    this.opts = {
      maxRawEntries: options.maxRawEntries ?? DEFAULTS.maxRawEntries,
      rawTtlMs: options.rawTtlMs ?? DEFAULTS.rawTtlMs,
      summaryTtlMs: options.summaryTtlMs ?? DEFAULTS.summaryTtlMs,
      keepRecentOnCompact: options.keepRecentOnCompact ?? DEFAULTS.keepRecentOnCompact,
      maxWindows: options.maxWindows ?? DEFAULTS.maxWindows,
      maxEntryChars: options.maxEntryChars ?? DEFAULTS.maxEntryChars,
    };
    this.now = options.now ?? Date.now;
    this.holdActive = options.isPrivacyHoldActive ?? isPrivacyHoldActive;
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
    if (state.summary && now - state.summary.updatedAt > this.opts.summaryTtlMs) {
      state.summary = null;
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
      state = { scope, topic, entries: [], summary: null, lastTouchedAt: now };
      this.windows.set(key, state);
    }
    return state;
  }

  /**
   * 원문 1건을 윈도우에 넣는다. hold 중·옵트아웃 유저/스코프는 기록하지 않는다.
   * 개수 상한을 넘으면 가장 오래된 원문부터 버린다(요약으로 접는 건 compact 몫).
   */
  record(scope: MemoryWindowScope, entry: Omit<MemoryWindowEntry, 'at'> & { at?: number }): RecordResult {
    if (this.holdActive()) return { recorded: false, reason: 'privacy-hold' };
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
  ): Promise<CompactResult> {
    if (this.holdActive()) return { compacted: false, reason: 'privacy-hold' };
    if (this.isOptedOut(scope)) return { compacted: false, reason: 'opted-out' };

    const normalizedTopic = topic?.trim() || null;
    const state = this.windows.get(windowKey(scope, normalizedTopic));
    if (!state) return { compacted: false, reason: 'nothing-to-fold' };

    const now = this.now();
    this.prune(state, now);
    const foldCount = state.entries.length - this.opts.keepRecentOnCompact;
    if (foldCount <= 0) return { compacted: false, reason: 'nothing-to-fold' };

    const folding = state.entries.slice(0, foldCount);
    let summaryText: string;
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
    }
    if (!summaryText) return { compacted: false, reason: 'summarizer-failed' };

    state.summary = {
      text: summaryText.slice(0, this.opts.maxEntryChars * 2),
      foldedEntries: (state.summary?.foldedEntries ?? 0) + folding.length,
      updatedAt: now,
    };
    state.entries = state.entries.slice(foldCount);
    state.lastTouchedAt = now;
    return { compacted: true, foldedEntries: folding.length, keptRecent: state.entries.length };
  }

  /** 요약 1개 + 최근 원문 스냅샷. hold/옵트아웃이면 내용 없이 상태만 돌려준다. */
  snapshot(scope: MemoryWindowScope, topic?: string): MemoryWindowSnapshot {
    const normalizedTopic = topic?.trim() || null;
    const empty: MemoryWindowSnapshot = {
      status: 'empty', scope, topic: normalizedTopic, summary: null, recent: [],
    };
    if (this.holdActive()) return { ...empty, status: 'privacy-hold' };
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
    if (this.holdActive() || this.isOptedOut(scope)) return [];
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
    if (this.holdActive() || this.isOptedOut(scope)) return [];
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
        this.windows.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  /** 특정 유저가 쓴 원문을 모든 윈도우에서 제거. hold 중에도 허용. */
  deleteUserEntries(userId: string): number {
    let removed = 0;
    for (const state of this.windows.values()) {
      const before = state.entries.length;
      state.entries = state.entries.filter((entry) => entry.authorId !== userId);
      removed += before - state.entries.length;
    }
    // DM 스코프 자체가 그 유저와의 대화이므로 요약까지 포함해 통째로 지운다.
    this.deleteScope(dmScope(userId));
    return removed;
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
