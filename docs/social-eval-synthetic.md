# Synthetic social evaluation (offline, P1)

The old startup evaluator reads `muel_social_eval_cases`, builds the real DB and
history-based context, invokes the configured chat lane, and writes text in
`muel_ai_events`. It now exits before **any DB query or provider call** while
the privacy hold is active, even if `ENABLE_SOCIAL_EVAL=true`. Its historic
mode is not a candidate evaluation path.

Run the independent, deterministic synthetic regression:

```sh
node --import tsx scripts/social-eval-synthetic.ts
```

Five committed fictional current-only prompts cover unseen alert, archive
versus memory, unavailable server tools, an explicit date and a self-contained question. The
runner uses the static privacy prompt without overlays, history, user IDs,
DB, API credentials, network, or telemetry. Both mock reference and candidate
use the **same** committed passing samples, and a negative control uses
intentionally failing samples to verify the judge. Their labels and reports
are distinct, counts only. They are not actual Groq/Gemini model outputs and
do not establish equivalence, live model quality, cost or production validity.
The reviewed candidate model label is `gemini-3.5-flash-lite` (official stable
model endpoint, [Google model reference](https://aistudio.google.com/docs/models/gemini-3.5-flash-lite),
checked 2026-12-27). No environment variable switches the production provider.
An unreviewed model label or sample is rejected. Future model execution,
provider data flow, budget, fixture authoring and external comparisons need
their own reviewed approval; no automated live adapter is included here.

The usual smoke suite exercises the legacy hold guard with throwing DB/network
doubles, synthetic positive and negative samples, static prompt/one-current-
message construction, and import isolation. No production run or migrations.
