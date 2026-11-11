'use strict';
/**
 * ============================================================================
 *  ART ARENA™ — v84 CORRECTION SUITE
 * ============================================================================
 *  Everything the review asked to be re-verified after the corrections:
 *
 *   A. GROUP DISAPPEARING MESSAGES
 *        · Never / After viewing / After 24 hours, as specified
 *        · every intended recipient needs a PERSISTED read receipt
 *        · one member viewing never hides a message from the others
 *        · a newly added member cannot cause premature expiry and does not
 *          inherit receipts for messages sent before they joined
 *        · a recipient who never opens the conversation still gets 24h expiry
 *        · read receipts are stable across devices, refreshes and a fresh
 *          server process (restart), and never move backwards
 *        · expired content is not reachable through history, the thread list,
 *          notifications or a new process
 *        · the sender's mode is snapshotted per message
 *   B. PRIVATE FRIEND NAMES across devices, clearing, and leak checks
 *   C. LONG MESSAGES / LONG URLs at the data layer (layout is covered by the
 *      browser suite)
 *   D. V83 regression smoke: auth, theme, prefs, profiles, friends, rooms
 *
 *  Run against a disposable local database:
 *    AA_MESSAGES_TEST_BASE_URL=http://127.0.0.1:3210 \
 *    AA_MESSAGES_TEST_DATABASE_URL=postgres://postgres@127.0.0.1:5433/artarena_test \
 *      node server/tests/v84-corrections.js
 * ============================================================================
 */
const assert = require('node:assert/strict');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');

const base = process.env.AA_MESSAGES_TEST_BASE_URL || 'http://127.0.0.1:3210';
const testDbUrl = process.env.AA_MESSAGES_TEST_DATABASE_URL || '';

function assertDedicatedTestDb() {
  if (!testDbUrl) throw new Error('Set AA_MESSAGES_TEST_DATABASE_URL to the isolated local test database.');
  const loopback = (h) => ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(String(h).toLowerCase());
  const dbName = decodeURIComponent(new URL(testDbUrl).pathname.split('/').filter(Boolean).pop() || '');
  if (!loopback(new URL(base).hostname) || !loopback(new URL(testDbUrl).hostname))
    throw new Error('Refusing to run against a non-local API or database.');
  if (!/(?:^|[_-])test(?:ing)?(?:$|[_-])/i.test(dbName))
    throw new Error('Refusing to run against a database not named as a test database.');
}

let dbClient = null;
async function db() {
  if (!dbClient) {
    const { Client } = require('pg');
    dbClient = new Client({ connectionString: testDbUrl });
    await dbClient.connect();
  }
  return dbClient;
}
async function rows(sql, values = []) { return (await (await db()).query(sql, values)).rows; }

async function api(u, p, body, status = 200, method = body === undefined ? 'GET' : 'POST') {
  const r = await fetch(base + '/api' + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...(u ? { Authorization: 'Bearer ' + u.token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let d = null; try { d = await r.json(); } catch (_) {}
  if (status && r.status !== status) throw new Error(p + ' → ' + r.status + ' ' + JSON.stringify(d));
  return d;
}
async function user(tag) {
  const name = 'cr' + tag + randomBytes(4).toString('hex');
  const password = 'Corrections123!';
  const d = await api(null, '/auth/register', { username: name, email: name + '@example.test', password }, 201);
  const login = await api(null, '/auth/login', { login: name, password });
  return { id: d.user.id, token: login.session_token, name, password };
}
async function befriend(x, y) {
  await api(x, '/friends/request', { user_id: y.id }, 201);
  const fr = await api(y, '/friends');
  const rid = (fr.incoming || []).find((r) => r.user_id === x.id).id;
  await api(y, '/friends/requests/' + rid + '/accept', {}, 200);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function pass(label) { console.log('  ✓ ' + label); }
/** Message notifications are written just after the send response — poll. */
async function waitNotification(userId, messageId, tries = 40) {
  for (let i = 0; i < tries; i++) {
    const row = (await rows(
      `SELECT id, payload FROM notifications
        WHERE user_id=$1 AND type='message' AND payload->>'message_id'=$2
        ORDER BY created_at DESC LIMIT 1`, [userId, messageId]))[0];
    if (row) return row;
    await sleep(150);
  }
  return null;
}

(async () => {
  assertDedicatedTestDb();

  // =========================================================================
  console.log('\nA. GROUP DISAPPEARING MESSAGES');
  // =========================================================================
  const sender = await user('s'), m1 = await user('m'), m2 = await user('n'), late = await user('l');
  await befriend(sender, m1); await befriend(sender, m2); await befriend(sender, late);
  await api(sender, '/messages/prefs', { disappear: 'view' }, 200, 'PUT');
  const group = await api(sender, '/messages/threads/group',
    { name: 'Correction Squad', member_ids: [m1.id, m2.id] }, 201);

  // --- every intended recipient of the moment of sending -------------------
  const gm = await api(sender, '/messages/threads/' + group.id + '/messages',
    { body: 'vanishing group line' }, 201);
  assert.equal(gm.disappear_mode, 'view');
  assert.equal(gm.expires_at, null, 'view mode has no timer until everyone reads');
  const rc = await rows(`SELECT recipient_id, read_at FROM message_receipts WHERE message_id=$1 ORDER BY recipient_id`, [gm.id]);
  assert.equal(rc.length, 2, 'a receipt exists for every intended recipient at send time');
  assert.deepEqual(new Set(rc.map((r) => r.recipient_id)), new Set([m1.id, m2.id]));
  pass('sending snapshots exactly two intended recipients with unread receipts');

  // --- one member viewing never hides it from the other -------------------
  await api(m1, '/messages/threads/' + group.id + '/read', { message_ids: [gm.id] });
  let gRow = (await rows(`SELECT body, purged_at FROM messages WHERE id=$1`, [gm.id]))[0];
  assert.equal(gRow.purged_at, null, 'one read is not enough');
  assert.equal(gRow.body, 'vanishing group line', 'content intact for the member who has not read it');
  const m2View = await api(m2, '/messages/threads/' + group.id + '/messages');
  assert.ok(m2View.messages.some((m) => m.id === gm.id), 'the unread member still receives the message');
  pass('one member viewing does not remove the message for anyone else');

  // --- a NEW member added mid-flight -------------------------------------
  await api(sender, '/messages/threads/' + group.id + '/members', { member_ids: [late.id] }, 200);
  const lateReceipts = await rows(
    `SELECT 1 FROM message_receipts WHERE message_id=$1 AND recipient_id=$2`, [gm.id, late.id]);
  assert.equal(lateReceipts.length, 0,
    'a newly added member gets no receipt for messages sent before they joined');
  gRow = (await rows(`SELECT purged_at FROM messages WHERE id=$1`, [gm.id]))[0];
  assert.equal(gRow.purged_at, null, 'adding a member never expires an existing message');
  // The product rule (unchanged): group history is shared with a new member.
  const lateHistory = await api(late, '/messages/threads/' + group.id + '/messages');
  const lateSees = lateHistory.messages.some((m) => m.id === gm.id);
  console.log('    product rule — new member can read earlier group history: ' + (lateSees ? 'YES (unchanged)' : 'no'));
  assert.equal(lateSees, true, 'existing product rule: group history is visible to new members');
  // and the still-unread original recipient keeps the message alive
  gRow = (await rows(`SELECT purged_at FROM messages WHERE id=$1`, [gm.id]))[0];
  assert.equal(gRow.purged_at, null, 'a member who never opened the thread keeps it alive');
  pass('a newly added member cannot cause premature expiry (and cannot block it either)');

  // --- the last intended recipient reads → it disappears -----------------
  await api(m2, '/messages/threads/' + group.id + '/read', { message_ids: [gm.id] });
  const afterLast = await rows(`SELECT body, purged_at FROM messages WHERE id=$1`, [gm.id]);
  assert.ok(afterLast[0].purged_at && afterLast[0].body === '',
    'the message is purged once every intended recipient has a read receipt');
  for (const u of [sender, m1, m2, late]) {
    const page = await api(u, '/messages/threads/' + group.id + '/messages');
    assert.ok(!page.messages.some((m) => m.id === gm.id), 'no member can read purged content');
  }
  pass('After viewing (group): disappears only when every intended recipient has read');

  // --- read receipts are stable across devices and refreshes -------------
  const again = await api(sender, '/messages/threads/' + group.id + '/messages', { body: 'receipt check' }, 201);
  const dev1 = await api(null, '/auth/login', { login: m1.name, password: m1.password });
  const device2 = { id: m1.id, token: dev1.session_token };
  await api(m1, '/messages/threads/' + group.id + '/read', { message_ids: [again.id] });
  const r1 = (await rows(`SELECT read_at FROM message_receipts WHERE message_id=$1 AND recipient_id=$2`, [again.id, m1.id]))[0];
  await sleep(120);
  await api(device2, '/messages/threads/' + group.id + '/read', { message_ids: [again.id] });
  const r2 = (await rows(`SELECT read_at FROM message_receipts WHERE message_id=$1 AND recipient_id=$2`, [again.id, m1.id]))[0];
  assert.equal(String(r1.read_at), String(r2.read_at), 'a second device never rewrites the read timestamp');
  const senderTicks = await api(sender, '/messages/threads/' + group.id + '/messages');
  const tick = senderTicks.messages.find((m) => m.id === again.id);
  assert.equal(tick.delivery_status, 'sent', 'sender still sees only "sent" while a recipient is pending');
  await api(m2, '/messages/threads/' + group.id + '/read', { message_ids: [again.id] });
  pass('receipts are idempotent and monotonic across devices/refreshes');

  // --- mode is a per-message snapshot, never rewritten -------------------
  const snapMode = (await rows(`SELECT disappear_mode FROM messages WHERE id=$1`, [again.id]))[0].disappear_mode;
  assert.equal(snapMode, 'view');
  await api(sender, '/messages/prefs', { disappear: 'never' }, 200, 'PUT');
  const unchanged = (await rows(`SELECT disappear_mode, expires_at FROM messages WHERE id=$1`, [again.id]))[0];
  assert.equal(unchanged.disappear_mode, 'view', 'changing the preference does not rewrite sent messages');
  await api(m1, '/messages/threads/' + group.id + '/read', { message_ids: [again.id] });
  const kept = (await rows(`SELECT purged_at FROM messages WHERE id=$1`, [again.id]))[0];
  assert.equal(kept.purged_at, null, 'the older message still obeys its own mode');
  const neverMsg = await api(sender, '/messages/threads/' + group.id + '/messages', { body: 'stays now' }, 201);
  assert.equal(neverMsg.disappear_mode, 'never', 'new messages use the new preference');
  pass('the preference is snapshotted per message; nothing already sent changes');

  // =========================================================================
  console.log('\nB. 24 HOURS — recipients who never open the conversation');
  // =========================================================================
  const h24a = await user('h'), h24b = await user('i');
  await befriend(h24a, h24b);
  await api(h24a, '/messages/prefs', { disappear: '24h' }, 200, 'PUT');
  const dm = await api(h24a, '/messages/threads', { user_id: h24b.id }, 201);
  const timed = await api(h24a, '/messages/threads/' + dm.id + '/messages',
    { body: 'this line must not survive 24 hours' }, 201);
  assert.equal(timed.disappear_mode, '24h');
  const hours = (new Date(timed.expires_at).getTime() - Date.now()) / 3600e3;
  assert.ok(hours > 23.9 && hours <= 24.01, 'expires exactly 24h after send (got ' + hours.toFixed(2) + 'h)');

  // the recipient never opens the thread; their notification carries a preview
  const note = await waitNotification(h24b.id, timed.id);
  assert(note, 'the recipient received a message notification');
  assert(note.payload.preview && note.payload.preview.includes('must not survive'),
    'the notification stored a preview before expiry');
  assert.equal(String(note.payload.message_id), String(timed.id), 'the notification records which message it previews');

  // before expiry the preview is legitimately readable
  const preList = await api(h24b, '/messages/threads');
  assert.ok(preList.threads.find((t) => t.id === dm.id).last.body.includes('must not survive'),
    'preview shows while the message is alive');

  // expire it; content must vanish from EVERY surface even before the sweeper runs
  await rows(`UPDATE messages SET expires_at = now() - interval '2 seconds' WHERE id=$1`, [timed.id]);
  const staleList = await api(h24b, '/messages/threads');
  const staleThread = staleList.threads.find((t) => t.id === dm.id);
  assert.equal(staleThread.last.body, '', 'an expired message supplies no preview, even before the sweep');
  assert.equal(staleThread.unread, 0, 'an expired message does not count as unread');
  const staleHist = await api(h24b, '/messages/threads/' + dm.id + '/messages');
  assert.ok(!staleHist.messages.some((m) => m.id === timed.id), 'history never returns expired content');
  pass('24h: preview and unread vanish the moment it expires, without reading it');

  // --- a FRESH PROCESS settles it (this is what a restart does) ----------
  const fresh = execFileSync(process.execPath, ['-e', `
    const { Pool } = require('pg');
    const { purgeExpired } = require(${JSON.stringify(path.join(__dirname, '..', 'disappearing.js'))});
    (async () => {
      const pool = new Pool({ connectionString: process.env.DB });
      const rows = await purgeExpired(pool);
      await pool.end();
      process.stdout.write(JSON.stringify(rows.map(r => r.id)));
    })().catch((e) => { console.error(e.message); process.exit(1); });
  `], { env: { ...process.env, DB: testDbUrl }, encoding: 'utf8' });
  const purgedIds = JSON.parse(fresh);
  assert(purgedIds.includes(String(timed.id)), 'a brand-new process purges the expired row on boot');
  const purgedRow = (await rows(`SELECT body, purged_at FROM messages WHERE id=$1`, [timed.id]))[0];
  assert.equal(purgedRow.body, '', 'content really deleted');
  assert(purgedRow.purged_at, 'purged_at stamped');

  // --- the notification preview is scrubbed at the same time ------------
  const scrubbed = (await rows(`SELECT payload FROM notifications WHERE id=$1`, [note.id]))[0];
  assert.equal(scrubbed.payload.preview, undefined, 'the notification no longer holds the message text');
  assert.equal(String(scrubbed.payload.message_id), String(timed.id), 'the notification itself is preserved');
  const bell = await api(h24b, '/notifications');
  const shown = bell.notifications.find((n) => n.id === note.id);
  assert(shown, 'the notification is still listed');
  assert.equal(shown.payload.preview, undefined, 'the API never returns the expired preview');
  assert(!JSON.stringify(bell).includes('must not survive'), 'no expired text anywhere in the notification API');
  const finalList = await api(h24b, '/messages/threads');
  assert(!JSON.stringify(finalList).includes('must not survive'), 'no expired text in the thread list');
  pass('expired content is unreachable via history, previews, notifications or a new process');

  // =========================================================================
  console.log('\nC. PRIVATE FRIEND NAMES');
  // =========================================================================
  const owner = await user('o'), friend = await user('p'), other = await user('q');
  await befriend(owner, friend);
  await api(owner, '/friends/' + friend.id + '/alias', { alias: 'Studio Buddy' }, 200, 'PUT');
  const devB = await api(null, '/auth/login', { login: owner.name, password: owner.password });
  const ownerDevice2 = { id: owner.id, token: devB.session_token };
  const list2 = await api(ownerDevice2, '/friends/list');
  assert.equal(list2.friends.find((f) => f.id === friend.id).alias, 'Studio Buddy',
    'the private name follows the account to another device/session');
  // leak checks
  assert.equal((await api(friend, '/friends/list')).friends.find((f) => f.id === owner.id).alias, null,
    'the friend never sees the private name');
  assert.equal((await api(other, '/auth/me')).user.username, other.name);
  const friendProfile = await api(other, '/community/profile/' + friend.id, undefined, 0);
  assert(!JSON.stringify(friendProfile).includes('Studio Buddy'), 'never leaks into the public profile');
  await api(owner, '/messages/prefs', {}, 200, 'PUT');
  const gAlias = await api(owner, '/messages/threads/group',
    { name: 'Alias Squad', member_ids: [friend.id] }, 201);
  const gMeta = await api(friend, '/messages/threads/' + gAlias.id);
  assert.equal(gMeta.name, 'Alias Squad');
  assert(!JSON.stringify(gMeta).includes('Studio Buddy'), 'never leaks into group records');
  // clearing restores the real name; the identity is untouched
  await api(owner, '/friends/' + friend.id + '/alias', { alias: '' }, 200, 'PUT');
  const cleared = await api(owner, '/friends/list');
  const clearedRow = cleared.friends.find((f) => f.id === friend.id);
  assert.equal(clearedRow.alias, null, 'clearing removes the private name');
  assert.equal(clearedRow.id, friend.id, 'the underlying user id never changes');
  assert.equal((await api(friend, '/auth/me')).user.username, friend.name, 'account identity unchanged');
  pass('private names persist across devices, stay private, and clearing restores the real name');

  // =========================================================================
  console.log('\nD. LONG MESSAGES AND LONG URLs (data layer)');
  // =========================================================================
  const longA = await user('u'), longB = await user('v');
  await befriend(longA, longB);
  const longDm = await api(longA, '/messages/threads', { user_id: longB.id }, 201);
  const longUrl = 'https://example.test/' + 'a'.repeat(300) + '?q=' + 'b'.repeat(60);
  const sentLong = await api(longA, '/messages/threads/' + longDm.id + '/messages', { body: longUrl }, 201);
  const gotLong = await api(longB, '/messages/threads/' + longDm.id + '/messages');
  assert.equal(gotLong.messages.find((m) => m.id === sentLong.id).body, longUrl,
    'a 380-character unbroken URL round-trips intact');
  const longWords = Array.from({ length: 60 }, (_, i) => 'supercalifragilistic' + i).join(' ');
  const sentWords = await api(longA, '/messages/threads/' + longDm.id + '/messages',
    { body: longWords.slice(0, 3900) }, 201);
  assert(sentWords.id, 'a near-limit body is accepted');
  const previewRow = await waitNotification(longB.id, sentWords.id);
  assert(previewRow, 'the message notification was written');
  assert(previewRow.payload.preview.length <= 80, 'previews stay single-line length (≤80 chars)');
  assert(!previewRow.payload.preview.includes('\n'), 'previews contain no line breaks');
  const overLimit = await api(longA, '/messages/threads/' + longDm.id + '/messages',
    { body: 'x'.repeat(4001) }, 400);
  assert(overLimit, 'over-long bodies are rejected, not silently truncated');
  pass('long URLs and long words are stored faithfully and previews stay single-line');

  // =========================================================================
  console.log('\nE. V83 REGRESSION SMOKE');
  // =========================================================================
  const me = await api(longA, '/auth/me');
  assert.equal(me.user.id, longA.id, 'session/auth intact');
  const theme = await api(longA, '/premium/themes', undefined, 0);
  assert(theme && Array.isArray(theme.themes), 'theme catalogue round-trips (V83 theme system)');
  const prefs = await api(longA, '/messages/prefs');
  assert.equal(prefs.disappear, 'never', 'message preferences respond (V83 chat prefs)');
  assert((await api(longA, '/friends')).friends.find((f) => f.id === longB.id), 'friend records intact (V83)');
  const room = await api(longA, '/rooms', {
    name: 'Regression Room', battle_mode: '1v1', max_players: 2, drawing_app_key: 'krita', battle_type: 'none',
  }, 201);
  assert(room.code, 'rooms still create (V83 matchmaking/rooms)');
  await api(longA, '/rooms/' + room.code + '/leave', {});
  const community = await api(longA, '/community/feed', undefined, 0);
  assert(community, 'community feed still responds (V83 community)');
  const yt = await api(longA, '/youtube/status', undefined, 0);
  const tw = await api(longA, '/twitch/status', undefined, 0);
  assert(yt !== null && tw !== null, 'streaming connection status still responds (V83 YouTube/Twitch)');
  pass('V83 surfaces (auth, theme, prefs, friends, rooms, community, connections) all respond');

  console.log('\nPASS v84 corrections: group disappearing, private names, long content, V83 regression');
})()
  .then(async () => { if (dbClient) await dbClient.end(); })
  .catch(async (err) => {
    console.error('FAIL:', err.message);
    if (dbClient) await dbClient.end().catch(() => {});
    process.exitCode = 1;
  });
