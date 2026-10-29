'use strict';
// Chat API integration suite: friends-only threads, server fan-out, durable
// per-recipient receipts, unread state, block enforcement, groups, cursor paging.
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const base = process.env.AA_MESSAGES_TEST_BASE_URL || 'http://127.0.0.1:3000';
const testDbUrl = process.env.AA_MESSAGES_TEST_DATABASE_URL || '';
function assertDedicatedTestDb() {
  if (!testDbUrl) throw new Error('Set AA_MESSAGES_TEST_DATABASE_URL to the isolated local test database.');
  const loopback = (host) => ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host.toLowerCase());
  const apiHost = new URL(base).hostname;
  const dbUrl = new URL(testDbUrl);
  const dbName = decodeURIComponent(dbUrl.pathname.split('/').filter(Boolean).pop() || '');
  if (!loopback(apiHost) || !loopback(dbUrl.hostname)) throw new Error('Refusing to run message tests against a non-local API or database.');
  if (!/(?:^|[_-])test(?:ing)?(?:$|[_-])/i.test(dbName)) throw new Error('Refusing to run message tests against a database not named as a test database.');
}
async function dbRows(sql, values = []) {
  const { Client } = require('pg');
  const c = new Client({ connectionString: testDbUrl });
  await c.connect();
  try { return (await c.query(sql, values)).rows; }
  finally { await c.end(); }
}
async function messageStatus(u, threadId, messageId) {
  const d = await api(u, '/messages/threads/' + threadId + '/messages');
  const m = d.messages.find((x) => x.id === messageId);
  if (!m) throw new Error('Message not found in sender history: ' + messageId);
  return m.delivery_status;
}
async function api(u, path, body, status = 200, method = body === undefined ? 'GET' : 'POST') {
  const r = await fetch(base + '/api' + path, {
    method, headers: { 'Content-Type': 'application/json', ...(u ? { Authorization: 'Bearer ' + u.token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let d = null; try { d = await r.json(); } catch (_) {}
  if (status && r.status !== status) throw new Error(path + ' → ' + r.status + ' ' + JSON.stringify(d));
  return d;
}
async function user() {
  const name = 'ms_' + randomBytes(5).toString('hex'), password = 'MessagesTest123!';
  const d = await api(null, '/auth/register', { username: name, email: name + '@example.test', password }, 201);
  const login = await api(null, '/auth/login', { login: name, password });
  return { id: d.user.id, token: login.session_token, name };
}
async function anotherDevice(u) {
  const login = await api(null, '/auth/login', { login: u.name, password: 'MessagesTest123!' });
  return { ...u, token: login.session_token };
}
async function befriend(x, y) {
  await api(x, '/friends/request', { user_id: y.id }, 201);
  const fr = await api(y, '/friends');
  const rid = (fr.incoming || []).find((r) => r.user_id === x.id).id;
  await api(y, '/friends/requests/' + rid + '/accept', {}, 200);
}
(async () => {
  // These tests use unique test users and never truncate/clear existing rows.
  // The test server and this DB connection must use the same isolated *_test
  // database; this suite only reads receipt/notif rows and inserts its own
  // test-user block fixture. Production/dev databases fail the name guard.
  assertDedicatedTestDb();
  const a = await user(), b = await user(), stranger = await user();
  const bDevice2 = await anotherDevice(b); // same recipient account, separate authenticated session

  // strangers cannot start a DM
  await api(a, '/messages/threads', { user_id: stranger.id }, 403);

  await befriend(a, b);

  // DM lifecycle: create once, same thread on reopen (unique per pair)
  const t1 = await api(a, '/messages/threads', { user_id: b.id }, 201);
  const t2 = await api(b, '/messages/threads', { user_id: a.id }, 201);
  assert.equal(t1.id, t2.id, 'one DM thread per pair');

  // validation
  await api(a, '/messages/threads/' + t1.id + '/messages', { body: '' }, 400);
  await api(a, '/messages/threads/' + t1.id + '/messages', { body: 'x'.repeat(4001) }, 400);

  // Offline/pending means one tick; fetching or seeing a notification alone
  // must not fabricate delivery or read receipts.
  const sent = await api(a, '/messages/threads/' + t1.id + '/messages', { body: 'hello from a' }, 201);
  assert.equal(sent.delivery_status, 'sent');
  let list = await api(b, '/messages/threads');
  assert.equal(list.threads[0].unread, 1, 'unacknowledged recipient message is unread');
  const page = await api(b, '/messages/threads/' + t1.id + '/messages');
  assert.equal(page.messages.length, 1);
  assert.equal(page.messages[0].body, 'hello from a');
  list = await api(b, '/messages/threads');
  assert.equal(list.threads[0].unread, 1, 'history fetch alone does not mark a message read');
  assert.equal(await messageStatus(a, t1.id, sent.id), 'sent', 'REST delivery without a client ACK is still pending');
  const selfAck = await api(a, '/messages/threads/' + t1.id + '/read', { message_ids: [sent.id] });
  assert.equal(selfAck.updated, 0, 'a sender cannot acknowledge their own message as read');
  assert.equal(await messageStatus(a, t1.id, sent.id), 'sent');
  await api(stranger, '/messages/threads/' + t1.id + '/receipts/delivered', { message_ids: [sent.id] }, 404);

  const delivered = await api(bDevice2, '/messages/threads/' + t1.id + '/receipts/delivered', { message_ids: [sent.id] });
  assert.equal(delivered.updated, 1);
  assert.equal(await messageStatus(a, t1.id, sent.id), 'delivered');
  list = await api(b, '/messages/threads');
  assert.equal(list.threads[0].unread, 1, 'delivery does not imply read');
  const dmRecipients = await dbRows(`SELECT recipient_id FROM message_receipts WHERE message_id=$1`, [sent.id]);
  assert.deepEqual(dmRecipients.map((r) => r.recipient_id), [b.id], 'receipt row is bound to the DM recipient');
  const storedDelivery = (await dbRows(`SELECT delivered_at, read_at FROM message_receipts WHERE message_id=$1 AND recipient_id=$2`, [sent.id, b.id]))[0];
  assert.ok(storedDelivery.delivered_at);
  assert.equal(storedDelivery.read_at, null);
  const deliveredAgain = await api(bDevice2, '/messages/threads/' + t1.id + '/receipts/delivered', { message_ids: [sent.id] });
  assert.equal(deliveredAgain.updated, 0, 'duplicate delivery ACK is idempotent');
  const sameDelivery = (await dbRows(`SELECT delivered_at, read_at FROM message_receipts WHERE message_id=$1 AND recipient_id=$2`, [sent.id, b.id]))[0];
  assert.equal(sameDelivery.delivered_at.getTime(), storedDelivery.delivered_at.getTime());

  const read = await api(bDevice2, '/messages/threads/' + t1.id + '/read', { message_ids: [sent.id] });
  assert.equal(read.updated, 1);
  assert.equal(await messageStatus(a, t1.id, sent.id), 'read');
  list = await api(b, '/messages/threads');
  assert.equal(list.threads[0].unread, 0, 'only explicit read ACK clears unread state');
  const storedRead = (await dbRows(`SELECT delivered_at, read_at FROM message_receipts WHERE message_id=$1 AND recipient_id=$2`, [sent.id, b.id]))[0];
  const readAgain = await api(bDevice2, '/messages/threads/' + t1.id + '/read', { message_ids: [sent.id] });
  assert.equal(readAgain.updated, 0, 'duplicate read ACK is idempotent');
  const sameRead = (await dbRows(`SELECT delivered_at, read_at FROM message_receipts WHERE message_id=$1 AND recipient_id=$2`, [sent.id, b.id]))[0];
  assert.equal(sameRead.read_at.getTime(), storedRead.read_at.getTime());

  // Persistent message notification does not itself update receipt state.
  const notif = await dbRows(`SELECT payload FROM notifications WHERE user_id=$1 AND type='message'`, [b.id]);
  assert.equal(notif.length, 1);
  assert.equal(notif[0].payload.thread_id, t1.id);

  // non-members cannot read or write
  await api(stranger, '/messages/threads/' + t1.id + '/messages', undefined, 404);
  await api(stranger, '/messages/threads/' + t1.id + '/messages', { body: 'nope' }, 404);

  // groups: members must be friends of the creator
  await api(a, '/messages/threads/group', { name: 'crew', member_ids: [b.id, stranger.id] }, 403);
  await befriend(a, stranger);
  const g = await api(a, '/messages/threads/group', { name: 'crew', member_ids: [b.id, stranger.id] }, 201);
  const crossThreadAck = await api(b, '/messages/threads/' + g.id + '/read', { message_ids: [sent.id] });
  assert.equal(crossThreadAck.updated, 0, 'a receipt for another conversation is ignored without changing that message');
  assert.equal(await messageStatus(a, t1.id, sent.id), 'read');
  const groupMessage = await api(a, '/messages/threads/' + g.id + '/messages', { body: 'welcome crew' }, 201);
  const groupRecipients = await dbRows(`SELECT recipient_id FROM message_receipts WHERE message_id=$1 ORDER BY recipient_id`, [groupMessage.id]);
  assert.deepEqual(groupRecipients.map((r) => r.recipient_id).sort(), [b.id, stranger.id].sort(), 'group receipts are bound to every other member');
  for (const m of [b, stranger]) {
    const l = await api(m, '/messages/threads');
    assert.equal(l.threads.find((t) => t.id === g.id).unread, 1, 'group fan-out unread');
  }
  assert.equal(await messageStatus(a, g.id, groupMessage.id), 'sent', 'offline group members keep the aggregate pending');
  await api(b, '/messages/threads/' + g.id + '/receipts/delivered', { message_ids: [groupMessage.id] });
  assert.equal(await messageStatus(a, g.id, groupMessage.id), 'sent', 'group is not delivered until every recipient ACKs');
  await api(stranger, '/messages/threads/' + g.id + '/receipts/delivered', { message_ids: [groupMessage.id] });
  assert.equal(await messageStatus(a, g.id, groupMessage.id), 'delivered');
  await api(b, '/messages/threads/' + g.id + '/read', { message_ids: [groupMessage.id] });
  assert.equal(await messageStatus(a, g.id, groupMessage.id), 'delivered', 'one group read is not an all-read receipt');
  await api(stranger, '/messages/threads/' + g.id + '/read', { message_ids: [groupMessage.id] });
  assert.equal(await messageStatus(a, g.id, groupMessage.id), 'read');

  // block kills sending (server-enforced), existing thread included
  await dbRows(`INSERT INTO blocks (blocker_id, blocked_id) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING blocker_id`, [b.id, a.id]);
  await api(a, '/messages/threads/' + t1.id + '/messages', { body: 'still there?' }, 403);
  await api(b, '/messages/threads/' + t1.id + '/messages', { body: 'blocked reply' }, 403);

  // cursor paging: >50 messages page with has_more
  for (let i = 0; i < 55; i++) await api(stranger, '/messages/threads/' + g.id + '/messages', { body: 'm' + i }, 201);
  const pg1 = await api(b, '/messages/threads/' + g.id + '/messages');
  assert.equal(pg1.messages.length, 50);
  assert.equal(pg1.has_more, true);
  const pg2 = await api(b, '/messages/threads/' + g.id + '/messages?before=' + encodeURIComponent(pg1.next_before));
  assert.ok(pg2.messages.length >= 6);
  assert.ok(new Date(pg2.messages[pg2.messages.length - 1].created_at) < new Date(pg1.messages[0].created_at));

  console.log('PASS messages + receipts: friends-only DMs, one thread per pair, validation, offline sent state, ' +
    'explicit delivered/read receipts, duplicate/idempotent ACKs, second-device persistence, group aggregation, ' +
    'notifications, non-member 404s, block enforcement, cursor paging');
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
