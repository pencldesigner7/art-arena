'use strict';
/**
 * ============================================================================
 *  ART ARENA™ — v73 COMMUNITY phase 6 · MESSAGES (DMs + groups)
 * ============================================================================
 *  Built ON the dormant shipped tables (conversations/messages/mutes),
 *  extended with groups + membership + persistent per-message receipts. One
 *  message store, one realtime channel, no polling. Safety is server-enforced:
 *  threads start between friends only, blocks kill sending everywhere,
 *  bodies capped at the DB check (4000), per-user rate limit.
 */
const express = require('express');
const { pool, HttpError, ah, requireAuth, avatarUrlOf, premiumOf, themeCatalog } = require('./lib');
const multer = require('multer');
const rt = require('./realtime');
const { aggregateReceiptStatus, advanceReceipt } = require('./message-receipts');
const { notifyUser } = require('./notify');
const { areFriends, aliasesFor } = require('./friends');
const disappear = require('./disappearing');

const router = express.Router();
router.use(requireAuth);

const av = (r) => avatarUrlOf(r.avatar_storage_key, r.updated_at);
const UUID = /^[0-9a-f-]{36}$/i;
const RECEIPT_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// anti-spam (§51): 120 messages/hour per sender
const buckets = new Map();
function rate(userId) {
  const now = Date.now();
  let b = buckets.get(userId);
  if (!b || now - b.t > 3600e3) { b = { t: now, n: 0 }; buckets.set(userId, b); }
  if (++b.n > 120) throw new HttpError(429, 'Too many messages — slow down a little.');
}

async function blockedPair(a, b) {
  const { rows } = await pool.query(
    `SELECT 1 FROM blocks WHERE (blocker_id=$1 AND blocked_id=$2) OR (blocker_id=$2 AND blocked_id=$1)`, [a, b]);
  return !!rows[0];
}

async function memberRows(threadId) {
  const { rows } = await pool.query(
    `SELECT cm.user_id, cm.last_read_at, u.username, u.display_name, up.avatar_storage_key, up.updated_at
       FROM conversation_members cm JOIN users u ON u.id = cm.user_id
       LEFT JOIN user_profiles up ON up.user_id = u.id
      WHERE cm.conversation_id = $1`, [threadId]);
  return rows;
}

async function assertMember(me, threadId) {
  const { rows } = await pool.query(
    `SELECT 1 FROM conversation_members WHERE conversation_id=$1 AND user_id=$2`, [threadId, me]);
  if (!rows[0]) throw new HttpError(404, 'Thread not found.');
}

function groupReceiptRows(rows) {
  const grouped = new Map();
  for (const row of rows || []) {
    const id = String(row.message_id);
    if (!grouped.has(id)) grouped.set(id, []);
    grouped.get(id).push(row);
  }
  return grouped;
}

async function receiptRowsForMessages(db, messageIds, lock = false) {
  if (!messageIds || !messageIds.length) return [];
  const { rows } = await db.query(
    `SELECT message_id, recipient_id, delivered_at, read_at
       FROM message_receipts
      WHERE message_id = ANY($1::uuid[])
      ORDER BY message_id, recipient_id${lock ? ' FOR UPDATE' : ''}`,
    [messageIds]);
  return rows;
}

async function receiptStatusMap(db, messageIds) {
  const rows = await receiptRowsForMessages(db, messageIds);
  const grouped = groupReceiptRows(rows);
  return new Map((messageIds || []).map((id) => {
    const key = String(id);
    return [key, aggregateReceiptStatus(grouped.get(key) || [])];
  }));
}

/** Persist a recipient acknowledgement, monotonically and once per message. */
async function acknowledgeReceipts(me, threadId, rawIds, event) {
  if (!Array.isArray(rawIds)) throw new HttpError(400, 'message_ids must be an array.');
  if (rawIds.length > 100) throw new HttpError(400, 'A receipt batch may contain at most 100 messages.');
  const ids = [...new Set(rawIds.map((id) => String(id)))];
  if (ids.some((id) => !RECEIPT_UUID.test(id))) throw new HttpError(400, 'Invalid message id.');
  await assertMember(me, threadId);
  if (!ids.length) return { updated: 0, statuses: [] };

  const db = await pool.connect();
  let result = { updated: 0, statuses: [] };
  try {
    await db.query('BEGIN');
    // Lock only messages in this thread that were sent by somebody else.
    // This prevents cross-thread, self, and forged receipt acknowledgements.
    const { rows: messages } = await db.query(
      `SELECT id, sender_id FROM messages
        WHERE conversation_id=$1 AND id=ANY($2::uuid[]) AND sender_id<>$3
        ORDER BY id FOR UPDATE`, [threadId, ids, me]);
    const validIds = messages.map((m) => String(m.id));
    if (!validIds.length) {
      await db.query('COMMIT');
      return result;
    }

    // Lazily snapshot recipients for a verified LEGACY message — one that has
    // no receipt rows at all (sent before the receipt system existed). The old
    // cursor is stored only in legacy_read, never as a receipt timestamp.
    //
    // v84 correction: the snapshot is skipped for any message that already has
    // receipts. Without this, a member added to a group later would acquire a
    // receipt row the first time anybody acknowledged an older message, and a
    // 'view'-mode message could then be held open (or its meaning changed) by
    // somebody it was never sent to. Intended recipients are the ones captured
    // at send time, and they stay the only ones that matter.
    await db.query(
      `INSERT INTO message_receipts (message_id, recipient_id, legacy_read)
       SELECT m.id, cm.user_id, COALESCE(m.created_at <= cm.last_read_at, false)
         FROM messages m JOIN conversation_members cm ON cm.conversation_id=m.conversation_id
        WHERE m.conversation_id=$1 AND m.id=ANY($2::uuid[]) AND cm.user_id<>m.sender_id
          AND NOT EXISTS (SELECT 1 FROM message_receipts x WHERE x.message_id = m.id)
       ON CONFLICT (message_id, recipient_id) DO NOTHING`, [threadId, validIds]);

    const beforeRows = await receiptRowsForMessages(db, validIds, true);
    const beforeGroups = groupReceiptRows(beforeRows);
    const beforeStatus = new Map(messages.map((m) => {
      const id = String(m.id);
      return [id, aggregateReceiptStatus(beforeGroups.get(id) || [])];
    }));
    const { rows: clock } = await db.query('SELECT now() AS receipt_at');
    const receiptAt = clock[0].receipt_at;
    const updates = [];
    for (const row of beforeRows) {
      if (String(row.recipient_id) !== String(me)) continue;
      const next = advanceReceipt(row, event, receiptAt);
      if (next.changed) updates.push({ message_id: String(row.message_id), ...next });
    }

    if (updates.length) {
      await db.query(
        `UPDATE message_receipts AS mr
            SET delivered_at=u.delivered_at, read_at=u.read_at
           FROM unnest($1::uuid[], $2::timestamptz[], $3::timestamptz[])
                AS u(message_id, delivered_at, read_at)
          WHERE mr.message_id=u.message_id AND mr.recipient_id=$4`,
        [updates.map((x) => x.message_id), updates.map((x) => x.delivered_at),
          updates.map((x) => x.read_at), me]);
    }

    const afterRows = await receiptRowsForMessages(db, validIds);
    const afterGroups = groupReceiptRows(afterRows);
    const senderById = new Map(messages.map((m) => [String(m.id), String(m.sender_id)]));
    const statuses = [];
    for (const id of validIds) {
      const status = aggregateReceiptStatus(afterGroups.get(id) || []);
      if (status !== beforeStatus.get(id)) statuses.push({ message_id: id, sender_id: senderById.get(id), status });
    }
    await db.query('COMMIT');
    result = { updated: updates.length, statuses };
  } catch (err) {
    try { await db.query('ROLLBACK'); } catch (_) {}
    throw err;
  } finally {
    db.release();
  }
  return result;
}

// ---- v81 phase 8: message notification + sound preferences ----------------
// One row per user; absence of a row means the defaults (both ON). The two
// toggles are independent columns — neither implies the other.
async function messagePrefs(userId) {
  const { rows } = await pool.query(
    `SELECT msg_notifications, msg_sound, msg_disappear FROM user_message_prefs WHERE user_id = $1`, [userId]);
  return rows[0]
    ? { notifications: !!rows[0].msg_notifications, sound: !!rows[0].msg_sound,
        disappear: disappear.normaliseMode(rows[0].msg_disappear) }
    : { notifications: true, sound: true, disappear: disappear.DEFAULT_MODE };
}
router.get('/prefs', ah(async (req, res) => {
  res.json(await messagePrefs(req.user.id));
}));
router.put('/prefs', ah(async (req, res) => {
  const b = req.body || {};
  const cur = await messagePrefs(req.user.id);
  // v84 disappearing messages: an explicit, validated mode. Changing it only
  // affects messages sent afterwards — nothing existing is rewritten or
  // deleted (the mode is snapshotted per message at send time).
  if (b.disappear !== undefined && !disappear.isValidMode(b.disappear))
    throw new HttpError(400, 'Unknown disappearing-messages option.');
  const next = {
    notifications: b.notifications === undefined ? cur.notifications : !!b.notifications,
    sound: b.sound === undefined ? cur.sound : !!b.sound,
    disappear: b.disappear === undefined ? cur.disappear : disappear.normaliseMode(b.disappear),
  };
  await pool.query(
    `INSERT INTO user_message_prefs (user_id, msg_notifications, msg_sound, msg_disappear, updated_at)
     VALUES ($1, $2, $3, $4, now())
     ON CONFLICT (user_id) DO UPDATE SET msg_notifications = EXCLUDED.msg_notifications,
        msg_sound = EXCLUDED.msg_sound, msg_disappear = EXCLUDED.msg_disappear, updated_at = now()`,
    [req.user.id, next.notifications, next.sound, next.disappear]);
  res.json(next);
}));

function threadShape(c, members, me, last, unread, aliases) {
  const others = members.filter((m) => m.user_id !== me);
  const nameOf = (m) => (aliases && aliases.get(String(m.user_id))) || m.display_name || m.username;
  return {
    id: c.id, is_group: c.is_group, name: c.is_group ? c.name : null,
    // DM titles use MY private alias for that friend when I have set one.
    title: c.is_group ? c.name : (others[0] ? nameOf(others[0]) : '…'),
    // `members` keeps the real account names (use these for matching/actions);
    // `alias` is my private label and `shown_name` is what I should render.
    members: members.map((m) => ({ id: m.user_id, username: m.username, display_name: m.display_name,
      alias: (aliases && aliases.get(String(m.user_id))) || null,
      shown_name: nameOf(m), avatar_url: av(m) })),
    // A disappearing message that has been purged leaves a neutral placeholder
    // in the preview instead of its content.
    last: last ? { id: last.id, body: last.body, sender_id: last.sender_id, created_at: last.created_at,
      purged: !!last.purged_at, disappear_mode: last.disappear_mode || null } : null,
    unread, updated_at: c.updated_at,
  };
}

// ---- list my threads (newest first; unread from persisted per-message receipts) ----
router.get('/threads', ah(async (req, res) => {
  const me = req.user.id;
  const { rows: convs } = await pool.query(
    `SELECT c.* FROM conversations c JOIN conversation_members cm ON cm.conversation_id = c.id
      WHERE cm.user_id = $1 ORDER BY c.updated_at DESC LIMIT 50`, [me]);
  const out = [];
  for (const c of convs) {
    const members = await memberRows(c.id);
    const { rows: [un] } = await pool.query(
      `SELECT count(*)::int n
         FROM messages m
         JOIN conversation_members cm ON cm.conversation_id=m.conversation_id AND cm.user_id=$2
         LEFT JOIN message_receipts mr ON mr.message_id=m.id AND mr.recipient_id=$2
        WHERE m.conversation_id=$1 AND m.sender_id<>$2
          AND m.purged_at IS NULL
          AND (m.expires_at IS NULL OR m.expires_at > now())
          AND ((mr.message_id IS NULL AND (cm.last_read_at IS NULL OR m.created_at>cm.last_read_at))
            OR (mr.message_id IS NOT NULL AND mr.read_at IS NULL AND mr.legacy_read=false))`,
      [c.id, me]);
    const { rows: [last] } = await pool.query(
      `SELECT id, body, sender_id, created_at, purged_at, disappear_mode, expires_at
         FROM messages WHERE conversation_id=$1 ORDER BY created_at DESC LIMIT 1`, [c.id]);
    // A purged OR already-expired message never supplies a preview: the sweeper
    // may be up to one interval behind, and the text must not be readable
    // through the conversation list in the meantime.
    if (last && (last.purged_at || (last.expires_at && new Date(last.expires_at) <= new Date()))) {
      last.body = '';
      if (last.expires_at && !last.purged_at) last.purged_at = last.expires_at;
    }
    out.push(threadShape(c, members, me, last, un.n,
      await aliasesFor(me, members.map((m) => m.user_id))));
  }
  res.json({ threads: out });
}));

// ---- open a DM (friends only; one thread per pair — unique index) --------
router.post('/threads', ah(async (req, res) => {
  const me = req.user.id;
  const other = String((req.body || {}).user_id || '');
  if (!UUID.test(other)) throw new HttpError(400, 'Invalid user id.');
  if (other === me) throw new HttpError(400, 'Choose someone else.');
  if (!(await areFriends(me, other))) throw new HttpError(403, 'Messages start between friends.');
  if (await blockedPair(me, other)) throw new HttpError(403, 'Messaging is unavailable between you two.');
  let { rows: [c] } = await pool.query(
    `SELECT id FROM conversations
      WHERE NOT is_group AND LEAST(participant_a,participant_b)=LEAST($1::uuid,$2::uuid) AND GREATEST(participant_a,participant_b)=GREATEST($1::uuid,$2::uuid)`,
    [me, other]);
  if (!c) {
    c = (await pool.query(
      `INSERT INTO conversations (participant_a, participant_b, is_group) VALUES ($1,$2,false) RETURNING id`,
      [me, other])).rows[0];
    await pool.query(
      `INSERT INTO conversation_members (conversation_id,user_id) VALUES ($1,$2),($1,$3) ON CONFLICT DO NOTHING`,
      [c.id, me, other]);
  }
  res.status(201).json({ id: c.id });
}));

// ---- create a group (creator + up to 7 friends; blocks respected) --------
// v84: creation is now idempotent and atomic.
//  * The client sends one `client_id` per compose session; a double-click or a
//    retried request returns the ORIGINAL group instead of a twin.
//  * Conversation + all membership rows are written in ONE transaction, so a
//    group can never exist with a partial member list.
//  * As a second safety net, an identical (same name, same member set) group
//    created by the same user in the last minute is returned instead of
//    duplicated.
router.post('/threads/group', ah(async (req, res) => {
  const me = req.user.id;
  const name = String((req.body || {}).name || '').trim().slice(0, 60);
  const clientId = String((req.body || {}).client_id || '').slice(0, 80) || null;
  const ids = [...new Set(((req.body || {}).member_ids || []).map(String))]
    .filter((x) => UUID.test(x) && x !== me).slice(0, 7);
  if (!name) throw new HttpError(400, 'Give the group a name.');
  if (ids.length < 1) throw new HttpError(400, 'Add at least one more member.');
  for (const id of ids) {
    if (!(await areFriends(me, id))) throw new HttpError(403, 'Group members must be your friends.');
    if (await blockedPair(me, id)) throw new HttpError(403, 'Messaging is unavailable between you two.');
  }
  const existed = async (id) =>
    (await pool.query(`SELECT id, name FROM conversations WHERE id=$1 AND is_group`, [id])).rows[0];

  if (clientId) {
    const { rows } = await pool.query(
      `SELECT id, name FROM conversations WHERE created_by=$1 AND client_id=$2 AND is_group`, [me, clientId]);
    if (rows[0]) return res.status(200).json({ id: rows[0].id, deduped: true });
  }
  const { rows: twin } = await pool.query(
    `SELECT c.id, c.name FROM conversations c
      WHERE c.is_group AND c.created_by = $1 AND c.name = $2
        AND c.created_at > now() - interval '60 seconds'
        AND (SELECT array_agg(cm.user_id ORDER BY cm.user_id) FROM conversation_members cm
              WHERE cm.conversation_id = c.id)
            = (SELECT array_agg(x ORDER BY x) FROM unnest($3::uuid[] || ARRAY[$1]::uuid[]) AS x)
      ORDER BY c.created_at DESC LIMIT 1`, [me, name, ids]);
  if (twin[0]) return res.status(200).json({ id: twin[0].id, deduped: true });

  const db = await pool.connect();
  let created;
  try {
    await db.query('BEGIN');
    const ins = await db.query(
      `INSERT INTO conversations (is_group, name, created_by, client_id) VALUES (true,$1,$2,$3)
       ON CONFLICT (created_by, client_id) WHERE is_group AND client_id IS NOT NULL DO NOTHING
       RETURNING id`, [name, me, clientId]);
    if (!ins.rows[0]) {
      // Lost a race with an identical in-flight create — reuse the winner.
      await db.query('ROLLBACK');
      const { rows } = await pool.query(
        `SELECT id FROM conversations WHERE created_by=$1 AND client_id=$2 AND is_group`, [me, clientId]);
      if (rows[0]) return res.status(200).json({ id: rows[0].id, deduped: true });
      throw new HttpError(409, 'Could not create the group — please try again.');
    }
    created = ins.rows[0];
    // One statement, ON CONFLICT: the creator can never be added twice and a
    // duplicate member id can never create a duplicate membership row.
    await db.query(
      `INSERT INTO conversation_members (conversation_id, user_id)
       SELECT $1, x FROM unnest($2::uuid[] || $3::uuid[]) AS x
       ON CONFLICT (conversation_id, user_id) DO NOTHING`, [created.id, [me], ids]);
    await db.query('COMMIT');
  } catch (err) {
    try { await db.query('ROLLBACK'); } catch (_) {}
    throw err;
  } finally { db.release(); }
  const fresh = await existed(created.id);
  res.status(201).json({ id: created.id, name: fresh ? fresh.name : name });
}));

// ---- v84: add participants to a group I belong to ------------------------
// Server-enforced: group only, members only, friends of the ADDER only, blocks
// honoured, ≤ 8 members total, ON CONFLICT so a repeat never duplicates a
// membership or re-notifies an existing member. New members get receipts only
// for messages sent after they join (their message_receipts rows start at the
// next send), so they are never asked to read history they cannot see.
router.post('/threads/:id/members', ah(async (req, res) => {
  const me = req.user.id, id = req.params.id;
  await assertMember(me, id);
  const { rows: [conv] } = await pool.query(`SELECT id, is_group, name FROM conversations WHERE id=$1`, [id]);
  if (!conv) throw new HttpError(404, 'Thread not found.');
  if (!conv.is_group) throw new HttpError(400, 'Only group chats take new members.');
  const ids = [...new Set(((req.body || {}).member_ids || []).map(String))]
    .filter((x) => UUID.test(x) && x !== me);
  if (!ids.length) throw new HttpError(400, 'Choose at least one friend to add.');
  const current = await memberRows(id);
  const have = new Set(current.map((m) => String(m.user_id)));
  const fresh = ids.filter((x) => !have.has(x));
  if (!fresh.length) throw new HttpError(409, 'Those friends are already in this group.');
  if (current.length + fresh.length > 8)
    throw new HttpError(409, `Groups hold up to 8 people (${current.length} already in).`);
  for (const fid of fresh) {
    if (!(await areFriends(me, fid))) throw new HttpError(403, 'You can only add your own friends.');
    if (await blockedPair(me, fid)) throw new HttpError(403, 'Messaging is unavailable between you two.');
  }
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query(
      `INSERT INTO conversation_members (conversation_id, user_id)
       SELECT $1, x FROM unnest($2::uuid[]) AS x
       ON CONFLICT (conversation_id, user_id) DO NOTHING`, [id, fresh]);
    await db.query(`UPDATE conversations SET updated_at=now() WHERE id=$1`, [id]);
    await db.query('COMMIT');
  } catch (err) {
    try { await db.query('ROLLBACK'); } catch (_) {}
    throw err;
  } finally { db.release(); }
  const after = await memberRows(id);
  const meRow = after.find((m) => m.user_id === me) || {};
  for (const m of after) {
    if (String(m.user_id) === String(me)) continue;
    rt.sendToUser(m.user_id, { type: 'chat.members', thread_id: id, conversation_id: id,
      name: conv.name, members: after.map((x) => ({ id: x.user_id, username: x.username, display_name: x.display_name })) });
  }
  for (const fid of fresh)
    notifyUser(fid, 'message', { thread_id: id, from_username: meRow.username,
      preview: `${meRow.display_name || meRow.username || 'Someone'} added you to ${conv.name}`, actor: me });
  res.json({ ok: true, added: fresh.length,
    members: after.map((m) => ({ id: m.user_id, username: m.username, display_name: m.display_name })) });
}));

// ---- thread meta ----------------------------------------------------------
router.get('/threads/:id', ah(async (req, res) => {
  await assertMember(req.user.id, req.params.id);
  const { rows: [c] } = await pool.query(`SELECT * FROM conversations WHERE id=$1`, [req.params.id]);
  const members = await memberRows(c.id);
  res.json({ ...threadShape(c, members, req.user.id, null, 0,
      await aliasesFor(req.user.id, members.map((m) => m.user_id))),
    prefs: { disappear: (await messagePrefs(req.user.id)).disappear } });
}));

// ---- message page (cursor = created_at; fetching history is not a read ACK) ----
router.get('/threads/:id/messages', ah(async (req, res) => {
  const me = req.user.id, id = req.params.id;
  await assertMember(me, id);
  const args = [id, me];
  let where = '';
  if (req.query.before) { args.push(req.query.before); where = ` AND m.created_at < $3::timestamptz`; }
  const { rows } = await pool.query(
    `SELECT m.id, m.body, m.sender_id, m.created_at, m.edited_at, m.payload_type, m.payload, m.reply_to_id,
            m.disappear_mode, m.expires_at, m.purged_at,
            r.body AS reply_body, ru.username AS reply_username, (s.message_id IS NOT NULL) AS saved,
            u.username, u.display_name, up.avatar_storage_key, up.updated_at
       FROM messages m JOIN users u ON u.id = m.sender_id LEFT JOIN user_profiles up ON up.user_id = u.id
       LEFT JOIN messages r ON r.id = m.reply_to_id LEFT JOIN users ru ON ru.id = r.sender_id
       LEFT JOIN saved_messages s ON s.message_id = m.id AND s.user_id = $2
      WHERE m.conversation_id = $1 ${where}
        AND m.purged_at IS NULL
        AND (m.expires_at IS NULL OR m.expires_at > now())
      ORDER BY m.created_at DESC LIMIT 51`, args);
  const hasMore = rows.length > 50;
  const page = rows.slice(0, 50).reverse();
  const statuses = await receiptStatusMap(pool, page.map((m) => m.id));
  const messages = page.map((m) => ({
    ...m,
    // Receipts are private to the sender; everyone else sees no status field.
    delivery_status: String(m.sender_id) === String(me) ? (statuses.get(String(m.id)) || 'sent') : null,
    // Countdown hint only — the SERVER decides expiry; the client never runs a
    // timer that could disagree with it.
    disappear_mode: m.disappear_mode || null,
    expires_at: m.expires_at || null,
  }));
  // Merely fetching history is not a read receipt. The client separately
  // acknowledges delivery after render and read only after the bubble stays
  // visible in the open conversation.
  res.json({ messages, has_more: hasMore,
    next_before: hasMore ? page[0].created_at : null });
}));

// ---- v74: share payloads — server validates the referenced entity and
// stores an honest snapshot; the client can never inject arbitrary cards.
async function buildShare(me, threadId, share) {
  if (!share || typeof share !== 'object' || Array.isArray(share)) return null;
  const type = String(share.type || ''), ref = String(share.ref || '');
  if (type === 'sticker') {
    const st = CHAT_STICKERS.find((x) => x.key === ref);
    if (!st) throw new HttpError(400, 'Unknown sticker.');
    return { type: 'sticker_share', payload: { src: st.src, label: st.label } };
  }
  if (type === 'artwork') {
    const { rows } = await pool.query(
      `SELECT p.id, p.title, p.image_storage_key, u.username FROM community_posts p JOIN users u ON u.id=p.author_id
        WHERE p.id=$1 AND p.status='visible'`, [ref]);
    if (!rows[0]) throw new HttpError(404, 'Artwork not found or not public.');
    return { type: 'artwork_share', payload: { post_id: rows[0].id, title: rows[0].title, image_url: '/community-art/' + rows[0].image_storage_key, author_username: rows[0].username } };
  }
  if (type === 'profile') {
    const { rows } = await pool.query(
      `SELECT u.id, u.username, u.display_name, up.avatar_storage_key, up.updated_at FROM users u LEFT JOIN user_profiles up ON up.user_id=u.id WHERE u.id=$1`, [ref]);
    if (!rows[0]) throw new HttpError(404, 'Artist not found.');
    return { type: 'profile_share', payload: { user_id: rows[0].id, username: rows[0].username, display_name: rows[0].display_name, avatar_url: av(rows[0]) } };
  }
  if (type === 'battle') {
    const { rows } = await pool.query(
      `SELECT b.id, bc.summary_text FROM battles b LEFT JOIN battle_challenges bc ON bc.battle_id=b.id
        WHERE b.id=$1 AND EXISTS (SELECT 1 FROM battle_participants bp WHERE bp.battle_id=b.id AND bp.user_id=$2)`, [ref, me]);
    if (!rows[0]) throw new HttpError(404, 'Only battles you fought in can be shared.');
    return { type: 'battle_invitation', payload: { battle_id: rows[0].id, theme: rows[0].summary_text } };
  }
  if (type === 'room') {
    const { rows } = await pool.query(`SELECT id, code, name, battle_mode, status FROM battle_rooms WHERE code=$1 AND deleted_at IS NULL`, [ref]);
    if (!rows[0]) throw new HttpError(404, 'Room not found.');
    return { type: 'room_share', payload: { code: rows[0].code, name: rows[0].name, battle_mode: rows[0].battle_mode, status: rows[0].status } };
  }
  if (type === 'stream') {
    const { rows } = await pool.query(`SELECT id, provider, status FROM streams WHERE id=$1`, [ref]);
    if (!rows[0]) throw new HttpError(404, 'Stream not found.');
    return { type: 'stream_share', payload: { stream_id: rows[0].id, provider: rows[0].provider, status: rows[0].status } };
  }
  if (type === 'image' || type === 'audio') {
    const kind = type === 'image' ? 'image' : 'audio';
    const { rows } = await pool.query(`SELECT id, kind FROM chat_uploads WHERE id=$1 AND user_id=$2`, [ref, me]);
    if (!rows[0] || rows[0].kind !== kind) throw new HttpError(404, 'Attachment not found.');
    await pool.query(`UPDATE chat_uploads SET conversation_id=$1 WHERE id=$2`, [threadId, ref]);
    // v81 phase 13: a voice note is an audio share the client recorded as a
    // voice note — the flag lets every client render the dedicated voice
    // component instead of a generic attachment bubble.
    return { type: kind + '_share', payload: { upload_id: ref, voice: type === 'audio' && share.voice === true } };
  }
  throw new HttpError(400, 'Unknown share type.');
}

// ---- send (server-authoritative fan-out: realtime + persistent notif) -----
router.post('/threads/:id/messages', ah(async (req, res) => {
  const me = req.user.id, id = req.params.id;
  const body = String((req.body || {}).body || '').trim();
  if (body.length < 1) throw new HttpError(400, 'Message is empty.');
  if (body.length > 4000) throw new HttpError(400, 'Message is too long (4000 max).');
  await assertMember(me, id);
  // v81 phase 11: idempotent sends. The client generates one client_id per
  // composed message and re-presents it on retry; if that send already
  // landed, we return the ORIGINAL row as the ack — no duplicate, and the
  // realtime fan-out below is not repeated.
  const clientId = String((req.body || {}).client_id || '').slice(0, 80) || null;
  if (clientId) {
    const { rows: dup } = await pool.query(
      `SELECT id, created_at, payload_type, payload, reply_to_id FROM messages
        WHERE conversation_id = $1 AND sender_id = $2 AND client_id = $3`, [id, me, clientId]);
    if (dup[0]) {
      const statuses = await receiptStatusMap(pool, [dup[0].id]);
      return res.status(200).json({ id: dup[0].id, created_at: dup[0].created_at, deduped: true,
        delivery_status: statuses.get(String(dup[0].id)) || 'sent',
        payload_type: dup[0].payload_type, payload: dup[0].payload,
        reply_to: dup[0].reply_to_id ? { id: dup[0].reply_to_id } : null });
    }
  }
  rate(me);
  const members = await memberRows(id);
  for (const m of members) {
    if (m.user_id !== me && (await blockedPair(me, m.user_id)))
      throw new HttpError(403, 'Messaging is unavailable between you two.');
  }
  const share = await buildShare(me, id, (req.body || {}).share);
  // v76: replies reference a message of THIS conversation (server-validated)
  let replyTo = null;
  const rtId = String((req.body || {}).reply_to || '');
  if (rtId) {
    const rr = await pool.query(
      `SELECT m.id, m.body, u.username FROM messages m JOIN users u ON u.id = m.sender_id
        WHERE m.id = $1 AND m.conversation_id = $2`, [rtId, id]);
    if (!rr.rows[0]) throw new HttpError(404, 'Reply target not found in this conversation.');
    replyTo = rr.rows[0];
  }
  // Persist the message and its recipient receipt rows atomically. An offline
  // recipient therefore remains pending (no delivered_at) across restarts.
  // v84 disappearing messages: the SENDER's current mode is snapshotted onto
  // this message. '24h' gets a hard server-side expires_at now; 'view' stays
  // open until every remaining recipient has a read receipt.
  const senderMode = (await messagePrefs(me)).disappear;
  const sentAt = new Date();
  const expiresAt = disappear.expiryFor(senderMode, sentAt);
  const db = await pool.connect();
  let msg;
  try {
    await db.query('BEGIN');
    const inserted = await db.query(
      `INSERT INTO messages (conversation_id, sender_id, body, payload_type, payload, reply_to_id, client_id,
                             disappear_mode, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id, created_at`,
      [id, me, body, share ? share.type : null, share ? JSON.stringify(share.payload) : null,
        replyTo ? replyTo.id : null, clientId, senderMode, expiresAt]);
    msg = inserted.rows[0];
    await db.query(
      `INSERT INTO message_receipts (message_id, recipient_id)
       SELECT $1, cm.user_id FROM conversation_members cm
        WHERE cm.conversation_id=$2 AND cm.user_id<>$3
       ON CONFLICT (message_id, recipient_id) DO NOTHING`, [msg.id, id, me]);
    await db.query(`UPDATE conversations SET updated_at=now() WHERE id=$1`, [id]);
    await db.query('COMMIT');
  } catch (err) {
    try { await db.query('ROLLBACK'); } catch (_) {}
    throw err;
  } finally {
    db.release();
  }
  const wire = { id: msg.id, body, sender_id: me, client_id: clientId, delivery_status: 'sent',
    created_at: msg.created_at, payload_type: share ? share.type : null, payload: share ? share.payload : null,
    disappear_mode: senderMode, expires_at: expiresAt ? expiresAt.toISOString() : null,
    reply_to: replyTo ? { id: replyTo.id, username: replyTo.username, body: replyTo.body } : null };
  const meRow = members.find((m) => m.user_id === me);
  // Fan out the canonical server message to the sender's other signed-in
  // devices too. The originating device reconciles this echo with its pending
  // client_id; duplicate WebSocket/HTTP acknowledgements remain idempotent.
  const senderMessage = { ...wire, sender: { id: me, username: meRow.username,
    display_name: meRow.display_name, avatar_url: av(meRow) } };
  rt.sendToUser(me, { type: 'chat.message', thread_id: id, message: senderMessage });
  const recipientWire = { ...wire }; delete recipientWire.client_id;
  for (const m of members) {
    if (m.user_id === me) continue;
    rt.sendToUser(m.user_id, { type: 'chat.message', thread_id: id,
      message: { ...recipientWire, sender: senderMessage.sender } });
    // v81 phase 8: the persistent message notification honours the
    // recipient's own toggle (default ON). The realtime push above is not a
    // notification — the client gates toast/sound on the same prefs.
    if ((await messagePrefs(m.user_id)).notifications) {
      // v84 correction: `message_id` lets the purge path remove this preview
      // the moment the message itself disappears (older rows fall back to a
      // thread + exact-preview match).
      notifyUser(m.user_id, 'message', { thread_id: id, message_id: msg.id,
        from_username: meRow.username, preview: body.slice(0, 80), actor: me });
    }
  }
  const statuses = await receiptStatusMap(pool, [msg.id]);
  res.status(201).json({ id: msg.id, created_at: msg.created_at,
    delivery_status: statuses.get(String(msg.id)) || 'sent',
    payload_type: share ? share.type : null, payload: share ? share.payload : null,
    disappear_mode: senderMode, expires_at: expiresAt ? expiresAt.toISOString() : null,
    reply_to: wire.reply_to });
}));

// ---- v77: personal chat saves (any member may save; purely personal) --------
router.post('/threads/:id/messages/:mid/save', ah(async (req, res) => {
  const me = req.user.id, id = req.params.id, mid = req.params.mid;
  await assertMember(me, id);
  const chk = await pool.query(`SELECT id FROM messages WHERE id=$1 AND conversation_id=$2`, [mid, id]);
  if (!chk.rows[0]) throw new HttpError(404, 'Message not found in this conversation.');
  await pool.query(`INSERT INTO saved_messages (user_id, message_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [me, mid]);
  res.json({ ok: true, saved: true });
}));
router.delete('/threads/:id/messages/:mid/save', ah(async (req, res) => {
  const me = req.user.id;
  await pool.query(`DELETE FROM saved_messages WHERE user_id=$1 AND message_id=$2`, [me, req.params.mid]);
  res.json({ ok: true, saved: false });
}));
router.get('/saved', ah(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT s.saved_at, m.id, m.conversation_id, m.body, m.created_at, u.username
       FROM saved_messages s JOIN messages m ON m.id = s.message_id JOIN users u ON u.id = m.sender_id
      WHERE s.user_id = $1 ORDER BY s.saved_at DESC LIMIT 100`, [req.user.id]);
  res.json({ saved: rows });
}));

// ---- v77: edit own message (text-only; share payloads stay immutable) -----
router.put('/threads/:id/messages/:mid', ah(async (req, res) => {
  const me = req.user.id, id = req.params.id, mid = req.params.mid;
  const body = String((req.body || {}).body || '').trim();
  if (body.length < 1) throw new HttpError(400, 'Message is empty.');
  if (body.length > 4000) throw new HttpError(400, 'Message is too long (4000 max).');
  await assertMember(me, id);
  const { rows } = await pool.query(
    `UPDATE messages SET body=$1, edited_at=now() WHERE id=$2 AND conversation_id=$3 AND sender_id=$4 RETURNING id, edited_at`,
    [body, mid, id, me]);
  if (!rows[0]) throw new HttpError(404, 'Only your own messages can be edited.');
  const members = await memberRows(id);
  for (const m of members) if (m.user_id !== me)
    rt.sendToUser(m.user_id, { type: 'chat.edit', thread_id: id, message_id: mid, body, edited_at: rows[0].edited_at });
  res.json({ id: mid, body, edited_at: rows[0].edited_at });
}));

// ---- v77: delete own message ------------------------------------------------
router.delete('/threads/:id/messages/:mid', ah(async (req, res) => {
  const me = req.user.id, id = req.params.id, mid = req.params.mid;
  await assertMember(me, id);
  const { rows } = await pool.query(
    `DELETE FROM messages WHERE id=$1 AND conversation_id=$2 AND sender_id=$3 RETURNING id`,
    [mid, id, me]);
  if (!rows[0]) throw new HttpError(404, 'Only your own messages can be deleted.');
  const members = await memberRows(id);
  for (const m of members) if (m.user_id !== me)
    rt.sendToUser(m.user_id, { type: 'chat.delete', thread_id: id, message_id: mid });
  res.json({ ok: true });
}));

// ---- message delivery/read receipts --------------------------------------
function publishReceiptChanges(threadId, statuses) {
  for (const item of statuses || []) {
    rt.sendToUser(item.sender_id, {
      type: 'chat.receipt', thread_id: threadId,
      message_id: item.message_id, status: item.status,
    });
  }
}
router.post('/threads/:id/receipts/delivered', ah(async (req, res) => {
  const result = await acknowledgeReceipts(req.user.id, req.params.id,
    (req.body || {}).message_ids, 'delivered');
  publishReceiptChanges(req.params.id, result.statuses);
  res.json({ ok: true, updated: result.updated,
    statuses: result.statuses.map(({ message_id, status }) => ({ message_id, status })) });
}));
// v84: after a read ack, settle 'view'-mode messages that every remaining
// recipient has now seen, purge anything due, and tell every member so open
// threads drop the content immediately (no client-side timer decides this).
async function settleDisappearing(threadId, messageIds) {
  let purged = [];
  try {
    if (messageIds && messageIds.length) await disappear.expireFullyViewed(pool, threadId, messageIds);
    purged = (await disappear.purgeExpired(pool)).filter((r) => String(r.conversation_id) === String(threadId));
  } catch (err) {
    console.error('[disappear] settle failed:', err.message);
    return [];
  }
  if (!purged.length) return [];
  const members = await memberRows(threadId);
  for (const m of members)
    for (const row of purged)
      rt.sendToUser(m.user_id, { type: 'chat.disappear', thread_id: threadId, message_id: row.id });
  return purged.map((r) => r.id);
}
router.post('/threads/:id/read', ah(async (req, res) => {
  // A bodyless legacy call is intentionally a no-op: opening/fetching a thread
  // is not proof that any particular message entered the recipient's viewport.
  const messageIds = (req.body || {}).message_ids;
  if (messageIds === undefined) {
    await assertMember(req.user.id, req.params.id);
    return res.json({ ok: true, updated: 0, statuses: [] });
  }
  const result = await acknowledgeReceipts(req.user.id, req.params.id, messageIds, 'read');
  publishReceiptChanges(req.params.id, result.statuses);
  const disappeared = await settleDisappearing(req.params.id, messageIds);
  res.json({ ok: true, updated: result.updated,
    disappeared,
    statuses: result.statuses.map(({ message_id, status }) => ({ message_id, status })) });
}));

// ===========================================================================
// v74 — CHAT APPEARANCE: Premium per-conversation customization + uploads.
// One wallpaper registry built from the ACTUAL shipped assets (no second
// catalogue), server-enforced Premium on every save, personal-per-member
// storage that can never overwrite another member's choice.
// ===========================================================================
const THEME_KEYS = themeCatalog().filter((t) => t.premium).map((t) => t.key);
const cap = (x) => x.charAt(0).toUpperCase() + x.slice(1);
const BRANDMARKS = THEME_KEYS.map((k) => ({ key: k, label: cap(k), src: `/themes/marks/${k}.png` }));
BRANDMARKS.push({ key: 'manga', label: 'Manga', src: '/themes/marks/comic-manga.png' });
BRANDMARKS.push({ key: 'chrome-gold', label: 'Chrome Gold', src: '/themes/marks/chrome-gold.png' });
const LOGOS = THEME_KEYS.map((k) => ({ key: k, label: cap(k) + ' logo', src: `/themes/${k}.png` }));
LOGOS.push({ key: 'manga', label: 'Manga logo (Japanese)', src: '/themes/comic-manga.png' });
LOGOS.push({ key: 'chrome-gold', label: 'Chrome Gold logo', src: '/themes/chrome-gold.png' });
const CHAT_STICKERS = BRANDMARKS; // official marks double as chat stickers
const THEME_BG = [
  { key: 'comic', label: 'Comic pop art', src: '/themes/comic/background.jpg' },
  { key: 'manga', label: 'Manga ink', src: '/themes/comic/manga/background.jpg' },
  { key: 'graffiti', label: 'Graffiti wall', src: '/themes/graffiti-bg.png' },
];
const THEME_ART_EXT = { chrome: 'jpg', cloud: 'jpg', comic: 'jpg', flame: 'png', glitch: 'jpg', glowing: 'jpg', graffiti: 'jpg', magazine: 'png', pixel: 'jpg' };
for (const k of THEME_KEYS) {
  THEME_BG.push({ key: 'art-' + k, label: cap(k) + ' artwork', src: `/themes/profile-${k}.${THEME_ART_EXT[k] || 'jpg'}` });
}
THEME_BG.push({ key: 'art-chrome-gold', label: 'Chrome Gold artwork', src: '/themes/profile-chrome-gold.png' });

// ---- byte sniffing: never trust the filename or the client mime -----------
function sniff(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) return 'image/png';
  if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return 'image/jpeg';
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (buf.toString('ascii', 0, 6) === 'GIF89a' || buf.toString('ascii', 0, 6) === 'GIF87a') return 'image/gif'; // v81 phase 10: real GIFs via the image path
  if (buf[0] === 0x1A && buf[1] === 0x45 && buf[2] === 0xDF && buf[3] === 0xA3) return 'audio/webm';
  if (buf.toString('ascii', 0, 3) === 'ID3' || (buf[0] === 0xFF && (buf[1] & 0xE6) === 0xE0)) return 'audio/mpeg';
  if (buf.toString('ascii', 0, 4) === 'OggS') return 'audio/ogg';
  return null;
}
function imageDims(mime, buf) {
  try {
    if (mime === 'image/png') return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
    if (mime === 'image/gif') return { w: buf.readUInt16LE(6), h: buf.readUInt16LE(8) };
    if (mime === 'image/webp') {
      const f = buf.toString('ascii', 12, 16);
      if (f === 'VP8 ') return { w: buf.readUInt16LE(26) & 0x3fff, h: buf.readUInt16LE(28) & 0x3fff };
      if (f === 'VP8L') { const b = buf.readUInt32LE(21); return { w: (b & 0x3fff) + 1, h: ((b >> 14) & 0x3fff) + 1 }; }
      if (f === 'VP8X') return { w: (buf.readUIntLE(24, 3) + 1), h: (buf.readUIntLE(27, 3) + 1) };
    }
    if (mime === 'image/jpeg') {
      let i = 2;
      while (i + 9 < buf.length) {
        if (buf[i] !== 0xFF) { i++; continue; }
        const m = buf[i + 1];
        if (m >= 0xC0 && m <= 0xCF && m !== 0xC4 && m !== 0xC8 && m !== 0xCC)
          return { h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7) };
        i += 2 + buf.readUInt16BE(i + 2);
      }
    }
  } catch (_) {}
  return null;
}
const wallUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });

// anti-spam for uploads: 40/hour
const upBuckets = new Map();
function upRate(userId) {
  const now = Date.now();
  let b = upBuckets.get(userId);
  if (!b || now - b.t > 3600e3) { b = { t: now, n: 0 }; upBuckets.set(userId, b); }
  if (++b.n > 40) throw new HttpError(429, 'Too many uploads — slow down a little.');
}

// ---- upload (wallpaper | image | audio attachment) -------------------------
router.post('/uploads', wallUpload.single('file'), ah(async (req, res) => {
  const me = req.user.id;
  const kind = String((req.body || {}).kind || '');
  if (!['wallpaper', 'image', 'audio'].includes(kind)) throw new HttpError(400, 'Unknown upload kind.');
  if (kind === 'wallpaper') {
    const p = await premiumOf(me);
    if (!p.active) throw new HttpError(403, 'Chat wallpapers are a Premium feature.', { premium: true });
  }
  if (!req.file) throw new HttpError(400, 'No file received.');
  upRate(me);
  const mime = sniff(req.file.buffer);
  const isImageKind = kind !== 'audio';
  if (isImageKind && (!mime || !mime.startsWith('image/'))) throw new HttpError(415, 'Only PNG, JPEG, WebP or GIF images are accepted (validated by content, not filename).');
  if (!isImageKind && (!mime || !mime.startsWith('audio/'))) throw new HttpError(415, 'Only recorded audio (WebM/OGG/MP3) is accepted.');
  let w = null, h = null;
  if (isImageKind) {
    const d = imageDims(mime, req.file.buffer);
    if (!d || d.w < 16 || d.h < 16 || d.w > 10000 || d.h > 10000) throw new HttpError(422, 'Image dimensions are invalid.');
    w = d.w; h = d.h;
  }
  const { rows } = await pool.query(
    `INSERT INTO chat_uploads (user_id, kind, mime, width, height, data) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id, created_at`,
    [me, kind, mime, w, h, req.file.buffer]);
  // bounded wallpaper library: keep the 12 most recent UNREFERENCED uploads
  if (kind === 'wallpaper') {
    await pool.query(
      `DELETE FROM chat_uploads WHERE id IN (
         SELECT id FROM chat_uploads
          WHERE user_id=$1 AND kind='wallpaper'
            AND NOT EXISTS (SELECT 1 FROM chat_customizations c WHERE c.wallpaper->>'kind'='upload' AND (c.wallpaper->>'ref')=chat_uploads.id::text)
          ORDER BY created_at DESC OFFSET 12)`, [me]);
  }
  res.status(201).json({ id: rows[0].id, created_at: rows[0].created_at, width: w, height: h });
}));

// ---- serve (owner, or conversation members for attachments) ----------------
router.get('/uploads/:id', ah(async (req, res) => {
  const { rows } = await pool.query(`SELECT * FROM chat_uploads WHERE id=$1`, [req.params.id]);
  const u = rows[0];
  if (!u) throw new HttpError(404, 'Not found.');
  const me = req.user.id;
  if (u.user_id !== me) {
    if (u.kind === 'wallpaper' || !u.conversation_id) throw new HttpError(403, 'Private upload.');
    const { rows: mem } = await pool.query(`SELECT 1 FROM conversation_members WHERE conversation_id=$1 AND user_id=$2`, [u.conversation_id, me]);
    if (!mem[0]) throw new HttpError(403, 'Private upload.');
  }
  res.set('Cache-Control', 'private, max-age=3600');
  res.set('Content-Type', u.mime);
  res.set('X-Content-Type-Options', 'nosniff');
  res.send(u.data);
}));

// ---- delete own upload ------------------------------------------------------
router.delete('/uploads/:id', ah(async (req, res) => {
  const { rows } = await pool.query(`DELETE FROM chat_uploads WHERE id=$1 AND user_id=$2 RETURNING id`, [req.params.id, req.user.id]);
  if (!rows[0]) throw new HttpError(404, 'Not found.');
  res.json({ ok: true });
}));

// ---- wallpaper catalogue (single source of truth) ---------------------------
router.get('/threads/:id/walls', ah(async (req, res) => {
  const me = req.user.id, id = req.params.id;
  await assertMember(me, id);
  const p = await premiumOf(me);
  const members = await memberRows(id);
  const profiles = members
    .filter((m) => m.avatar_storage_key)
    .map((m) => ({ id: m.user_id === me ? 'self' : m.user_id, label: m.user_id === me ? 'Your avatar' : '@' + m.username + '’s avatar', src: av(m) }));
  const { rows: ups } = await pool.query(
    `SELECT id, width, height, created_at FROM chat_uploads WHERE user_id=$1 AND kind='wallpaper' ORDER BY created_at DESC LIMIT 12`, [me]);
  res.json({
    premium: p.active,
    brandmarks: BRANDMARKS, logos: LOGOS, themes: THEME_BG, profiles,
    uploads: ups.map((u) => ({ id: u.id, width: u.width, height: u.height, src: '/api/messages/uploads/' + u.id })),
  });
}));

// ---- validation of a saved wallpaper object ---------------------------------
function sanitizeWallpaper(w, me, memberIds) {
  if (!w || typeof w !== 'object' || Array.isArray(w)) return null;
  const kind = String(w.kind || 'default');
  const dim = Math.max(0, Math.min(80, Math.round(Number(w.dim) || 0)));
  const pos = ['center', 'top', 'bottom'].includes(w.pos) ? w.pos : 'center';
  const fit = ['cover', 'contain'].includes(w.fit) ? w.fit : 'cover';
  const base = { kind, pos, fit, dim };
  if (kind === 'default') return base;
  const ref = String(w.ref || '');
  if (kind === 'brandmark' && BRANDMARKS.some((b) => b.key === ref)) return { ...base, ref };
  if (kind === 'logo' && LOGOS.some((l) => l.key === ref)) return { ...base, ref };
  if (kind === 'theme' && THEME_BG.some((t) => t.key === ref)) return { ...base, ref };
  if (kind === 'profile' && (ref === 'self' || (UUID.test(ref) && memberIds.includes(ref)))) return { ...base, ref };
  if (kind === 'upload' && UUID.test(ref)) return { ...base, ref }; // ownership re-checked on save
  return null;
}

// ---- my customization for a thread ------------------------------------------
router.get('/threads/:id/customization', ah(async (req, res) => {
  const me = req.user.id, id = req.params.id;
  await assertMember(me, id);
  const { rows } = await pool.query(`SELECT wallpaper FROM chat_customizations WHERE user_id=$1 AND conversation_id=$2`, [me, id]);
  const p = await premiumOf(me);
  res.json({ wallpaper: rows[0] ? rows[0].wallpaper : { kind: 'default' }, premium: p.active });
}));

// ---- save customization (PREMIUM enforced server-side) -----------------------
router.put('/threads/:id/customization', ah(async (req, res) => {
  const me = req.user.id, id = req.params.id;
  await assertMember(me, id);
  const p = await premiumOf(me);
  if (!p.active) throw new HttpError(403, 'Chat customization is a Premium feature.', { premium: true });
  const members = await memberRows(id);
  const wall = sanitizeWallpaper((req.body || {}).wallpaper, me, members.map((m) => m.user_id));
  if (!wall) throw new HttpError(400, 'Invalid wallpaper selection.');
  if (wall.kind === 'upload') {
    const { rows } = await pool.query(`SELECT 1 FROM chat_uploads WHERE id=$1 AND user_id=$2 AND kind='wallpaper'`, [wall.ref, me]);
    if (!rows[0]) throw new HttpError(404, 'That wallpaper upload no longer exists.');
  }
  await pool.query(
    `INSERT INTO chat_customizations (user_id, conversation_id, wallpaper, updated_at)
     VALUES ($1,$2,$3,now())
     ON CONFLICT (user_id, conversation_id) DO UPDATE SET wallpaper=EXCLUDED.wallpaper, updated_at=now()`,
    [me, id, JSON.stringify(wall)]);
  res.json({ ok: true, wallpaper: wall });
}));

module.exports = { router };
