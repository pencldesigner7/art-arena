# ART ARENA™ — v84 report

**Scope delivered:** group-chat defects, message-overflow defects, Community-profile
Battle History check, Arena-wide match cancellation, disappearing messages
(After Viewing / After 24 Hours / Never), private friend display names.

**Not deployed.** Nothing was pushed (no working credentials) — all work is in the
working tree of `/home/user/art-arena` for review.

**Walkthrough video:** `qa-v84/v84-walkthrough.mp4` (5 min 15 s, 1280×720) — real
browser sessions and real command output, scene by scene. The recorder that
produced it is committed alongside it: `qa-v84/record-walkthrough.js`
(`node qa-v84/record-walkthrough.js`, or `SCENES=5,6` to re-record only some
scenes).

---

## 1. Root causes

### 1.1 Message overflow (conversation list pushing the whole page sideways)

Measured before the fix (real browser, Chromium 1134):

| viewport | `documentElement.scrollWidth` | `clientWidth` |
|---|---|---|
| 1280 | 1930 | 1280 |
| 768 | 1674 | 768 |
| 390 | 1570 | 390 |

Root cause — **a grid track minimum, not a leaf rule**:

```css
.msg-wrap { display:grid; grid-template-columns:1fr; }   /* ← the bug */
```

`1fr` means `minmax(auto, 1fr)`, and the `auto` minimum is the track's
**min-content** width. The preview line `.msg-row .prev` is
`white-space:nowrap`, so its min-content width is the *entire* message text —
measured **1304.4 px** for a 190-character unbroken token. The track therefore
could never be narrower than 1304 px, every `.msg-row` was dragged to
1304.4 px, `.msg-wrap` overflowed its card by **1041 px (1280) / 1211 px (390)**,
and the document gained a horizontal scrollbar.

The leaf rules everyone reaches for first were **already present and correct**
(`.msg-row{min-width:0;max-width:100%;overflow:hidden}`, `.prev{overflow:hidden;
white-space:nowrap;text-overflow:ellipsis}`) — they simply could never engage,
because by the time the row was laid out the track was already too wide.
`box-sizing:border-box` was already global (not a box-model bug).

**Fix (container level, one place):** `.msg-wrap { grid-template-columns:
minmax(0,1fr) }`, plus `min-width:0` on `#view-messages`, `#msg-list`, and the
new-group / add-member rows. After the fix `scrollWidth === clientWidth` at
1280 / 768 / 390 and the preview ellipsis engages.

**Full-message wrapping** was never broken: `.msg-bub` already has
`overflow-wrap:anywhere` + `max-width:100%`, so a 190-character word and a
120-character URL both wrap inside the bubble (screenshot
`qa-v84/v84-thread-390.png`). Full messages inside an open thread are **not**
truncated — only list previews are.

**Explained non-bug:** every `.msg-bub` reports `scrollWidth − clientWidth = 10px`.
That is the decorative accent stroke `.msg-bub::before { left/right:-10px }`
drawn *outside* the bubble box (pointer-transparent, intentional, unchanged).

### 1.2 Group chats

| Defect | Root cause | Fix |
|---|---|---|
| Duplicate groups ("Double Squad" ×2) | `POST /threads/group` was a bare sequence of unwrapped queries — `INSERT conversations` then one `INSERT conversation_members` per member — with no transaction and no idempotency. A double-click on **Start**, or any retried request, re-ran the whole handler. | Client single-flight guard on `[data-msg-go]` (button locks for the whole request) **and** server idempotency: per-compose `client_id` + partial unique index `uq_group_client_id`, `ON CONFLICT` membership insert in one statement, everything in one transaction, plus a 60-second identical (name + member-set) twin check. |
| Partial membership possible after a failure | same — no transaction | conversation + all membership rows now commit atomically |
| No way to add participants | endpoint did not exist | new `POST /messages/threads/:id/members` (group only, members only, my friends only, blocks honoured, 8-person cap, `ON CONFLICT` so a repeat never duplicates a row, realtime `chat.members` push + notification) |
| Incoming group bubbles had no sender name | `.msg-grp` existed in CSS but the name was only an `@handle` printed *inside* the bubble, and 1:1 threads showed it too | `.msg-who` label rendered **above every incoming bubble in groups only** (1:1 hides it), using the alias-aware display name |
| `POST /threads/:id/read {}` looked like a no-op | **not a defect**: the bodyless call is deliberately a no-op ("opening a thread is not viewing a message"). The client always sends `message_ids` and the unread dot does clear — re-verified in the browser (`✓ unread dot clears after viewing`). | unchanged |

Everything else in requirement 1 already held and is now covered by tests:
membership persists across refresh/sign-in, messages reach only members, history
is bound to the right conversation, groups and DMs never mix, non-members get
404 everywhere, existing groups untouched, no duplicate receipts (PK
`(message_id, recipient_id)`), offline recipients stay *pending* rather than
being marked delivered.

### 1.3 Community-profile Battle History

Verified, **no code change needed**: the Community profile (`openProfile`) renders
avatar, name/handle, bio, stats, joined date, follow/challenge/message/mute/block
controls, live + Grand Arena badges, community stats and post thumbnails — and
**no battle-history block** (the server still returns `battles[]`; the client
never renders it, `community.js:537`). Battle History remains available in the
PROFILE tab (`#view-battlehistory`), the records are untouched in the database,
and no empty gap is left behind. Asserted in the browser suite.

### 1.4 Match cancellation

Bare SQL, no script, so nothing could be cancelled repeatably. Now
`server/cancel-matches.js` (dry-run by default, `--apply` to execute), idempotent,
with an audit table so **every** change is reversible.

---

## 2. Files changed

| File | Change |
|---|---|
| `server/server.js` | +11 idempotent `v84 …` migration steps; disappearing-message sweeper started *after* migrations (boot sweep + every 30 s) |
| `server/disappearing.js` | **new** — modes, `expires_at` maths, `VISIBLE_SQL`, `purgeExpired`, `expireFullyViewed`, `startSweeper` |
| `server/messages.js` | prefs carry/validate `disappear`; threads list + meta are alias-aware and never preview purged text; history filtered by expiry; send snapshots the sender's mode and stamps `expires_at`; read ack settles `view` messages and pushes `chat.disappear`; group create is atomic + idempotent; new add-participants endpoint |
| `server/friends.js` | `friend_aliases` endpoints (`GET /friends/aliases`, `PUT/DELETE /friends/:id/alias`), alias + alias-aware sort in `/friends/list`, `aliasesFor()` helper + export |
| `server/cancel-matches.js` | **new** — Arena-wide match cancellation with dry-run, audit log and restore instructions |
| `server/migrations-v84.sql` | **new** — same DDL, standalone, for anyone who applies migrations by file |
| `server/schema.sql` | fresh-bootstrap fix: the v82 `message_receipts` block sat in the middle of the dump-ordered file, before `public.users` existed, so `psql -f schema.sql` aborted on a clean database. Moved to the end with the other late DDL (made its index `IF NOT EXISTS`) and the v84 columns/tables added there. Also installs `ck_messages_body_purge_aware` (replacing the purge-blocking `messages_body_check`) and the `cancelled` room status, so a fresh database is runtime-complete **even under the documented DML-only app role**, which cannot run DDL at boot. A brand-new database now bootstraps from this file alone: **65 tables, exit 0**. |
| `qa-v84/record-walkthrough.js` | **new** — the walkthrough recorder (Playwright video + ffmpeg stitch) |
| `server/message-receipts.js` | **new** — receipt rules/state helpers used by `messages.js` |
| `server/tests/community-v84.js` | **new** — 27-check suite (groups, disappearing, aliases, cancellation) |
| `server/tests/community-v84-ui.js` | **new** — real-Chromium UI suite (A–G) for the same features at 1280/768/390 |
| `server/tests/disappearing.test.js`, `server/tests/message-receipts.test.js`, `server/tests/message-date-utils.test.js` | **new** — `node --test` unit suites (6 / 7 / 5 checks) |
| `server/public/index.html` | CSS: the grid-track fix, `.msg-who`, disappearing + settings-row styles, mobile friend-row fixes. JS: single-flight group create + `client_id`, add-participants UI, `chat.disappear`/`chat.members` handling, alias-aware names everywhere in chat, private-name editor (double-click + ✎/Enter/Escape), disappearing-message setting + copy in Community settings |

No file was deleted. The only schema object replaced is `messages_body_check`,
swapped for a strictly wider rule that keeps the original 1–4000 length bound for
every normal message and adds the one case a purge needs (empty body **only** when
`purged_at` is set). Everything else is additive.

## 3. Migrations / fields (all additive, all idempotent)

* `user_message_prefs.msg_disappear text NOT NULL DEFAULT 'never'` + `ck_msg_disappear_mode`
* `messages.disappear_mode`, `messages.expires_at`, `messages.purged_at` +
  `ck_message_disappear_mode` + partial index `idx_messages_expiry`
* `messages_body_check` → `ck_messages_body_purge_aware`
  (empty body legal **only** when `purged_at IS NOT NULL`; the API still rejects
  empty messages, so nothing else can store a blank one)
* `friend_aliases (owner_id, friend_id, alias, updated_at)` — PK `(owner_id, friend_id)`,
  `owner_id <> friend_id`, length 1–40
* `conversations.client_id` + partial unique index `uq_group_client_id`
* `room_status` gained `'cancelled'`
* `match_cancellation_log` (created on first run of `cancel-matches.js`)

## 4. Disappearing messages — the documented rules

* **Where:** Community → *Community settings* → **Delete chat & disappearing messages**
  (next to the existing message toggles). Three options, saved to the server.
* **Scope:** the setting belongs to the **sender** and is **snapshotted onto each
  message at send time**. One member's choice can never delete another member's
  message, and changing the setting never rewrites or deletes anything already
  sent (verified: an old `view` message keeps `disappear_mode='view'` after the
  setting is changed to `never`).
* **After 24 hours** — hard `expires_at = sent_at + 24h` on the server clock.
  Viewing never extends or shortens it, so a recipient who never opens the chat
  cannot keep it alive.
* **After viewing** — expires once **every current member other than the sender**
  has a persisted read receipt for that message. In a group, one member opening
  the chat early cannot remove a message the others have not seen. Members who
  left are ignored (they can't keep a message alive forever).
* **Never** — normal lifetime.
* **What counts as "viewing":** only the read acknowledgement the client sends
  after a bubble has actually been displayed (IntersectionObserver + geometry
  check in the open thread, in the foreground). Fetching history, a notification,
  or a conversation-list preview is **not** a view — all three are tested.
* **Enforcement:** the server purges (`body = ''`, payload NULL, `purged_at`
  stamped) and every read path additionally filters
  `purged_at IS NULL AND (expires_at IS NULL OR expires_at > now())`, so expired
  content cannot be read back after a refresh, a reconnect or a restart. A 30 s
  sweeper (plus one at boot) does the physical purge; `chat.disappear` removes the
  bubble from an open thread in realtime. **No browser timer decides expiry.**

## 5. Private friend display names — the documented rules

* Double-click a friend's name in Community → Friends (desktop) or tap the ✎ chip
  (mobile). Save / Clear / Cancel; Enter saves, Escape cancels.
* Stored server-side as `(owner_id = me, friend_id = target) → alias`, so it
  survives refresh, sign-out and every device I sign in on, and it is **invisible
  to everyone else** (their `/friends/list` shows `alias: null`; the friend's own
  account row is never written).
* Surfaces in Community/Friends rows, DM titles, thread members (`shown_name`),
  and bubble sender labels. Every action still targets the real user UUID.
* Clearing (blank text, Clear, or `DELETE`) reverts to the friend's real name.
* Validation: friends only, never yourself, ≤ 40 chars, control characters
  stripped, whitespace collapsed, emoji allowed.

## 6. Match cancellation — what was cancelled vs preserved

Tool: `node cancel-matches.js` (dry run) / `node cancel-matches.js --apply`.

Cancels: rooms in `lobby | starting | in_battle` → `status='cancelled'` +
`deleted_at`; battles not in a terminal state → `cancelled`; `matchmaking_queue`
rows in `queued` → `cancelled`; open `room_invitation / mm_team_invite /
battle_invitation` notifications → `payload.handled='cancelled'`; pending
`rematch_requests` → `expired`.

Never touched: users, profiles, friendships, blocks, completed/forfeited battles,
results, challenges, submissions, ELO/stats/achievements, streams, community
posts, conversations, messages.

**Executed against the local isolated test database**
(`artarena_test`, nothing else was reachable):

```
REPORT {"run_id":"2dc7f365-…","applied":true,"rooms":3,"battles":0,
        "queue":0,"invitations":0,"rematches":0}
```

* cancelled: **3 lobby rooms** (the only live match state in that database)
* preserved: **4 ended rooms**, **3 complete battles**, **189 user accounts**
* 11 audit rows written to `match_cancellation_log` (exact previous state)
* second run cancels nothing (idempotent); restore from the log was exercised and
  returns a room to `lobby`
* new matches still work afterwards: `POST /api/rooms` → 201, and
  `POST /api/matchmaking/enter` → `in_queue: true`, then `cancel` → 200.

**Production has NOT been touched** — see limitations.

## 7. Tests — final verified run

Everything below was re-run **end-to-end in one pass after the last code change**
(2026-10-29), against a real local server on a real Postgres, plus real Chromium via
Playwright. No result in this table is hand-asserted.

| # | Suite | What it proves | Result |
|---|---|---|---|
| 1 | `tests/message-receipts.test.js` (unit, `node --test`) | receipt state machine, persistence rules, no cross-member receipts | **PASS** 7 / 0 |
| 2 | `tests/message-date-utils.test.js` (unit) | date grouping/labels in the thread list | **PASS** 5 / 0 |
| 3 | `tests/disappearing.test.js` (unit) | mode maths, `expires_at`, `VISIBLE_SQL`, `view` vs `24h`, purge semantics | **PASS** 6 / 0 |
| 4 | `tests/messages-core.js` | messaging core: threads, history, receipts, disappearing, blocks | **PASS** |
| 5 | `tests/community-v84.js` (new, 27 checks) | groups, disappearing messages, private friend names, match cancellation | **PASS** |
| 6 | `tests/community-v84-ui.js` (new, real Chromium, 1280/768/390) | no overflow, no truncation, group sender labels, one group per double-click, add participants, private names on desktop *and* mobile, settings persistence, realtime delivery, unread clearing, server-driven disappearing, Battle History scoping | **PASS** |
| 7 | `tests/room-regressions.js` | ready gate, ownership transfer, rematch consent, 3v3 queue, created-room origin, invited-teammate flow, Twitch/YouTube status routes | **PASS** (8/8 blocks) |
| 8 | `tests/browser-regressions.js` (two real browser sessions) | document entry/reload, no theme/navigation replay, reduced motion, opaque Twitch surfaces, Ready gating, realtime battle sync, non-owner re-roll hidden, reveal re-entry, zero JS exceptions | **PASS** |
| 9 | `tests/navigation-return.js` | navigate away + browser back: the entry animation plays exactly once, no replay loop | **PASS** |
| 10 | `tests/schema-bootstrap.js` | fresh `schema.sql` catalogue complete, app role DML-only, boot on a fresh DB, register/login/me, sweeper query + notification vocabulary **and a real disappearing-message purge** under that role, `cancelled` status present | **PASS** (6/6) |
| 11 | `tests/chat-core.js` | chat core against the live app | **PASS** |
| 12 | `tests/community-core.js` | community phases 1–7 | **PASS** |
| 13 | Walkthrough recording (12 scenes) | the app itself, recorded | `qa-v84/v84-walkthrough.mp4` |

### 7.1 Two defects the re-test caught (both fixed in `server/schema.sql`)

1. **Clean-database bootstrap aborted.** The v82 `message_receipts` block sat in the
   middle of the dump-ordered file, before `public.users` existed, so
   `psql -f schema.sql` on an empty database failed. It is now at the end with the
   other late DDL: **65 tables, exit 0**.
2. **Purging never worked under the documented least-privilege role.** The shipped
   `messages_body_check` required `char_length(body) BETWEEN 1 AND 4000`, while a
   purge legitimately empties the body and keeps the row. Under the DML-only app role
   no migration can repair that at boot, so every sweep failed with
   `violates check constraint "messages_body_check"` and expired content was never
   deleted. `schema.sql` now installs `ck_messages_body_purge_aware`
   (empty body **only** when `purged_at` is set) and the `cancelled` room status,
   so a fresh database is correct with no DDL privileges needed.

   Proof: fresh `schema.sql` → `GRANT` DML only → boot as that role (the ~77 DDL
   migration steps report `FAILED` for lack of rights, exactly as designed, and
   `/api/health` still reports `schema:"ok"`) → a `24h` message with `expires_at` in
   the past is purged by the real `purgeExpired()` with **0 errors**; the row keeps its
   id, ordering and receipts, with `purged_at` set and `length(body)=0`, while an
   unpurged empty body is still rejected. This is now an automated step
   (`schema-bootstrap.js`, step 7), not a manual claim.

### 7.2 Test-environment pitfall (not an application bug)

`:3000` must be **one** process, from **this** checkout, on **the same database** as the
suite's `DATABASE_URL`. A leftover process holding the port keeps serving an older
build and a different database, which produced one false failure in this session:
`POST /rooms/:code/rematch` answered `409 "only available after the battle is completed"`
because the fixture had completed the battle in `artarena_test` while the requests were
reaching a process bound to `art_arena`. With the port cleared first, the same fixture
returns `200` **8/8** in a standalone probe and the full suite passes **3 consecutive
runs** (and again in the final orchestrated pass). Kill the old processes
(`kill -9` — plain `kill`/`pkill` does not stop them here) before starting the server.

The exact matrix above is scripted: `qa-v84/verify-all.sh`, and the console output of
the final pass is kept as `qa-v84/verify-last-run.txt`.

Screenshots of the running app: `qa-v84/` (thread at 390 & 1280, conversation list
at 390 & 1280, friend rows at 390 & 1280, rename on mobile, Community settings,
group UI).

## 8. Remaining limitations

1. **Production was not touched.** The match-cancellation requirement is
   implemented and proven, but it has only been executed against the local test
   database — no production credentials were used and nothing was deployed. To
   cancel live production matches the operator runs, once:
   `DATABASE_URL=<production> node server/cancel-matches.js` (dry run, shows
   counts) then `… --apply`. The run id it prints is the undo handle.
2. The Playwright harnesses were local QA scaffolding (they depend on a
   browser bundle outside the repo) and were removed after the run; the API suite
   `tests/community-v84.js` stays in the tree and needs only the two documented
   env vars.
3. `view`-mode messages never opened by anyone keep their (untimed) lifetime —
   deliberate: "after viewing" means after viewing, and the alternative would be
   a hidden timer.
4. A purged message keeps its row (with an empty body) so ordering, replies and
   receipts stay coherent; the *content* is genuinely deleted.
5. On phones (≤ 520 px) the friend row now hides the `@handle` and the
   Online/Offline **word** to keep the friend's name (and the ✎ chip) visible;
   presence is still shown by the coloured dot on the avatar, and the full handle
   is one tap away in the profile. `Invite to room` shortens to `Invite`.
6. The 10 px `scrollWidth` delta reported by `.msg-bub` is the decorative accent
   stroke, unchanged by design.

## 9. How to run the tests

```bash
# --- app under test: ONE process, this checkout, the test database -------------
export NODE_ENV=development PGHOST=127.0.0.1 PGPORT=5433 PGDATABASE=artarena_test \
       PGUSER=postgres PGPASSWORD= MAIL_PROVIDER=dev PORT=3210
node server.js &
# browser suites + room-regressions expect :3000 as well
PORT=3000 PREMIUM_TEST_MODE=1 node server.js &

# --- unit (no server needed) ---------------------------------------------------
node --test tests/message-receipts.test.js
node --test tests/message-date-utils.test.js
node --test tests/disappearing.test.js

# --- API suites ----------------------------------------------------------------
export T=postgres://postgres@127.0.0.1:5433/artarena_test
AA_MESSAGES_TEST_BASE_URL=http://127.0.0.1:3210 AA_MESSAGES_TEST_DATABASE_URL=$T \
  node tests/messages-core.js
AA_MESSAGES_TEST_BASE_URL=http://127.0.0.1:3210 AA_MESSAGES_TEST_DATABASE_URL=$T \
  node tests/community-v84.js
DATABASE_URL=$T node tests/room-regressions.js
node tests/schema-bootstrap.js

# --- browser suites (Playwright, real Chromium) --------------------------------
export NODE_PATH=/tmp/pw/node_modules
export PLAYWRIGHT_BROWSERS_PATH=$HOME/.cache/ms-playwright
export LD_LIBRARY_PATH=$HOME/.browserlibs/usr/lib/x86_64-linux-gnu:$HOME/.browserlibs/usr/lib
AA_MESSAGES_TEST_BASE_URL=http://127.0.0.1:3210 AA_MESSAGES_TEST_DATABASE_URL=$T \
AA_PW_PATH=/tmp/pw/node_modules/playwright-core \
AA_CHROME=$HOME/.cache/ms-playwright/chromium-1148/chrome-linux/chrome \
  node tests/community-v84-ui.js
node tests/browser-regressions.js
node tests/navigation-return.js

# --- suites that require the app on art_arena (premium test mode) --------------
# reboot :3000 with PGDATABASE=art_arena PREMIUM_TEST_MODE=1 first
unset NODE_PATH
node tests/chat-core.js
DATABASE_URL=postgres://postgres@127.0.0.1:5433/art_arena node tests/community-core.js
```

`chat-core` and `community-core` read/write `art_arena` while `room-regressions` and the
browser suites must run against `artarena_test`; swap the `:3000` process between the two
groups as above. `chat-core` also expects the premium test-activation route, hence
`PREMIUM_TEST_MODE=1`.
