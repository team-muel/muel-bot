# Conversation window

Muel follows a conversation by keeping a short window of it, not by searching long-term memory. It runs per scope when that privacy stage is released in `src/privacyHold.ts`. **1:1 DMs (L2) are on for everyone**, approved by Kim on 2027-01-01 KST; each person can turn theirs off. **Everything else (L3) is off.**

## Layers

| Layer | What it holds | Limit |
| --- | --- | --- |
| Short-term | Raw text of finished exchanges with Muel | 120 messages per topic, 6 hours |
| Summary | One summary of the older part, plus the newest raw turns (about 1,800 characters, at least the last exchange) | Made at 3,000 characters or 40 messages, and for text that reaches 5 hours. Gone 24 hours after its last update, or when its oldest content is 72 hours old |
| Topic | A new topic starts on a cue ("그나저나", "다른 얘기"). A pause does not end a topic. The old one folds into its own summary | 3 folded topics |

Search only looks outside the current window: when the person refers back ("아까", "전에"), the closest folded topic is added as background. It compares character pairs. There are no embeddings.

A prompt carries at most 4,200 characters of raw turns; a very long message keeps its beginning and end. Folding starts below that limit, so older turns are in the summary by the time they stop being sent. The gaps: a reply sent while a summary is still being made, a failed summary, and a long DM just re-read after a restart.

The provider's limits are shared by everyone (8K tokens a minute and 100 requests a day on Groq's base tier), so length comes from the summary, not from a bigger prompt:

- A summary waits 30 seconds after the last reply unless the window is nearly full, and reads at most about 4,000 characters. The rest follows a minute later.
- Summaries stop at 70% of the daily request count. What is left is for replies.
- If the provider refuses a reply for its size or rate, it is tried once more with the summary and the last exchange only.

## Where data lives

- Raw conversation text is in process memory only. Expired text is swept every 5 minutes.
- DM summaries are also saved in `muel_context_window_summaries` (approved by Kim on 2027-01-01 KST), one row per topic, with the IDs of the messages they used. The limits are the same: 24 hours after the last update, 72 hours after the oldest content. A `pg_cron` job (`muel_context_window_expire`, every 10 minutes) deletes expired rows even when the bot is down. Anyone with database access can read them, and Supabase's daily backups can hold a deleted row for up to 7 more days.
- After a restart, a DM window is rebuilt from the last 100 messages of that same DM, up to 6 hours old. Only a question and Muel's plain reply to it are used. Alerts, mailbox notes, cards, game messages and delivery-alert answers are skipped. Saved summaries come back with their topics, and messages they already cover are not read twice. A summary is refused and deleted if it is older than the person's last clear, or if a message it used was deleted or edited while the bot was down (checked within the last 100 messages). If the DM or the saved summaries cannot be read, that reply uses the current message only and the next one tries again.
- `muel_context_window_prefs` stores the account ID, whether the window is off, and the time before which nothing may be read back. It has no conversation text. Rows there exist only for people who used a control.
- Replies and summaries go to the one configured private chat provider. There is no fallback provider. In channels, speakers are labelled A, B, C instead of named.

## Deleting and opting out

These are exact phrases sent to Muel, so no command registration is needed: `맥락 보기`, `맥락 지우기`, `맥락 끄기`, `맥락 켜기`.

- Clearing or turning it off removes the person's messages, Muel's answers to them, and every summary that used them, in all scopes, saved ones included. A reply or summary still in progress cannot write them back.
- Deleting or editing a Discord message removes it, its answer, and a summary that used it, saved or not.
- If the opt-out record cannot be read, that reply uses the current message only.
- If saving a control fails, memory is still cleared and the person is told to try again.
- This does not delete the Discord messages, the separate archive, database backups, or anything a provider already received.

The first reply in a DM ends with one small line saying that the window exists and how to turn it off. It is not repeated while that line is in the last 100 messages, or for someone who has used a control.

## Releasing a stage (after Kim approves it)

These were the steps for L2. L3 needs its own approval and its own notice.

1. Apply `20261228120000_muel_context_window_prefs.sql`.
2. In its own pull request, add `'L2'` to `RELEASED_STAGES`. The privacy notice, the help text and the empty-message reply switch with it. The rest of the hold stays active.
3. Update the privacy page in muel-tree before deploying.
4. In a test DM: ask a follow-up, change topic and refer back, then `맥락 지우기` and `맥락 끄기`. Restart and confirm it is still off.
5. Watch the Groq count (`GROQ_DAILY_REQUEST_LIMIT`, 100 by default). A summary costs one request.

To roll back, remove `'L2'`. The raw text disappears with the restart and saved summaries expire; `delete from public.muel_context_window_summaries` removes them at once. To keep summaries in memory only, remove `saved` in `getConversationWindows`.
