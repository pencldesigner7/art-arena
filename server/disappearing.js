'use strict';
/**
 * ============================================================================
 *  ART ARENA™ — v84 · DISAPPEARING MESSAGES
 * ============================================================================
 *  Three modes, stored per user (Community settings → Disappearing messages):
 *
 *    'never'  messages stay until someone uses the normal Delete action
 *    '24h'    the message is purged 24 hours after it was SENT (server clock).
 *             Viewing never extends it, so a message can never outlive 24h —
 *             which is also what makes expiry correct across restarts and for
 *             recipients who never open the conversation.
 *    'view'   the message is purged once it has actually been VIEWED by every
 *             intended recipient. "Viewed" means a persisted read receipt on
 *             that message (message_receipts.read_at) for each recipient who
 *             is still a member. A notification, a list preview, or opening
 *             the thread is NOT a view — only the read ack the client sends
 *             after a bubble is displayed is.
 *
 *  SCOPE RULE (deliberate, and stated in the UI):
 *    The preference belongs to the SENDER and is snapshotted onto each message
 *    at send time. One participant's choice can therefore never delete another
 *    participant's message, and changing the setting only affects messages
 *    sent afterwards — nothing already in a conversation is rewritten.
 *
 *  GROUP RULE: in a 'view' group message the content disappears only after
 *    every current member other than the sender has a read receipt, so one
 *    member opening the chat early cannot delete a message the others have not
 *    seen yet.
 *
 *  Enforcement is server-side: expired rows are purged (body + payload NULLed,
 *  purged_at stamped) by a sweeper, and every read path filters on
 *  (purged_at IS NULL AND (expires_at IS NULL OR expires_at > now())) so an old
 *  cached payload or a stale client can never read expired content back.
 * ============================================================================
 */

const MODES = Object.freeze(['never', 'view', '24h']);
const DEFAULT_MODE = 'never';
const SWEEP_INTERVAL_MS = 30 * 1000;

/** Normalise an untrusted mode value. Anything unknown is 'never' (safe). */
function normaliseMode(value) {
  const v = String(value == null ? '' : value).trim().toLowerCase();
  return MODES.includes(v) ? v : DEFAULT_MODE;
}

function isValidMode(value) {
  return MODES.includes(String(value == null ? '' : value).trim().toLowerCase());
}

/**
 * The expires_at to store for a message sent now under `mode`.
 * '24h'  → sent_at + 24h (never extended by viewing).
 * others → null (no server expiry).
 */
function expiryFor(mode, sentAt = new Date()) {
  const m = normaliseMode(mode);
  if (m !== '24h') return null;
  return new Date(new Date(sentAt).getTime() + 24 * 60 * 60 * 1000);
}

/**
 * For a 'view' message: has every intended recipient now viewed it?
 * `receipts` are the message_receipts rows for one message; `memberIds` is the
 * set of users who are still members of the conversation. Recipients who left
 * are ignored so a departed member can never keep a message alive forever, and
 * the sender is never counted.
 */
function allRecipientsViewed(receipts, memberIds, senderId) {
  const members = new Set((memberIds || []).map(String));
  const relevant = (receipts || []).filter(
    (r) => String(r.recipient_id) !== String(senderId) && members.has(String(r.recipient_id)),
  );
  if (!relevant.length) return false; // no remaining recipient → nothing to prove
  return relevant.every((r) => r.read_at != null);
}

/**
 * Should this message be purged right now?
 * Used by the sweeper (and by unit tests) so one rule drives both paths.
 */
function isExpired(message, now = new Date()) {
  if (!message || message.purged_at != null) return false;
  if (message.expires_at == null) return false;
  return new Date(message.expires_at).getTime() <= new Date(now).getTime();
}

/** SQL fragment every read path uses so expired content is never returned. */
const VISIBLE_SQL = (alias = 'm') =>
  `${alias}.purged_at IS NULL AND (${alias}.expires_at IS NULL OR ${alias}.expires_at > now())`;

/**
 * Purge everything whose expiry has passed. Content is removed (body and
 * payload NULLed) and purged_at stamped; the row itself stays so replies,
 * receipts and ordering remain coherent. Returns the purged message ids grouped
 * by conversation so the caller can push realtime removals.
 */
async function purgeExpired(db, { limit = 500 } = {}) {
  // `due` captures the body prefix BEFORE it is cleared — that string is what a
  // message notification stored as its preview, and it must not outlive the
  // message (see scrubNotificationPreviews below).
  const { rows } = await db.query(
    `WITH due AS (
        SELECT id, conversation_id, left(body, 80) AS preview
          FROM messages
         WHERE purged_at IS NULL AND expires_at IS NOT NULL AND expires_at <= now()
         ORDER BY expires_at
         LIMIT $1
         FOR UPDATE SKIP LOCKED
     ), upd AS (
        UPDATE messages m
           SET body = '', payload = NULL, payload_type = NULL, purged_at = now()
          FROM due
         WHERE m.id = due.id
         RETURNING m.id, m.conversation_id, m.sender_id
     )
     SELECT upd.id, upd.conversation_id, upd.sender_id, due.preview
       FROM upd JOIN due ON due.id = upd.id`,
    [limit],
  );
  if (rows.length) {
    try { await scrubNotificationPreviews(db, rows); }
    catch (err) { console.error('[disappear] notification scrub failed:', err.message); }
  }
  return rows;
}

/**
 * A message notification stores a short preview of the message body. Once the
 * message is purged that text must not survive anywhere — including the bell
 * and any cached notification list. New notifications carry `message_id`;
 * older ones (sent before that field existed) are matched on the same thread
 * plus the identical preview text, so only the affected rows lose the text.
 * Rows are updated, never deleted, and nothing else in the payload changes.
 */
async function scrubNotificationPreviews(db, purged) {
  const byConversation = new Map();
  for (const row of purged) {
    const key = String(row.conversation_id);
    if (!byConversation.has(key)) byConversation.set(key, { ids: [], previews: [] });
    const bucket = byConversation.get(key);
    bucket.ids.push(String(row.id));
    if (row.preview) bucket.previews.push(String(row.preview));
  }
  let touched = 0;
  for (const [conversationId, { ids, previews }] of byConversation) {
    const { rowCount } = await db.query(
      `UPDATE notifications
          SET payload = payload - 'preview'
        WHERE type = 'message'
          AND (payload->>'message_id' = ANY($2::text[])
            OR (payload->>'message_id' IS NULL
                AND payload->>'thread_id' = $1
                AND payload->>'preview' = ANY($3::text[])))`,
      [conversationId, ids, previews],
    );
    touched += rowCount || 0;
  }
  return touched;
}

/**
 * Stamp expires_at on 'view' messages whose recipients have all now read them.
 * Called after a read acknowledgement (single message or batch).
 */
async function expireFullyViewed(db, conversationId, messageIds) {
  if (!messageIds || !messageIds.length) return [];
  const { rows } = await db.query(
    `WITH target AS (
        SELECT m.id, m.sender_id
          FROM messages m
         WHERE m.conversation_id = $1
           AND m.id = ANY($2::uuid[])
           AND m.disappear_mode = 'view'
           AND m.purged_at IS NULL
           AND m.expires_at IS NULL
     ), members AS (
        SELECT cm.user_id FROM conversation_members cm WHERE cm.conversation_id = $1
     ), pending AS (
        SELECT t.id
          FROM target t
         WHERE EXISTS (
                 SELECT 1 FROM message_receipts mr
                  JOIN members mb ON mb.user_id = mr.recipient_id
                 WHERE mr.message_id = t.id
                   AND mr.recipient_id <> t.sender_id
                   AND mr.read_at IS NULL)
     )
     UPDATE messages m
        SET expires_at = now()
       FROM target t
      WHERE m.id = t.id
        AND NOT EXISTS (SELECT 1 FROM pending p WHERE p.id = t.id)
        AND EXISTS (SELECT 1 FROM message_receipts mr
                      JOIN members mb2 ON mb2.user_id = mr.recipient_id
                     WHERE mr.message_id = t.id AND mr.recipient_id <> t.sender_id)
      RETURNING m.id, m.conversation_id`,
    [conversationId, messageIds],
  );
  return rows;
}

/**
 * Start the server-side sweeper. Runs on an interval AND once at boot, so a
 * restart immediately settles anything that expired while the process was down.
 */
function startSweeper({ pool, onPurged, intervalMs = SWEEP_INTERVAL_MS, logger = console }) {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const rows = await purgeExpired(pool);
      if (rows.length) {
        logger.log(`[disappear] purged ${rows.length} expired message(s)`);
        if (typeof onPurged === 'function') await onPurged(rows);
      }
    } catch (err) {
      logger.error('[disappear] sweep failed:', err.message);
    } finally {
      running = false;
    }
  };
  tick();
  const timer = setInterval(tick, intervalMs);
  if (timer.unref) timer.unref();
  return { stop: () => clearInterval(timer), tick };
}

module.exports = {
  MODES, DEFAULT_MODE, VISIBLE_SQL,
  normaliseMode, isValidMode, expiryFor, allRecipientsViewed, isExpired,
  purgeExpired, expireFullyViewed, scrubNotificationPreviews, startSweeper,
};
