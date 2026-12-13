import { generateText, Output } from 'ai';
import { z } from 'zod';
import { getPrimaryTextModel } from './modelRegistry.js';
import { logMuelBackgroundAiEvent } from './muelAiEvents.js';
import { getSupabaseClient } from './supabase.js';
import { DISCORD_SAFE } from './rendering/discordLimits.js';
import { safeBreakIndex } from './rendering/discordText.js';

export const splitCommunityBody = (input: string, maxPreviewLength = 1950): { preview: string; overflow: string } => {
  const text = String(input || '').replace(/\r\n/g, '\n').trim();
  if (text.length <= maxPreviewLength) {
    return { preview: text, overflow: '' };
  }

  // URL-safe boundary: never split inside a link when carving preview/overflow.
  const at = safeBreakIndex(text, maxPreviewLength);
  return {
    preview: text.slice(0, at).trim(),
    overflow: text.slice(at).trim(),
  };
};

const CommunityPostSchema = z.object({
  title: z.string().describe('한국어 Discord 카드 제목. 최대 50자. 원문 핵심을 충실히 요약한다.'),
  subtitle: z.string().optional().describe('선택 한국어 한 줄 설명. 최대 100자. 유용한 맥락이 없으면 생략한다.'),
  body: z.string().describe('한국어 본문. 원문의 사실, 숫자, 날짜, 링크, 고유명사는 보존하고 없는 내용을 만들지 않는다.'),
  highlights: z.array(z.string()).optional().describe('선택 한국어 bullet 항목. 날짜, 링크, 보상, 일정처럼 중요한 항목만 포함한다.'),
});
export type EditedCommunityPost = z.infer<typeof CommunityPostSchema>;

const PRESERVED_LITERAL_RES = [
  /\d{1,2}월\s*\d{1,2}일/g,
  /(?:오전|오후)\s*\d{1,2}시(?:\s*\d{1,2}분)?/g,
  /\b\d{1,2}:\d{2}(?:\s*(?:KST|JST|UTC|PST|EST))?\b/g,
  /https?:\/\/\S+/g,
  /\b\d{4}-\d{2}-\d{2}\b/g,
  /\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2}\b/g,
  /\b\d{1,3}(?:,\d{3})+\b/g,
  /\b\d+(?:\.\d+)?%/g,
  /\b\d{1,2}\s?(?:AM|PM|am|pm)\b/g,
  /\b[A-Z][A-Za-z]+:\s*[A-Z][A-Za-z]+(?:\s+[A-Z][A-Za-z]+)*\b/g,
  /\b[A-Z][A-Z0-9]{2,}\b/g,
];

export const preserveSourceLiterals = (rawContent: string, data: EditedCommunityPost): EditedCommunityPost => {
  const literals = [...new Set(PRESERVED_LITERAL_RES.flatMap((re) => rawContent.match(re) ?? []))];
  if (literals.length === 0) return data;

  const rendered = [
    data.title,
    data.subtitle ?? '',
    data.body,
    ...(data.highlights ?? []),
  ].join('\n');
  const missing = literals.filter((literal) => !rendered.includes(literal));
  if (missing.length === 0) return data;

  const body = [data.body, `원문 표기 · ${missing.join(', ')}`].filter(Boolean).join('\n');
  return { ...data, body };
};

/**
 * Hard length caps on the AI edit, so a verbose model answer can't push the
 * card past Discord limits or bury the post. The original text still goes to
 * the overflow thread when it is long.
 */
export const clampEditedPost = (data: EditedCommunityPost): EditedCommunityPost => {
  const clip = (value: string, max: number): string => {
    const text = value.trim();
    if (text.length <= max) return text;
    return `${text.slice(0, safeBreakIndex(text, max - 1)).trimEnd()}…`;
  };
  return {
    title: clip(data.title, 60),
    subtitle: data.subtitle ? clip(data.subtitle, 120) : undefined,
    body: clip(data.body, DISCORD_SAFE.communityBodyWithImage),
    highlights: data.highlights?.slice(0, 6).map((item) => clip(item, 155)),
  };
};

export const editCommunityPost = async (authorName: string, rawContent: string): Promise<{ data: EditedCommunityPost, modelId: string } | null> => {
  const resolvedModel = getPrimaryTextModel('summary');
  if (!resolvedModel) {
    return null;
  }

  const supabase = getSupabaseClient();
  const startedAt = Date.now();

  try {
    const { output: object, usage, providerMetadata } = await generateText({
      model: resolvedModel.model,
      output: Output.object({ schema: CommunityPostSchema }),
      prompt: `You are editing a YouTube community post from channel "${authorName}" into a concise Discord embed card for Korean Discord users.

Rules:
- Write the title, subtitle, body, and highlights in natural Korean by default.
- If the source is English, Japanese, or another language, translate the meaning into Korean.
- Preserve every fact, number, date, link, event name, game title, person name, and proper noun that you include.
- Do not add, infer, or rewrite facts that are not present in the source.
- If a source detail is ambiguous, keep the original wording instead of guessing.
- Keep official titles, URLs, character names, and product names unchanged when translating them would be misleading.
- Preserve exact URL and time expressions such as "8 PM"; do not translate or normalize them.
- Keep the tone neutral and editorial. Do not turn the post into exaggerated marketing copy.
- Use Markdown only when it improves readability.

Source post:
${rawContent}`,
      temperature: 0.1, // Lower temperature for faithfulness
    });
    void logMuelBackgroundAiEvent(supabase, {
      source: 'youtube_monitor',
      status: 'success',
      taskType: 'summary',
      resolvedModel: { provider: resolvedModel.provider, modelId: resolvedModel.modelId, task: resolvedModel.task },
      startedAt,
      usage,
      providerMetadata,
      metadata: { step: 'edit_community_post', authorName },
    });
    const data = preserveSourceLiterals(rawContent, clampEditedPost(object));
    // If the source references cannot fit, use the intact original + overflow.
    return data.title && data.body && data.body.length <= DISCORD_SAFE.communityBodyWithImage
      ? { data, modelId: resolvedModel.modelId }
      : null;
  } catch (error) {
    const errClass = error instanceof Error ? error.name : typeof error;
    const errMsg = error instanceof Error ? error.message : String(error);
    const isSchemaFailure = errClass === 'AI_NoObjectGeneratedError' || errMsg.includes('did not match schema');
    void logMuelBackgroundAiEvent(supabase, {
      source: 'youtube_monitor',
      status: isSchemaFailure ? 'fallback' : 'error',
      taskType: 'summary',
      resolvedModel: { provider: resolvedModel.provider, modelId: resolvedModel.modelId, task: resolvedModel.task },
      startedAt,
      errorClass: errClass,
      errorMessage: errMsg.slice(0, 240),
      fallbackReason: isSchemaFailure ? 'summary_schema_match_failed' : null,
      metadata: { step: 'edit_community_post', authorName },
    });
    console.warn('[youtube] community edit unavailable', errClass);
    return null;
  }
};

export const originalPostCard = (preview: string): { title?: string; body: string } => {
  const [first, ...rest] = preview.split('\n');
  const title = first.trim();
  if (!title || title.length > 100 || /^https?:\/\//i.test(title)) return { body: preview };
  return { title, body: rest.join('\n').trim() };
};
