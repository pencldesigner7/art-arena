'use strict';
/**
 * ============================================================================
 *  ART ARENA™ — v52 · THE ONE NOTIFIER
 * ============================================================================
 *  Inserts a PERSISTENT notification (24 h TTL, swept server-side) and pushes
 *  it over WebSocket to every open socket of that user. Shared by the friends
 *  backend (server.js) and the room/rematch backend (rooms.js) — there is
 *  exactly one notification architecture, never a parallel one.
 *
 *  ---------------------------------------------------------------------------
 *  v84 CORRECTION — TRANSACTION AWARENESS + CANCELLATION COORDINATION
 *  ---------------------------------------------------------------------------
 *  This is the ONLY place in the codebase that inserts into `notifications`
 *  (verified: `grep -rn "INSERT INTO notifications"` finds this file and
 *  nothing else), which makes it the single choke point where notification
 *  creation can be made to coordinate with match cancellation.
 *
 *  Two things were wrong for the four room/battle types:
 *
 *    1. It always used the pool, never the caller's client — so a caller that
 *       had opened a transaction (`rooms.js` request-join) was not actually
 *       inserting its notification inside that transaction.
 *    2. Nothing coordinated with `cancel-matches.js`, which targets these rows
 *       by payload and could miss one committed just after its scan.
 *
 *  Now: for the four targeted types (see notification-locks.js) the insert is
 *  transactional and takes the shared advisory key. Callers that already hold
 *  a transaction may pass it (`{ client }`) to make the insert atomic with
 *  their own work; callers that don't are unchanged in signature and get a
 *  short internal transaction. Every other notification type keeps the exact
 *  previous single-statement behaviour.
 * ============================================================================
 */
const { pool } = require('./lib');
const rt = require('./realtime');
const {
  isTargeted, acquireNotificationInsertLock,
} = require('./notification-locks');

async function mutedOrBlocked(client, userId, from) {
  // v73 phase 7: mutes and blocks are server-enforced on the notification
  // path too — a muted or blocked actor never reaches your bell.
  if (!from || from === userId) return false;
  const { rows } = await client.query(
    `SELECT 1 FROM mutes WHERE muter_id = $1 AND muted_id = $2
     UNION ALL
     SELECT 1 FROM blocks WHERE (blocker_id = $1 AND blocked_id = $2) OR (blocker_id = $2 AND blocked_id = $1)`,
    [userId, from]);
  return !!rows[0];
}

async function insertNotification(client, userId, type, payload) {
  const { rows } = await client.query(
    `INSERT INTO notifications (user_id, type, payload) VALUES ($1, $2, $3) RETURNING id, created_at`,
    [userId, type, JSON.stringify(payload || {})]
  );
  return rows[0];
}

function push(userId, type, payload, row) {
  rt.sendToUser(userId, {
    type: 'notification',
    notification: { id: row.id, type, payload: payload || {}, created_at: row.created_at },
  });
  return row;
}

/**
 * Create a notification.
 *
 * @param {string} userId  recipient
 * @param {string} type    notification_type
 * @param {object} payload body (also carries room_code / battle_id for the
 *                         room+battle types)
 * @param {object} [opts]
 * @param {boolean} [opts.deferPush]  with `client`: do NOT announce over
 *                         WebSocket now; the caller announces after its COMMIT
 *                         with pushNotification(...). Used so a rolled-back
 *                         transaction never announces a notification that was
 *                         never persisted.
 * @param {object} [opts.client]  an open, IN-TRANSACTION client owned by the
 *                         caller. When given, the insert (and the shared
 *                         advisory key, for targeted types) joins that
 *                         transaction and the caller decides COMMIT/ROLLBACK.
 *                         The realtime push is sent immediately in this mode,
 *                         exactly as before.
 */
async function notifyUser(userId, type, payload, opts = {}) {
  const from = payload && payload.actor;
  const callerClient = opts && opts.client ? opts.client : null;
  const targeted = isTargeted(type);

  // ---- caller owns the transaction ---------------------------------------
  if (callerClient) {
    if (await mutedOrBlocked(callerClient, userId, from)) return null;
    // Targeted types: serialise against match cancellation before inserting.
    if (targeted) await acquireNotificationInsertLock(callerClient);
    const row = await insertNotification(callerClient, userId, type, payload);
    // The row is only durable when the CALLER commits. Announce now (previous
    // behaviour) unless the caller asked to announce after its COMMIT.
    if (opts && opts.deferPush) return row;
    return push(userId, type, payload, row);
  }

  // ---- no caller transaction --------------------------------------------
  // Untargeted types keep the previous single-statement, autocommit path.
  if (!targeted) {
    if (await mutedOrBlocked(pool, userId, from)) return null;
    const row = await insertNotification(pool, userId, type, payload);
    return push(userId, type, payload, row);
  }

  // Targeted types: one short transaction so the shared advisory key and the
  // INSERT become visible to a cancellation sweep as a single unit. The
  // realtime push happens only after COMMIT, so a rolled-back notification is
  // never announced.
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (await mutedOrBlocked(client, userId, from)) {
      await client.query('COMMIT');
      return null;
    }
    await acquireNotificationInsertLock(client);
    const row = await insertNotification(client, userId, type, payload);
    await client.query('COMMIT');
    return push(userId, type, payload, row);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// v73 COMMUNITY phase 5: a stream that GENUINELY flipped to live notifies the
// artist's Community followers — real states only, never scheduled/hyped.
async function notifyLiveStart(userId, platform, title) {
  const { rows: [u] } = await pool.query(`SELECT username, display_name FROM users WHERE id = $1`, [userId]);
  if (!u) return;
  const { rows: f } = await pool.query(`SELECT follower_id FROM follows WHERE following_id = $1`, [userId]);
  for (const r of f)
    await notifyUser(r.follower_id, 'livestream_start', {
      username: u.username, display_name: u.display_name, platform, title: title || null, actor: userId,
    });
}

module.exports = { notifyUser, notifyLiveStart, pushNotification };

/** Announce an already-inserted notification over WebSocket (post-COMMIT). */
function pushNotification(userId, type, payload, row) {
  return push(userId, type, payload, row);
}
