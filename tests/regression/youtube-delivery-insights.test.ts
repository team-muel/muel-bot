import assert from 'node:assert/strict';
import { test } from 'node:test';
process.env.DISCORD_BOT_TOKEN ??= 'smoke-test-dummy';
const {
  detectSourceLanguage,
  shouldUseAiEdit,
  insightColumns,
  formatStaleDeliveryAlert,
  summarizeReactions,
  parseBlockedSourceError,
} = await import('../../src/youtubeDeliveryInsights.js');

test('source language is detected from script, ignoring links and tags', () => {
  assert.equal(detectSourceLanguage('오늘 방송은 저녁 8시에 시작합니다! 많이 와주세요 https://youtu.be/abcdefghijk'), 'ko');
  assert.equal(detectSourceLanguage('本日20時から配信します！ぜひ来てください'), 'ja');
  assert.equal(detectSourceLanguage('New merch drops this Friday at 8 PM. Stay tuned!'), 'en');
  assert.equal(detectSourceLanguage('오늘 방송 来てね see you'), 'mixed');
  assert.equal(detectSourceLanguage('🎉🎉 https://example.com #event'), 'unknown');
});

test('AI edit runs only for translation or long posts', () => {
  assert.equal(shouldUseAiEdit('ko', '짧은 한국어 공지'), false);
  assert.equal(shouldUseAiEdit('unknown', '🎉'), false);
  assert.equal(shouldUseAiEdit('ja', '短い'), true);
  assert.equal(shouldUseAiEdit('mixed', '오늘 来てね'), true);
  assert.equal(shouldUseAiEdit('ko', '가'.repeat(1501)), true);
});

test('ledger insight columns are bounded and dates normalized', () => {
  const cols = insightColumns({
    editMode: 'ai', editModel: 'internal-model', editReason: 'x'.repeat(200),
    sourceLanguage: 'ja', sourcePublishedAt: '2026-12-12T01:02:03Z',
  });
  assert.equal((cols.edit_reason as string).length, 80);
  assert.equal(cols.source_published_at, '2026-12-12T01:02:03.000Z');
  assert.equal(insightColumns({ editMode: 'none', editModel: null, editReason: 'video_card', sourceLanguage: null, sourcePublishedAt: '3 days ago' }).source_published_at, null);
});

test('stale delivery alert is deduplicated per claim and never offers a re-send', () => {
  const alert = formatStaleDeliveryAlert({ source_id: 4, youtube_id: 'MOORqKK0f50', kind: 'video', status: 'legacy_claimed', channel_id: '1', claimed_at: '2026-12-05T08:21:47Z' }, 3);
  assert.equal(alert.dedupeKey, 'youtube-stale:4:MOORqKK0f50');
  assert.match(alert.body, /자동 재발송은 하지 않아요/);
});

test('reaction snapshot counts unicode and custom emoji separately', () => {
  const message = { reactions: { cache: { values: () => [
    { emoji: { name: '👍', id: null }, count: 3 },
    { emoji: { name: 'muel', id: '123' }, count: 2 },
  ] } } };
  assert.deepEqual(summarizeReactions(message), { total: 5, by_emoji: { '👍': 3, 'custom:123': 2 } });
});

test('a source blocked by a legacy claim is recognized from its error text', () => {
  assert.deepEqual(
    parseBlockedSourceError('YouTube delivery MOORqKK0f50 needs reconciliation (state=legacy_claimed); source cursor preserved'),
    { youtubeId: 'MOORqKK0f50', status: 'legacy_claimed' },
  );
  assert.equal(parseBlockedSourceError('YouTube video feed returned HTTP 503'), null);
  assert.equal(parseBlockedSourceError(null), null);
});
