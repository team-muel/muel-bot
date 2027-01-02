// Public-town context only. No provider calls or quotes of player text.
export function dialogueEnabled(settings: Record<string, unknown> | null | undefined): boolean {
  return settings?.aiDialogue === undefined || settings.aiDialogue === true;
}

// 낮 한 번에 용병 전체가 하는 말의 수. append_match_ai_dialogue 의 상한과 같은 값을 유지한다.
export const DIALOGUE_LIMITS = {
  perDay: 3, // 사람이 몇 번 말하든 넘지 않는다.
  soloOpeners: 2, // 사람이 1명인 판: 아무도 말하지 않아도 먼저 꺼내는 말.
  multiOpeners: 1, // 사람이 2명 이상인 판.
  openerGapMs: 25_000, // 낮 시작이나 앞 용병의 말 뒤로 이만큼 조용해야 먼저 말한다.
  replyGapMs: 3_000, // 사람 말에 답하기까지.
  betweenMs: 8_000, // 용병끼리 연달아 말하지 않는 최소 간격.
} as const;

export type PublicSeat = { user_id: string; display_name: string; alive: boolean; is_ai: boolean };
export type TownMessage = { sender_user_id: string; message: string; created_at: string };

const REPLIES: readonly { when: RegExp; lines: readonly string[] }[] = [
  { when: /투표|찬성|반대|처형|표를/, lines: [
    "표부터 정하지 말고 지목한 근거를 하나씩 확인해요.",
    "찬반을 정하기 전에 앞선 주장과 어긋나는 점이 있는지 봐요.",
    "지금 바로 표를 모으기엔 근거가 적어 보여요.",
  ] },
  { when: /의심|수상|악마|범인/, lines: [
    "의심은 이해하지만 확실한 행동 근거가 있어야 해요.",
    "그 가설에 맞지 않는 정황도 함께 확인해요.",
    "왜 그렇게 보는지 한 가지만 더 말해 주세요.",
  ] },
  { when: /밤|사망|탈락|죽|살아/, lines: [
    "탈락했다는 사실만으로 누군가의 정체를 확정하지는 말아요.",
    "밤의 결과와 낮의 주장은 구분해서 봐요.",
    "누가 탈락했는지보다 그 뒤에 누가 말을 바꿨는지가 궁금해요.",
  ] },
  { when: /[?？]|왜|누구|어떻게/, lines: [
    "아직 단정할 근거가 부족해요. 공개된 사실부터 정리해요.",
    "저도 그 점이 궁금해요. 다른 분 생각은 어때요?",
    "확인할 수 있는 정황부터 맞춰 보면 좋겠어요.",
  ] },
  { when: /(?:)/, lines: [
    "그 의견의 근거를 조금 더 들어보고 싶어요.",
    "다른 관점에서도 설명되는지 비교해 봐요.",
    "그 말은 기억해 둘게요. 투표 전에 다시 이야기해요.",
  ] },
];

function openers(alive: number, dead: number): string[] {
  return [
    `생존 ${alive}명이에요. 각자 확인한 공개 정황을 하나씩 말해 봐요.`,
    "조용한 분이 있으면 지금 생각을 들어보고 싶어요.",
    "투표 때 가서 정하지 말고 지금 의심 가는 사람을 말해 봐요.",
    "말이 바뀐 사람이 있었는지 떠올려 봐요.",
    ...(dead
      ? [
        `지금까지 ${dead}명이 탈락했어요. 그 전후로 달라진 점이 있는지 봐요.`,
        "탈락자가 생겼으니 앞선 주장과 지금 상황을 비교해 봐요.",
      ]
      : ["아직 탈락자가 없으니 서로의 주장부터 비교해 봐요."]),
  ];
}

/** 지금 말할 용병 한 명과 그 말. 말할 차례가 아니면 null. town 은 이번 낮의 공개 채팅. */
export function planDialogue(
  seats: readonly PublicSeat[],
  town: readonly TownMessage[],
  spoken: ReadonlySet<string>,
  phaseNumber: number,
  startedAtMs: number,
  nowMs: number,
): { speaker: string; line: string } | null {
  const L = DIALOGUE_LIMITS;
  const at = (m: TownMessage) => Date.parse(m.created_at);
  const aiIds = new Set(seats.filter((p) => p.is_ai).map((p) => p.user_id));
  const livingHumans = new Set(seats.filter(p => p.alive && !p.is_ai).map(p => p.user_id));
  const validTown = town.filter(m => Number.isFinite(at(m)) && at(m) >= startedAtMs && at(m) <= nowMs);
  const fromHuman = validTown.filter((m) => livingHumans.has(m.sender_user_id)).sort((a, b) => at(b) - at(a));
  const lastAi = Math.max(-Infinity, ...validTown.filter((m) => aiIds.has(m.sender_user_id)).map(at));
  const opening = seats.length - aiIds.size > 1 ? L.multiOpeners : L.soloOpeners;
  if (spoken.size >= Math.min(L.perDay, opening + fromHuman.length)) return null;

  // 아직 답하지 않은 사람 말이 있으면 답하고, 없으면 한동안 조용할 때만 먼저 말한다.
  const pending = fromHuman[0] && at(fromHuman[0]) > lastAi ? fromHuman[0] : null;
  if (pending) {
    if (nowMs - at(pending) < L.replyGapMs || nowMs - lastAi < L.betweenMs) return null;
  } else {
    if (spoken.size >= opening || nowMs - Math.max(startedAtMs, lastAi) < L.openerGapMs) return null;
  }

  // 말한 적 없는 생존 용병 중 날마다 다른 순서로. 사람이 이름을 부르면 그 용병이 먼저다.
  const order = seats.filter((p) => p.alive && p.is_ai).sort((a, b) => a.user_id < b.user_id ? -1 : 1);
  if (!order.length) return null;
  const offset = (Math.max(0, phaseNumber) * L.perDay) % order.length;
  const turn = [...order.slice(offset), ...order.slice(0, offset)].filter((p) => !spoken.has(p.user_id));
  const called = pending?.message.match(/용병\s*(\d{1,2})/)?.[1];
  const speaker = turn.find((p) => called && p.display_name === `용병 ${Number(called)}`) ?? turn[0];
  if (!speaker) return null;

  // 이번 낮에 이미 나온 문장은 다시 쓰지 않는다.
  const said = new Set(validTown.map((m) => m.message));
  const alive = seats.filter((p) => p.alive).length;
  const general = openers(alive, seats.length - alive);
  const pool = pending ? REPLIES.find((r) => r.when.test(pending.message.slice(0, 2000)))!.lines : general;
  const fresh = (lines: readonly string[]) => lines.filter((line) => !said.has(line));
  const lines = fresh(pool).length ? fresh(pool) : fresh(general);
  if (!lines.length) return null;
  return { speaker: speaker.user_id, line: lines[(Math.max(0, phaseNumber) * L.soloOpeners) % lines.length] };
}
