# Muel /위키 viewer
Gateway-only command; mailbox gate remains first. HTTP mode returns an explicit unsupported message. No registration or deployment in this PR. If approved, register only this command using REGISTER_MUEL_WIKI_COMMAND_ON_READY=true (automatic bulk registration remains disabled), verify single upsert manifest, then clear this flag for future boots. No Gomdori changes.

## Source boundaries
2026-12-27: Namu Wiki robots.txt, article 스텔라리스, Policy, copyright and terms endpoints were inaccessible; no bypass, credentials, request or scraping in runtime. Default is an honest Namu link. User may select Korean Wikipedia explicitly. The Wikipedia article and official on-demand MediaWiki Action API `prop=revid|tocdata` and `section=1&prop=text|revid` responded for page 1403307, revision 41809720, 40 headings. This is public article lookup initiated by the user, not an autonomous spider or bulk crawl; crawler robots rules exclude /w/ and /api/. Official API is intended for programmatic interactive access; follow etiquette, serial bounded requests, declared user agent, maxlag, no retry, 429/503 backoff. No private body, user identifier, channel or token sent to Wiki, only title then pinned public revision/section. Source and CC BY-SA4.0 attribution in each card. Only one short partial paragraph quote per selected section, plain-text normalization and truncation; no raw HTML, full article, full table, remote images, or arbitrary external links. Bounded simple factual table excerpt may be rendered locally to PNG; complex data falls back to original source link. Footnote original link, up to two fixed wiki article links from excerpt. No LLM.

- https://namu.wiki/robots.txt
- https://namu.wiki/w/나무위키:저작권
- https://namu.wiki/w/나무위키:이용약관
- https://ko.wikipedia.org/wiki/스텔라리스
- https://ko.wikipedia.org/robots.txt
- https://www.mediawiki.org/wiki/API:Etiquette
- https://foundation.wikimedia.org/wiki/Policy:Terms_of_Use
- https://docs.discord.com/developers/components/reference

## Failure and privacy
Ephemeral first response; V2 edit of the original deferred message, source selection and page navigation owner/message-bound random token and revision, one in-flight action, ten minute expiry, max 64 sessions, no persistent search logs, no external model. Timeout 4s per call, decompressed body cap 256 KiB. API unavailable/parse limitation = source link and visible status. No automatic retry or public fallback. Registration disabled unless explicit scoped flag or existing full Muel registration is intentionally enabled.
Tests: deterministic fixtures for fixed domain, revision, body sizing, unsafe markup, links, owner/message/TTL/revision, pagination and V2 builder limits; CI typecheck/build/smoke. No Discord live message, access into Namu, provider calls or user interaction tested.

## Bounded table preview and in-view links
The pinned Stellaris lead API response has an infobox (developer/publisher/engine/date etc.) plus a nested ratings table; actual public source checked, no whole-table copy. First compatible simple table only, 2–3 columns, up to 3 rows and at most half available simple rows, ≤28 characters per cell. Nested/merged/complex rows, long cells, script/style and images are excluded. A new dependency-free RGB PNG uses original block glyphs (Hangul + basic ASCII; unsupported characters shown as squares), exact accessible sanitized text accompanies it, with revision and CC BY-SA 4.0. No remote image fetch, HTML execution, new deps, or persistent file. Attachment is replaced/cleared on each original message edit. Only explicitly chosen article titles from visible fixed-source links may be fetched, history max 3, back uses cached view, same owner/message/TTL/revision lock. Footnote button moves to the article's same revision section; full reference details remain in linked original. Synthetic fixtures verify PNG structure/pixel dimensions and interaction transitions; native Discord client visual test pending.

Fidelity: whitespace normalized and line breaks become separators; rows with unsupported symbols, superscript/subscript, deleted/struck/inserted text, or only header cells are rejected rather than removing meaningful characters. Explicit hidden attributes and inline hidden styles force source fallback; CSS-computed visibility cannot be established. PNG approximates simple glyphs and uppercase Latin; accessible text is the canonical rendered factual excerpt, not a source screenshot.
