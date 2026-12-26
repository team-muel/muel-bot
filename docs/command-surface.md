# Command surface

How Muel's slash commands look and answer. Code: `src/commandReply.ts` and the handler for each command.

## Rules

1. **One feature, one entry.** No subcommands: Discord lists each one as its own command. A feature with several actions opens a panel, or takes one optional `동작`.
2. **A bare command only shows.** `/환영`, `/허브`, `/구독`, `/메모`, `/오늘의질문` and `/반복공지` show the current state and change nothing. One exception: `/메모 내용:…` saves the note without a `동작`, because text to save has only one meaning. `/구독` with a link but no `동작` asks, since it could mean add or remove.
3. **The same words everywhere.** 보기, 추가, 삭제, 켜기, 끄기.
4. **Answers are embeds.** Use `commandCard`, `doneCard` or `failCard`; green shows information, success green means something changed, red means it did not. A test scans all of `src` and fails when an interaction is answered with plain text.
5. **Answers are private**, except `/구독` in a DM, and never ping.
6. **Every control checks again.** Hiding a button is not a permission check.
7. **Conversation stays plain text.** Mentions, DMs and research results are not commands.

## Panels

| Command | Who | What it opens |
|---|---|---|
| `/오늘의질문` | everyone | State and 질문 제안. With Manage Server: 설정, 질문 넣기, 제안 검토, 지금 올리기, 끄기 |
| `/반복공지` | Manage Server | List, 새 공지, and per announcement: 고치기, 멈추기, 지우기, 알릴 역할 |

`지금 올리기` asks first. The confirm button carries the id of the click that opened it, and that id is the ledger key, so pressing it twice posts once.

Changing when an announcement posts never triggers a late post. If the new time has just passed, that local day is closed in the ledger before the change is saved. Automatic announcements use one claim per announcement and local date: changing the time to a future slot on the same day cannot post again after a send. Editing only the text leaves a post that is about to go out alone. The panel shows the next scheduled slot, which is skipped if that day already has a closed claim. Legacy date-and-time claims conservatively close their date for the new scheduler; no existing ledger history is rewritten. Before merging/deploying, apply and verify the additive announcement day index migration (see `docs/deployment-operations.md`); this prevents old time-key and new day-key workers from both claiming the same day during rolling deployment.

A form cannot be reopened with its input. When it is refused, the answer hands the typed text back.

## Adding a command

- `/질문제안` was folded into `/오늘의질문`. Registration replaces the whole global set, so removed commands disappear; a stale client gets the "지금은 없는 명령어야" card.
- Keep option values stable when renaming a label: the value is what handlers and the HTTP path read.
