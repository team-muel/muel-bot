import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ComponentType, DiscordAPIError } from 'discord.js';
import { describeLayoutChoice, planCommunityLayout, type CommunityPostCard } from '../../src/rendering/adaptiveLayout.js';
import { analyzeContent, extractLinks, extractSchedules } from '../../src/rendering/contentSignals.js';
import { renderLayoutPlan } from '../../src/rendering/discordLayout.js';
import { buildCommunityLayoutRecord, composeCommunityMessages, deliverCommunityMessages, readCommunityPost, sendFirstAccepted, type CommunityDeliveryOutcome } from '../../src/youtubeCommunityCard.js';

import { updateYouTubeItemMetadata } from '../../src/youtubeItemStore.js';

const kst = (value: string): number => Date.parse(`${value}+09:00`) / 1_000;
const NOW = kst('2026-12-24T09:00:00');
const SOURCE = 'https://www.youtube.com/post/Ug123';

const card = (body: string, extra: Partial<CommunityPostCard> = {}): CommunityPostCard => ({
  type: 'youtube-community-post-card', id: 'Ug123', tone: 'neutral', title: '제목',
  authorName: '채널', body, sourceUrl: SOURCE, ...extra,
});
const composeAll = (body: string, options: Partial<Parameters<typeof composeCommunityMessages>[2]> = {}, overflow = '', extra: Partial<CommunityPostCard> = {}) =>
  composeCommunityMessages(
    card(body, extra),
    { signals: analyzeContent(`${body}\n${overflow}`, { now: NOW, imageCount: extra.imageUrls?.length }), original: `${body}\n${overflow}`, overflow },
    { v2Mode: 'cards', layoutMode: 'on', collapsible: false, now: NOW, ...options },
  );
const compose = (...args: Parameters<typeof composeAll>) => composeAll(...args).messages;
const parts = (message: { payload: any }): any[] => message.payload.components[0].toJSON().components;
const texts = (message: { payload: any }): string =>
  parts(message).filter((part) => part.type === ComponentType.TextDisplay).map((part) => part.content).join('\n');
const buttons = (message: { payload: any }): any[] =>
  parts(message).find((part) => part.type === ComponentType.ActionRow).components;

test('reads labelled ranges, deadlines, lists and prose', () => {
  const [range] = extractSchedules('🗓️행사 기간: 12/24(목) 10:00 ~ 12/31(목) 23:59', NOW);
  assert.deepEqual(
    [range!.form, range!.label, range!.startAt, range!.endAt],
    ['labelled', '행사 기간', kst('2026-12-24T10:00:00'), kst('2026-12-31T23:59:00')],
  );
  const [deadline] = extractSchedules('📅 사용 기한: 12/27(일) 09:00 (KST)까지', NOW);
  assert.deepEqual([deadline!.kind, deadline!.form, deadline!.endAt], ['deadline', 'labelled', kst('2026-12-27T09:00:00')]);
  const [listed] = extractSchedules('12/25(금) 19:00 - 서바이벌 스테이지 KEL', NOW);
  assert.deepEqual([listed!.form, listed!.label], ['listed', '서바이벌 스테이지 KEL']);
  const [prose] = extractSchedules("12월 26일(토) 04:00부터 개방될 예정인 SideStory", NOW);
  assert.deepEqual([prose!.form, prose!.startAt], ['prose', kst('2026-12-26T04:00:00')]);
  const [japanese] = extractSchedules('【参加〆切】2027年2月14日(日)23:59まで', NOW);
  assert.equal(japanese!.endAt, kst('2027-02-14T23:59:00'));
});

test('crosses the year end and shares the month of a day-only end', () => {
  const [crossing] = extractSchedules('기간: 12/22(화) 점검 후 ~ 1/5(화) 10:59', NOW);
  assert.equal(crossing!.endAt, kst('2027-01-05T10:59:00'));
  assert.equal(crossing!.startTimed, false);
  const [weekend] = extractSchedules('📅 12월 26일(토) ~ 27일(일)', NOW);
  assert.equal(weekend!.endAt, kst('2026-12-27T23:59:59'));
});

test('opening hours after a range are not the end time', () => {
  const [item] = extractSchedules('📅 12/26(토) ~ 12/27(일) 10:00~19:00', NOW);
  assert.equal(item!.endAt, kst('2026-12-27T23:59:59'));
});

test('drops dates it cannot trust', () => {
  for (const line of [
    '행사 기간: 12월 26일 ~ 27일 저녁 6시', // a time we do not read
    '행사 기간: 12/26 ~ 12/27 저녁 6시',
    '사용 기한: 12/27 자정까지',
    '일정: 12/25(월) 19:00', // the 25th is a Friday
    '일정: 13/45 19:00',
    '일정: 12/25 7:00 PST',
    'Stream on 12/25 19:00', // no zone known
    '【미국 증시 요약 ｜2026년 12월 24일 (목)】',
    '아마존은 12월 27일까지 연례 행사를 진행하는 가운데 상승했습니다.',
    '기간: 12/1(화) ~ 12/13(일) 23:59', // already over
    '금리는 3.5에서 4.0 사이',
    '11/13(금), 12/27(일), 12/29(화) 19:00',
  ]) assert.deepEqual(extractSchedules(line, NOW), [], line);
});

test('picks useful links and never credits, cut or credentialed URLs', () => {
  const links = extractLinks([
    '➡️상세 내용: https://forum.example.com/view?a=1&b=2',
    '편집, 제작 : https://www.instagram.com/editor/',
    '🎵 MV 보러가기: https://www.youtube.com/watch?v=Hx4XW...',
    '공지: https://user:pass@example.com/',
    'naver.com 안내: https://evil.example.com/',
  ].join('\n'));
  assert.deepEqual(links.map(({ label, url }) => [label, url]), [
    ['상세 내용', 'https://forum.example.com/view?a=1&b=2'],
    // A label that names another site must not hide the destination.
    ['자세히 보기', 'https://evil.example.com/'],
  ]);
});

test('moves represented lines, annotates lists and keeps everything else', () => {
  const [message] = compose([
    '본문 첫 줄', '🗓️행사 기간: 12/24(목) 10:00 ~ 12/31(목) 23:59',
    '➡️상세 내용: https://forum.example.com/view', '12/25(금) 19:00 - 결승전', '#태그 #둘',
  ].join('\n'));
  const text = texts(message!);
  const end = kst('2026-12-31T23:59:00');
  assert.match(text, new RegExp(`\\*\\*행사 기간\\*\\* 12/24\\(목\\) 10:00 ~ 12/31\\(목\\) 23:59 · .*<t:${end}:R> 종료`));
  assert.equal(text.match(/행사 기간/g)!.length, 1);
  assert.match(text, new RegExp(`12/25\\(금\\) 19:00 - 결승전 · <t:${kst('2026-12-25T19:00:00')}:R> 시작`));
  assert.match(text, /본문 첫 줄/);
  assert.match(text, /^-# #태그 #둘$/m);
  assert.ok(!text.includes('forum.example.com'));
  assert.deepEqual(buttons(message!).map((button) => button.label), ['상세 내용', '원문 보기']);
});

test('a link that is not a button keeps its line', () => {
  const [message] = compose('첫째 안내: https://a.example.com/1\n둘째 안내: https://a.example.com/2\n셋째 안내: https://a.example.com/3');
  assert.equal(buttons(message!).length, 3);
  assert.match(texts(message!), /셋째 안내: https:\/\/a\.example\.com\/3/);
});

test('image count decides between a grid and a lead image', () => {
  const galleries = (count: number): number[] => {
    const imageUrls = Array.from({ length: count }, (_, i) => `https://img.example.com/${i}.png`);
    return parts(compose('본문', {}, '', { imageUrls })[0]!)
      .filter((part) => part.type === ComponentType.MediaGallery).map((part) => part.items.length);
  };
  assert.deepEqual([1, 2, 3, 5, 6].map(galleries), [[1], [2], [1, 2], [1, 4], [6]]);
});

test('shadow and off send only the fixed card', () => {
  const body = '🗓️행사 기간: 12/24(목) 10:00 ~ 12/31(목) 23:59';
  for (const layoutMode of ['shadow', 'off'] as const) {
    const messages = compose(body, { layoutMode });
    assert.equal(messages.length, 1);
    assert.ok(!texts(messages[0]!).includes('<t:'));
  }
  assert.equal(compose(body, { v2Mode: 'off' }).length, 1);
  assert.deepEqual(describeLayoutChoice(analyzeContent(body, { now: NOW, imageCount: 3 }), SOURCE).images, 'lead');
});

test('collapsible carries the overflow, or leaves it to the thread', () => {
  const [withFold, withoutFold, fixed] = compose('본문', { collapsible: true }, '나머지 전문');
  assert.equal(withFold!.overflow, '');
  const fold = parts(withFold!).find((part) => part.type === ComponentType.Collapsible);
  assert.equal(fold.items[0].components[0].content, '나머지 전문');
  assert.equal(withoutFold!.overflow, '나머지 전문');
  assert.equal(fixed!.overflow, '나머지 전문');

  const edited = compose('요약', { collapsible: true }, '뒤', { metadata: { editor: 'ai' } })[0]!;
  assert.equal(parts(edited).find((part) => part.type === ComponentType.Collapsible).items[0].components[0].content, '요약\n뒤');
});

test('text that cannot fit falls back before any send', (t) => {
  t.mock.method(console, 'warn', () => {});
  const messages = compose('본문', { collapsible: true }, '가'.repeat(4_100));
  assert.equal(messages.length, 2);
  assert.ok(messages.every((message) => message.overflow.length === 4_100));
  const plan = planCommunityLayout(card('나'.repeat(2_000), { highlights: ['다'.repeat(2_500)] }), analyzeContent(''));
  assert.throws(() => renderLayoutPlan(plan), /text characters/);
});

const apiError = (status: number): DiscordAPIError =>
  new DiscordAPIError({ code: 50035, message: 'Invalid Form Body' }, 50035, status, 'POST', 'https://discord.test', {});

test('only a refused payload moves on to the next layout', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const messages = compose('본문', { collapsible: true }, '나머지');
  let calls = 0;
  const result = await sendFirstAccepted(async () => {
    calls += 1;
    if (calls === 1) throw apiError(400);
    return { id: 'sent' };
  }, messages);
  assert.deepEqual([calls, result.sent.id, result.overflow], [2, 'sent', '나머지']);
  assert.deepEqual([result.layout, result.refused], ['adaptive', ['collapsible']]);

  for (const error of [apiError(500), apiError(403), new Error('timeout')]) {
    calls = 0;
    await assert.rejects(sendFirstAccepted(async () => { calls += 1; throw error; }, messages), error);
    assert.equal(calls, 1, 'an uncertain send must not be repeated');
  }
});

test('shadow mode records whether each layout would have worked', (t) => {
  t.mock.method(console, 'warn', () => {});
  const ok = composeAll('본문', { layoutMode: 'shadow' });
  assert.deepEqual(ok.trials.map(({layout,usable})=>({layout,usable})), [{ layout: 'adaptive', usable: true }]);
  assert.ok(ok.trials[0]?.size && ok.trials[0].size.components > 0 && ok.trials[0].size.textCharacters > 0);
  assert.deepEqual(ok.messages.map((message) => message.layout), ['fixed']);

  const long = composeAll('본문', { layoutMode: 'shadow', collapsible: true }, '가'.repeat(4_100));
  assert.deepEqual(long.trials.map(({ layout, usable }) => [layout, usable]), [['collapsible', false], ['adaptive', true]]);
  assert.match(long.trials[0]!.reason!, /would be cut/);
  assert.equal(long.messages.length, 1);
});

test('a failing analysis is recorded and the fixed card still goes out', (t) => {
  t.mock.method(console, 'warn', () => {});
  const post = { content: '본문', imageCount: 0, sourceUrl: SOURCE };
  const { signals, record } = readCommunityPost(post, 'on', () => { throw new Error('boom'); });
  assert.equal(signals, null);
  assert.deepEqual(record, { mode: 'on', analysis: 'failed', error: 'boom' });
  const { messages, trials } = composeCommunityMessages(
    card('본문'), { signals, original: '본문', overflow: '' }, { v2Mode: 'cards', layoutMode: 'on', collapsible: false },
  );
  assert.deepEqual([messages.map((message) => message.layout), trials], [['fixed'], []]);
  assert.deepEqual(readCommunityPost(post, 'off'), { signals: null, record: null });
});

test('a listed date missing from an edited body keeps its countdown at the top', () => {
  const signals = analyzeContent('12/25(금) 19:00 - 결승전', { now: NOW });
  const plan = planCommunityLayout(card('요약한 본문', { metadata: { editor: 'ai' } }), signals, { now: NOW });
  const schedule = plan.blocks.find((block) => block.kind === 'schedule');
  assert.deepEqual(schedule?.lines, [`**결승전** 12/25(금) 19:00 · <t:${kst('2026-12-25T19:00:00')}:R> 시작`]);
});


test('shadow records plan trials and final delivery, including primary receipt and overflow failures', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const { messages, trials } = composeAll('본문', { layoutMode: 'shadow', collapsible: true }, '가'.repeat(4_100));
  assert.deepEqual(trials.map(({ layout, usable }) => [layout, usable]), [['collapsible', false], ['adaptive', true]]);
  for (const failure of ['none', 'primary', 'receipt', 'overflow', 'completion'] as const) {
    const writes: CommunityDeliveryOutcome[] = [];
    const calls: string[] = [];
    const fail = (phase: string) => { if (phase === failure) throw new Error(phase); };
    let caught: unknown;
    try {
      const sent = await deliverCommunityMessages(messages, {
        send: async (payload) => {
          assert.equal(payload, messages[0]!.payload);
          calls.push('primary');
          fail('primary');
          return { id: 'primary-receipt' };
        },
        record: async (sent) => { assert.equal(sent.id, 'primary-receipt'); calls.push('receipt'); fail('receipt'); },
        overflow: async (_sent, remaining) => { assert.equal(remaining.length, 4_100); calls.push('overflow'); fail('overflow'); },
        complete: async () => { calls.push('completion'); fail('completion'); },
        uncertain: async (error) => { assert.equal((error as Error).message, failure); calls.push('uncertain'); },
        release: async () => assert.fail('an ordinary failure must not release the claim'),
        persist: async (outcome) => { writes.push(outcome); },
      });
      assert.equal(sent.id, 'primary-receipt');
    } catch (error) { caught = error; }
    assert.deepEqual(writes[0], { status: 'pending', primary: 'pending' });
    const observation = buildCommunityLayoutRecord({ mode: 'shadow', analysis: 'success' }, trials, writes[1]!);
    assert.equal(observation.plan, 'usable');
    assert.deepEqual(observation.trials, trials);
    assert.equal(observation.outcome, writes[1]);
    assert.equal(calls.filter((call) => call === 'primary').length, 1, 'never resend shadow cards');
    if (failure === 'none') {
      assert.equal(caught, undefined);
      assert.deepEqual(writes[1], { status: 'sent', primary: 'accepted', layout: 'fixed', refused: [] });
      assert.deepEqual(calls, ['primary', 'receipt', 'overflow', 'completion']);
    } else {
      assert.equal((caught as Error).message, failure);
      assert.equal(writes[1]?.status, 'uncertain');
      assert.equal(writes[1]?.primary, failure === 'primary' ? 'uncertain' : 'accepted');
      assert.equal(writes[1]?.phase, failure);
      assert.equal(calls.at(-1), 'uncertain');
    }
  }
});

test('layout persistence failures never turn a successful send into failure or hide the original send error', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const messages = compose('본문', { layoutMode: 'shadow' });
  for (const failSend of [false, true]) {
    let sentCount = 0;
    let uncertainCount = 0;
    let persistCount = 0;
    const result = deliverCommunityMessages(messages, {
      send: async () => { sentCount++; if (failSend) throw new Error('send failed'); return { id: 'receipt' }; },
      record: async () => {},
      overflow: async () => {},
      complete: async () => {},
      uncertain: async () => { uncertainCount++; throw new Error('checkpoint failed'); },
      release: async () => assert.fail('an ordinary failure must not release the claim'),
      persist: async () => { persistCount++; throw new Error('metadata write failed'); },
    });
    if (failSend) await assert.rejects(result, /send failed/);
    else assert.equal((await result).id, 'receipt');
    assert.equal(sentCount, 1);
    assert.equal(persistCount, 2);
    assert.equal(uncertainCount, failSend ? 1 : 0);
  }
});

test('layout metadata persistence checks the item and actual updated row, tolerates DB failure', async (t) => {
  const warnings = t.mock.method(console, 'warn', () => {});
  for (const state of ['success', 'error', 'missing', 'throw'] as const) {
    const calls: unknown[] = [];
    const metadata = { layout: { outcome: { status: 'uncertain', primary: 'accepted', phase: 'overflow' } } };
    const query = {
      update: (value: unknown) => { calls.push(value); return query; },
      eq: (key: string, value: string) => { calls.push([key, value]); return query; },
      select: async (value: string) => {
        calls.push(value);
        if (state === 'throw') throw new Error('network');
        return { error: state === 'error' ? { message: 'DB error' } : null, data: state === 'success' ? [{ youtube_id: 'Ug123' }] : [] };
      },
    };
    const before = warnings.mock.callCount();
    await updateYouTubeItemMetadata({ from: (table: string) => { calls.push(table); return query; } } as any, {
      kind: 'community_post', youtubeId: 'Ug123', metadata,
    });
    assert.deepEqual(calls, ['muel_youtube_items', { metadata }, ['kind', 'community_post'], ['youtube_id', 'Ug123'], 'youtube_id']);
    assert.equal(warnings.mock.callCount() - before, state === 'success' ? 0 : 1);
  }
});

test('layout record explicitly distinguishes unusable plans and failed analysis', () => {
  const outcome = { status: 'sent', primary: 'accepted', layout: 'fixed' } as const;
  assert.deepEqual(buildCommunityLayoutRecord({ analysis: 'success' }, [{ layout: 'adaptive', usable: false, reason: 'too long' }], outcome),
    { analysis: 'success', plan: 'unusable', trials: [{ layout: 'adaptive', usable: false, reason: 'too long' }], outcome });
  assert.deepEqual(buildCommunityLayoutRecord({ analysis: 'failed', error: 'boom' }, [], outcome),
    { analysis: 'failed', error: 'boom', plan: 'not_attempted', trials: [], outcome });
});


test('abbreviated range end preserves an explicit clock and declines unparsed clock suffixes', () => {
  for (const line of ['행사 기간: 12월 26일 ~ 27일 18:00', '행사 기간: 12월 26일 ~ 27일 오후 6시', '행사 기간: 12월 26일(토) ~ 27일(일) 오후 6시 0분']) {
    const [range] = extractSchedules(line, NOW);
    assert.equal(range?.endAt, kst('2026-12-27T18:00:00'), line);
    assert.match(range!.text, /18:00|오후 6시/);
  }
  assert.equal(extractSchedules('행사 기간: 12월 26일 ~ 27일 10:00~19:00', NOW)[0]?.endAt, kst('2026-12-27T23:59:59'));
  for (const line of ['행사 기간: 12월 26일 ~ 27일 18:xx', '행사 기간: 12월 26일 ~ 27일 오후 18시', '행사 기간: 12월 26일 ~ 27일 18:70', '행사 기간: 12월 26일 ~ 27일 오후 6시반']) {
    assert.deepEqual(extractSchedules(line, NOW), [], line);
  }
});

test('full dates follow the same clock rules as abbreviated ends', () => {
  for (const line of [
    '행사 기간: 12월 26일 ~ 12월 27일 오후 6시반', '행사 기간: 12월 26일 ~ 12월 27일 오후 6시 반까지',
    '행사 기간: 12월 26일 ~ 12월 27일 18:70', '행사 기간: 12월 26일 ~ 12월 27일 18:xx',
    '행사 기간: 12월 26일 ~ 12월 27일 오후 18시', '행사 기간: 12월 26일 ~ 12월 27일 24:30',
    '사용 기한: 12/27 18:00:30까지', '시작: 12월 26일 오후 6시반',
    '시작: 12월 26일 오후 6시반에 만나요', '시작: 12월 26일 오후 6시 반에는 열려요', '시작은 12월 26일 오후 6시반이에요',
    '행사 기간: 12월 26일 ~ 27일 오후 6시반에 종료',
  ]) assert.deepEqual(extractSchedules(line, NOW), [], line);
  assert.equal(extractSchedules('행사 기간: 12월 26일 ~ 12월 27일 오후 6시 30분', NOW)[0]?.endAt, kst('2026-12-27T18:30:00'));
  assert.equal(extractSchedules('행사 기간: 12월 26일 ~ 12월 27일 24:00', NOW)[0]?.endAt, kst('2026-12-28T00:00:00'));
  assert.equal(extractSchedules('12/26(토) 19:00 반포한강공원에서 만나요', NOW)[0]?.startAt, kst('2026-12-26T19:00:00'));
  assert.equal(extractSchedules('12월 26일 오전 0시 공개', NOW)[0]?.startAt, kst('2026-12-26T00:00:00'));
  assert.deepEqual(extractSchedules('12월 26일 3시간 연속 방송', NOW), [], 'a duration is not a clock time');
});

test('adaptive formatting that expands a valid preview never silently cuts source body', (t) => {
  t.mock.method(console, 'warn', () => {});
  const source = ['짧은 제목', ...Array(350).fill('#태그')].join('\n');
  assert.ok(source.length < 1_950);
  const { messages, trials } = composeAll(source, { layoutMode: 'shadow' });
  assert.deepEqual(messages.map((message) => message.layout), ['fixed']);
  assert.equal(trials[0]?.usable, false);
  assert.match(trials[0]?.reason ?? '', /would be cut/);
  const on = composeAll(source, { layoutMode: 'on' });
  assert.deepEqual(on.messages.map((message) => message.layout), ['fixed']);
});


test('full-date endpoints reject incomplete or invalid clocks rather than inventing a countdown', () => {
  for (const line of [
    '행사 기간: 12월 26일 ~ 12월 27일 오후 6시반',
    '행사 기간: 12월 26일 ~ 12월 27일 18:70',
    '행사 기간: 12월 26일 ~ 12월 27일 18:xx',
    '행사 기간: 12월 26일 ~ 12월 27일 24:59',
    '행사 기간: 12월 26일 ~ 12월 27일 오후 18시',
    '행사 기간: 12월 26일 ~ 12월 27일 18:00:30',
  ]) assert.deepEqual(extractSchedules(line, NOW), [], line);
  for (const line of ['행사 기간: 12월 26일 ~ 12월 27일 18:00', '행사 기간: 12월 26일 ~ 12월 27일 오후 6시', '행사 기간: 12월 26일 ~ 27일 오후 6시']) {
    assert.equal(extractSchedules(line, NOW)[0]?.endAt, kst('2026-12-27T18:00:00'), line);
  }
  assert.equal(extractSchedules('행사 기간: 12월 26일 ~ 12월 27일 24:00', NOW)[0]?.endAt, kst('2026-12-28T00:00:00'));
});
