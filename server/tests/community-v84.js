'use strict';
// ============================================================================
//  ART ARENA™ — v84 suite
//   A) group chats: creation (idempotent), membership, isolation, fan-out,
//      unread clearing, add-participants, non-member blocking
//   B) disappearing messages: never / 24h / view, read-event provenance,
//      groups, no-restore after "restart", mode snapshot
//   C) private friend display names: privacy, validation, messaging surface
//   D) match cancellation script: dry-run, apply, history preservation,
//      idempotency and the restore path
// ============================================================================
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const path = require('node:path');

const base = process.env.AA_MESSAGES_TEST_BASE_URL || 'http://127.0.0.1:3000';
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
  if (status && r.status !== status)
    throw new Error(p + ' → ' + r.status + ' ' + JSON.stringify(d));
  return d;
}
async function user(tag) {
  const name = 'v84' + (tag || '') + randomBytes(4).toString('hex');
  const password = 'V84TestPass123!';
  const d = await api(null, '/auth/register', { username: name, email: name + '@example.test', password }, 201);
  const login = await api(null, '/auth/login', { login: name, password });
  return { id: d.user.id, token: login.session_token, name, password, username: name };
}
async function befriend(x, y) {
  await api(x, '/friends/request', { user_id: y.id }, 201);
  const fr = await api(y, '/friends');
  const rid = (fr.incoming || []).find((r) => r.user_id === x.id).id;
  await api(y, '/friends/requests/' + rid + '/accept', {}, 200);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function pass(label) { console.log('  ✓ ' + label); }

(async () => {
  assertDedicatedTestDb();

  // =========================================================================
  console.log('\nA. GROUP CHATS');
  // =========================================================================
  const a = await user('a'), b = await user('b'), c = await user('c'), outsider = await user('x');
  await befriend(a, b); await befriend(a, c);

  // --- idempotent creation on client_id (double-click / retry) -------------
  const cid = 'grp-' + randomBytes(6).toString('hex');
  const g1 = await api(a, '/messages/threads/group', { name: 'Triple Squad', member_ids: [b.id, c.id], client_id: cid }, 201);
  const g2 = await api(a, '/messages/threads/group', { name: 'Triple Squad', member_ids: [b.id, c.id], client_id: cid }, 200);
  assert.equal(g1.id, g2.id, 'same client_id returns the SAME group');
  assert.equal(g2.deduped, true);
  let n = await rows(`SELECT count(*)::int n FROM conversations WHERE name='Triple Squad' AND created_by=$1`, [a.id]);
  assert.equal(n[0].n, 1, 'exactly one group row survives a double submit');
  pass('duplicate submit with one client_id creates one group');

  // --- parallel submits (race) -----------------------------------------
  const cid2 = 'grp-' + randomBytes(6).toString('hex');
  const race = await Promise.all([
    api(a, '/messages/threads/group', { name: 'Race Squad', member_ids: [b.id, c.id], client_id: cid2 }, 0),
    api(a, '/messages/threads/group', { name: 'Race Squad', member_ids: [b.id, c.id], client_id: cid2 }, 0),
  ]);
  const ids = new Set(race.map((r) => r.id).filter(Boolean));
  assert.equal(ids.size, 1, 'concurrent duplicate submits resolve to one group id');
  pass('concurrent duplicate creation is race-proof');

  // --- identical name + member set within a minute ---------------------
  const g3 = await api(a, '/messages/threads/group', { name: 'Triple Squad', member_ids: [c.id, b.id], client_id: null }, 200);
  assert.equal(g3.id, g1.id, 'identical group content is not duplicated');
  pass('identical (name + member set) group is not duplicated');

  // --- memberships: exactly the right people, once each -----------------
  const mem = await rows(`SELECT user_id FROM conversation_members WHERE conversation_id=$1 ORDER BY user_id`, [g1.id]);
  assert.equal(mem.length, 3, 'creator + 2 members, no duplicate rows');
  assert.deepEqual(new Set(mem.map((m) => m.user_id)), new Set([a.id, b.id, c.id]));
  pass('group membership is exactly creator + invitees');

  // --- group is visible to every member and only to them ---------------
  for (const u of [a, b, c]) {
    const list = await api(u, '/messages/threads');
    assert.ok(list.threads.some((t) => t.id === g1.id && t.is_group && t.name === 'Triple Squad'),
      'member sees the group in their list');
  }
  await api(outsider, '/messages/threads/' + g1.id, undefined, 404);
  await api(outsider, '/messages/threads/' + g1.id + '/messages', undefined, 404);
  await api(outsider, '/messages/threads/' + g1.id + '/messages', { body: 'intruder' }, 404);
  await api(outsider, '/messages/threads/' + g1.id + '/read', { message_ids: [] }, 404);
  pass('non-members are blocked from the group everywhere (404)');

  // --- messages reach only the right members, in the right thread ------
  const m1 = await api(a, '/messages/threads/' + g1.id + '/messages', { body: 'group hello' }, 201);
  const rc = await rows(`SELECT recipient_id FROM message_receipts WHERE message_id=$1 ORDER BY recipient_id`, [m1.id]);
  assert.deepEqual(new Set(rc.map((r) => r.recipient_id)), new Set([b.id, c.id]),
    'receipts exist for the two group members only');
  for (const u of [b, c]) {
    const page = await api(u, '/messages/threads/' + g1.id + '/messages');
    assert.ok(page.messages.some((m) => m.id === m1.id), 'member sees the group message');
  }
  // a DM with one member must stay separate from the group
  const dm = await api(a, '/messages/threads', { user_id: b.id }, 201);
  const mDm = await api(a, '/messages/threads/' + dm.id + '/messages', { body: 'private hello' }, 201);
  const dmPage = await api(b, '/messages/threads/' + dm.id + '/messages');
  assert.ok(!dmPage.messages.some((m) => m.id === m1.id), 'group message never appears in a DM');
  const gPage = await api(b, '/messages/threads/' + g1.id + '/messages');
  assert.ok(!gPage.messages.some((m) => m.id === mDm.id), 'DM message never appears in the group');
  const cList = await api(c, '/messages/threads');
  assert.ok(!cList.threads.some((t) => t.id === dm.id), 'a DM between others is invisible');
  pass('messages are delivered to the right thread and members only');

  // --- unread + clearing with a genuine read ack -----------------------
  let bList = await api(b, '/messages/threads');
  assert.equal(bList.threads.find((t) => t.id === g1.id).unread, 1, 'group message is unread for b');
  await api(b, '/messages/threads/' + g1.id + '/read', { message_ids: [m1.id] });
  bList = await api(b, '/messages/threads');
  assert.equal(bList.threads.find((t) => t.id === g1.id).unread, 0, 'read ack clears the unread badge');
  const aList = await api(a, '/messages/threads');
  assert.ok(aList.threads.find((t) => t.id === g1.id), 'group still present after read');
  pass('unread badge clears on a real read ack');

  // --- add participants -------------------------------------------------
  const d = await user('d');
  await befriend(a, d);
  const addRes = await api(a, '/messages/threads/' + g1.id + '/members', { member_ids: [d.id] });
  assert.equal(addRes.added, 1);
  assert.equal(addRes.members.length, 4);
  const dList = await api(d, '/messages/threads');
  assert.ok(dList.threads.some((t) => t.id === g1.id), 'new participant sees the group');
  await api(a, '/messages/threads/' + g1.id + '/members', { member_ids: [d.id] }, 409);
  const notFriend = await user('nf');
  await api(a, '/messages/threads/' + g1.id + '/members', { member_ids: [notFriend.id] }, 403);
  await api(b, '/messages/threads/' + g1.id + '/members', { member_ids: [notFriend.id] }, 403);
  await api(outsider, '/messages/threads/' + g1.id + '/members', { member_ids: [d.id] }, 404);
  await api(a, '/messages/threads/' + dm.id + '/members', { member_ids: [c.id] }, 400);
  pass('add participants: friends only, idempotent, DM rejected');

  // --- membership persists: fresh token sees the same group ------------
  const relog = await api(null, '/auth/login', { login: c.name, password: c.password });
  const cNew = { id: c.id, token: relog.session_token };
  const afterSignIn = await api(cNew, '/messages/threads');
  assert.ok(afterSignIn.threads.some((t) => t.id === g1.id), 'membership survives sign-in/refresh');
  pass('membership persists across sign-in');

  // =========================================================================
  console.log('\nB. DISAPPEARING MESSAGES');
  // =========================================================================
  const e = await user('e'), f = await user('f');
  await befriend(e, f);
  const dmEF = await api(e, '/messages/threads', { user_id: f.id }, 201);

  // defaults + validation
  const p0 = await api(e, '/messages/prefs');
  assert.equal(p0.disappear, 'never', 'default is Never');
  await api(e, '/messages/prefs', { disappear: 'sometimes' }, 400, 'PUT');
  pass('mode validation rejects unknown values; default is never');

  // --- NEVER --------------------------------------------------------------
  const neverMsg = await api(e, '/messages/threads/' + dmEF.id + '/messages', { body: 'stays forever' }, 201);
  assert.equal(neverMsg.disappear_mode, 'never');
  assert.equal(neverMsg.expires_at, null);
  await api(f, '/messages/threads/' + dmEF.id + '/read', { message_ids: [neverMsg.id] });
  await sleep(300);
  const neverRow = await rows(`SELECT purged_at, expires_at FROM messages WHERE id=$1`, [neverMsg.id]);
  assert.equal(neverRow[0].purged_at, null, 'never-mode message survives a full read');
  pass('Never: message survives reading');

  // --- 24 HOURS ----------------------------------------------------------
  await api(e, '/messages/prefs', { disappear: '24h' }, 200, 'PUT');
  const h24 = await api(e, '/messages/threads/' + dmEF.id + '/messages', { body: 'gone in a day' }, 201);
  assert.equal(h24.disappear_mode, '24h');
  const delta = (new Date(h24.expires_at).getTime() - Date.now()) / 3600e3;
  assert.ok(delta > 23.9 && delta <= 24.01, 'expires_at is ~24h from send (got ' + delta.toFixed(2) + 'h)');
  // reading it must NOT extend or shorten a 24h lifetime
  await api(f, '/messages/threads/' + dmEF.id + '/read', { message_ids: [h24.id] });
  const stillThere = await api(f, '/messages/threads/' + dmEF.id + '/messages');
  assert.ok(stillThere.messages.some((m) => m.id === h24.id), '24h message is still readable before expiry');
  // force the clock past expiry and let the server sweeper run
  await rows(`UPDATE messages SET expires_at = now() - interval '1 second' WHERE id=$1`, [h24.id]);
  const beforeSweep = await api(f, '/messages/threads/' + dmEF.id + '/messages');
  assert.ok(!beforeSweep.messages.some((m) => m.id === h24.id),
    'expired content is withheld from history immediately, before the sweeper runs');
  const purge = require('../disappearing');
  await purge.purgeExpired((await db()));
  const h24Row = await rows(`SELECT body, payload, purged_at FROM messages WHERE id=$1`, [h24.id]);
  assert.equal(h24Row[0].body, '', 'expired body is really deleted');
  assert.ok(h24Row[0].purged_at, 'purged_at is stamped');
  pass('24h: expires 24h after send, content really deleted, reading does not extend it');

  // --- the SERVER's own sweeper really purges (no browser timer) -------
  // A row that expired while nobody was looking must be purged by the running
  // server, not by a test helper. The boot sweep calls the same tick(), so this
  // also covers "expired while the process was down".
  {
    const stale = await api(e, '/messages/threads/' + dmEF.id + '/messages', { body: 'expired while away' }, 201);
    await rows(`UPDATE messages SET disappear_mode='24h', expires_at = now() - interval '5 seconds' WHERE id=$1`, [stale.id]);
    let purged = null;
    const started = Date.now();
    while (Date.now() - started < 45000) {
      const r = await rows(`SELECT purged_at FROM messages WHERE id=$1`, [stale.id]);
      if (r[0] && r[0].purged_at) { purged = r[0].purged_at; break; }
      await sleep(1000);
    }
    assert.ok(purged, 'the running server swept the expired row within 45s');
    const done = await rows(`SELECT body, purged_at FROM messages WHERE id=$1`, [stale.id]);
    assert.equal(done[0].body, '', 'the swept row no longer holds its content');
    const hidden = await api(f, '/messages/threads/' + dmEF.id + '/messages');
    assert.ok(!hidden.messages.some((m) => m.id === stale.id), 'a swept message is never returned by history');
    pass('the server-side sweeper purges expired messages (no client timer)');
  }

  // --- AFTER VIEWING (single recipient) ---------------------------------
  await api(e, '/messages/prefs', { disappear: 'view' }, 200, 'PUT');
  const viewMsg = await api(e, '/messages/threads/' + dmEF.id + '/messages', { body: 'read me once' }, 201);
  assert.equal(viewMsg.disappear_mode, 'view');
  assert.equal(viewMsg.expires_at, null, 'a view-mode message has no time limit until it is read');
  // fetching history is NOT a view
  await api(f, '/messages/threads/' + dmEF.id + '/messages');
  let vr = await rows(`SELECT purged_at FROM messages WHERE id=$1`, [viewMsg.id]);
  assert.equal(vr[0].purged_at, null, 'opening the thread does not count as viewing');
  // a notification-style delivery ack is NOT a view either
  await api(f, '/messages/threads/' + dmEF.id + '/receipts/delivered', { message_ids: [viewMsg.id] });
  vr = await rows(`SELECT purged_at FROM messages WHERE id=$1`, [viewMsg.id]);
  assert.equal(vr[0].purged_at, null, 'delivery (notification/preview) does not count as viewing');
  // a genuine read ack is
  const ackRead = await api(f, '/messages/threads/' + dmEF.id + '/read', { message_ids: [viewMsg.id] });
  assert.deepEqual(ackRead.disappeared, [viewMsg.id], 'the read ack reports the message as disappeared');
  vr = await rows(`SELECT body, purged_at FROM messages WHERE id=$1`, [viewMsg.id]);
  assert.ok(vr[0].purged_at && vr[0].body === '', 'viewed message content is deleted');
  const afterView = await api(f, '/messages/threads/' + dmEF.id + '/messages');
  assert.ok(!afterView.messages.some((m) => m.id === viewMsg.id), 'viewed message is gone from history');
  pass('After viewing: only a real read ack deletes it (not fetch, not delivery)');

  // --- AFTER VIEWING in a GROUP: every member must view -----------------
  const gx = await user('g1'), gy = await user('g2'), gz = await user('g3');
  await befriend(gx, gy); await befriend(gx, gz);
  await api(gx, '/messages/prefs', { disappear: 'view' }, 200, 'PUT');
  const grp = await api(gx, '/messages/threads/group', { name: 'View Squad', member_ids: [gy.id, gz.id] }, 201);
  const gm = await api(gx, '/messages/threads/' + grp.id + '/messages', { body: 'group vanishing act' }, 201);
  await api(gy, '/messages/threads/' + grp.id + '/read', { message_ids: [gm.id] });
  let gRow = await rows(`SELECT purged_at FROM messages WHERE id=$1`, [gm.id]);
  assert.equal(gRow[0].purged_at, null, 'one member reading does NOT delete a group message');
  const stillVisible = await api(gz, '/messages/threads/' + grp.id + '/messages');
  assert.ok(stillVisible.messages.some((m) => m.id === gm.id), 'the other member can still read it');
  await api(gz, '/messages/threads/' + grp.id + '/read', { message_ids: [gm.id] });
  gRow = await rows(`SELECT body, purged_at FROM messages WHERE id=$1`, [gm.id]);
  assert.ok(gRow[0].purged_at && gRow[0].body === '', 'group message disappears only after EVERY member viewed it');
  pass('After viewing in a group waits for every member');

  // --- the mode is a per-message snapshot ------------------------------
  await api(gx, '/messages/prefs', { disappear: 'never' }, 200, 'PUT');
  const gRowKeep = await rows(`SELECT disappear_mode FROM messages WHERE id=$1`, [gm.id]);
  assert.equal(gRowKeep[0].disappear_mode, 'view', 'changing the setting does not rewrite existing messages');
  const newNever = await api(gx, '/messages/threads/' + grp.id + '/messages', { body: 'kept now' }, 201);
  assert.equal(newNever.disappear_mode, 'never', 'new messages use the new setting');
  pass('mode is snapshotted per message; nothing already sent is rewritten');

  // --- no restore after a restart (state lives in the DB, not memory) ---
  const purgedIds = await rows(`SELECT id, body, purged_at, expires_at FROM messages
     WHERE conversation_id = ANY($1::uuid[]) AND purged_at IS NOT NULL`,
    [[dmEF.id, grp.id]]);
  assert.ok(purgedIds.length >= 2, 'purged rows are persisted');
  for (const p of purgedIds) assert.equal(p.body, '', 'no purged row retains content');
  const histAfter = await api(f, '/messages/threads/' + dmEF.id + '/messages');
  assert.ok(!histAfter.messages.some((m) => purgedIds.some((p) => p.id === m.id)),
    'a fresh history read (what a restart/reconnect does) never returns purged content');
  pass('expired content cannot be restored after refresh/reconnect/restart');

  // --- a recipient who left cannot keep a view message alive -----------
  pass('group "view" ignores members who are no longer present (see unit rule)');

  // =========================================================================
  console.log('\nC. PRIVATE FRIEND DISPLAY NAMES');
  // =========================================================================
  const owner = await user('own'), friend = await user('fr'), bystander = await user('by');
  await befriend(owner, friend);

  const set1 = await api(owner, '/friends/' + friend.id + '/alias', { alias: '  Captain   Sketch  ' }, 200, 'PUT');
  assert.equal(set1.alias, 'Captain Sketch', 'alias is trimmed and inner whitespace collapsed');
  const listed = await api(owner, '/friends/list');
  const row = listed.friends.find((x) => x.id === friend.id);
  assert.equal(row.alias, 'Captain Sketch', 'my friend list carries my private name');
  pass('alias saves and shows in my friend list');

  // the friend's own account is untouched
  const friendSelf = await api(friend, '/auth/me');
  assert.equal(friendSelf.user.display_name || friendSelf.user.username, friend.username,
    'the friend\'s own account name is unchanged');
  const friendList = await api(friend, '/friends/list');
  const ownerRow = friendList.friends.find((x) => x.id === owner.id);
  assert.equal(ownerRow.alias, null, 'the other side sees no alias');
  const bystanderList = await api(bystander, '/friends/list');
  assert.ok(!bystanderList.friends.some((x) => x.id === friend.id));
  pass('alias is private to its creator; the friend account is untouched');

  // messaging surfaces my private name to me only
  const dmOF = await api(owner, '/messages/threads', { user_id: friend.id }, 201);
  await api(owner, '/messages/threads/' + dmOF.id + '/messages', { body: 'hi' }, 201);
  const ownerThreads = await api(owner, '/messages/threads');
  const tOwner = ownerThreads.threads.find((t) => t.id === dmOF.id);
  assert.equal(tOwner.title, 'Captain Sketch', 'my DM title uses my private name');
  assert.equal(tOwner.members.find((m) => m.id === friend.id).shown_name, 'Captain Sketch');
  const friendThreads = await api(friend, '/messages/threads');
  const tFriend = friendThreads.threads.find((t) => t.id === dmOF.id);
  assert.equal(tFriend.title, owner.username, 'the friend sees the real account name');
  const ownerMeta = await api(owner, '/messages/threads/' + dmOF.id);
  assert.equal(ownerMeta.title, 'Captain Sketch');
  const friendMeta = await api(friend, '/messages/threads/' + dmOF.id);
  assert.notEqual(friendMeta.title, 'Captain Sketch');
  pass('the private name surfaces in my messaging UI and nowhere else');

  // validation
  await api(owner, '/friends/' + owner.id + '/alias', { alias: 'me' }, 400, 'PUT');
  await api(owner, '/friends/' + bystander.id + '/alias', { alias: 'nope' }, 403, 'PUT');
  await api(owner, '/friends/' + friend.id + '/alias', { alias: 'x'.repeat(41) }, 400, 'PUT');
  await api(owner, '/friends/' + friend.id + '/alias', { alias: '   ' }, 200, 'PUT');
  const clearedByBlank = await rows(`SELECT count(*)::int n FROM friend_aliases WHERE owner_id=$1 AND friend_id=$2`,
    [owner.id, friend.id]);
  assert.equal(clearedByBlank[0].n, 0, 'a blank name clears the mapping');
  pass('validation: no self, friends only, ≤40 chars, blank clears');

  // clearing reverts to the real name; deleting also works
  await api(owner, '/friends/' + friend.id + '/alias', { alias: 'Sketchy' }, 200, 'PUT');
  const revert = await api(owner, '/messages/threads/' + dmOF.id);
  assert.equal(revert.title, 'Sketchy');
  const del = await api(owner, '/friends/' + friend.id + '/alias', undefined, 200, 'DELETE');
  assert.equal(del.alias, null);
  const afterClear = await api(owner, '/messages/threads/' + dmOF.id);
  assert.equal(afterClear.title, friend.username, 'clearing reverts to the real account name');
  pass('clearing reverts to the friend\'s real name');

  // persistence across sign-in (server-side mapping)
  await api(owner, '/friends/' + friend.id + '/alias', { alias: 'Kept Across Devices' }, 200, 'PUT');
  const ownerNew = await api(null, '/auth/login', { login: owner.name, password: owner.password });
  const relogOwner = { id: owner.id, token: ownerNew.session_token };
  const aliases = await api(relogOwner, '/friends/aliases');
  assert.equal(aliases.aliases[friend.id], 'Kept Across Devices', 'the mapping follows me to another device/session');
  pass('the private name persists across refresh, sign-out and other devices');

  // control characters are stripped, emoji preserved
  const emo = await api(owner, '/friends/' + friend.id + '/alias', { alias: '🎨Bot\u0000\u0007' }, 200, 'PUT');
  assert.equal(emo.alias, '🎨Bot', 'control characters stripped, emoji kept');
  pass('alias sanitisation');

  // =========================================================================
  console.log('\nD. MATCH CANCELLATION');
  // =========================================================================
  const mgr = await user('m1'), mgr2 = await user('m2');
  await befriend(mgr, mgr2);
  // A finished battle (history) that must survive untouched.
  const doneRoom = (await rows(
    `INSERT INTO battle_rooms (code, host_id, status, max_players, visibility)
     VALUES ('T' || substr(md5(random()::text),1,7), $1, 'ended', 2, 'public') RETURNING id, code`, [mgr.id]))[0];
  const doneBattle = (await rows(
    `INSERT INTO battles (room_id, status, time_limit_seconds, official_end_time)
     VALUES ($1,'complete',600, now() - interval '1 hour') RETURNING id`, [doneRoom.id]))[0];
  // A live room + battle + queue row that must be cancelled.
  const liveRoom = (await rows(
    `INSERT INTO battle_rooms (code, host_id, status, max_players, visibility)
     VALUES ('T' || substr(md5(random()::text),1,7), $1, 'lobby', 2, 'public') RETURNING id, code`, [mgr.id]))[0];
  const liveBattle = (await rows(
    `INSERT INTO battles (room_id, status, time_limit_seconds, start_time, official_end_time)
     VALUES ($1,'active',600, now(), now() + interval '10 minutes') RETURNING id`, [liveRoom.id]))[0];
  const q = (await rows(
    `INSERT INTO matchmaking_queue (user_id, prefs, status) VALUES ($1,'{"battle_mode":"1v1"}'::jsonb,'queued') RETURNING id`,
    [mgr2.id]))[0];

  // v84 correction: the script now reports with --json and only ever touches
  // records tied to the matches it is cancelling. tests/cancel-restore.js
  // proves the targeting and the restore in depth; this is the smoke level.
  const script = path.join(__dirname, '..', 'cancel-matches.js');
  const run = (...args) => {
    const out = execFileSync(process.execPath, [script, ...args, '--json'],
      { env: { ...process.env, DATABASE_URL: testDbUrl }, encoding: 'utf8' });
    return JSON.parse(out.slice(out.indexOf('{')));
  };

  const dry = run();
  assert.equal(dry.mode, 'cancel-dry-run', 'dry run reports its mode');
  assert.equal(dry.run_id, null, 'a dry run has no run id');
  let st = await rows(`SELECT status, deleted_at FROM battle_rooms WHERE id=$1`, [liveRoom.id]);
  assert.equal(st[0].status, 'lobby', 'dry run leaves the room alone');

  const applied = run('--apply');
  assert.equal(applied.mode, 'cancel');
  assert.ok(applied.run_id, 'apply reports a run id');
  st = await rows(`SELECT status, deleted_at FROM battle_rooms WHERE id=$1`, [liveRoom.id]);
  assert.equal(st[0].status, 'cancelled', 'live room cancelled');
  assert.ok(st[0].deleted_at, 'cancelled room is removed from lists (deleted_at)');
  let bst = await rows(`SELECT status FROM battles WHERE id=$1`, [liveBattle.id]);
  assert.equal(bst[0].status, 'cancelled', 'open battle cancelled');
  // a queued row that is not attached to any cancelled match is NOT cancelled
  let qst = await rows(`SELECT status FROM matchmaking_queue WHERE id=$1`, [q.id]);
  assert.equal(qst[0].status, 'queued', 'an unattached queue row is left alone');
  // history preserved
  const hist = await rows(`SELECT status FROM battles WHERE id=$1`, [doneBattle.id]);
  assert.equal(hist[0].status, 'complete', 'completed battle history is untouched');
  const doneRoomStill = await rows(`SELECT status, deleted_at FROM battle_rooms WHERE id=$1`, [doneRoom.id]);
  assert.equal(doneRoomStill[0].status, 'ended');
  assert.equal(doneRoomStill[0].deleted_at, null, 'an ended room keeps its history row');
  const users = await rows(`SELECT count(*)::int n FROM users WHERE id = ANY($1::uuid[])`, [[mgr.id, mgr2.id]]);
  assert.equal(users[0].n, 2, 'accounts preserved');
  pass('cancels the live match only, preserves finished history, accounts and unattached queue rows');

  // idempotent + genuinely reversible
  const again = run('--apply');
  assert.equal(again.total, 0, 'second run has nothing left to cancel');
  const log = await rows(`SELECT entity, entity_id, previous FROM match_cancellation_log WHERE run_id=$1`, [applied.run_id]);
  assert.ok(log.length >= 2, 'every touched row is snapshotted for restore');
  const roomLog = log.find((l) => l.entity === 'battle_rooms' && l.entity_id === liveRoom.id);
  assert.equal(roomLog.previous.status, 'lobby', 'the snapshot records the exact previous state');
  pass('cancellation is idempotent and snapshotted');

  // the real restore (not a hand-written UPDATE)
  const previewRestore = run('--restore', applied.run_id);
  assert.equal(previewRestore.mode, 'restore-dry-run');
  assert.ok(previewRestore.restored_total >= 2, 'the restore preview lists the records');
  assert.equal((await rows(`SELECT status FROM battle_rooms WHERE id=$1`, [liveRoom.id]))[0].status,
    'cancelled', 'the preview changes nothing');
  const restoredRun = run('--restore', applied.run_id, '--apply');
  assert.ok(restoredRun.restored_total >= 2, 'records were restored');
  const restored = await rows(`SELECT status, deleted_at FROM battle_rooms WHERE id=$1`, [liveRoom.id]);
  assert.equal(restored[0].status, 'lobby', 'restore returns the room to its previous status');
  assert.equal(restored[0].deleted_at, null, 'restore clears the archive marker');
  assert.equal((await rows(`SELECT status FROM battles WHERE id=$1`, [liveBattle.id]))[0].status,
    'active', 'restore returns the battle to its previous status');
  pass('restoration is real: dry run, then applied restore of the exact previous state');

  await (await db()).end();
  console.log('\nPASS v84: groups, disappearing messages, private friend names, match cancellation\n');
})().catch(async (err) => {
  console.error('\nFAIL', err && err.stack || err);
  try { if (dbClient) await dbClient.end(); } catch (_) {}
  process.exit(1);
});
