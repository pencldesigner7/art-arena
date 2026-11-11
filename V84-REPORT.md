# ART ARENA™ — v84 report

**Scope delivered:** group-chat defects, message-overflow defects, Community-profile
Battle History check, Arena-wide match cancellation, disappearing messages
(After Viewing / After 24 Hours / Never), private friend display names.

**v84 CORRECTION ROUND (2026-10-30).** After review, four safety corrections were
made and the whole suite re-run: (1) match cancellation now touches only records tied
to the matches actually being cancelled, (2) a real, transactional, guarded
**restoration** replaces the old "print the log" undo, (3) group disappearing
messages were hardened (intended-recipient receipts, late joiners, previews and
notification payloads), (4) long-message/long-URL layout re-verified at three widths.
See §6, §4.1 and §7. Every suite passes: **15 / 15** — output in
`qa-v84/verify-last-run.txt`. Nothing was merged, pushed or deployed, and no
production database was contacted.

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

### 1.4 Match cancellation (first pass — superseded by §6)

The first script cancelled every non-terminal battle, every pending rematch request
and every open match invitation in the database. That is too broad: it reached
invitations and rematches belonging to matches nobody was cancelling, and its
"undo" was a `SELECT` of the audit log, not a restore. Both are corrected in §6;
the behaviour described there is the current one.

## 2. Files changed

| File | Change |
|---|---|
| `server/server.js` | +11 idempotent `v84 …` migration steps; disappearing-message sweeper started *after* migrations (boot sweep + every 30 s) |
| `server/disappearing.js` | **new** — modes, `expires_at` maths, `VISIBLE_SQL`, `purgeExpired`, `expireFullyViewed`, `startSweeper`; **correction:** the purge captures the body prefix before clearing it and scrubs message-notification previews (`scrubNotificationPreviews`) |
| `server/messages.js` | prefs carry/validate `disappear`; message notifications record `message_id`; the read-ack receipt snapshot only covers legacy messages that have no receipts (so a late group member never becomes an intended recipient); the thread list blanks expired previews and stops counting them unread; threads list + meta are alias-aware and never preview purged text; history filtered by expiry; send snapshots the sender's mode and stamps `expires_at`; read ack settles `view` messages and pushes `chat.disappear`; group create is atomic + idempotent; new add-participants endpoint |
| `server/friends.js` | `friend_aliases` endpoints (`GET /friends/aliases`, `PUT/DELETE /friends/:id/alias`), alias + alias-aware sort in `/friends/list`, `aliasesFor()` helper + export |
| `server/cancel-matches.js` | **new, then rewritten in the correction round** — targeted cancellation (only records tied to the live matches) + real transactional, guarded restoration (`--restore <run_id>`), `--list`, `--json`. See §6 |
| `server/migrations-v84.sql` | **new** — same DDL, standalone, for anyone who applies migrations by file |
| `server/schema.sql` | fresh-bootstrap fix: the v82 `message_receipts` block sat in the middle of the dump-ordered file, before `public.users` existed, so `psql -f schema.sql` aborted on a clean database. Moved to the end with the other late DDL (made its index `IF NOT EXISTS`) and the v84 columns/tables added there. Also installs `ck_messages_body_purge_aware` (replacing the purge-blocking `messages_body_check`) and the `cancelled` room status, so a fresh database is runtime-complete **even under the documented DML-only app role**, which cannot run DDL at boot. A brand-new database now bootstraps from this file alone: **65 tables, exit 0**. |
| `qa-v84/record-walkthrough.js` | **new** — the walkthrough recorder (Playwright video + ffmpeg stitch) |
| `server/message-receipts.js` | **new** — receipt rules/state helpers used by `messages.js` |
| `server/tests/community-v84.js` | **new** — 27-check suite (groups, disappearing, aliases, cancellation) |
| `server/tests/community-v84-ui.js` | **new** — real-Chromium UI suite (A–G) for the same features at 1280/768/390 |
| `server/tests/disappearing.test.js`, `server/tests/message-receipts.test.js`, `server/tests/message-date-utils.test.js` | **new** — `node --test` unit suites (6 / 7 / 5 checks) |
| `server/tests/cancel-restore.js` | **new (correction)** — targeted cancellation, exact restoration, newer-activity guard, transactional rollback, no deletions |
| `server/tests/v84-corrections.js` | **new (correction)** — group disappearing rules, late joiner, never-open recipient, multi-device receipts, preview/notification scrub, aliases across devices, long URLs, V83 smoke |
| `qa-v84/verify-all.sh`, `qa-v84/verify-last-run.txt` | **updated (correction)** — the full 14-suite matrix and its complete console output |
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


### 4.1 Group conversations — corrected behaviour (v84 correction)

The rules below are what the code now guarantees, each one covered by
`tests/v84-corrections.js` / `tests/community-v84.js`:

| Rule | How it is enforced |
|---|---|
| Intended recipients are the ones captured **at send time** — one `message_receipts` row each, in the same transaction as the message | `INSERT … SELECT … FROM conversation_members` in the send path |
| Every intended recipient needs a **persisted** read receipt before a `view` message expires | `expireFullyViewed()` purges only when no receipt for a current member is still `read_at IS NULL` |
| One member viewing never hides the message from the others | same query; the message stays in history for everyone until the last receipt lands |
| A newly added member neither expires nor blocks an old message | **fixed**: the lazy receipt snapshot in the read-ack path now skips any message that already has receipts, so a late joiner can never acquire a receipt row for a message they were not sent. Before this, a late joiner who acknowledged anything could silently keep a `view` message alive |
| A recipient who never opens the conversation still gets 24 h expiry | expiry is the stored `expires_at`, evaluated by the server clock; no read is required |
| Receipts are accurate across devices, refreshes and restarts | receipts are monotonic (`advanceReceipt` never moves `read_at`), persisted in the database, and the sweeper runs at boot before it runs on its interval |
| Expired content cannot reappear anywhere | every read path filters `purged_at IS NULL AND (expires_at IS NULL OR expires_at > now())`; the sweeper clears `body`/`payload`; the thread list blanks an expired preview **even before the sweep** and stops counting it as unread; **fixed**: message notifications now record `message_id` and their `preview` is stripped when the message is purged (`scrubNotificationPreviews`) |
| The sender's preference is snapshotted per message | `disappear_mode` + `expires_at` are written on the row; changing the setting never rewrites or deletes an existing message |

**Access rule for new group members (unchanged product behaviour):** a member added
to a group can read the group's earlier history. This was already true before v84 and
is deliberately *not* changed — the correction only guarantees that those earlier
messages keep their original expiry semantics and that the new member does not become
an intended recipient of them.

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

## 6. Match cancellation and restoration (CORRECTED)

> **This section replaces the first v84 implementation.** The original script was
> too broad: it expired *every* pending rematch request and marked *every* pending
> room/battle invitation as cancelled, whatever match it belonged to. It also
> printed an "undo" query instead of restoring anything. Both are fixed.

Tool: `server/cancel-matches.js`

```bash
node cancel-matches.js                         # dry run (prints the plan, changes nothing)
node cancel-matches.js --apply                 # cancel the live matches
node cancel-matches.js --restore <run_id>      # dry run of a restore
node cancel-matches.js --restore <run_id> --apply   # perform the restore
node cancel-matches.js --list                  # every cancellation run, restored or not
# add --json for machine-readable output
```

### 6.1 What is cancelled — and only this

The script first resolves **the exact live matches**:

1. `battle_rooms` with `deleted_at IS NULL`, `status IN ('lobby','starting','in_battle')`
   **and no battle in a terminal state** → `status='cancelled'`, `deleted_at=now()`.
   A room whose match already completed (or was forfeited/disqualified/cancelled) is
   excluded even if its lobby row still says `in_battle` — history is never
   reclassified.
2. `battles` **of those rooms only**, excluding `complete | forfeited | disqualified |
   cancelled` → `cancelled`.
3. `matchmaking_queue` rows **whose `matched_room_id` is one of those rooms** →
   `cancelled`. A row that is merely `queued` and attached to no cancelled match is
   left alone.
4. `rematch_requests` **whose `room_id` is one of those rooms** and `status='pending'`
   → `expired`, `responded_at=now()`. Pending rematches in other rooms stay pending.
5. Notifications that **carry a reference to those rooms/battles**:
   `room_invitation`, `join_request`, `rematch_request` matched on
   `payload->>'room_code'`; `battle_invitation` matched on `payload->>'battle_id'`
   → `payload.handled='cancelled'`.

Deliberately **not** touched, and reported in the output as `left untouched`:

* `mm_team_invite` — its payload carries **no room and no battle reference**, so it
  cannot be tied to a cancelled match. Cancelling it would be exactly the over-reach
  this correction removes. (To tie it later, the notification would need to record
  the team/queue id; that is a product change, not a safety fix, so it was not made.)
* any `room_invitation` / `join_request` / `rematch_request` / `battle_invitation`
  that points at a match that is not being cancelled (for example an invitation for a
  room that has already finished).

Never touched anywhere: users, profiles, friendships, blocks, community posts,
streams, conversations, messages, battle results, submissions, votes, statistics and
every historical row. Nothing is ever `DELETE`d — the script contains no DELETE.

### 6.2 How restoration works

Every row the script writes is snapshotted **before** the write, in
`match_cancellation_log`:

| column | meaning |
|---|---|
| `run_id` | the cancellation run (uuid) that owns the row |
| `entity`, `entity_id` | table name (whitelisted) and primary key |
| `previous` | the **exact** values before cancellation (jsonb) |
| `cancelled_state` | the values the script wrote (jsonb) — the safety fence |
| `restored_at`, `restore_run_id` | set when a restore actually replays the row |

`--restore <run_id>` then:

1. opens **one transaction**;
2. **locks every affected target record `FOR UPDATE`** — `battle_rooms`, `battles`,
   `matchmaking_queue`, `rematch_requests`, `notifications` — *before* reading it,
   and holds those locks until `COMMIT`/`ROLLBACK` (see §6.4; the log rows are
   locked too, but the safety comparison deliberately does **not** rely on that);
3. for every row, compares the locked current values of the tracked columns with
   `cancelled_state`;
4. **restores** only rows that still hold exactly the state the cancellation wrote,
   replaying `previous` column by column (`status`, `deleted_at`, `responded_at`,
   `payload`, …);
5. **skips and reports** any row that has changed since — newer activity is never
   overwritten. Each skip is listed with its entity, id and reason
   (`changed after cancellation (newer activity)` or `record no longer exists`);
6. stamps `restored_at` / `restore_run_id` so a second run is a no-op;
7. `COMMIT`s — and if **anything** fails, the whole transaction is rolled back:
   no partial restoration.

`--restore` without `--apply` is a full dry run: same planning, same report, no writes.

Rows written by the *old* script (no `cancelled_state`) are still handled: the fence
falls back to the cancellation markers themselves, with the invented timestamps
(`deleted_at`, `responded_at`) treated as wildcards — so a pre-correction run can be
restored too, without pretending to know a timestamp it never recorded.

### 6.3 Proof (disposable local database only)

`server/tests/cancel-restore.js` builds a real fixture through the running app and
then runs the script as a subprocess:

```
PASS dry run reports the live matches and changes nothing
PASS cancellation hit exactly the live match; every unrelated invitation, rematch,
     queue row and history record is unchanged
PASS restore dry run plans 13 record(s) and changes nothing
PASS restore is exact, and the one record touched after cancellation was reported
     and left alone
PASS a repeat restore is a no-op (12 already restored)
PASS a failed restore rolls back completely — no partial restoration
PASS every account, battle, result, message and notification row still exists
```

Specifically asserted in that suite:

* a live room + its battle + its invitation + its join request + its pending rematch
  + its matchmaking row are cancelled;
* a **second live match is also cancelled** (it is live — that is the point of the
  operation), together with **its own** invitation and join request;
* an invitation and a join request pointing at a **finished** match are untouched;
* a **pending rematch for a match that was not cancelled stays `pending`**;
* a matchmaking row attached to a non-cancelled match, and a bare `queued` row, stay
  untouched;
* `mm_team_invite` is untouched;
* a completed battle, its room, and an already-cancelled room are byte-identical
  before and after;
* after the restore, room/battle statuses, `deleted_at`, `responded_at`, queue status
  and **notification payloads** are byte-identical to the pre-cancellation snapshot;
* row counts for `users`, `battles`, `battle_results`, `messages`, `conversations`
  and `notifications` are unchanged — nothing deleted, nothing invented.

**Production has NOT been touched.** Every command in this report ran against the
disposable local databases described in §7.

### 6.4 Concurrency: row locking (second correction round)

**The gap that was reported.** The first correction revision behaved correctly for
one writer at a time, but its snapshots were taken from an *unlocked* read, and a
restore compared state from an *unlocked* read before writing. Nothing in the
transaction prevented this interleaving:

```
cancellation session            concurrent writer
-----------------------------   ----------------------------
SELECT room (no lock)  → live
                                UPDATE room SET status='ended'
UPDATE room SET 'cancelled'      ✓ committed
INSERT log 'previous: live'      ← snapshot describes a state
                                   that was already gone
```

The same shape on the restore side: the safety comparison could pass, a concurrent
`UPDATE` could land, and the restore would then overwrite newer activity — the exact
thing the guard exists to prevent.

**What changed — cancellation.** `selectTargets()` now runs entirely inside the
existing transaction and takes explicit row locks *before* anything is recorded:

1. a cheap unlocked read only to learn **which ids** to lock;
2. `SELECT … FROM battle_rooms WHERE id = ANY($1) ORDER BY id FOR UPDATE`, then
   **re-validate under the lock** — a room that is no longer live is dropped from
   the run and listed in `changed_while_locking`;
3. the same for `battles`: a room whose match reached a terminal state while we
   were waiting is history and is dropped (it is never reclassified);
4. `matchmaking_queue` rows whose `matched_room_id` is one of the surviving rooms,
   and `rematch_requests` for those rooms — locked, then re-filtered;
5. `notifications` matching those room codes / battle ids — locked, then re-scanned
   until no new matching unhandled row appears. Notifications have **no FK to a
   room**, so a lock cannot stop a new row from being *inserted*; the script inserts
   them with `payload->>'room_code'`, so a bounded re-scan closes that window.

Locking the room row also blocks new child rows that would reference it: an FK check
needs `FOR KEY SHARE` on the parent, which conflicts with `FOR UPDATE`. So while the
cancellation holds the room, no new battle / queue row / rematch can be attached
behind the snapshot.

**What changed — restoration.** `buildRestorePlan()` no longer reads state and then
decides. For each entity, in one canonical order, it runs

```sql
SELECT id, <tracked cols> FROM <table>
 WHERE id = ANY($1) ORDER BY id FOR UPDATE;      -- read and lock, one statement
```

and only then compares with `cancelled_state`. Because the lock is held until
`COMMIT`/`ROLLBACK`, the comparison and the `UPDATE` of that record cannot be
separated by a concurrent writer: the writer either got there first (the record is
skipped and reported as `changed after cancellation (newer activity)`) or blocks
until the restore finishes. The `UPDATE` itself asserts `rowCount === 1` and throws
otherwise, so a row that somehow vanished mid-transaction rolls the whole thing back
rather than being silently ignored.

**Deadlock avoidance.** Both directions take locks in the *same* order —
`battle_rooms → battles → matchmaking_queue → rematch_requests → notifications`
(`LOCK_ORDER` in the script) — so a cancellation and a restoration running at the
same time cannot deadlock each other.

**Scope is unchanged.** No new table is touched, no row is deleted, and the
targeting rules of §6.1 are byte-for-byte the same. The only new output is the
`changed_while_locking` list (records that qualified as candidates but no longer did
when locked) and `locked_records` in the restore report — both purely informational.

**Proof that the locks are real, not decorative.** The new tests hold a row lock in a
separate session and start the script as a subprocess. The script does **not** finish
(after 1.2 s) until the test commits or rolls back — that is the script genuinely
waiting on `FOR UPDATE`, not merely reporting a state. The same test file, run
against the *previous* (unlocked) script, fails
`FAIL: a room that changed while locking is not cancelled`, so the assertion
discriminates between the two implementations.

### 6.5 Concurrency: the notification race (third correction round)

**The gap that was reported, and what the investigation found.**

`notifications` has **no foreign key** to `battle_rooms` or `battles`. The link
lives inside the JSON payload (`payload->>'room_code'`, `payload->>'battle_id'`).
Two consequences follow, and they compound:

1. There is no referential edge for a row lock to travel along, so locking a room
   does **not** stop a notification about that room from being inserted; and
2. the previous revision swept notifications in a loop capped at four passes,
   which can only *shorten* the race, never close it. An unbounded loop was not the
   answer either: a steady stream of inserts can keep such a loop from ever
   converging, which is livelock rather than a fix.

Every creation pathway was traced before anything was changed:

| type | creator | transaction held? | ordering vs room/battle state |
|---|---|---|---|
| `room_invitation` | `friends.js:188` (`inviteFriendToRoom`) | none — plain `pool.query` reads, then insert | after an **unlocked** read of the room |
| `join_request` (request) | `rooms.js:1535` | caller opened a transaction on `client`… **but `notifyUser` used the pool**, so the insert ran outside it | after a room read whose `FOR UPDATE` had already been released (it was issued via `pool.query`, i.e. autocommit) |
| `join_request` (answer) | `rooms.js:1622`, `rooms.js:1629` | none — called **after** `COMMIT` | after the room status/seat had already changed |
| `rematch_request` | `rooms.js:2237` | none — autocommit, and failures are swallowed | after the rematch row insert |
| `battle_invitation` | **no runtime creator** — it exists only as a chat attachment `payload_type` (`server.js:1632` check constraint) | n/a | n/a (the sweep still covers legacy rows) |

So yes: insertion could race with cancellation, and could land **after the final
scan but before COMMIT**. Three live creation sites, one of them already
"inside" a transaction that it was silently not part of.

**The mechanism: one transaction-level advisory key, taken by both sides.**

```
pg_advisory_xact_lock(classid, objid)      classid = 1731  ("Art Arena")
                                           objid   = 4     (the four types)
```

* **Notification creation** (`notify.js`, the only `INSERT INTO notifications` in
  the codebase) takes the key in **SHARED** mode, inside the transaction that
  inserts the row. Shared does not block shared, so ordinary notification traffic
  is unaffected.
* **Cancellation** takes the key in **EXCLUSIVE** mode, after it has finished
  locking its five tables of rows and immediately before its final notification
  scan, and holds it to `COMMIT`.
* Both are **transaction-scoped**: Postgres releases them at COMMIT *or* ROLLBACK,
  so no crash, exception or forgotten unlock can leak the lock.

**Why that closes the window.** An inserter that begins before the sweep reaches
its scan holds the key SHARED, so the cancellation's EXCLUSIVE request **waits** for
that transaction to commit — and then the scan sees the row. Once the cancellation
holds EXCLUSIVE, no inserter can acquire even SHARED, so **nothing can be inserted
between the final scan and COMMIT**. The sweep therefore needs exactly **one**
authoritative scan; the four-pass loop is gone, and there is no termination risk.

**Lock order, and why no new deadlock appears.** Both sides take this key *after*
any row locks they already hold, and take no new row locks before releasing it (the
cancellation's remaining work is over notification rows it is about to lock, and a
fresh `INSERT` is invisible to a `FOR UPDATE` scan). The global order is therefore
always `row locks → advisory key → no new row locks`, so every waiter waits on
something that can finish without waiting on it — no cycle. The tests assert that
no `40P01` ever occurs.

**Scope.** The key is scoped to the four *types*, not to a room, deliberately:
which room a notification belongs to is only knowable from its payload — the very
value being written — so a room-scoped lock would have to be chosen before
inserting, which is itself a race. Unrelated notifications are never *modified*;
during an operator-run cancellation they may briefly *wait*.

**Transaction-aware notifier.** `notifyUser()` gained an optional
`{ client }` fourth argument. With it, the insert (and the shared key) joins the
caller's transaction and the caller owns COMMIT/ROLLBACK; without it, targeted
types get a short internal transaction and the WebSocket push now happens **after**
COMMIT, so a rolled-back notification is never announced. Untargeted types keep
their exact previous single-statement behaviour, and every existing caller's
signature still works. `rooms.js` request-join now passes its transaction, which
also makes its duplicate check and its notification atomic — previously the
notification escaped the transaction entirely.

**What this does not do.** It does not delay notification creation, hide rows, or
add an FK to the schema. It also cannot protect an insert that bypasses
`notify.js` — so the suite now asserts the invariant at the source level
(`J0`: `INSERT INTO notifications` must appear exactly once, in `notify.js`).

**Measured, not asserted.**

| check | result |
|---|---|
| transaction awareness, A/B (insert inside a caller transaction, then ROLLBACK) | old `notify.js`: **row survives** ("not transaction-aware"); new: **0 rows** |
| J1 — cancellation meets an open notification transaction | canceller is **observably queued on the advisory key** (`pg_locks … NOT granted`), finishes only after the holder commits, and the row **is cancelled** |
| J2 — insert attempted inside the sweep window | blocks on the shared key, `settled=false`; completes only after the sweep commits; not retroactively cancelled |
| J3 — live race, real run | 28 concurrent inserts: **4 landed after the sweep, 26 cancelled, 0 missed, 0 errors/deadlocks**; every surviving row has an insert time later than the reported `commit_boundary_ts` |
| J4 — cancellation + restoration + inserts together | no `40P01`, no failed insert, room restored to its exact prior status |
| discrimination | with the *previous* implementation, J1 fails: `timed out waiting for cancellation to wait on the advisory key` |

### 6.6 Integration audit and the four required concurrency cases

**Every creation pathway was re-inspected, one by one.** The lock lives in
`notify.js` — the only `INSERT INTO notifications` in the codebase — so each
pathway is covered by construction rather than by remembering to call it:

| pathway | file | how it inserts | lock |
|---|---|---|---|
| room invitation | `friends.js:188` | `notifyUser(...)` (no caller transaction) | shared key, short internal transaction |
| join request (asked) | `rooms.js:1535` | `notifyUser(..., { client })` | shared key **inside the route's own transaction** |
| join request (answered) | `rooms.js:1622/1629` | `notifyUser(...)` after `COMMIT` | shared key, short internal transaction |
| rematch request | `rooms.js:2237` | `notifyUser(...)` (errors caught) | shared key, short internal transaction |
| battle invitation | — | **no runtime creator** (chat attachment `payload_type` only) | still covered if one is ever added; legacy rows swept |

The lock is never taken on a pooled connection *and* the insert made elsewhere:
`acquireNotificationInsertLock(client)` and the `INSERT` use the **same** `client`
— the caller's when one is passed, otherwise the client of the short transaction
that `notifyUser` opens itself. A source-level test (`J0`) fails the suite if a
second writer of `notifications` ever appears.

**One pathway was redesigned rather than bypassed.** `request-join` already
opened a transaction but announced over WebSocket *during* it, so a rollback could
ring a bell for a notification that was never persisted. `notifyUser` gained
`{ deferPush: true }` plus an exported `pushNotification()`; the route now
announces **after** its `COMMIT`. Existing callers are untouched (the option
defaults to today's behaviour).

**The four required cases, mapped to the checks that prove them:**

| case | check | result |
|---|---|---|
| A — insert takes the shared key first | `J1` | cancellation is **observably queued** (`pg_locks … NOT granted`, `mode=ExclusiveLock`) until the inserter commits, then the row **is cancelled** |
| B — cancellation takes the exclusive key first | `J2` | the insert blocks on the shared key (`ShareLock` waiter, promise unsettled) and completes only after the sweep commits |
| C — nothing inserted between final scan and COMMIT | `J2`, `J3` | no insert can complete while the exclusive key is held; in the live race every surviving row has an insert time **later than** the reported `commit_boundary_ts` |
| D — unrelated types unaffected | `J0d` | while the exclusive key is held, **6 unrelated types** (`message`, `post_like`, `post_comment`, `new_follower`, `friend_request`, `friend_accepted`) insert immediately, 0 waiters |
| E — two ordinary inserts proceed concurrently | `J0c` | two independent transactions hold the shared key **at the same time** (2 granted, 0 waiting) — notification traffic is not serialised |
| F — no deadlock | `J3`, `J4` | 28 concurrent inserts + a real cancellation, then cancellation + restoration + inserts: **zero `40P01`**, zero failed inserts |
| G — restoration protections intact | `C`–`F`, `J4` | exact restore, newer-activity skip, repeat-restore no-op, full rollback, room back to its prior status |

Also verified in `J0b`: **all four types** in turn hold a granted `ShareLock`
while their transaction is open, released at `ROLLBACK` — i.e. the lock is
transaction-scoped, not merely requested. And `J0e` drives the **real HTTP route**
with a real WebSocket client: the host receives the `join_request` push, and a
rejected duplicate announces nothing and leaves exactly one pending row.

**Remaining limitations, stated plainly.** A long-running notification
transaction can hold up an operator's cancellation (by design — that is the
coordination), and a long cancellation can briefly delay new room/battle
notifications. Neither has a timeout: an operator who cancels while a writer is
stuck will wait rather than fail. The key is deliberately coarse (all four types
world-wide, not per room) because a notification's room is only knowable from the
payload being written. `mm_team_invite` and every other type take no part.

### 6.7 Lock order across the whole engine (fourth correction round)

**The inversion the review found, confirmed.** Cancellation locks `battle_rooms`
and then `battles`. Three other paths did the opposite:

| path | was | is |
|---|---|---|
| `rooms.js: flipCountdownDown()` | lock `battles` → lock `battle_rooms` | **room → battle** |
| `battle-end.js: finishBattleIfDue()` | lock battle (`FOR UPDATE OF b`) → `decideInTx()` locks the room | **room → battle** |
| `battle-end.js: decideBattleIfDue()` | same | **room → battle** |
| `randomizer.js` manual challenge lock | bare `FOR UPDATE` over a `battles ⋈ battle_rooms` join — locks **both** tables in whatever order the plan visits them | **room → battle** |
| `rooms.js: rematch accept` | locked `rematch_requests` first, read the room **unlocked** (`roomByCode` outside the transaction) | **room → rematch → new battle** |
| `matchmaking.js` candidate scan | bare `FOR UPDATE` over `matchmaking_queue ⋈ users` silently locked `users` rows too | `FOR UPDATE OF q` |

**The strategy, in one line:** `battle_rooms → battles → matchmaking_queue →
rematch_requests → notifications → advisory key`. It is exported as
`CANONICAL_ORDER` in the new `server/lock-order.js`, and every corrected path
uses its `lockRoomThenBattle()` helper, which **probes** the battle's `room_id`
without a lock, locks the room, locks the battle, and then **revalidates** that
the battle still belongs to that room and is still in the state the caller
expects. The unlocked probe is only used to choose which room to lock; no
decision is taken from it.

The naive formulation is now explicitly documented as wrong in that file: a bare
`FOR UPDATE` over a join locks rows of both tables in plan order, and
`FOR UPDATE OF b` locks only the battle while the transaction locks the room
later — the same inversion, one statement later.

**Rematch acceptance** now locks the room first, then revalidates — deleted?
cancelled? 3v3? is the latest battle still `complete`? — and only then locks the
request row and re-seats. Every decision is taken against the locked room row.

**A real defect this round uncovered.** Making the tests honest exposed a bug in
**my own** v84 targeting rule: a room was excluded from cancellation if it had
*any* terminal battle. A rematch room has a completed battle **and** a new live
one, so the rematch battle was outside the sweep — exactly the orphan §3 of the
review warned about. The rule is now:

```
has NO terminal battle   OR   has at least one non-terminal battle
```

i.e. only rooms whose battles are **all** concluded are history, and a terminal
battle is never reclassified either way. Proven by the deterministic check in
`L8(a)`: a battle created after the previous one completed **is** cancelled,
while the finished one stays `complete`.

**Lock order involving the advisory key is unchanged** (§6.5/§6.6): row locks
first, advisory key last, no new row locks afterwards. The corrected paths take
the key inside `notifyUser()` only, after their room/battle locks.

**Runtime proof of the order** (not a source-code inspection). `L1–L3` hold the
room row in one session and let the real function block; a third session then
takes the battle row with `FOR UPDATE NOWAIT`. It succeeds — which is only
possible if the blocked function has **not** taken the battle. Run against the
pre-fix code the same probe returns `INVERTED`:

```
fixed: {"flipper_holds_battle_while_waiting_on_room":false,"verdict":"ROOM-FIRST (correct)"}
old:   {"flipper_holds_battle_while_waiting_on_room":true, "verdict":"INVERTED (battle locked before room)"}
```

## 7. Tests — final verified run (after the corrections)

Everything below ran **in one pass on the tested tree** (2026-10-30) against a real
local server on a real Postgres 17, plus real Chromium. Machine-readable console
output for every suite is committed as `qa-v84/verify-last-run.txt`; the matrix that
produced it is `qa-v84/verify-all.sh`.

| # | Suite | What it proves | Result |
|---|---|---|---|
| 1 | `tests/message-receipts.test.js` (unit) | receipt state machine, monotonic and idempotent | **PASS** 7 / 0 |
| 2 | `tests/message-date-utils.test.js` (unit) | date grouping/labels | **PASS** 5 / 0 |
| 3 | `tests/disappearing.test.js` (unit) | mode maths, `expires_at`, `VISIBLE_SQL`, `view` vs `24h`, purge semantics | **PASS** 6 / 0 |
| 4 | `tests/messages-core.js` | messaging core: threads, history, receipts, blocks, paging | **PASS** |
| 5 | `tests/community-v84.js` | groups, disappearing, private names, cancellation + **real restore** | **PASS** |
| 6 | `tests/v84-corrections.js` | **new** — group disappearing (intended recipients, late joiner, never-open, devices, restart), preview/notification scrub, aliases across devices, long URLs, V83 smoke | **PASS** |
| 7 | `tests/cancel-restore.js` | targeted cancellation, unrelated invitations/rematches/queue untouched, exact restore, newer-activity guard, row locking under concurrency (both directions), advisory-key coordination (all four types, cases A–G, WebSocket delivery, source-level choke-point guard), transactional rollback, no deletions | **PASS** 20 / 0 |
| 7b | `tests/lock-order.js` | **new** — canonical lock order proven at runtime (`L1`–`L3`), cancellation racing countdown / completion / rematch acceptance / new-battle creation, two simultaneous rematch acceptances, concurrent cancellations on overlapping rooms, loser rollback, targeted insert vs cancellation | **PASS** 13 / 0 |
| 8 | `tests/room-regressions.js` | ready gate, ownership transfer, rematch consent, 3v3 queue, invited teammates, streaming routes | **PASS** |
| 9 | `tests/schema-bootstrap.js` | fresh `schema.sql`, DML-only role, boot, login, sweeper vocabulary, **real purge**, `cancelled` status | **PASS** 6/6 |
| 10 | `tests/community-v84-ui.js` (real Chromium) | overflow at 1280/768/390, single-line ellipsis previews, **bare 380-char URLs** wrapping inside the bubble, timestamps/receipts inside the viewport, group labels, add-participants, private names (double-click + mobile ✎), settings persistence, realtime delivery, unread clearing, server-driven disappearing, Battle History scoping | **PASS** |
| 11 | `tests/browser-regressions.js` | document entry/reload, no replay, reduced motion, opaque Twitch surfaces, Ready gating, realtime battle sync, reveal re-entry, zero JS exceptions | **PASS** |
| 12 | `tests/navigation-return.js` | navigate away + back: entry animation plays once | **PASS** |
| 13 | `tests/chat-core.js` | chat core on `art_arena` | **PASS** |
| 14 | `tests/community-core.js` | community phases 1–7 on a freshly rebuilt `art_arena` | **PASS** |

**15 / 15 suites pass, 0 failures** — `qa-v84/verify-last-run.txt`.

### 7.0 Final results for this deliverable (authoritative)

**Where the identifiers live.** The commit id, parent id and tree hash for this
deliverable are recorded in **`COMMIT.txt`**, which ships beside this report.
They are *not* restated here because this report is itself part of the tree it
describes — a document cannot contain its own content hash. `COMMIT.txt` sits
outside the git tree and can therefore name the commit that contains it.

Two identifiers are stable and are stated here:

```
PARENT COMMIT : dbd013e0bac18adaea3e3118f5423b8b67e43af3
BASELINE      : 3b96c5aeac1128b11dce2024e14e1c98b6998bbe   (= GitHub main)
```

**Final results.** Produced against this exact tree:

```
TESTED TREE : cd9c3af49964e5982d66a9ec14bd59f2e73630ce
```

on disposable local PostgreSQL, with no production database contacted:

| Suite | Result |
|---|---|
| `qa-v84/verify-all.sh` — 15 suites | **15 / 15 PASS**, twice consecutively |
| `tests/lock-order.js` | **13 / 13 PASS** |
| `tests/cancel-restore.js` | **20 / 20 PASS** |

**Tested tree vs delivered tree — read this before quoting a hash.** The tree
named in `COMMIT.txt` is the tree that ships in this bundle. It is **not** the
tree the runs above were made on. The two differ in exactly one file — this
report — and in documentation text only:

```
git diff --name-only cd9c3af4 <delivered tree>    ->  V84-REPORT.md
application source files changed                  ->  0
test files changed                                ->  0
```

**No test has been re-run against the delivered tree, and this report does not
claim that one has.** The results above are attributed to `cd9c3af4…`, the tree
on which they were actually produced. They apply to the delivered tree because
every file any test reads or executes is byte-identical across the two trees,
and because `V84-REPORT.md` is a Markdown document that no suite in the matrix
and no application code reads or executes. Section 7.5 states the comparison
precisely and withdraws the earlier claim that the shipping tree itself was
retested.

#### Two apparent inconsistencies, explained

* **"14 / 14" and "15 / 15"** describe the same passing state at different
  times. The matrix had 14 suites until `tests/lock-order.js` was added in the
  lock-order round, after which it has 15. Nothing regressed; the suite grew.
  The current and only figure for this deliverable is **15 / 15**.
* **"12" and "13"** for `tests/lock-order.js` count different things. The suite
  prints **13** PASS lines: 12 individual checks plus one suite-level summary
  line. It is **13 / 0 failures** everywhere in this report.

### 7.1 Intermittent failures seen while preparing this bundle

Earlier drafts of this report tabulated five diagnostic matrix runs
(13/15, 15/15, 14/15, 15/15, 15/15). Those runs were **diagnostic, not the
delivered evidence**, and they were made against earlier draft trees. They are
recorded here only to explain the two failure modes found, both of which were
investigated rather than re-run until green.

The delivered evidence is the **two consecutive 15 / 15 runs made against the
tested tree** `cd9c3af4…` (§7.5).

**Browser suites fail under CPU contention.** `community-v84-ui`,
`browser-regressions` and `navigation-return` measure layout and wait on
rendering. When other servers and databases were being driven by hand, they
failed on layout assertions and `waitForFunction` timeouts. Run on an idle
machine they pass repeatedly — on this commit and on its parent. They also fail
outright when the environment is incomplete (missing Chromium system libraries,
missing Playwright browsers, or the `/tmp/run-*.sh` launcher scripts the matrix
drives). None of these indicate a defect in the corrections.

**`community-core` once failed on "unmute restores notifications" (expected 1,
got 0).** That is a genuine **pre-existing** race in the product, not a
regression:

```js
// server/community.js:246 — the route returns before the row is written
if (p[0].author_id !== me)
  notifyUser(p[0].author_id, 'post_like', {...}).catch(() => {});
```

`git log -S` dates this line to `9302d5f` ("Community phases 1-6"), and
`server/community.js` is **untouched by every correction commit**. It was left
unfixed deliberately: awaiting it would be changing unrelated behaviour in order
to make a test pass. It is a small, safe candidate for a separate change.

The suites that actually exercise the corrections — `lock-order` and
`cancel-restore` — have passed in every run in which the environment was
complete.

### 7.2 Failures found and fixed during this correction round

Nothing was papered over; these are the real failures the new tests produced, and
what changed:

| Failure | Cause | Fix |
|---|---|---|
| `v84-corrections`: *"the message is purged once every intended recipient has a read receipt"* | the read-ack path lazily created a `message_receipts` row for **every current member**, so a member added after the message became a pending recipient — a `view` message could be held open by somebody it was never sent to | the lazy snapshot now only runs for **legacy messages that have no receipts at all** (`server/messages.js`) |
| `v84-corrections`: expired preview still shown in the conversation list / counted unread before the sweep | the thread-list query filtered on `purged_at` only | list/unread now also require `expires_at IS NULL OR expires_at > now()` (`server/messages.js`) |
| `v84-corrections`: notification still carried the expired message text | message notifications stored a `preview` and were never touched by the purge | notifications now record `message_id`; `purgeExpired()` calls `scrubNotificationPreviews()` which removes only `preview` (`payload - 'preview'`) for the purged messages, matching legacy rows by thread + identical preview text |
| `community-v84` section D | it asserted the **old** over-broad contract (a bare queued row gets cancelled; "restore" was a hand-written `UPDATE`) | section D now asserts the corrected contract and calls the real `--restore` |
| `room-regressions` (matrix only) | the suite drives the real matchmaker; a second app process on the same database can pair a user from the wrong process | the matrix gives that suite the database to itself (Phase A1). Not an application defect |
| `chat-core` / `community-core` (matrix) | they need the `aa_admin` role and a **clean** `art_arena`; `community-core` asserts the exact size of its own feed | the matrix creates the role and rebuilds `art_arena` from `schema.sql` before each of them. Setup, not product |
| `cancel-restore` polluted a later suite | it left a bare `queued` matchmaking row behind, which changed the pairing of `room-regressions` | the suite now deletes only the fixture rows it created, and the matrix rebuilds both disposable databases from `schema.sql` before the suites that need them (§7.0) |

### 7.2.1 Failures found while writing the locking tests

Two failures came out of the new tests, and neither was a product defect — both are
recorded because suppressing them would have made the suite lie:

* **`FAIL: no battle row was removed`** — the "nothing was deleted" check compared
  `count(*)` values that node-postgres returns as **strings**, so `"12" >= "4"` was
  evaluated lexicographically and came out false. The counts are now cast to `int`
  and the check additionally proves survival **by id** (`WHERE id = ANY($1)`), which
  is a stronger statement than a count anyway.
* The first draft of the rollback test corrupted a `status` value in the log, and the
  restore failed inside Postgres with `invalid input value for enum battle_status:
  "not_a_status"` printed to the console. That line is expected output, not an error:
  it is the injected fault that proves the transaction rolls back completely.

A third failure surfaced in this round, again in the *test rig* rather than the
product: three Chromium suites and the two `:3000` phases failed with
`MODULE_NOT_FOUND` / `ECONNREFUSED` because the verification environment had been
rebuilt from scratch and was missing Playwright and the launcher scripts the matrix
drives. Reinstalling Playwright and restoring `/tmp/run-3000b.sh` and
`/tmp/run-3000.sh` made both consecutive runs green; no application file changed for
it. The `J0` source guard also initially failed on itself (`notify.js:2`) because it
counted a *comment* that quotes the INSERT statement — it now strips comments
before matching.

Nothing in the application was changed to make these pass.

### 7.3 Earlier corrections still in force

* `schema.sql` bootstrap (65 tables, exit 0) and the purge-aware body CHECK §6/§3.
* The thread-list overflow fix (`.msg-wrap` → `minmax(0,1fr)`), verified again at
  1280 / 768 / 390 with a 380-character unbroken URL in both a group and a 1:1.

### 7.4 Re-committed after repeated sandbox resets

The corrections were originally developed as **six** commits:

```
3b96c5a → dbd013e → cfa02c7 → 444c3f6 → d42efd2 → d494155 → 9a7968c
```

The sandbox holding that chain was reset and the intermediate commit objects
were destroyed — repeatedly. Only the working tree survived each time. On every
recovery the tree was re-validated against the V84 baseline before anything was
committed:

* **411 files identical** to the V84 baseline
* **13 files changed** by the corrections
* **5 files added** (`lock-order.js`, `notification-locks.js`,
  `tests/lock-order.js`, `tests/cancel-restore.js`, `tests/v84-corrections.js`)
* **0 files missing**

Because the intermediate trees are unrecoverable, the original commit id
`9a7968c` **cannot be reproduced bit-for-bit**. The corrections are therefore
committed as **one consolidated commit on the unchanged parent** `dbd013e` —
same baseline, same corrections, different commit id and history shape.

**Documentation drift is the reason the identifiers changed between drafts.**
`V84-REPORT.md`, `qa-v84/verify-all.sh` and `qa-v84/verify-last-run.txt` are
part of the tree, so each time the report was updated the tree — and therefore
the commit id — changed. That is why earlier drafts named `3e1ee070`, `4656be4`,
`9d9d06a`, `36322ca` and `2e02669`. All of those ids are **superseded**. The
only authoritative identifiers are the ones in `COMMIT.txt` shipping with this
bundle.

Every one of those trees carries the **same application source**; they differ
only in the documentation files listed above. This is the same property that
§7.5 relies on when it attributes results measured on `cd9c3af4…` to the tree
that ships.

### 7.5 Tested tree vs delivered tree

This section states which tree the delivered evidence was produced on, and how
that tree relates to the one that ships.

**The tested tree is `cd9c3af49964e5982d66a9ec14bd59f2e73630ce`.** It was built
from scratch in a clean environment (fresh PostgreSQL 17 cluster, fresh `npm
install`, fresh Chromium) and the whole matrix was run against it twice, back to
back. Both runs finished **15 / 15**. `tests/lock-order.js` (13/13) and
`tests/cancel-restore.js` (20/20) were additionally run standalone against that
same tree. This is the evidence reported in §7.0 and recorded in `COMMIT.txt`.

**The delivered tree is the one named in `COMMIT.txt`.** It was produced
afterwards by correcting this report's section numbering, which changed the
tree, and therefore the commit id, that `COMMIT.txt` names.

**No test has been re-run against the delivered tree.** An earlier draft of this
report said "the final tree was rebuilt from scratch and the whole matrix was
run again". That sentence was true when written, because at that moment
`cd9c3af4…` *was* the final tree. The numbering correction then created a new
tree, after which the sentence stopped being true of the tree that ships. It is
**withdrawn here rather than re-asserted**: the number of suites run against the
delivered tree in this correction round is zero, and the figures in §7.0 belong
to `cd9c3af4…`.

The comparison, taken against the real git objects:

```
git diff --name-only cd9c3af4 <delivered tree>
  V84-REPORT.md                      <- documentation only

git diff --name-only cd9c3af4 <delivered tree> | grep -cE '^(server|qa-v84)/'
  0                                  <- no source, no tests
```

`V84-REPORT.md` is a Markdown document. No suite in the matrix and no
application code reads or executes it; the only occurrence of the filename
anywhere in the tree is inside a caption string in
`qa-v84/record-walkthrough.js`, a demo-recording helper that is not part of
`verify-all.sh`. The delivered evidence therefore describes the delivered
application code faithfully, while being attributed in this report to the tree
on which it was actually measured.

### 7.6 Evidence that unrelated data is untouched

* `cancel-restore.js` compares complete rows (`SELECT *` snapshots) for a finished
  room, a completed battle, an already-cancelled room, an unrelated invitation,
  an unrelated join request, an unrelated `mm_team_invite`, an unrelated pending
  rematch, and an unrelated matchmaking row — before vs after the cancellation.
  All `deepEqual`.
* It also asserts `users` / `battles` / `battle_results` / `messages` /
  `conversations` / `notifications` **row counts are unchanged** by both the
  cancellation and the restore.
* The cancellation printout itself lists what it left alone, e.g. on the test
  database after the suite: `left untouched : room_invitation=7, join_request=7,
  mm_team_invite=9`.

## 8. Remaining limitations (stated, not hidden)

1. **Production was not touched.** Cancellation and restoration are implemented and
   proven, but only against disposable local databases. To run it on a live
   database the operator does it explicitly:
   `DATABASE_URL=<url> node server/cancel-matches.js` (dry run) → `… --apply`, and the
   printed run id is the restore handle.
2. **`mm_team_invite` cannot be tied to a match.** Its payload has no room, battle or
   queue id, so the corrected script leaves *all* of them alone. Tying them would
   mean changing what the notification stores — a product change, not a safety fix —
   so it was not made. The script prints how many it left untouched so the operator
   can see them.
3. **A restore cannot resurrect a deleted row.** If a record disappeared after the
   cancellation, the restore reports `record no longer exists` and skips it rather
   than recreating it with a guessed id.
4. **The newer-activity fence compares the columns the script writes.** If something
   else changed a row in a column this tool does not track, that change is neither
   detected nor reverted — the restore simply replays the tracked columns.
5. Rows logged by the *old* script have no `cancelled_state`; their restore uses the
   cancellation markers as the fence with the invented timestamps treated as
   wildcards (it cannot know the exact `now()` that run wrote).
6. `view`-mode messages nobody opens keep their (untimed) lifetime — deliberate:
   "after viewing" means after viewing.
7. A purged message keeps its row (empty body) so ordering, replies and receipts stay
   coherent; the *content* is genuinely deleted.
8. **New group members can read earlier group history** — unchanged, pre-existing
   product behaviour (see §4.1).
9. On phones (≤ 520 px) the friend row hides the `@handle` and the Online/Offline word
   to keep the friend's name and the ✎ chip visible; presence is still the coloured
   dot, and the handle is one tap away in the profile.
10. The 10 px `scrollWidth` delta reported by `.msg-bub` is the decorative accent
    stroke, unchanged by design.
11. The browser suites need an external Chromium and `playwright-core`; they are QA
    scaffolding and are not runtime dependencies of the app.

## 9. How to run the tests

```bash
# --- disposable local Postgres (5433) -----------------------------------------
initdb -D ~/.pgdata -U postgres --auth=trust
postgres -D ~/.pgdata -p 5433 -k /tmp -c listen_addresses=127.0.0.1 &
createdb -h 127.0.0.1 -p 5433 -U postgres artarena_test
psql -h 127.0.0.1 -p 5433 -U postgres -d artarena_test -f server/schema.sql

# --- app under test ------------------------------------------------------------
cd server
NODE_ENV=development PGHOST=127.0.0.1 PGPORT=5433 PGDATABASE=artarena_test \
  PGUSER=postgres PGPASSWORD= MAIL_PROVIDER=dev PORT=3210 node server.js &
PGDATABASE=artarena_test PORT=3000 PREMIUM_TEST_MODE=1 node server.js &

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
AA_MESSAGES_TEST_BASE_URL=http://127.0.0.1:3210 AA_MESSAGES_TEST_DATABASE_URL=$T \
  node tests/v84-corrections.js
DATABASE_URL=$T AA_MESSAGES_TEST_BASE_URL=http://127.0.0.1:3210 node tests/cancel-restore.js
DATABASE_URL=$T node tests/room-regressions.js          # run this one alone
node tests/schema-bootstrap.js                          # TEST_PG_ADMIN_URL as needed

# --- browser suites ------------------------------------------------------------
export AA_PW_PATH=/path/to/node_modules/playwright-core
export AA_CHROME=/usr/bin/chromium
AA_MESSAGES_TEST_BASE_URL=http://127.0.0.1:3210 AA_MESSAGES_TEST_DATABASE_URL=$T \
  node tests/community-v84-ui.js
node tests/browser-regressions.js
node tests/navigation-return.js

# --- suites that need the app on art_arena (premium test mode) -----------------
# rebuild the disposable art_arena from schema.sql, then:
PGDATABASE=art_arena PORT=3000 PREMIUM_TEST_MODE=1 node server.js &
node tests/chat-core.js
DATABASE_URL=postgres://postgres@127.0.0.1:5433/art_arena node tests/community-core.js
```

Or run the whole matrix in one command, exactly as it was run for this report:

```bash
bash qa-v84/verify-all.sh          # → /tmp/verify-results.txt, per-suite logs in /tmp
```
