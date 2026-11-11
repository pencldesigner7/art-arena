'use strict';
/**
 * ============================================================================
 *  ART ARENA™ — v84 · NOTIFICATION / CANCELLATION COORDINATION LOCK
 * ============================================================================
 *  WHY THIS FILE EXISTS
 *
 *  `notifications` has no foreign key to `battle_rooms` or `battles`: a
 *  notification carries the association inside its JSON payload
 *  (`payload->>'room_code'`, `payload->>'battle_id'`). Postgres therefore
 *  cannot lock a row "because it belongs to room X" while that row is being
 *  created — there is no referential edge to hang the lock on, and the FK
 *  check that would normally serialize parent/child writes does not exist.
 *
 *  Consequence for match cancellation: it targets notifications by payload,
 *  and a notification inserted concurrently could commit *after* the
 *  cancellation's scan but *before* its COMMIT. That row is a notification
 *  about a match that this same transaction is cancelling, and nothing would
 *  ever revisit it. Re-scanning in a loop does not close that window either:
 *  it only shortens it, and an unbounded loop can be kept alive indefinitely
 *  by a steady stream of inserts (livelock).
 *
 *  THE MECHANISM: ONE TRANSACTION-LEVEL ADVISORY LOCK
 *
 *    key            pg_advisory_xact_lock(classid, objid)
 *                   classid = 1731  ("Art Arena" advisory namespace)
 *                   objid   = 4     (the four room/battle notification types)
 *                   Both are int4, so the two-argument form is used; it lives
 *                   in its own namespace and can never collide with the
 *                   one-argument (int8) advisory locks used elsewhere.
 *
 *    inserters      take the key in SHARED mode, inside the transaction that
 *                   inserts the notification, and hold it until that
 *                   transaction ends (COMMIT or ROLLBACK — the lock is
 *                   transaction-scoped, so it cannot be leaked by a crash,
 *                   an unhandled rejection or a forgotten unlock).
 *
 *    cancellation   takes the key in EXCLUSIVE mode, after it has finished
 *                   locking its five tables of rows and immediately BEFORE its
 *                   final notification scan, and holds it until it commits.
 *
 *  WHY THIS CLOSES THE WINDOW
 *
 *    * An inserter that starts before the cancellation reaches its scan is
 *      holding SHARED; the cancellation's EXCLUSIVE request waits for it, so
 *      the insert has *committed* before the scan runs — the scan sees it.
 *    * Once the cancellation holds EXCLUSIVE, no inserter can acquire even
 *      SHARED, so nothing can be inserted between the final scan and COMMIT.
 *      The gap is closed by construction, not by re-scanning.
 *    * SHARED does not block SHARED, so ordinary concurrent notification
 *      traffic is unaffected except during the brief exclusive window of an
 *      operator-run cancellation.
 *
 *  LOCK ORDER (why no new deadlock)
 *
 *    Both sides take this lock AFTER any row locks they already hold, and
 *    take no new row locks before releasing it (the cancellation's remaining
 *    work is over notification rows it is about to lock, which a fresh insert
 *    cannot be holding — an uncommitted INSERT is invisible to a FOR UPDATE
 *    scan). So the global order is always:
 *
 *        row locks (caller's, if any)  →  advisory key  →  no new row locks
 *
 *    Every waiter therefore waits on something that can finish without
 *    waiting on it; there is no cycle. Postgres would additionally detect and
 *    abort a genuine deadlock (SQLSTATE 40P01); the concurrency tests assert
 *    that it never happens in practice.
 *
 *  SCOPE
 *
 *    The lock is scoped to the four notification types, not to a room, for a
 *    concrete reason: which room a notification belongs to is only known from
 *    its payload, i.e. from the very value being written. A room-scoped lock
 *    would have to be chosen *before* inserting, which would itself be a race
 *    (read state, then lock a room that may be about to change). One coarse
 *    key that both sides can name without reading anything is the only option
 *    that is correct without adding an FK to the schema.
 *
 *    Unrelated notifications (other types, and other rooms' notifications of
 *    these types) are never *modified* by this. They may briefly *wait* while
 *    a cancellation holds the exclusive key — a delay, never a change.
 * ============================================================================
 */

/** Notification types whose payload can bind them to a room or battle. */
const TARGETED_TYPES = Object.freeze([
  'room_invitation',
  'join_request',
  'rematch_request',
  'battle_invitation',
]);

const LOCK_CLASS = 1731; // "Art Arena" advisory-lock namespace
const LOCK_OBJ = 4;      // the four types above

/** True if a notification of this type must coordinate with cancellation. */
function isTargeted(type) {
  return TARGETED_TYPES.includes(type);
}

/**
 * SHARED: called by notification creation, inside the transaction that will
 * insert the row. Blocks while a cancellation holds the exclusive key, and
 * holds the key (releasing it only at COMMIT/ROLLBACK).
 */
async function acquireNotificationInsertLock(client) {
  await client.query('SELECT pg_advisory_xact_lock_shared($1, $2)', [LOCK_CLASS, LOCK_OBJ]);
}

/**
 * EXCLUSIVE: called by match cancellation immediately before its final
 * notification scan. Returns once every in-flight insert of a targeted type
 * has committed, and prevents any new one until this transaction ends.
 */
async function acquireCancellationSweepLock(client) {
  await client.query('SELECT pg_advisory_xact_lock($1, $2)', [LOCK_CLASS, LOCK_OBJ]);
}

module.exports = {
  TARGETED_TYPES, LOCK_CLASS, LOCK_OBJ,
  isTargeted, acquireNotificationInsertLock, acquireCancellationSweepLock,
};
