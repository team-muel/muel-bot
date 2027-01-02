// Public-town context only. No provider calls or quotes of player text.
export function dialogueEnabled(settings: Record<string, unknown> | null | undefined): boolean {
  return settings?.aiDialogue === undefined || settings.aiDialogue === true;
}
export type PublicSeat = { user_id: string; alive: boolean; is_ai: boolean };
export type TownMessage = { sender_user_id: string; message: string };
export function nextSpeaker(seats: PublicSeat[], spoken: ReadonlySet<string>, phaseNumber: number): string | null {
  const ordered = seats.filter(p => p.alive && p.is_ai).map(p => p.user_id).sort();
  if (!ordered.length) return null;
  const offset = Math.max(0, phaseNumber) % ordered.length;
  return [...ordered.slice(offset), ...ordered.slice(0, offset)].find(id => !spoken.has(id)) ?? null;
}
export function townDialogue(seats: PublicSeat[], recent: TownMessage[], speaker: string, phaseNumber: number): string {
  const alive = seats.filter(p => p.alive).length;
  const dead = seats.length - alive;
  const living = new Set(seats.filter(p => p.alive).map(p => p.user_id));
  const livingHuman = new Set(seats.filter(p => p.alive && !p.is_ai).map(p => p.user_id));
  const other = recent.find(m => livingHuman.has(m.sender_user_id)) ??
    recent.find(m => m.sender_user_id !== speaker && living.has(m.sender_user_id));
  const input = other?.message.slice(0, 2000) ?? "";
  const topic = /(?:투표|찬성|반대|처형|표를)/.test(input) ? 0
    : /(?:의심|수상|악마|범인)/.test(input) ? 1
    : /(?:밤|사망|탈락|죽|살아)/.test(input) ? 2
    : /[?？]|(?:왜|누구|어떻게)/.test(input) ? 3 : other ? 4 : 5;
  const variants = [
    ["표부터 정하지 말고 지목한 근거를 하나씩 확인해요.", "찬반을 결정하기 전에 앞선 주장과 모순이 있는지 봐요."],
    ["의심은 이해하지만 확실한 행동 근거가 있어야 해요.", "그 가설에 맞지 않는 정황도 함께 확인합시다."],
    [`현재 생존 ${alive}명, 탈락 ${dead}명이에요. 밤의 결과와 낮의 주장을 구분해서 봅시다.`, "탈락 사실만으로 누군가의 정체를 확정하지는 맙시다."],
    ["확인할 수 있는 정황부터 답을 맞춰보면 좋겠어요.", "아직 단정할 근거가 부족해요. 공개된 사실부터 정리해요."],
    ["그 의견의 근거를 조금 더 들어보고 싶어요.", "다른 관점에서도 설명되는지 비교해 봅시다."],
    [`생존 ${alive}명이네요. 이번 토론에서 각자 확인한 공개 정황을 말해봐요.`, dead ? "탈락자가 생겼으니 어제 주장과 오늘 상황을 비교해요." : "아직 탈락자가 없으니 서로의 주장부터 비교해요."],
  ];
  const index = seats.filter(p => p.is_ai).map(p => p.user_id).sort().indexOf(speaker);
  return variants[topic][(Math.max(index,0) + phaseNumber) % 2];
}
