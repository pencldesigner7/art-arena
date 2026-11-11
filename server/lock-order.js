'use strict';
/**
 * ============================================================================
 *  ART ARENA™ — v84 · CANONICAL ROW-LOCK ORDER
 * ============================================================================
 *  Every transaction that locks more than one of these tables MUST take its
 *  locks in this order:
 *
 *      1. battle_rooms
 *      2. battles
 *      3. matchmaking_queue
 *      4. rematch_requests
 *      5. notifications
 *      6. (last) the notification advisory key — see notification-locks.js
 *
 *  WHY. `cancel-matches.js` locks rooms and then their battles. If a countdown
 *  or completion transaction locked the battle first and the room afterwards,
 *  the two could each hold one row and wait for the other — a textbook
 *  deadlock (SQLSTATE 40P01). The order above is the one cancellation already
 *  used, so everything else was brought to it rather than the other way round.
 *
 *  The helpers below exist because the naive way to write "lock the room and
 *  its battle" is a single statement:
 *
 *      SELECT ... FROM battles b JOIN battle_rooms r ON r.id = b.room_id
 *       WHERE b.id = $1 FOR UPDATE;                       -- ← DO NOT
 *
 *  A bare `FOR UPDATE` on a join locks rows of BOTH tables in whatever order
 *  the plan visits them, which is exactly the inversion this file prevents.
 *  (`FOR UPDATE OF b` is no better here: it locks only the battle, leaving the
 *  room unlocked while the transaction later locks it — same inversion, later.)
 *
 *  Instead: probe which room owns the battle WITHOUT a lock, lock the room,
 *  lock the battle, then REVALIDATE that the battle still belongs to that room
 *  and is still in the state the caller expects. The unlocked probe is only
 *  used to decide *which* room to lock, never trusted for a decision.
 * ============================================================================
 */

/** The canonical order. Exported so tests can assert callers follow it. */
const CANONICAL_ORDER = Object.freeze([
  'battle_rooms',
  'battles',
  'matchmaking_queue',
  'rematch_requests',
  'notifications',
]);

/** Lock one room by id. Returns the row, or null if it does not exist. */
async function lockRoomById(client, roomId, cols = '*') {
  const { rows } = await client.query(
    `SELECT ${cols} FROM battle_rooms WHERE id = $1 FOR UPDATE`, [roomId]);
  return rows[0] || null;
}

/** Lock one room by code. Returns the row, or null if it does not exist. */
async function lockRoomByCode(client, code, cols = '*') {
  const { rows } = await client.query(
    `SELECT ${cols} FROM battle_rooms WHERE code = $1 FOR UPDATE`, [code]);
  return rows[0] || null;
}

/**
 * Lock a battle's room FIRST, then the battle itself, then revalidate.
 *
 * @returns {{ room: object|null, battle: object|null, ok: boolean, reason?: string }}
 *   `ok` is true only when both rows exist, are locked by this transaction and
 *   the battle still belongs to the room that was locked. Callers must treat
 *   `ok === false` as "nothing to do" (committing an empty transaction), never
 *   as an error — it means the row changed shape while we waited.
 */
async function lockRoomThenBattle(client, battleId, opts = {}) {
  const battleCols = opts.battleCols || '*';
  const roomCols = opts.roomCols || '*';

  // 1. probe (NO lock) — which room should we lock first?
  const probe = await client.query('SELECT room_id FROM battles WHERE id = $1', [battleId]);
  if (!probe.rows[0]) return { room: null, battle: null, ok: false, reason: 'battle not found' };
  const probedRoomId = probe.rows[0].room_id;

  // 2. room first — the canonical order
  const room = await lockRoomById(client, probedRoomId, roomCols);

  // 3. then the battle
  const { rows: brRows } = await client.query(
    `SELECT ${battleCols} FROM battles WHERE id = $1 FOR UPDATE`, [battleId]);
  const battle = brRows[0] || null;

  // 4. revalidate under BOTH locks before the caller decides anything
  if (!battle) return { room, battle: null, ok: false, reason: 'battle disappeared while locking' };
  if (!room) return { room: null, battle, ok: false, reason: 'room disappeared while locking' };
  if (String(battle.room_id) !== String(room.id))
    return { room, battle, ok: false, reason: 'battle no longer belongs to the locked room' };

  return { room, battle, ok: true };
}

module.exports = { CANONICAL_ORDER, lockRoomById, lockRoomByCode, lockRoomThenBattle };
