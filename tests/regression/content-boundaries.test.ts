import { test } from 'node:test';
import assert from 'node:assert/strict';
import { splitForDiscord } from '../../src/rendering/discordText.js';
import { shortTitle, truncateDiscordText } from '../../src/rendering/discordLimits.js';
import { deliverOverflowChunks } from '../../src/rendering/discordDelivery.js';
import { richPayload } from '../../src/archivist/richPayload.js';
import { mergeVideoEntries } from '../../src/youtubeFeed.js';
import { originalPostCard, preserveSourceLiterals, splitCommunityBody } from '../../src/youtubeCommunityEditor.js';

test('emoji, small budgets and long image captions stay intact', () => {
  const text = '🍀'.repeat(1000);
  const chunks = splitForDiscord(text, 99);
  assert.ok(chunks.every(c => c.length <= 99 && c.isWellFormed()));
  assert.equal(chunks.join(''), text);
  assert.ok(shortTitle(text, 90).isWellFormed());
  assert.ok(truncateDiscordText(text, 3).length <= 3);
  assert.throws(() => splitForDiscord(text, 0), RangeError);
  const post = splitCommunityBody(text, 1400);
  assert.equal(post.preview.length, 1400);
  assert.equal(post.preview + post.overflow, text);
});

test('preserve Korean schedules, a linked original, and one copy of each upload', () => {
  const raw = '12월 13일 오후 2시 30분 14:30 KST https://example.org/event';
  const edited = preserveSourceLiterals(raw, { title: '공지', body: '점검 안내' });
  for (const token of ['12월 13일', '오후 2시 30분', '14:30 KST', 'https://example.org/event']) {
    assert.ok(edited.body.includes(token));
  }
  assert.deepEqual(originalPostCard('새 소식\n오늘 시작'), { title: '새 소식', body: '오늘 시작' });
  assert.deepEqual(originalPostCard('https://example.org'), { body: 'https://example.org' });
  const item = { id: 'a', title: 'A', content: '', author: '', link: '', published: '' };
  const next = { ...item, id: 'b' };
  assert.deepEqual(mergeVideoEntries([item,item], [item,next,next]), [item,next]);
});

test('long replies continue inline in DMs, never replay a partially sent thread', async () => {
  const sent: string[] = [];
  const msg = { channel: { send: async ({ content }: { content: string }) => sent.push(content) } };
  const rest = ['1', '2', '3'];
  await deliverOverflowChunks(msg, {}, rest);
  assert.deepEqual(sent, rest);
  let count = 0;
  const anchor = { startThread: async () => ({ send: async () => {
    if (++count === 2) throw Error('interrupted');
  } }) };
  await assert.rejects(deliverOverflowChunks(msg, anchor, ['a'.repeat(1900), 'b'.repeat(1900), 'c']), /interrupted/);
  assert.equal(count, 2);
  assert.deepEqual(sent, rest);
});

test('archive projection keeps indices stable and removes duplicate visible text', () => {
  const data = richPayload({
    id: 'm', content: '새 소식', embeds: [{ toJSON: () => ({ title: '새 소식' }) }],
    components: [{ type: 1, components: [{ label: '열기' }] }],
  } as any);
  assert.equal(data.rendered_text, '새 소식\n열기');
  assert.equal(data.embeds[0].embed_index, 0);
  assert.equal(data.components[0].component_index, 0);
});

test('another inbox and old public share controls are refused before reading or publishing', async () => {
  const { handleRollingCommand, handleRollingButton } = await import('../../src/rollingPaperHandler.js');
  const notices: string[] = [];
  const capture = async ({ embeds }: any) => { notices.push(embeds[0].data.description); };
  const user = { id: 'self' };
  await handleRollingCommand({
    user, options: { getUser: () => ({ id: 'other' }), getString: () => '' },
    deferred: true, deferReply: async () => {}, editReply: capture,
  } as any);
  for (const customId of ['rp:btn:showrecv', 'rp:btn:show:other']) {
    await handleRollingButton({ user, customId, reply: capture } as any);
  }
  assert.equal(notices.length, 3);
  assert.match(notices[0], /볼 수 없어/);
  assert.ok(notices.slice(1).every(text => text.includes('만료')));
});

test('archive checkpoints require a complete owned page and exact snowflake order', async () => {
  const { validateArchivePage } = await import('../../src/archivist/workers.js');
  const row = { guildId: 'g', channelId: 'c', id: '1000000000000000000', author: { id: 'a' } } as any;
  validateArchivePage([row], 'g', 'c', '1000000000000000001');
  for (const patch of [{ guildId: null }, { channelId: 'elsewhere' }, { author: null }, { id: 'invalid' }]) {
    assert.throws(() => validateArchivePage([row, { ...row, ...patch }], 'g', 'c'));
  }
  assert.throws(() => validateArchivePage([row], 'g', 'c', row.id));
});
