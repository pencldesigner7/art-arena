'use strict';
/**
 * ============================================================================
 *  ART ARENA™ — v84 · MATCH CANCELLATION + TRUSTWORTHY RESTORATION
 * ============================================================================
 *  Usage
 *    node cancel-matches.js                                  dry run (nothing changes)
 *    node cancel-matches.js --apply                          cancel the live matches
 *    node cancel-matches.js --restore <run_id>               dry run of the restore
 *    node cancel-matches.js --restore <run_id> --apply       perform the restore
 *    node cancel-matches.js --list                           show cancellation runs
 *
 *    Add --json for machine-readable output.
 *
 *  WHAT IS CANCELLED — and only this
 *    1. battle_rooms that are genuinely live:
 *         deleted_at IS NULL AND status IN ('lobby','starting','in_battle')
 *       → status 'cancelled', deleted_at = now()   (row + history kept)
 *    2. battles that belong to THOSE rooms and are not terminal
 *         (complete / forfeited / disqualified / cancelled are never touched)
 *       → status 'cancelled'
 *    3. notifications that reference THOSE rooms or THOSE battles by id:
 *         room_invitation   payload->>'room_code'  = affected room code
 *         join_request      payload->>'room_code'  = affected room code
 *         rematch_request   payload->>'room_code'  = affected room code
 *         battle_invitation payload->>'battle_id'  = affected battle id
 *       → payload.handled = 'cancelled'
 *       Every other notification is left byte-for-byte untouched.
 *    4. rematch_requests whose room_id is one of THOSE rooms and status='pending'
 *       → status 'expired', responded_at = now()
 *       Pending rematches in any other room are untouched.
 *    5. matchmaking_queue rows whose matched_room_id is one of THOSE rooms
 *       and status <> 'cancelled'
 *       → status 'cancelled'
 *       Queued rows that are not attached to a cancelled room are untouched.
 *
 *  WHAT IS NEVER TOUCHED
 *    users, profiles, friendships, blocks, messages, conversations, community
 *    posts, stream sessions, subscriptions; rooms that already ended or were
 *    cancelled; battles in a terminal state; every battle_results row,
 *    submission, vote and statistic. Nothing is ever DELETEd.
 *
 *  LOCKING (concurrency contract)
 *    Both directions take explicit row-level locks and hold them until the
 *    transaction ends, so a snapshot can never describe a state that a
 *    concurrent writer has already replaced:
 *
 *      cancellation  every targeted row (battle_rooms, battles,
 *                    matchmaking_queue, rematch_requests, notifications) is
 *                    locked FOR UPDATE — in one canonical order — BEFORE its
 *                    previous state is recorded, then re-validated under the
 *                    lock. Locking the room row also blocks new child rows that
 *                    would reference it (the FK check needs FOR KEY SHARE, which
 *                    conflicts with FOR UPDATE), so a battle/queue row/rematch
 *                    cannot be inserted behind the snapshot.
 *      restoration   every target record is locked FOR UPDATE before its
 *                    current state is read and compared; the lock is held until
 *                    COMMIT/ROLLBACK, so the safety comparison and the restore
 *                    of that record cannot be separated by a concurrent update.
 *
 *    One canonical lock order (LOCK_ORDER) is used by both directions, so a
 *    cancellation and a restoration running at the same time cannot deadlock.
 *
 *  RESTORATION (real, transactional, guarded)
 *    Every written row is snapshotted BEFORE the write:
 *      previous       = the exact values before cancellation
 *      cancelled_state= the exact values we wrote (used as a safety fence)
 *    A restore replays `previous` ONLY for rows that still hold exactly
 *    `cancelled_state`. If a row has been changed by anything since the
 *    cancellation (a new battle, a re-join, a manual fix, a newer
 *    cancellation), it is reported as "cannot safely restore" and skipped —
 *    newer activity is never overwritten. The whole restore is one
 *    transaction: any error rolls the entire operation back.
 *
 *  The audit table is additive and self-creating; no existing table or
 *  column is modified.
 * ============================================================================
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Load the same DATABASE_URL the server uses (server/.env in deployment).
function loadEnv() {
  const f = path.join(__dirname, '.env');
  if (fs.existsSync(f)) {
    for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
      const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
      if (m && process.env[m[1]] === undefined) {
        process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
      }
    }
  }
}
loadEnv();
const { Pool } = require('pg');
const { acquireCancellationSweepLock, TARGETED_TYPES } = require('./notification-locks');

// ---- targeting constants (the whole safety story lives here) --------------
const TERMINAL_BATTLE = ['complete', 'forfeited', 'cancelled', 'disqualified'];
const LIVE_ROOM = ['lobby', 'starting', 'in_battle'];

// Entities we are allowed to write, with the columns we snapshot. Anything not
// in this map is never touched by this script.
const ENTITIES = Object.freeze({
  battle_rooms: ['status', 'deleted_at'],
  battles: ['status'],
  matchmaking_queue: ['status'],
  rematch_requests: ['status', 'responded_at'],
  notifications: ['payload'],
});

/**
 * The ONE order in which row locks are taken, by both cancellation and
 * restoration. Acquiring locks in a consistent order is what makes a concurrent
 * cancellation + restoration unable to deadlock.
 */
const LOCK_ORDER = Object.freeze(Object.keys(ENTITIES));

/** Columns each entity is read with when it is locked (id + tracked + context). */
const LOCK_COLS = Object.freeze({
  battle_rooms: ['id', 'code', 'status', 'deleted_at', 'battle_mode', 'host_id'],
  battles: ['id', 'room_id', 'status'],
  matchmaking_queue: ['id', 'user_id', 'status', 'matched_room_id'],
  rematch_requests: ['id', 'room_id', 'from_user_id', 'to_user_id', 'status', 'responded_at'],
  notifications: ['id', 'user_id', 'type', 'payload'],
});

const argv = process.argv.slice(2);
const APPLY = argv.includes('--apply');
const JSON_OUT = argv.includes('--json');
const LIST = argv.includes('--list');
const restoreIdx = argv.indexOf('--restore');
const RESTORE_RUN = restoreIdx >= 0 ? String(argv[restoreIdx + 1] || '') : null;

function log(...args) { if (!JSON_OUT) console.log(...args); }

/** Deterministic JSON for state comparison (stable key order, ISO dates). */
function canon(obj) {
  if (obj === null || obj === undefined) return 'null';
  if (Array.isArray(obj)) return '[' + obj.map(canon).join(',') + ']';
  if (obj instanceof Date) return JSON.stringify(obj.toISOString());
  if (typeof obj === 'object') {
    return '{' + Object.keys(obj).sort()
      .map((k) => JSON.stringify(k) + ':' + canon(obj[k])).join(',') + '}';
  }
  return JSON.stringify(obj);
}

function pick(row, cols) {
  const out = {};
  for (const c of cols) out[c] = row[c] === undefined ? null : row[c];
  return out;
}

async function ensureAuditTable(client) {
  await client.query(`
    CREATE TABLE IF NOT EXISTS match_cancellation_log (
      run_id uuid NOT NULL,
      cancelled_at timestamptz NOT NULL DEFAULT now(),
      entity text NOT NULL,
      entity_id text NOT NULL,
      previous jsonb NOT NULL,
      PRIMARY KEY (run_id, entity, entity_id))`);
  // v84 correction: additive columns. Existing rows from a pre-correction run
  // keep working — their cancelled_state is derived from `previous` at restore
  // time only when it is safe to do so (see restoreLog).
  await client.query(`ALTER TABLE match_cancellation_log
    ADD COLUMN IF NOT EXISTS cancelled_state jsonb`);
  await client.query(`ALTER TABLE match_cancellation_log
    ADD COLUMN IF NOT EXISTS restored_at timestamptz`);
  await client.query(`ALTER TABLE match_cancellation_log
    ADD COLUMN IF NOT EXISTS restore_run_id uuid`);
  await client.query(`ALTER TABLE match_cancellation_log
    ADD COLUMN IF NOT EXISTS note text`);
}

/**
 * Lock a set of rows of one entity FOR UPDATE and return them (id-ordered, so
 * the acquisition order is deterministic). Rows that no longer exist simply do
 * not come back.
 */
async function lockRows(client, entity, ids) {
  if (!ids || !ids.length) return [];
  const meta = TABLE_OF[entity];
  const cols = LOCK_COLS[entity].map((c) => `"${c}"`).join(', ');
  const { rows } = await client.query(
    `SELECT ${cols} FROM ${meta.table}
      WHERE ${meta.pk} = ANY($1::uuid[]) ORDER BY ${meta.pk} FOR UPDATE`, [ids]);
  return rows;
}

/**
 * Resolve the exact set of live matches to cancel, LOCKING every targeted row
 * before anything is recorded about it. Everything downstream is derived from
 * these rows — never from "every pending row in the table".
 *
 * Order of operations (all inside the caller's transaction):
 *   1. cheap unlocked read to find candidate room ids
 *   2. FOR UPDATE those rooms, then re-validate them under the lock
 *   3. FOR UPDATE their battles, then drop any room that turns out to have a
 *      terminal battle after all (history is never reclassified)
 *   4. FOR UPDATE queue rows / rematch requests bound to the surviving rooms
 *   5. FOR UPDATE the notifications that reference those room codes and battle
 *      ids, re-scanning until no new matching row appears (notifications have no
 *      FK back to a room)
 *
 * Anything that qualified as a candidate but no longer qualifies under the lock
 * is returned in `changedWhileLocking` so the report can say so out loud.
 */
async function selectTargets(client, opts = {}) {
  const locking = !!opts.locking;
  const changedWhileLocking = [];

  // ---- 1. candidate rooms (unlocked, purely to know what to lock) --------
  // A room is a target when it is OPEN and LIVE. "Live" cannot simply mean
  // "has no concluded match": a completed battle followed by a rematch leaves
  // the room live with one finished battle AND one running one. Excluding such
  // a room would leave the rematch battle outside this sweep — the orphan the
  // v84 review asked us to rule out. The precise rule is therefore:
  //
  //     has NO terminal battle   OR   has at least one non-terminal battle
  //
  // i.e. only rooms whose battles are ALL concluded are history. A terminal
  // battle is never reclassified either way — `battles` below keeps only the
  // non-terminal ones.
  const cand = await client.query(
    `SELECT r.id FROM battle_rooms r
      WHERE r.deleted_at IS NULL
        AND r.status = ANY($1::"room_status"[])
        AND ( NOT EXISTS (SELECT 1 FROM battles b
                           WHERE b.room_id = r.id
                             AND b.status = ANY($2::"battle_status"[]))
              OR EXISTS (SELECT 1 FROM battles b2
                          WHERE b2.room_id = r.id
                            AND NOT (b2.status = ANY($2::"battle_status"[]))) )
      ORDER BY r.id`, [LIVE_ROOM, TERMINAL_BATTLE]);

  // ---- 2. lock the rooms, then re-validate under the lock ----------------
  let rooms = await lockRows(client, 'battle_rooms', cand.rows.map((r) => r.id));
  rooms = rooms.filter((r) => {
    const ok = r.deleted_at === null && LIVE_ROOM.includes(r.status);
    if (!ok) changedWhileLocking.push({ entity: 'battle_rooms', id: r.id,
      reason: `no longer live while locking (status=${r.status}, deleted_at=${r.deleted_at ? 'set' : 'null'})` });
    return ok;
  });

  // ---- 3. lock their battles; a room with a terminal battle is history ---
  let battles = [];
  if (rooms.length) {
    const battleCand = await client.query(
      `SELECT b.id FROM battles b WHERE b.room_id = ANY($1::uuid[]) ORDER BY b.id`,
      [rooms.map((r) => r.id)]);
    const locked = await lockRows(client, 'battles', battleCand.rows.map((b) => b.id));
    // Re-validate under the locks with the same rule as step 1: a room is only
    // history when EVERY battle it has is terminal. A room that gained a live
    // rematch battle while we waited is still a live match.
    const terminalRooms = new Set();
    const liveRooms = new Set();
    for (const b of locked) {
      if (TERMINAL_BATTLE.includes(b.status)) terminalRooms.add(String(b.room_id));
      else liveRooms.add(String(b.room_id));
    }
    rooms = rooms.filter((r) => {
      const id = String(r.id);
      if (terminalRooms.has(id) && !liveRooms.has(id)) {
        changedWhileLocking.push({ entity: 'battle_rooms', id: r.id,
          reason: 'every battle in this room is concluded while locking — left as history' });
        return false;
      }
      return true;
    });
    const kept = new Set(rooms.map((r) => String(r.id)));
    // Terminal battles are history and are NEVER reclassified, even in a room
    // we are cancelling for its live rematch.
    battles = locked.filter((b) => kept.has(String(b.room_id)) && !TERMINAL_BATTLE.includes(b.status));
  }

  const roomIds = rooms.map((r) => r.id);
  const codes = rooms.map((r) => r.code);
  const battleIds = battles.map((b) => b.id);

  // ---- 4. queue rows and rematch requests bound to those rooms ----------
  let queue = [];
  let rematches = [];
  if (roomIds.length) {
    const qCand = await client.query(
      `SELECT id FROM matchmaking_queue
        WHERE matched_room_id = ANY($1::uuid[]) AND status <> 'cancelled' ORDER BY id`, [roomIds]);
    queue = (await lockRows(client, 'matchmaking_queue', qCand.rows.map((q) => q.id)))
      .filter((q) => q.status !== 'cancelled');

    const rCand = await client.query(
      `SELECT id FROM rematch_requests
        WHERE room_id = ANY($1::uuid[]) AND status = 'pending' ORDER BY id`, [roomIds]);
    rematches = (await lockRows(client, 'rematch_requests', rCand.rows.map((r) => r.id)))
      .filter((r) => r.status === 'pending');
  }

  // ---- 5. notifications that reference exactly these rooms/battles ------
  // `notifications` has NO foreign key to a room or battle — the association
  // lives in payload->>'room_code' / 'battle_id'. There is therefore no
  // referential edge that a row lock could hold, and a plain scan cannot
  // promise that no matching row is committed between the scan and COMMIT.
  //
  // The sweep is therefore serialised with notification creation through ONE
  // transaction-level advisory key (see server/notification-locks.js):
  //
  //   * every insert of one of these four types holds the key in SHARED mode
  //     until it commits, so once we hold it EXCLUSIVE every insert that
  //     started earlier has committed and is visible to the scan below;
  //   * while we hold it, no new insert of these types can be made at all, so
  //     nothing can slip in between the scan and COMMIT.
  //
  // That is why this is a single authoritative scan, not a repeated one: the
  // loop is unnecessary once the window is closed, and a loop could never
  // have closed it (a steady stream of inserts can starve it indefinitely).
  const notes = [];
  const wanted = (codes.length || battleIds.length);
  const sweep = { exclusive_lock: false, after_row_locks: true, rescan_new_rows: null };
  if (wanted) {
    if (locking) {
      await acquireCancellationSweepLock(client);
      sweep.exclusive_lock = true;
    }
    const matching = `SELECT id, user_id, type, payload FROM notifications
        WHERE payload->>'handled' IS NULL
          AND (
                (type = 'room_invitation'   AND payload->>'room_code' = ANY($1::text[]))
             OR (type = 'join_request'      AND payload->>'room_code' = ANY($1::text[]))
             OR (type = 'rematch_request'   AND payload->>'room_code' = ANY($1::text[]))
             OR (type = 'battle_invitation' AND payload->>'battle_id' = ANY($2::text[]))
          )
          AND NOT (id = ANY($3::uuid[]))
        ORDER BY id FOR UPDATE`;
    const params = [codes, battleIds.map(String)];

    const first = await client.query(matching, [...params, []]);
    notes.push(...first.rows);

    if (locking) {
      // Invariant, not a heuristic: with the exclusive key held, a second scan
      // must find nothing new. If it ever did, the coordination contract is
      // broken and we must not commit a half-swept cancellation.
      const again = await client.query(matching, [...params, notes.map((n) => n.id)]);
      sweep.rescan_new_rows = again.rowCount;
      if (again.rowCount > 0) {
        throw new Error(
          `notification sweep invariant violated: ${again.rowCount} new matching notification(s) ` +
          'appeared while holding the exclusive cancellation lock — aborting without cancelling anything');
      }
    }

    // Rows the scan returned may have been handled by their owner in another
    // session before we acquired them; those are no longer cancellable.
    const stillOpen = notes.filter((n) => !(n.payload && n.payload.handled));
    notes.length = 0;
    notes.push(...stillOpen);
  }

  // ---- 6. reported, never touched (proves the scope in the output) ------
  const untouched = await client.query(
    `SELECT type, count(*)::int AS n FROM notifications
      WHERE payload->>'handled' IS NULL
        AND type IN ('room_invitation','join_request','rematch_request','battle_invitation','mm_team_invite')
        AND NOT (
              (payload->>'room_code' = ANY($1::text[]))
           OR (payload->>'battle_id' = ANY($2::text[])))
      GROUP BY type ORDER BY type`, [codes.length ? codes : [], battleIds.map(String)]);

  return {
    rooms, roomIds, codes,
    battles, battleIds,
    queue, rematches, notes,
    untouched: untouched.rows,
    changedWhileLocking,
    sweep,
  };
}

// ---- plan construction (shared by dry run and apply) -----------------------
function buildPlan(t) {
  const plan = [];
  for (const r of t.rooms) plan.push({
    entity: 'battle_rooms', id: r.id,
    previous: pick(r, ENTITIES.battle_rooms),
    next: { status: 'cancelled', deleted_at: '<now>' },
  });
  for (const b of t.battles) plan.push({
    entity: 'battles', id: b.id,
    previous: pick(b, ENTITIES.battles), next: { status: 'cancelled' },
  });
  for (const q of t.queue) plan.push({
    entity: 'matchmaking_queue', id: q.id,
    previous: pick(q, ENTITIES.matchmaking_queue), next: { status: 'cancelled' },
  });
  for (const r of t.rematches) plan.push({
    entity: 'rematch_requests', id: r.id,
    previous: pick(r, ENTITIES.rematch_requests),
    next: { status: 'expired', responded_at: '<now>' },
  });
  for (const n of t.notes) plan.push({
    entity: 'notifications', id: n.id,
    previous: pick(n, ENTITIES.notifications),
    next: { payload: { ...(n.payload || {}), handled: 'cancelled' } },
  });
  return plan;
}

function summarise(plan) {
  const out = {};
  for (const item of plan) out[item.entity] = (out[item.entity] || 0) + 1;
  return out;
}

async function writePlan(client, runId, plan) {
  const now = new Date();
  for (const item of plan) {
    // Snapshot BEFORE the write: previous + the exact state we are about to
    // create. `cancelled_state` is the fence a later restore compares against.
    const cancelledState = {};
    for (const [k, v] of Object.entries(item.next)) {
      cancelledState[k] = v === '<now>' ? now : v;
    }
    await client.query(
      `INSERT INTO match_cancellation_log (run_id, entity, entity_id, previous, cancelled_state)
       VALUES ($1,$2,$3,$4,$5) ON CONFLICT (run_id, entity, entity_id) DO NOTHING`,
      [runId, item.entity, String(item.id), JSON.stringify(item.previous), JSON.stringify(cancelledState)]);
  }
  // Apply only the targeted ids.
  const ids = (entity) => plan.filter((p) => p.entity === entity).map((p) => String(p.id));
  const roomIds = ids('battle_rooms');
  const battleIds = ids('battles');
  const queueIds = ids('matchmaking_queue');
  const rematchIds = ids('rematch_requests');
  const noteIds = ids('notifications');
  if (roomIds.length) {
    await client.query(
      `UPDATE battle_rooms SET status='cancelled', deleted_at=$2
        WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL
          AND status = ANY($3::"room_status"[])`,
      [roomIds, now, LIVE_ROOM]);
  }
  if (battleIds.length) {
    await client.query(
      `UPDATE battles SET status='cancelled'
        WHERE id = ANY($1::uuid[]) AND status <> ALL($2::"battle_status"[])`,
      [battleIds, TERMINAL_BATTLE]);
  }
  if (queueIds.length) {
    await client.query(
      `UPDATE matchmaking_queue SET status='cancelled'
        WHERE id = ANY($1::uuid[]) AND status <> 'cancelled'`, [queueIds]);
  }
  if (rematchIds.length) {
    await client.query(
      `UPDATE rematch_requests SET status='expired', responded_at=$2
        WHERE id = ANY($1::uuid[]) AND status='pending'`, [rematchIds, now]);
  }
  if (noteIds.length) {
    await client.query(
      `UPDATE notifications SET payload = payload || '{"handled":"cancelled"}'::jsonb
        WHERE id = ANY($1::uuid[]) AND payload->>'handled' IS NULL`, [noteIds]);
  }
}

// ---------------------------------------------------------------------------
//  RESTORE
// ---------------------------------------------------------------------------
const TABLE_OF = {
  battle_rooms: { table: 'battle_rooms', pk: 'id', cols: ENTITIES.battle_rooms },
  battles: { table: 'battles', pk: 'id', cols: ENTITIES.battles },
  matchmaking_queue: { table: 'matchmaking_queue', pk: 'id', cols: ENTITIES.matchmaking_queue },
  rematch_requests: { table: 'rematch_requests', pk: 'id', cols: ENTITIES.rematch_requests },
  notifications: { table: 'notifications', pk: 'id', cols: ENTITIES.notifications },
};

/**
 * Lock every target row of one entity FOR UPDATE and return their current
 * tracked values, keyed by id. Doing the read and the lock in the same
 * statement means the state we compare against is the state we hold: a
 * concurrent UPDATE of any of these rows blocks until this transaction ends,
 * so the safety comparison and the restore of that record cannot be separated.
 */
async function lockCurrentState(client, entity, ids) {
  const out = new Map();
  if (!ids || !ids.length) return out;
  const meta = TABLE_OF[entity];
  const select = meta.cols.map((c) => `"${c}"`).join(', ');
  const { rows } = await client.query(
    `SELECT ${meta.pk} AS __id, ${select} FROM ${meta.table}
      WHERE ${meta.pk} = ANY($1::uuid[]) ORDER BY ${meta.pk} FOR UPDATE`, [ids]);
  for (const row of rows) {
    const copy = { ...row };
    delete copy.__id;
    out.set(String(row.__id), copy);
  }
  return out;
}

/**
 * Build the restore plan for a run: for every logged row decide
 *  - restore  : current state == the state we wrote  → safe to replay `previous`
 *  - skip     : current state differs (newer activity) or row is gone
 *  - already  : this row was already restored by an earlier run
 */
async function buildRestorePlan(client, runId) {
  const { rows } = await client.query(
    `SELECT run_id, entity, entity_id, previous, cancelled_state, restored_at, note, cancelled_at
       FROM match_cancellation_log WHERE run_id = $1
      ORDER BY entity, entity_id`, [runId]);
  const plan = { restore: [], skip: [], already: [], unknown: [], locked: 0 };

  // Group by entity, then lock each entity's targets in the ONE canonical lock
  // order. All locks are taken inside the caller's transaction and stay held
  // until COMMIT/ROLLBACK.
  for (const entity of LOCK_ORDER) {
    const mine = rows.filter((r) => r.entity === entity);
    if (!mine.length) continue;

    const pending = mine.filter((r) => !r.restored_at);
    for (const row of mine.filter((r) => r.restored_at)) plan.already.push(row);
    if (!pending.length) continue;

    // Lock first, then decide — never the other way round.
    let current;
    try {
      current = await lockCurrentState(client, entity, pending.map((r) => r.entity_id));
    } catch (err) {
      // A malformed id in the log is a data error, not a reason to half-restore.
      throw new Error(`cannot lock ${entity} targets: ${err.message}`);
    }
    plan.locked += current.size;

    for (const row of pending) {
      const now = current.get(String(row.entity_id));
      if (!now) {
        plan.skip.push({ ...row, current: null, reason: 'record no longer exists' });
        continue;
      }
      // Fence: we may only undo our own write. Rows logged by a pre-correction
      // run have no cancelled_state; for those we accept the cancellation
      // markers themselves (status 'cancelled' / payload.handled='cancelled').
      const expected = row.cancelled_state || inferCancelledState(row);
      if (!matchesExpected(now, expected)) {
        plan.skip.push({ ...row, current: now, reason: 'changed after cancellation (newer activity)' });
        continue;
      }
      plan.restore.push({ ...row, current: now });
    }
  }

  for (const row of rows) {
    if (!TABLE_OF[row.entity]) plan.unknown.push({ ...row, reason: 'unknown entity' });
  }
  return plan;
}

/**
 * Fallback fence for log rows written by the pre-correction script, which had
 * no `cancelled_state`. For those the state we wrote is the cancellation
 * marker itself; timestamps we invented (deleted_at / responded_at) are wild,
 * because that run stored a `now()` we cannot reconstruct. Wildcards are
 * written as WILD and skipped during comparison.
 */
const WILD = Symbol('wild');

function inferCancelledState(row) {
  const prev = row.previous || {};
  if (row.entity === 'notifications') {
    const payload = (prev.payload && typeof prev.payload === 'object' && !Array.isArray(prev.payload))
      ? prev.payload : prev;
    return { payload: { ...payload, handled: 'cancelled' } };
  }
  const guess = {};
  for (const c of TABLE_OF[row.entity].cols) {
    guess[c] = Object.prototype.hasOwnProperty.call(prev, c) ? prev[c] : null;
  }
  if (row.entity === 'battle_rooms') { guess.status = 'cancelled'; guess.deleted_at = WILD; }
  if (row.entity === 'battles') guess.status = 'cancelled';
  if (row.entity === 'matchmaking_queue') guess.status = 'cancelled';
  if (row.entity === 'rematch_requests') { guess.status = 'expired'; guess.responded_at = WILD; }
  return guess;
}

/** Compare a live row against the expected post-cancellation snapshot. */
function matchesExpected(current, expected) {
  if (!expected) return false;
  for (const key of Object.keys(expected)) {
    if (expected[key] === WILD) continue;
    if (canon(current[key] === undefined ? null : current[key]) !== canon(expected[key])) return false;
  }
  return true;
}

async function applyRestore(client, plan, runId) {
  const restoreRun = crypto.randomUUID();
  const now = new Date();
  for (const row of plan.restore) {
    const meta = TABLE_OF[row.entity];
    const prev = row.previous || {};
    const cols = meta.cols.filter((c) => Object.prototype.hasOwnProperty.call(prev, c));
    if (!cols.length) continue;
    const sets = cols.map((c, i) => `"${c}" = $${i + 2}`).join(', ');
    const values = cols.map((c) => (c === 'payload' ? JSON.stringify(prev[c]) : prev[c]));
    // The row is already locked by buildRestorePlan(); Postgres guarantees it
    // cannot change under us before COMMIT, so this UPDATE cannot lose a race.
    const res = await client.query(
      `UPDATE ${meta.table} SET ${sets} WHERE ${meta.pk} = $1`, [row.entity_id, ...values]);
    if (res.rowCount !== 1)
      throw new Error(`${meta.table} ${row.entity_id} changed during restore — rolled back`);
    await client.query(
      `UPDATE match_cancellation_log SET restored_at = $3, restore_run_id = $4
        WHERE run_id = $1 AND entity = $2 AND entity_id = $5`,
      [runId, row.entity, now, restoreRun, row.entity_id]);
  }
  return restoreRun;
}

// ---------------------------------------------------------------------------
async function doCancel(pool) {
  const runId = crypto.randomUUID();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await ensureAuditTable(client);
    const targets = await selectTargets(client, { locking: APPLY });
    const plan = buildPlan(targets);
    if (APPLY) await writePlan(client, runId, plan);
    // Sampled inside the transaction, immediately before COMMIT: every
    // notification creation that returns after this instant happens after the
    // cancellation, so it is post-cancellation by construction rather than
    // something the sweep missed. The concurrency tests assert exactly that.
    let commitBoundaryTs = null;
    if (APPLY) {
      const { rows } = await client.query('SELECT clock_timestamp() AS ts');
      commitBoundaryTs = rows[0].ts;
    }
    await client.query(APPLY ? 'COMMIT' : 'ROLLBACK');
    const report = {
      mode: APPLY ? 'cancel' : 'cancel-dry-run',
      run_id: APPLY ? runId : null,
      would_cancel: summarise(plan), total: plan.length,
      rooms: targets.rooms.map((r) => ({ id: r.id, code: r.code, status: r.status })),
      battles: targets.battles.map((b) => ({ id: b.id, room_id: b.room_id, status: b.status })),
      queue: targets.queue.length, rematches: targets.rematches.length,
      invitations: targets.notes.length,
      untouched_pending_invitations: targets.untouched,
      changed_while_locking: targets.changedWhileLocking,
      notification_sweep: {
        exclusive_advisory_lock: targets.sweep.exclusive_lock,
        taken_after_row_locks: targets.sweep.after_row_locks,
        rescan_new_rows: targets.sweep.rescan_new_rows,
      },
      commit_boundary_ts: commitBoundaryTs,
      note: APPLY ? undefined : 'dry run — nothing was changed',
    };
    if (JSON_OUT) console.log(JSON.stringify(report, null, 2));
    else {
      log('Match cancellation ' + (APPLY ? 'APPLIED' : 'DRY RUN'));
      log('  live rooms to cancel : ' + targets.rooms.length +
        (targets.rooms.length ? ' (' + targets.rooms.map((r) => r.code).join(', ') + ')' : ''));
      log('  live battles         : ' + targets.battles.length);
      log('  matchmaking rows     : ' + targets.queue.length + ' (only rows matched to those rooms)');
      log('  pending rematches    : ' + targets.rematches.length + ' (only requests for those rooms)');
      log('  match invitations    : ' + targets.notes.length + ' (matched by room code / battle id)');
      log('  notification sweep   : ' + (APPLY
        ? 'exclusive advisory lock (1731,4) held from the scan to COMMIT — no insert can slip in'
        : 'dry run — point-in-time preview, no coordination lock taken'));
      if (targets.changedWhileLocking.length) {
        log('  changed while locking : ' + targets.changedWhileLocking.length +
          ' — dropped from this run (never cancelled, never snapshotted)');
        for (const c of targets.changedWhileLocking.slice(0, 10))
          log(`     ${c.entity} ${c.id} — ${c.reason}`);
      }
      if (targets.untouched.length) {
        log('  left untouched       : ' + targets.untouched.map((u) => `${u.type}=${u.n}`).join(', ') +
          '  ← unrelated pending notifications');
      }
      log(APPLY ? '\nRun id: ' + runId + '\nUndo preview: node cancel-matches.js --restore ' + runId
        : '\nDry run — nothing changed. Re-run with --apply to cancel.');
    }
    return report;
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw err;
  } finally { client.release(); }
}

async function doRestore(pool, runId) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(runId)) {
    throw new Error('A cancellation run id (uuid) is required: --restore <run_id>');
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await ensureAuditTable(client);
    // Lock the run's log rows so two restores cannot interleave.
    await client.query(
      `SELECT 1 FROM match_cancellation_log WHERE run_id = $1 FOR UPDATE`, [runId]);
    const plan = await buildRestorePlan(client, runId);
    if (!plan.restore.length && !plan.skip.length && !plan.already.length) {
      await client.query('ROLLBACK');
      const empty = { mode: APPLY ? 'restore' : 'restore-dry-run', run_id: runId, error: 'no records for that run' };
      if (JSON_OUT) console.log(JSON.stringify(empty, null, 2));
      else log('No records logged for run ' + runId + '.');
      return empty;
    }
    const restoreRun = APPLY ? await applyRestore(client, plan, runId) : null;
    await client.query(APPLY ? 'COMMIT' : 'ROLLBACK');
    const report = {
      mode: APPLY ? 'restore' : 'restore-dry-run',
      run_id: runId,
      restore_run_id: restoreRun,
      restored: summarise(plan.restore.map((r) => ({ entity: r.entity }))),
      restored_total: plan.restore.length,
      locked_records: plan.locked,
      skipped: plan.skip.map((s) => ({ entity: s.entity, id: s.entity_id, reason: s.reason })),
      already_restored: plan.already.length,
      unknown: plan.unknown.map((u) => ({ entity: u.entity, id: u.entity_id, reason: u.reason })),
      note: APPLY ? undefined : 'dry run — nothing was changed',
    };
    if (JSON_OUT) console.log(JSON.stringify(report, null, 2));
    else {
      log('Restore ' + (APPLY ? 'APPLIED' : 'DRY RUN') + ' for run ' + runId);
      const r = report.restored;
      for (const k of Object.keys(TABLE_OF)) {
        if (r[k]) log(`  restore ${k.padEnd(18)} : ${r[k]}`);
      }
      log('  locked for comparison: ' + plan.locked + ' record(s) (FOR UPDATE, held to COMMIT)');
      log('  total restorable     : ' + plan.restore.length);
      if (plan.skip.length) {
        log('  CANNOT safely restore: ' + plan.skip.length +
          ' — changed after the cancellation, left as-is');
        for (const s of plan.skip.slice(0, 20)) log(`     ${s.entity} ${s.entity_id} — ${s.reason}`);
      }
      if (plan.already.length) log('  already restored     : ' + plan.already.length);
      if (plan.unknown.length) log('  unknown entity       : ' + plan.unknown.length);
      log(APPLY ? '\nRestore committed as ' + restoreRun
        : '\nDry run — nothing changed. Re-run with --apply to restore.');
    }
    return report;
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw err;
  } finally { client.release(); }
}

async function doList(pool) {
  const client = await pool.connect();
  try {
    await ensureAuditTable(client);
    const { rows } = await client.query(
      `SELECT run_id, min(cancelled_at) AS cancelled_at,
              count(*)::int AS records,
              count(restored_at)::int AS restored,
              string_agg(DISTINCT entity, ', ' ORDER BY entity) AS entities
         FROM match_cancellation_log GROUP BY run_id ORDER BY min(cancelled_at) DESC`);
    if (JSON_OUT) console.log(JSON.stringify(rows, null, 2));
    else if (!rows.length) log('No cancellation runs recorded.');
    else {
      log('Cancellation runs:');
      for (const r of rows) {
        log(`  ${r.run_id}  ${r.cancelled_at.toISOString()}  records=${r.records} restored=${r.restored}`);
        log(`      entities: ${r.entities}`);
      }
    }
    return rows;
  } finally { client.release(); }
}

async function main() {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    if (LIST) return await doList(pool);
    if (RESTORE_RUN !== null) return await doRestore(pool, RESTORE_RUN);
    return await doCancel(pool);
  } finally {
    await pool.end();
  }
}

module.exports = {
  ENTITIES, TABLE_OF, LOCK_ORDER, LOCK_COLS,
  canon, pick, lockRows, lockCurrentState, selectTargets, buildPlan, buildRestorePlan,
};

if (require.main === module) {
  main().catch((err) => { console.error(err.message || err); process.exit(1); });
}
