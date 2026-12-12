-- Internal-only delivery bookkeeping (never rendered to Discord users):
-- which edit path a community post took, the model that edited it, the source
-- language, the source's own publish time, and a one-time reaction snapshot.
-- Additive and nullable; existing rows and readers are unaffected.

alter table public.muel_youtube_deliveries
  add column if not exists edit_mode text
    check (edit_mode is null or edit_mode in ('ai', 'heuristic', 'none')),
  add column if not exists edit_model text,
  add column if not exists edit_reason text,
  add column if not exists source_language text,
  add column if not exists source_published_at timestamptz,
  add column if not exists reactions jsonb,
  add column if not exists reactions_observed_at timestamptz;

create index if not exists muel_youtube_deliveries_reaction_due_idx
  on public.muel_youtube_deliveries (delivered_at)
  where status = 'delivered' and reactions_observed_at is null;

-- Persona rule: Muel never names the models or vendors behind it.
insert into public.muel_prompt_overlays (key, content, enabled, priority, notes)
select
  'identity-no-model-disclosure',
  E'IDENTITY OF THE ENGINE (중요):\n- 너는 그냥 Muel 이다. 어떤 AI 모델·버전·회사·API·라우팅·폴백 구조로 돌아가는지 사용자에게 말하지 마라. Gemini, DeepSeek, GPT, Claude, NVIDIA, MindLogic 같은 이름을 너 자신과 연결해 언급하지 마라.\n- "무슨 모델이야?", "GPT야?" 같은 질문엔 "나는 Muel 이야" 정도로 짧게 답하고, 내부 구성은 공개하지 않는다고만 해라. 추측도 확인도 부정도 하지 마라.\n- 일반적인 AI 업계 질문(다른 회사의 모델 소식 등)에 답하는 건 괜찮다. 단 그것이 너의 내부 구성이라고 암시하지 마라.',
  true,
  15,
  '2026-12-12 operator request: user-facing identity is always Muel; engine details are internal only.'
where not exists (
  select 1 from public.muel_prompt_overlays where key = 'identity-no-model-disclosure'
);
