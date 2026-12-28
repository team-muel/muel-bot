# Conversation window

Muel follows a conversation by keeping a short window of it, not by searching long-term memory. **It is off.** It starts per scope when that privacy stage is released in `src/privacyHold.ts`: a 1:1 DM needs L2, everything else needs L3.

## Layers

| Layer | What it holds | Limit |
| --- | --- | --- |
| Short-term | Raw text of finished exchanges with Muel | 30 messages per topic, 6 hours |
| Summary | One summary of the older part, plus the newest 8 raw messages | Made at 16 messages. Gone 24 hours after its last update, or when its oldest content is 72 hours old |
| Topic | A new topic starts on a cue ("그나저나", "다른 얘기") or a 2 hour pause. The old one folds into its own summary | 3 folded topics |

Search only looks outside the current window: when the person refers back ("아까", "전에") or returns after a pause, the closest folded topic is added as background. It compares character pairs. There are no embeddings.

A prompt carries at most 3,000 characters of raw turns.

## Where data lives

- Conversation text is in process memory only. Expired text is swept every 5 minutes.
- After a restart, a DM window is rebuilt from the last 30 messages of that same DM, up to 6 hours old. Only a question and Muel's plain reply to it are used. Alerts, mailbox notes, cards, game messages and delivery-alert answers are skipped. Summaries are not restored, they are made again when needed.
- `muel_context_window_prefs` stores the account ID, whether the window is off, and the time before which nothing may be read back. It has no conversation text. Rows exist only for people who used a control.
- Replies and summaries go to the one configured private chat provider. There is no fallback provider. In channels, speakers are labelled A, B, C instead of named.

## Deleting and opting out

These are exact phrases sent to Muel, so no command registration is needed: `맥락 보기`, `맥락 지우기`, `맥락 끄기`, `맥락 켜기`.

- Clearing or turning it off removes the person's messages, Muel's answers to them, and every summary that used them, in all scopes. A reply or summary still in progress cannot write them back.
- Deleting or editing a Discord message removes it, its answer, and a summary that used it.
- If the opt-out record cannot be read, that reply uses the current message only.
- If saving a control fails, memory is still cleared and the person is told to try again.
- This does not delete the Discord messages, the separate archive, or anything a provider already received.

## Releasing L2 (after Kim approves it)

1. Apply `20261228120000_muel_context_window_prefs.sql`.
2. In its own pull request, add `'L2'` to `RELEASED_STAGES`. The privacy notice, the help text and the empty-message reply switch with it. The rest of the hold stays active.
3. Update the privacy page in muel-tree before deploying.
4. In a test DM: ask a follow-up, change topic and refer back, then `맥락 지우기` and `맥락 끄기`. Restart and confirm it is still off.
5. Watch the Groq count (`GROQ_DAILY_REQUEST_LIMIT`, 100 by default). A summary costs one request, about one for every four exchanges in a long topic, plus one per topic change.

To roll back, remove `'L2'`. The text disappears with the restart.
