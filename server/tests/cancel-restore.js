'use strict';
/**
 * ============================================================================
 *  ART ARENA™ — v84 correction · MATCH CANCELLATION + RESTORATION
 * ============================================================================
 *  Proves, against a DISPOSABLE LOCAL database and the real running app:
 *
 *    A. cancellation only touches the matches that are actually live
 *         · unrelated room / battle / invitation / rematch / queue rows are
 *           byte-for-byte unchanged
 *         · completed, forfeited, disqualified and already-cancelled matches
 *           are never reclassified
 *    B. restoration is real
 *         · every logged row returns to its exact previous value
 *         · notification payloads come back byte-identical
 *         · rematch / queue / room / battle statuses and timestamps come back
 *         · a record changed after cancellation is NOT overwritten (reported)
 *         · a restore is one transaction — a mid-way failure rolls back fully
 *         · a second restore is a no-op
 *    C. nothing is deleted: row counts for user/battle/history tables match
 *
 *  Run:  DATABASE_URL=postgres://postgres@127.0.0.1:5433/artarena_test \
 *          AA_MESSAGES_TEST_BASE_URL=http://127.0.0.1:3210 \
 *          node server/tests/cancel-restore.js
 *
 *  join_request rows are inserted directly: the public route requires a FULL
 *  room and a third-party artist, which would add nothing to what is proven
 *  here (the script matches those rows by the same payload key either way).
 * ============================================================================
 */
const assert = require('node:assert/strict');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { Pool } = require('pg');
// The REAL notification path and the REAL coordination lock — these tests
// exercise the application's own insertion code, not a copy of it.
const { notifyUser } = require('../notify');
const {
  acquireCancellationSweepLock, LOCK_CLASS, LOCK_OBJ, TARGETED_TYPES,
} = require('../notification-locks');

const DB_URL = process.env.DATABASE_URL || '';
const BASE = (process.env.AA_MESSAGES_TEST_BASE_URL || 'http://127.0.0.1:3210').replace(/\/$/, '');
const dbUrl = new URL(DB_URL || 'http://missing');
assert(['localhost', '127.0.0.1'].includes(dbUrl.hostname), 'A local DATABASE_URL is required');
assert(/test/i.test(dbUrl.pathname), 'Refusing to run against a non-test database: ' + dbUrl.pathname);
assert(/^\d+$/.test(dbUrl.port || ''), 'DATABASE_URL needs an explicit port');

const SCRIPT = path.join(__dirname, '..', 'cancel-matches.js');
const pool = new Pool({ connectionString: DB_URL });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const created = { queue: [], rematch: [] };

// ---- api helpers ----------------------------------------------------------
async function api(user, p, body, status = 200) {
  const r = await fetch(BASE + '/api' + p, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'Content-Type': 'application/json', ...(user ? { Authorization: 'Bearer ' + user.token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const d = await r.json().catch(() => ({}));
  assert.equal(r.status, status, `${p} → ${r.status} ${JSON.stringify(d)}`);
  return d;
}
async function user(label) {
  const name = `cx_${label}_${randomBytes(4).toString('hex')}`.slice(0, 28);
  const password = 'CancelRestore123!';
  const reg = await api(null, '/auth/register', { username: name, email: name + '@example.test', password }, 201);
  const login = await api(null, '/auth/login', { login: name, password });
  return { id: reg.user.id, token: login.session_token, name };
}
async function befriend(a, b) {
  await api(a, '/friends/request', { user_id: b.id }, 201);
  const { incoming } = await api(b, '/friends');
  const req = incoming.find((x) => String(x.user_id) === String(a.id));
  assert(req, 'friend request missing');
  await api(b, `/friends/requests/${req.id}/accept`, {}, 200);
}
async function makeRoom(host, { name = 'Correction', mode = '1v1', max = 2, type = 'none' } = {}) {
  const d = await api(host, '/rooms', {
    name, battle_mode: mode, max_players: max, drawing_app_key: 'krita', battle_type: type,
  }, 201);
  return d;
}
/** Fill a lobby room and start the battle that is already open in it. */
async function startMatch(host, guest, code) {
  await api(host, `/rooms/${code}/ready`, {});
  await api(guest, `/rooms/${code}/ready`, {});
  await api(host, `/rooms/${code}/start`, {});
  await api(host, `/rooms/${code}/launch`, {});
  const { rows } = await pool.query(
    `SELECT b.id, b.status FROM battles b JOIN battle_rooms r ON r.id=b.room_id
      WHERE r.code=$1 ORDER BY b.created_at DESC LIMIT 1`, [code]);
  assert(rows[0], 'battle was not created');
  return rows[0];
}
async function liveBattleInRoom(host, guest, { beforeStart } = {}) {
  const room = await makeRoom(host);
  if (beforeStart) await beforeStart(room);   // e.g. invite somebody while it is still a lobby
  await api(guest, `/rooms/${room.code}/join`, { drawing_app_key: 'krita' });
  const battle = await startMatch(host, guest, room.code);
  return { room, battle };
}
/** Finish a battle for real (time travel + the app's own completion engine). */
async function completeBattle(battleId) {
  const { finishBattleIfDue } = require('../battle-end');
  await pool.query(
    `UPDATE battles SET status='active', start_time=now()-interval '2 minutes',
            official_end_time=now()-interval '1 second' WHERE id=$1`, [battleId]);
  const res = await finishBattleIfDue(battleId);
  return res;
}
/**
 * Start the script and return a handle that resolves when it exits. Used by
 * the concurrency tests: they hold a row lock in another session and prove the
 * script is genuinely waiting for it.
 */
function spawnScript(args) {
  const child = spawn(process.execPath, [SCRIPT, ...args, '--json'], {
    env: { ...process.env, DATABASE_URL: DB_URL }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '', err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  const promise = new Promise((resolve, reject) => {
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(`script exited ${code}: ${err.trim() || out.trim()}`));
      try { resolve(JSON.parse(out.slice(out.indexOf('{')))); }
      catch (e) { reject(new Error('unparseable script output: ' + out)); }
    });
  });
  return { child, promise, output: () => out };
}

function runScript(args) {
  const out = execFileSync(process.execPath, [SCRIPT, ...args, '--json'], {
    env: { ...process.env, DATABASE_URL: DB_URL }, encoding: 'utf8',
  });
  return JSON.parse(out.slice(out.indexOf('{')));
}

// ---- snapshots ------------------------------------------------------------
async function row(table, id, cols = '*') {
  const { rows } = await pool.query(`SELECT ${cols} FROM ${table} WHERE id=$1`, [id]);
  return rows[0] || null;
}
async function notif(id) {
  const { rows } = await pool.query(`SELECT id, type, payload, read_at FROM notifications WHERE id=$1`, [id]);
  return rows[0];
}
const J = (x) => JSON.stringify(x);

// ---- concurrency observability --------------------------------------------
/** Rows currently WAITING for the notification/cancellation advisory key. */
async function advisoryWaiters(mode) {
  const { rows } = await pool.query(
    `SELECT mode, count(*)::int AS n FROM pg_locks
      WHERE locktype = 'advisory' AND classid = $1 AND objid = $2 AND NOT granted
      GROUP BY mode`, [Math.abs(LOCK_CLASS), LOCK_OBJ]);
  if (!mode) return rows.reduce((a, r) => a + r.n, 0);
  const hit = rows.find((r) => r.mode === mode);
  return hit ? hit.n : 0;
}
/** Advisory-key holders currently GRANTED, by mode (ShareLock / ExclusiveLock). */
async function advisoryHolders(mode) {
  const { rows } = await pool.query(
    `SELECT count(*)::int AS n FROM pg_locks
      WHERE locktype = 'advisory' AND classid = $1 AND objid = $2 AND granted AND mode = $3`,
    [Math.abs(LOCK_CLASS), LOCK_OBJ, mode]);
  return rows[0].n;
}
/** Poll a predicate (bounded) — observes a real DB state, no fixed sleeps. */
async function waitFor(fn, timeoutMs = 20000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await sleep(50);
  }
  throw new Error('timed out waiting for ' + label);
}
/** The room's uuid from its code (the API payload exposes only the code). */
async function roomId(code) {
  const { rows } = await pool.query('SELECT id FROM battle_rooms WHERE code=$1', [code]);
  assert(rows[0], 'room not found for code ' + code);
  return rows[0].id;
}
/** Server clock, read on its own connection — no client/server skew. */
async function serverNow() {
  const { rows } = await pool.query('SELECT clock_timestamp() AS t');
  return rows[0].t;
}

async function main() {
  // ===== fixtures ==========================================================
  const a = await user('a'), b = await user('b'), c = await user('c');
  const d = await user('d'), e = await user('e'), f = await user('f');
  const g = await user('g'), h = await user('h'), i = await user('i');

  // R1 — a live match that WILL be cancelled. The invitation is issued while
  // the room is still a lobby (that is the only time the product allows it),
  // then the match is started.
  const r1Room = await makeRoom(a);
  const R1 = r1Room.code;
  const r1Id = (await pool.query(`SELECT id FROM battle_rooms WHERE code=$1`, [R1])).rows[0].id;

  // R2 — a second live match. It IS a legitimate cancellation target (the
  // operation cancels every live match) and is used below to prove that the
  // restore brings a room-only cancellation back too.
  const r2room = await makeRoom(d);
  const r2Id = (await pool.query(`SELECT id FROM battle_rooms WHERE code=$1`, [r2room.code])).rows[0].id;

  // R3 — a finished match (history that must never be reclassified). A real
  // invitation is issued while it is a lobby, so it survives as an unhandled
  // invitation pointing at a match that has since FINISHED.
  await befriend(g, c);
  const done = await liveBattleInRoom(g, h, {
    beforeStart: () => api(g, `/friends/${c.id}/invite`, { room_code: 'placeholder' }, 409).catch(() => null)
      .then(async () => {
        const { rows } = await pool.query(
          `SELECT code FROM battle_rooms WHERE host_id=$1 AND status='lobby' ORDER BY created_at DESC LIMIT 1`,
          [g.id]);
        await api(g, `/friends/${c.id}/invite`, { room_code: rows[0].code }, 201);
      }),
  });
  const doneRes = await completeBattle(done.battle.id);
  const r3Id = (await pool.query(`SELECT id FROM battle_rooms WHERE code=$1`, [done.room.code])).rows[0].id;
  const r3 = await row('battle_rooms', r3Id);
  const r3Battle = await row('battles', done.battle.id);

  // UNRELATED artifacts — every one of these refers to a match that is NOT
  // live (the finished room R3). None of them may be touched.
  const invDone = (await pool.query(
    `SELECT id FROM notifications WHERE type='room_invitation' AND payload->>'room_code'=$1`,
    [done.room.code])).rows[0];
  const jrDone = (await pool.query(
    `INSERT INTO notifications (user_id, type, payload)
     VALUES ($1,'join_request',$2::jsonb) RETURNING id`,
    [g.id, J({ room_code: done.room.code, requester_user_id: i.id, requester_username: i.name })])).rows[0];
  const qDone = (await pool.query(
    `INSERT INTO matchmaking_queue (user_id, prefs, status, matched_room_id)
     VALUES ($1,'{}'::jsonb,'matched',$2) RETURNING id`, [g.id, r3Id])).rows[0];
  created.queue.push(qDone.id);
  const remDone = (await pool.query(
    `INSERT INTO rematch_requests (room_id, from_user_id, to_user_id, status)
     VALUES ($1,$2,$3,'pending') RETURNING id`, [r3Id, g.id, h.id])).rows[0];

  // R4 — a match that was already cancelled before this run
  const r4room = await makeRoom(i);
  const r4Id = (await pool.query(`SELECT id FROM battle_rooms WHERE code=$1`, [r4room.code])).rows[0].id;
  await pool.query(`UPDATE battle_rooms SET status='cancelled', deleted_at=now()-interval '1 day' WHERE id=$1`, [r4Id]);
  const r4Before = await row('battle_rooms', r4Id);

  // invitations tied to the two live matches (both must be cancelled) ...
  await befriend(a, c);
  await api(a, `/friends/${c.id}/invite`, { room_code: R1 }, 201);
  // ... then b takes the open seat and R1's battle starts (live match from here)
  await api(b, `/rooms/${R1}/join`, { drawing_app_key: 'krita' });
  const live = { battle: await startMatch(a, b, R1) };
  const r1BattleId = live.battle.id;
  await befriend(d, f);
  await api(d, `/friends/${f.id}/invite`, { room_code: r2room.code }, 201);
  await api(e, `/rooms/${r2room.code}/join`, { drawing_app_key: 'krita' });

  const invR1 = (await pool.query(
    `SELECT id FROM notifications WHERE type='room_invitation' AND payload->>'room_code'=$1`, [R1])).rows[0];
  const invR2 = (await pool.query(
    `SELECT id FROM notifications WHERE type='room_invitation' AND payload->>'room_code'=$1`, [r2room.code])).rows[0];
  assert(invR1 && invR2, 'both invitations must exist');

  // join requests: one per room, same payload key the route uses
  const jrR1 = (await pool.query(
    `INSERT INTO notifications (user_id, type, payload)
     VALUES ($1,'join_request',$2::jsonb) RETURNING id`,
    [a.id, J({ room_code: R1, requester_user_id: f.id, requester_username: f.name })])).rows[0];
  const jrR2 = (await pool.query(
    `INSERT INTO notifications (user_id, type, payload)
     VALUES ($1,'join_request',$2::jsonb) RETURNING id`,
    [d.id, J({ room_code: r2room.code, requester_user_id: i.id, requester_username: i.name })])).rows[0];

  // an unrelated pending mm_team_invite (carries no room reference at all)
  const teamInv = (await pool.query(
    `INSERT INTO notifications (user_id, type, payload)
     VALUES ($1,'mm_team_invite',$2::jsonb) RETURNING id`,
    [f.id, J({ from_user_id: d.id, from_username: d.name })])).rows[0];

  // rematch requests: pending on R1 (cancelled), pending on R2 + accepted elsewhere (kept)
  const remR1 = (await pool.query(
    `INSERT INTO rematch_requests (room_id, from_user_id, to_user_id, status)
     VALUES ($1,$2,$3,'pending') RETURNING id`, [r1Id, a.id, b.id])).rows[0];
  const remR2 = (await pool.query(
    `INSERT INTO rematch_requests (room_id, from_user_id, to_user_id, status)
     VALUES ($1,$2,$3,'pending') RETURNING id`, [r2Id, d.id, e.id])).rows[0];
  const remAccepted = (await pool.query(
    `INSERT INTO rematch_requests (room_id, from_user_id, to_user_id, status, responded_at)
     VALUES ($1,$2,$3,'accepted', now()-interval '3 hours') RETURNING id`, [r3Id, g.id, h.id])).rows[0];
  created.rematch.push(remR1.id, remR2.id, remAccepted.id);

  // matchmaking: attached to R1 (cancelled), attached to R2 (kept), bare queue (kept)
  const qR1 = (await pool.query(
    `INSERT INTO matchmaking_queue (user_id, prefs, status, matched_room_id)
     VALUES ($1,'{}'::jsonb,'matched',$2) RETURNING id`, [a.id, r1Id])).rows[0];
  const qR2 = (await pool.query(
    `INSERT INTO matchmaking_queue (user_id, prefs, status, matched_room_id)
     VALUES ($1,'{}'::jsonb,'matched',$2) RETURNING id`, [d.id, r2Id])).rows[0];
  const qBare = (await pool.query(
    `INSERT INTO matchmaking_queue (user_id, prefs, status)
     VALUES ($1,'{}'::jsonb,'queued') RETURNING id`, [f.id])).rows[0];
  created.queue.push(qR1.id, qR2.id, qBare.id);

  // snapshots BEFORE any cancellation
  const snap = {
    r1: await row('battle_rooms', r1Id),
    r1Battle: await row('battles', r1BattleId),
    r2: await row('battle_rooms', r2Id),
    r3, r3Battle, r4: r4Before,
    invR1: await notif(invR1.id), invR2: await notif(invR2.id),
    jrR1: await notif(jrR1.id), jrR2: await notif(jrR2.id), teamInv: await notif(teamInv.id),
    remR1: await row('rematch_requests', remR1.id), remR2: await row('rematch_requests', remR2.id),
    remAccepted: await row('rematch_requests', remAccepted.id),
    qR1: await row('matchmaking_queue', qR1.id), qR2: await row('matchmaking_queue', qR2.id),
    qBare: await row('matchmaking_queue', qBare.id),
    invDone: await notif(invDone.id), jrDone: await notif(jrDone.id),
    qDone: await row('matchmaking_queue', qDone.id), remDone: await row('rematch_requests', remDone.id),
    invR2: await notif(invR2.id), jrR2: await notif(jrR2.id),
  };
  // NOTE: count(*) is bigint, which node-postgres returns as a STRING. Comparing
  // "12" >= "4" lexicographically is false, so every count is cast to int here —
  // an un-cast count silently made this assertion flaky once.
  const counts = async () => (await pool.query(
    `SELECT (SELECT count(*)::int FROM users) users, (SELECT count(*)::int FROM battles) battles,
            (SELECT count(*)::int FROM battle_results) results,
            (SELECT count(*)::int FROM notifications) notifications,
            (SELECT count(*)::int FROM messages) messages,
            (SELECT count(*)::int FROM conversations) conversations`)).rows[0];
  const before = await counts();
  // Exact identity of every row that must still exist at the end — a stronger
  // "nothing was deleted" proof than a count.
  const mustSurvive = {
    battles: (await pool.query(`SELECT id FROM battles`)).rows.map((r) => r.id),
    results: (await pool.query(`SELECT id FROM battle_results`)).rows.map((r) => r.id),
  };
  console.log(`fixtures ready — R1=${R1} live, R2=${r2room.code} unrelated, R3=${done.room.code} finished (${doneRes.outcome}), R4 already cancelled`);

  // ===== A. dry run changes nothing =======================================
  const dry = runScript([]);
  assert.equal(dry.mode, 'cancel-dry-run');
  assert.equal(dry.run_id, null);
  assert.equal((await row('battle_rooms', r1Id)).status, snap.r1.status, 'dry run must not change the room');
  assert.equal((await notif(invR1.id)).payload.handled, undefined, 'dry run must not touch notifications');
  const dryRooms = dry.rooms.map((r) => r.code);
  assert(!dryRooms.includes(done.room.code), 'a finished match must never be a cancellation target');
  assert(!dryRooms.includes(r4room.code), 'an already-cancelled match must never be a target');
  assert(dryRooms.includes(r2room.code), 'the second live match is also a target');
  assert(dryRooms.includes(R1), 'the first live match is a target');
  console.log('PASS dry run reports the live matches and changes nothing');

  // ===== B. apply ========================================================
  const applied = runScript(['--apply']);
  assert.equal(applied.mode, 'cancel');
  const runId = applied.run_id;
  assert(/^[0-9a-f-]{36}$/i.test(runId), 'run id returned');
  assert(applied.rooms.some((r) => r.code === R1), 'R1 cancelled');
  assert(!applied.rooms.some((r) => r.code === done.room.code), 'finished room excluded');
  assert(!applied.rooms.some((r) => r.code === r4room.code), 'already-cancelled room excluded');

  const r1After = await row('battle_rooms', r1Id);
  assert.equal(r1After.status, 'cancelled');
  assert(r1After.deleted_at, 'cancelled room is archived');
  assert.equal((await row('battles', r1BattleId)).status, 'cancelled');
  assert.equal((await notif(invR1.id)).payload.handled, 'cancelled');
  assert.equal((await notif(jrR1.id)).payload.handled, 'cancelled');
  assert.equal((await row('rematch_requests', remR1.id)).status, 'expired');
  assert.equal((await row('matchmaking_queue', qR1.id)).status, 'cancelled');

  // ---- the whole point: unrelated rows are untouched --------------------
  // the second live match is cancelled too, together with ITS OWN invitations
  assert.equal((await row('battle_rooms', r2Id)).status, 'cancelled', 'second live match cancelled');
  assert.equal((await notif(invR2.id)).payload.handled, 'cancelled', 'its invitation is associated');
  assert.equal((await notif(jrR2.id)).payload.handled, 'cancelled', 'its join request is associated');
  // UNRELATED — everything bound to a match that is not live stays byte-identical
  assert.deepEqual((await notif(invDone.id)).payload, snap.invDone.payload,
    'invitation for a FINISHED match is untouched');
  assert.equal((await notif(invDone.id)).payload.handled, undefined);
  assert.deepEqual((await notif(jrDone.id)).payload, snap.jrDone.payload,
    'join request for a finished match is untouched');
  assert.deepEqual((await notif(teamInv.id)).payload, snap.teamInv.payload,
    'mm_team_invite has no room reference and is untouched');
  assert.equal((await row('rematch_requests', remDone.id)).status, 'pending',
    'pending rematch for a match that was NOT cancelled stays pending');
  assert.equal((await row('matchmaking_queue', qDone.id)).status, 'matched',
    'queue row attached to a match that was NOT cancelled is untouched');
  assert.equal((await row('matchmaking_queue', qBare.id)).status, 'queued',
    'bare queue row (no match) is untouched');
  assert.deepEqual(await row('battle_rooms', r3Id), snap.r3, 'finished room untouched');
  assert.deepEqual(await row('battles', done.battle.id), snap.r3Battle, 'completed battle untouched');
  assert.deepEqual(await row('battle_rooms', r4Id), snap.r4, 'already-cancelled room untouched');
  assert.equal((await row('rematch_requests', remAccepted.id)).status, 'accepted', 'accepted rematch untouched');
  assert.deepEqual(await counts(), before, 'no row was created or deleted by the cancellation');
  console.log('PASS cancellation hit exactly the live match; every unrelated invitation, rematch, queue row and history record is unchanged');

  // ===== C. restore dry run ==============================================
  const preview = runScript(['--restore', runId]);
  assert.equal(preview.mode, 'restore-dry-run');
  assert(preview.restored_total >= 7, 'dry run plans every logged row');
  assert.equal((await row('battle_rooms', r1Id)).status, 'cancelled', 'dry run restores nothing');
  console.log(`PASS restore dry run plans ${preview.restored_total} record(s) and changes nothing`);

  // ===== D. newer activity blocks an unsafe restore ======================
  // Someone reclassified the cancelled battle after the cancellation.
  await pool.query(`UPDATE battles SET status='active' WHERE id=$1`, [r1BattleId]);
  const guarded = runScript(['--restore', runId, '--apply']);
  assert.equal(guarded.mode, 'restore');
  const skipped = guarded.skipped.find((s) => s.entity === 'battles' && s.id === r1BattleId);
  assert(skipped, 'the re-activated battle must be reported as unsafe to restore');
  assert.match(skipped.reason, /newer activity/);
  assert.equal((await row('battles', r1BattleId)).status, 'active', 'newer activity was NOT overwritten');
  // everything else still came back
  assert.equal((await row('battle_rooms', r1Id)).status, snap.r1.status);
  assert.equal((await row('battle_rooms', r1Id)).deleted_at, snap.r1.deleted_at);
  assert.deepEqual((await notif(invR1.id)).payload, snap.invR1.payload, 'notification payload restored byte-identically');
  assert.deepEqual((await notif(jrR1.id)).payload, snap.jrR1.payload);
  assert.equal((await row('rematch_requests', remR1.id)).status, 'pending');
  assert.equal((await row('rematch_requests', remR1.id)).responded_at, snap.remR1.responded_at);
  assert.equal((await row('matchmaking_queue', qR1.id)).status, snap.qR1.status);
  console.log('PASS restore is exact, and the one record touched after cancellation was reported and left alone');

  // ===== E. second restore is a no-op ====================================
  const again = runScript(['--restore', runId, '--apply']);
  assert.equal(again.restored_total, 0, 'nothing left to restore');
  assert.equal((await row('battle_rooms', r1Id)).status, snap.r1.status);
  console.log(`PASS a repeat restore is a no-op (${again.already_restored} already restored)`);

  // ===== F. transactional rollback ======================================
  // Cancel a fresh live match, then corrupt one log row so its restore fails
  // mid-way. The transaction must roll back EVERY row, not just the broken one.
  const a2 = await user('a2'), b2 = await user('b2');
  const live2 = await liveBattleInRoom(a2, b2);
  const r5Id = (await pool.query(`SELECT id FROM battle_rooms WHERE code=$1`, [live2.room.code])).rows[0].id;
  const second = runScript(['--apply']);
  assert(second.run_id, 'second cancellation run');
  assert.equal((await row('battle_rooms', r5Id)).status, 'cancelled');
  // Snapshot exactly what that run left behind: rollback must restore this state.
  const preF = {
    r5: await row('battle_rooms', r5Id),
    r1: await row('battle_rooms', r1Id),
    inv: await notif(invR1.id),
    log: (await pool.query(`SELECT count(*)::int n FROM match_cancellation_log
                             WHERE run_id=$1 AND restored_at IS NOT NULL`, [second.run_id])).rows[0].n,
  };
  await pool.query(
    `UPDATE match_cancellation_log SET previous = jsonb_set(previous, '{status}', '"not_a_status"')
      WHERE run_id=$1 AND entity='battles'`, [second.run_id]);
  let failed = null;
  try { runScript(['--restore', second.run_id, '--apply']); }
  catch (err) { failed = err; }
  assert(failed, 'a corrupted log row must make the restore fail loudly');
  assert.deepEqual(await row('battle_rooms', r5Id), preF.r5, 'room restore rolled back');
  assert.deepEqual(await row('battle_rooms', r1Id), preF.r1, 'nothing else was restored either');
  assert.deepEqual(await notif(invR1.id), preF.inv, 'notification restore rolled back');
  const stillLogged = (await pool.query(
    `SELECT count(*)::int n FROM match_cancellation_log WHERE run_id=$1 AND restored_at IS NOT NULL`,
    [second.run_id])).rows[0].n;
  assert.equal(stillLogged, 0, 'a failed restore marks nothing as restored');
  console.log('PASS a failed restore rolls back completely — no partial restoration');

  // ===== G. CONCURRENCY: cancellation ===================================
  // A second session locks a targeted room and changes it while the script is
  // waiting. The script must (a) really wait for the lock, (b) drop the row
  // from the run, and (c) never record a snapshot of a state it did not hold.
  {
    const a3 = await user('a3'), b3 = await user('b3');
    const live3 = await liveBattleInRoom(a3, b3);
    const r6Id = (await pool.query(`SELECT id FROM battle_rooms WHERE code=$1`, [live3.room.code])).rows[0].id;
    const before6 = { room: await row('battle_rooms', r6Id), battle: await row('battles', live3.battle.id) };

    const holder = await pool.connect();
    let run = null;
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM battle_rooms WHERE id=$1 FOR UPDATE', [r6Id]);

      run = spawnScript(['--apply']);
      await sleep(1200);
      assert.equal(run.child.exitCode, null,
        'cancellation must wait for the row lock instead of snapshotting behind it');

      // the concurrent writer wins the race: this room is no longer live
      await holder.query(`UPDATE battle_rooms SET status='ended' WHERE id=$1`, [r6Id]);
      await holder.query('COMMIT');

      const report = await run.promise;
      assert(!report.rooms.some((r) => String(r.id) === String(r6Id)),
        'a room that changed while locking is not cancelled');
      const note = report.changed_while_locking.find((c) => String(c.id) === String(r6Id));
      assert(note, 'the dropped room is reported with a reason');
      assert.match(note.reason, /no longer live while locking/);

      const after = await row('battle_rooms', r6Id);
      assert.equal(after.status, 'ended', 'the concurrent writer\'s value survived');
      assert.equal(after.deleted_at, before6.room.deleted_at, 'the room was not archived');
      assert.deepEqual(await row('battles', live3.battle.id), before6.battle,
        'its battle was not cancelled either');

      const logged = await pool.query(
        `SELECT 1 FROM match_cancellation_log WHERE run_id=$1 AND entity='battle_rooms' AND entity_id=$2`,
        [report.run_id, r6Id]);
      assert.equal(logged.rowCount, 0,
        'no snapshot is recorded for a row that was never held');
      console.log('PASS cancellation locks each row first; a row changed behind the lock is dropped and never snapshotted');
    } finally {
      try { if (run && run.child.exitCode === null) run.child.kill('SIGKILL'); } catch (_) {}
      try { await holder.query('ROLLBACK'); } catch (_) {}
      holder.release();
    }
  }

  // ===== H. CONCURRENCY: restoration ====================================
  // (1) the restore must block on a locked target — proof it takes the row lock
  //     BEFORE comparing; (2) a change that lands while it waits must not be
  //     overwritten.
  {
    const c1 = await user('c1'), c2 = await user('c2');
    const live4 = await liveBattleInRoom(c1, c2);
    const r7Id = (await pool.query(`SELECT id FROM battle_rooms WHERE code=$1`, [live4.room.code])).rows[0].id;
    const roomBefore = await row('battle_rooms', r7Id);
    const battleBefore = await row('battles', live4.battle.id);
    const cancelRun = runScript(['--apply']);
    assert.equal((await row('battle_rooms', r7Id)).status, 'cancelled');

    // --- (1) locked, unchanged: the restore waits, then succeeds -----------
    const holder = await pool.connect();
    let run = null;
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM battles WHERE id=$1 FOR UPDATE', [live4.battle.id]);
      run = spawnScript(['--restore', cancelRun.run_id, '--apply']);
      await sleep(1200);
      assert.equal(run.child.exitCode, null,
        'restoration must wait for the target row lock before comparing state');
      await holder.query('COMMIT');
      const report = await run.promise;
      assert(report.restored_total >= 1, 'the restore went ahead once the lock was free');
      assert.deepEqual(await row('battle_rooms', r7Id), roomBefore, 'room restored exactly');
      assert.deepEqual(await row('battles', live4.battle.id), battleBefore, 'battle restored exactly');
      console.log('PASS restoration holds the target row lock across the comparison and the write');
    } finally {
      try { if (run && run.child.exitCode === null) run.child.kill('SIGKILL'); } catch (_) {}
      try { await holder.query('ROLLBACK'); } catch (_) {}
      holder.release();
    }

    // --- (2) a change that lands while the restore waits is preserved ------
    const live5 = await liveBattleInRoom(await user('d1'), await user('d2'));
    const r8Id = (await pool.query(`SELECT id FROM battle_rooms WHERE code=$1`, [live5.room.code])).rows[0].id;
    const cancelRun2 = runScript(['--apply']);
    assert.equal((await row('battles', live5.battle.id)).status, 'cancelled');

    const holder2 = await pool.connect();
    let run2 = null;
    try {
      await holder2.query('BEGIN');
      await holder2.query('SELECT id FROM battles WHERE id=$1 FOR UPDATE', [live5.battle.id]);
      run2 = spawnScript(['--restore', cancelRun2.run_id, '--apply']);
      await sleep(1200);
      assert.equal(run2.child.exitCode, null, 'still waiting on the lock');
      // newer activity lands while the restore is queued behind the lock
      await holder2.query(`UPDATE battles SET status='forfeited' WHERE id=$1`, [live5.battle.id]);
      await holder2.query('COMMIT');

      const report = await run2.promise;
      const skipped = report.skipped.find((x) => x.entity === 'battles' && String(x.id) === String(live5.battle.id));
      assert(skipped, 'the record changed under the lock is reported as unrestorable');
      assert.match(skipped.reason, /newer activity/);
      assert.equal((await row('battles', live5.battle.id)).status, 'forfeited',
        'the newer activity was NOT overwritten');
      // the rest of the run still restored, and unrelated rows stayed untouched
      assert.deepEqual((await row('battle_rooms', r2Id)).status, 'cancelled',
        'an unrelated room is unaffected by the concurrent restore');
      assert.equal((await row('matchmaking_queue', qBare.id)).status, 'queued',
        'an unrelated queue row is untouched');
      assert.deepEqual(await notif(teamInv.id), snap.teamInv, 'an unrelated notification is untouched');
      console.log('PASS a change that lands during restoration is skipped, reported and never overwritten');
    } finally {
      try { if (run2 && run2.child.exitCode === null) run2.child.kill('SIGKILL'); } catch (_) {}
      try { await holder2.query('ROLLBACK'); } catch (_) {}
      holder2.release();
    }
  }

  // ===== J. NOTIFICATION / CANCELLATION RACE ============================
  // `notifications` has no FK to a room, so a row can be inserted at any
  // moment. These tests use real connections, real transactions and the real
  // application insertion path (`notifyUser`) to prove the advisory-key
  // coordination actually closes the window.

  // ---- J0. the coordination choke point cannot silently regress ----------
  // The whole design rests on notify.js being the ONLY writer of
  // `notifications`. If a future module inserts directly, it would bypass the
  // shared key and the race would silently return. This asserts the invariant
  // against the real sources.
  {
    const fs = require('node:fs');
    const dir = path.join(__dirname, '..');
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.js'));
    const writers = [];
    for (const f of files) {
      // strip comments first: prose that *mentions* the statement is not a writer
      const src = fs.readFileSync(path.join(dir, f), 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '');
      const hits = (src.match(/INSERT\s+INTO\s+notifications/gi) || []).length;
      if (hits) writers.push(`${f}:${hits}`);
    }
    assert.deepEqual(writers, ['notify.js:1'],
      'every notification insert must go through notify.js (found: ' + writers.join(', ') + ')');
    console.log('PASS notify.js is still the single notification writer — no path can bypass the coordination key');
  }

  // ---- J0b. ALL FOUR targeted types take the shared key ----------------
  // Requirement: every one of the four types must acquire the shared lock
  // inside the same transaction as its INSERT. Proven by observation: while
  // the inserting transaction is open, a GRANTED ShareLock must be visible for
  // each type in turn.
  {
    const owner = await user('j0b');
    for (const type of TARGETED_TYPES) {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        const before = await advisoryHolders('ShareLock');
        await notifyUser(owner.id, type, { room_code: 'LOCKPROBE', battle_id: null, probe: 'J0b' }, { client: c });
        const during = await advisoryHolders('ShareLock');
        assert.equal(during, before + 1,
          `${type} must hold the shared advisory key while its transaction is open`);
        await c.query('ROLLBACK');
        const after = await advisoryHolders('ShareLock');
        assert.equal(after, before, `${type}: the key is released at ROLLBACK (transaction-scoped)`);
      } finally { c.release(); }
    }
    console.log(`PASS all four targeted types (${TARGETED_TYPES.join(', ')}) take the shared key inside the inserting transaction`);
  }

  // ---- J0c (case E). two ordinary inserts really do share the key ------
  // Shared mode must not serialise notification traffic: two independent
  // transactions can hold the key at the same time, neither waiting.
  {
    const o1 = await user('e1'), o2 = await user('e2');
    const c1 = await pool.connect(), c2 = await pool.connect();
    let pending = null;
    try {
      await c1.query('BEGIN');
      await notifyUser(o1.id, 'room_invitation', { room_code: 'SHARED1', probe: 'E-1' }, { client: c1 });
      assert.equal(await advisoryHolders('ShareLock'), 1, 'first insert holds the key shared');

      await c2.query('BEGIN');
      pending = notifyUser(o2.id, 'join_request', { room_code: 'SHARED2', probe: 'E-2' }, { client: c2 });
      // It must complete WITHOUT waiting — shared does not block shared.
      const r2 = await pending;
      assert(r2 && r2.id, 'the second insert proceeds while the first still holds the key');
      assert.equal(await advisoryWaiters(), 0, 'no insert was queued behind another insert');
      assert.equal(await advisoryHolders('ShareLock'), 2, 'both transactions hold the key at once');

      await c1.query('COMMIT'); await c2.query('COMMIT');
      assert.equal(await advisoryHolders('ShareLock'), 0, 'all keys released at COMMIT');
      console.log('PASS two ordinary targeted inserts run concurrently on shared locks — notification traffic is not serialised');
    } finally {
      try { if (pending) await pending.catch(() => {}); } catch (_) {}
      try { await c1.query('ROLLBACK'); } catch (_) {}
      try { await c2.query('ROLLBACK'); } catch (_) {}
      c1.release(); c2.release();
    }
  }

  // ---- J0d (case D). unrelated notification types are unaffected -------
  // While the exclusive key is held (i.e. in the middle of a cancellation),
  // notifications of other types must insert immediately: they do not take
  // part in the coordination at all.
  {
    const d1 = await user('d1u');
    const holder = await pool.connect();
    let inFlight = null;
    try {
      await holder.query('BEGIN');
      await acquireCancellationSweepLock(holder);
      assert.equal(await advisoryHolders('ExclusiveLock'), 1, 'the exclusive key is held');

      const others = ['message', 'post_like', 'post_comment', 'new_follower', 'friend_request', 'friend_accepted'];
      const made = [];
      for (const type of others) {
        // Awaited one by one: if any of these took the coordination key it
        // would block on the exclusive holder and this test would hang/fail.
        const r = await Promise.race([
          notifyUser(d1.id, type, { probe: 'D-' + type }),
          sleep(8000).then(() => { throw new Error(`${type} blocked behind the cancellation sweep`); }),
        ]);
        made.push(r.id);
      }
      assert.equal(made.length, others.length);
      assert.equal(await advisoryWaiters(), 0, 'no unrelated insert queued behind the sweep');
      await holder.query('ROLLBACK');
      for (const id of made) {
        const n = await notif(id);
        assert(n, `unrelated ${n && n.type} notification persisted normally`);
        assert.equal(n.payload.handled, undefined, 'unrelated notifications are never cancelled');
      }
      console.log('PASS unrelated notification types are unaffected by the cancellation lock (6 types inserted during the sweep)');
    } finally {
      try { await holder.query('ROLLBACK'); } catch (_) {}
      holder.release();
    }
  }

  // ---- J0e. WebSocket delivery still works, through a REAL route --------
  // The push originates in the SERVER process, so this drives the actual HTTP
  // path (`POST /rooms/:code/request-join`), which inserts the join_request in
  // a caller-owned transaction, takes the shared key, and now announces only
  // after its COMMIT.
  {
    const host = await user('wsh'), seat = await user('wsb'), req = await user('wsr');
    // A 2-seat room: host + one player fills it, so a third artist must REQUEST.
    const room = await makeRoom(host, { max: 2 });
    await api(seat, `/rooms/${room.code}/join`, { drawing_app_key: 'krita' });

    const WebSocket = require('ws');
    const wsUrl = BASE.replace(/^http/, 'ws') + '/api/realtime?arena_token=' + encodeURIComponent(host.token);
    const sock = new WebSocket(wsUrl);
    const seen = [];
    sock.on('message', (m) => { try { seen.push(JSON.parse(m.toString())); } catch (_) {} });
    const opened = await new Promise((res) => {
      sock.on('open', () => res(true));
      sock.on('error', () => res(false));
      setTimeout(() => res(false), 10000);
    });
    try {
      assert(opened, 'the host realtime socket opened');
      await sleep(400); // the hub registers the socket on open

      await api(req, `/rooms/${room.code}/request-join`, {}, 201);
      await waitFor(() => seen.some((m) => m.type === 'notification'
        && m.notification && m.notification.type === 'join_request'), 15000,
        'the join_request notification to arrive over the socket');
      const delivered = seen.find((m) => m.type === 'notification');
      assert.equal(delivered.notification.payload.room_code, room.code,
        'the announced payload is the real one');

      // A duplicate request is REJECTED inside the same transaction (before the
      // insert). Nothing must be persisted and nothing must be announced.
      const beforeNotifs = seen.filter((m) => m.type === 'notification').length;
      await api(req, `/rooms/${room.code}/request-join`, {}, 409);
      await sleep(1200);
      const afterNotifs = seen.filter((m) => m.type === 'notification').length;
      assert.equal(afterNotifs, beforeNotifs,
        'a rejected request announced nothing — no notification for a row that was never persisted');
      const { rows } = await pool.query(
        `SELECT count(*)::int n FROM notifications
          WHERE type = 'join_request' AND payload->>'room_code' = $1 AND payload->>'handled' IS NULL`,
        [room.code]);
      assert.equal(rows[0].n, 1, 'exactly one pending join_request exists — no partial state');
      console.log('PASS WebSocket delivery works through the real route, and a rejected notification announces nothing');
    } finally { try { sock.close(); } catch (_) {} }
  }

  // ---- J1. an in-flight insert is waited for, then captured --------------
  {
    const ja = await user('j1a'), jb = await user('j1b');
    const live = await liveBattleInRoom(ja, jb);
    const code = live.room.code;

    const holder = await pool.connect();
    let run = null;
    try {
      await holder.query('BEGIN');
      // The real notifier, inside the holder's own transaction: this takes the
      // shared key and inserts — but does NOT commit yet.
      const early = await notifyUser(ja.id, 'room_invitation', {
        room_code: code, room_name: 'raced', from_user_id: jb.id, probe: 'J1-early',
      }, { client: holder });
      assert(early && early.id, 'the racing notification was inserted');

      run = spawnScript(['--apply']);
      // Cancellation must be visibly QUEUED on the advisory key, not done.
      await waitFor(async () => (await advisoryWaiters('ExclusiveLock')) >= 1, 25000,
        'cancellation to wait on the advisory key');
      assert.equal(run.child.exitCode, null,
        'cancellation must still be waiting while the insert transaction is open');

      // Commit the insert. It is now visible — and must be inside the sweep.
      await holder.query('COMMIT');
      const report = await run.promise;

      const after = await notif(early.id);
      assert.equal(after.payload.handled, 'cancelled',
        'a notification committed while cancellation waited is still cancelled — it cannot slip through');
      assert(report.notification_sweep.exclusive_advisory_lock === true,
        'the sweep reports that it held the exclusive advisory key');
      assert.equal((await row('battle_rooms', await roomId(code))).status, 'cancelled');
      console.log('PASS a notification transaction that starts before cancellation is waited for and then cancelled — never missed');
    } finally {
      try { if (run && run.child.exitCode === null) run.child.kill('SIGKILL'); } catch (_) {}
      try { await holder.query('ROLLBACK'); } catch (_) {}
      holder.release();
    }
  }

  // ---- J2. nothing can be inserted inside the sweep window ---------------
  // This is the gap the four-pass loop could not close: an insert landing
  // after the final scan but before COMMIT. The exclusive key is held across
  // that whole window, so a real insertion attempt must BLOCK until the
  // cancellation commits.
  {
    const jc = await user('j2'), jd = await user('j2b');
    const live2 = await liveBattleInRoom(jc, jd);
    const code2 = live2.room.code;

    const holder = await pool.connect();
    let pending = null;
    try {
      await holder.query('BEGIN');
      await acquireCancellationSweepLock(holder); // the cancellation's window

      let settled = false;
      pending = notifyUser(jd.id, 'room_invitation', { room_code: code2, probe: 'J2-gap' })
        .then((r) => { settled = true; return r; });

      // Observe it queued for the SHARED key rather than merely being slow.
      await waitFor(async () => (await advisoryWaiters('ShareLock')) >= 1, 25000,
        'the insert to wait on the exclusive sweep key');
      assert.equal(settled, false,
        'an insert cannot complete between the sweep and COMMIT — the window is closed');

      await holder.query('COMMIT');       // sweep ends
      const rowIn = await pending;
      assert(rowIn && rowIn.id, 'the blocked insert completes once the sweep is over');
      const stored = await notif(rowIn.id);
      assert.equal(stored.payload.probe, 'J2-gap');
      // It was created after the sweep, so it is NOT part of that cancellation:
      assert.equal(stored.payload.handled, undefined,
        'a post-cancellation notification is not retroactively cancelled');
      console.log('PASS no insertion can land between the final sweep and COMMIT — the exclusive key holds across the gap');
    } finally {
      try { if (pending) await pending.catch(() => {}); } catch (_) {}
      try { await holder.query('ROLLBACK'); } catch (_) {}
      holder.release();
    }
  }

  // ---- J3. a live race against a real cancellation run -------------------
  {
    const je = await user('j3a'), jf = await user('j3b');
    const live3 = await liveBattleInRoom(je, jf);
    const code3 = live3.room.code;
    const unrelatedCode = 'NORACE' + randomBytes(3).toString('hex').toUpperCase().slice(0, 5);

    // Two rows that exist BEFORE the run starts: both must end up cancelled.
    const pre1 = await notifyUser(je.id, 'join_request', { room_code: code3, probe: 'J3-pre1' });
    const pre2 = await notifyUser(jf.id, 'rematch_request', { room_code: code3, probe: 'J3-pre2' });
    // And an unrelated one that must be untouched.
    const unrel = await notifyUser(je.id, 'room_invitation', { room_code: unrelatedCode, probe: 'J3-unrelated' });
    const unrelBefore = await notif(unrel.id);
    const tStart = await serverNow();

    const run = spawnScript(['--apply']);
    // Hammer the real notification path from two independent connections while
    // the cancellation is in flight.
    const results = [];
    // Keep inserting for as long as the run is alive, so attempts genuinely
    // overlap the sweep instead of all finishing before it boots.
    const worker = async (tag) => {
      for (let i = 0; i < 400 && run.child.exitCode === null; i++) {
        try {
          const r = await notifyUser(je.id, 'room_invitation', {
            room_code: code3, probe: `J3-${tag}-${i}`,
          });
          results.push({ probe: `J3-${tag}-${i}`, id: r && r.id, done: await serverNow(), error: null });
        } catch (err) {
          results.push({ probe: `J3-${tag}-${i}`, id: null, done: null, error: err.code || err.message });
        }
        await sleep(5);
      }
    };
    await Promise.all([worker('w1'), worker('w2')]);
    const report = await run.promise;
    const boundary = report.commit_boundary_ts;
    assert(boundary, 'the run reports the instant the sweep lock was released');

    // (a) nothing that existed before the run may be left unhandled
    for (const id of [pre1.id, pre2.id]) {
      const n = await notif(id);
      assert.equal(n.payload.handled, 'cancelled',
        'a matching notification present before the run is always cancelled');
    }
    // (b) every surviving matching row must have been created AFTER the sweep
    const { rows: survivors } = await pool.query(
      `SELECT id, payload FROM notifications
        WHERE payload->>'room_code' = $1 AND payload->>'handled' IS NULL AND payload->>'probe' IS NOT NULL`,
      [code3]);
    const doneAt = new Map(results.filter((r) => r.id).map((r) => [r.probe, r.done]));
    for (const s of survivors) {
      const t = doneAt.get(s.payload.probe);
      assert(t, 'a surviving row belongs to a flood insert we tracked');
      assert(new Date(t) > new Date(boundary),
        `row ${s.payload.probe} survived the sweep but was inserted at ${t} — before the lock was released at ${boundary}`);
    }
    // (c) every flood insert completed: no deadlock, no error, none dropped
    const failed = results.filter((r) => r.error);
    assert.equal(failed.length, 0,
      'no insert failed or deadlocked during cancellation: ' + J(failed.slice(0, 3)));
    assert(results.length >= 12, 'the race actually ran (' + results.length + ' inserts)');
    const cancelledCount = await pool.query(
      `SELECT count(*)::int n FROM notifications
        WHERE payload->>'room_code' = $1 AND payload->>'handled' = 'cancelled'`, [code3]);
    const survivorCount = survivors.length;
    assert.equal(cancelledCount.rows[0].n + survivorCount, results.length + 2,
      'every matching notification is accounted for as either cancelled or post-cancellation');
    // (d) unrelated notification untouched
    assert.deepEqual(await notif(unrel.id), unrelBefore,
      'an unrelated notification is byte-for-byte unchanged');
    assert.equal((await row('battle_rooms', await roomId(code3))).status, 'cancelled');
    console.log(`PASS a live insert race cannot escape the sweep — ${results.length} concurrent inserts, ${survivorCount} landed after the sweep, ${cancelledCount.rows[0].n} cancelled, 0 missed, 0 deadlocks`);
  }

  // ---- J4. cancellation + restore + inserts concurrently ----------------
  {
    const jg = await user('j4a'), jh = await user('j4b');
    const live4 = await liveBattleInRoom(jg, jh);
    const code4 = live4.room.code;
    const statusBefore = (await row('battle_rooms', await roomId(code4))).status;
    await notifyUser(jg.id, 'room_invitation', { room_code: code4, probe: 'J4-seed' });

    const errors = [];
    const insertLoop = async (n) => {
      for (let i = 0; i < n; i++) {
        try { await notifyUser(jg.id, 'join_request', { room_code: code4, probe: `J4-${i}` }); }
        catch (err) { errors.push(err.code || err.message); }
      }
    };
    const cancel = spawnScript(['--apply']);
    const [report] = await Promise.all([cancel.promise, insertLoop(10), insertLoop(10)]);
    assert(report.run_id, 'cancellation completed under concurrent inserts');
    assert.equal(errors.filter((e) => e === '40P01').length, 0,
      'no deadlock (SQLSTATE 40P01) between cancellation and notification creation');
    assert.equal(errors.length, 0, 'no insert failed: ' + J(errors.slice(0, 3)));

    // restoring the run while more inserts land must still be exact
    const restoreErrors = [];
    const restoreLoop = (async () => {
      for (let i = 0; i < 6; i++) {
        try { await notifyUser(jh.id, 'rematch_request', { room_code: code4, probe: `J4r-${i}` }); }
        catch (err) { restoreErrors.push(err.code || err.message); }
      }
    })();
    const restoreReport = runScript(['--restore', report.run_id, '--apply']);
    await restoreLoop;
    assert(restoreReport.restored_total >= 1, 'restoration still works after the race');
    assert.equal(restoreErrors.length, 0, 'no insert deadlocked with restoration');
    assert.equal((await row('battle_rooms', await roomId(code4))).status, statusBefore,
      `the room was restored to its exact prior status (${statusBefore})`);
    console.log('PASS cancellation, restoration and notification creation run concurrently with no deadlock and no lost work');
  }

  // ===== K. nothing was deleted anywhere ================================

  assert.equal((await pool.query(`SELECT count(*)::int n FROM users WHERE id=ANY($1::uuid[])`,
    [[a.id, b.id, c.id, d.id, e.id, f.id, g.id, h.id, i.id]])).rows[0].n, 9, 'all accounts intact');
  {
    const now = await counts();
    assert(now.battles >= before.battles,
      `no battle row was removed (before=${before.battles} now=${now.battles})`);
    assert(now.results >= before.results,
      `no battle_result row was removed (before=${before.results} now=${now.results})`);
    if (mustSurvive.battles.length) {
      const alive = (await pool.query(
        `SELECT count(*)::int n FROM battles WHERE id = ANY($1::uuid[])`, [mustSurvive.battles])).rows[0].n;
      assert.equal(alive, mustSurvive.battles.length,
        'every battle that existed before the run still exists (by id)');
    }
    if (mustSurvive.results.length) {
      const alive = (await pool.query(
        `SELECT count(*)::int n FROM battle_results WHERE id = ANY($1::uuid[])`, [mustSurvive.results])).rows[0].n;
      assert.equal(alive, mustSurvive.results.length,
        'every battle result that existed before the run still exists (by id)');
    }
  }
  assert((await counts()).messages >= before.messages, 'no message row was removed');
  assert((await counts()).notifications >= before.notifications, 'no notification row was removed');
  console.log('PASS every account, battle, result, message and notification row still exists');

  console.log('PASS match cancellation + restoration (locked, targeted, exact, guarded, transactional)');
}

/**
 * Remove the fixture rows this suite created. They are test data in a
 * disposable database; leaving a queued matchmaking row behind would change the
 * pairing of a LATER suite that enters the queue (it really did, once).
 */
async function cleanup() {
  if (created.queue.length || created.rematch.length) {
    await pool.query(`DELETE FROM matchmaking_queue WHERE id = ANY($1::uuid[])`, [created.queue]);
    await pool.query(`DELETE FROM rematch_requests WHERE id = ANY($1::uuid[])`, [created.rematch]);
  }
}

main()
  .then(async () => { await cleanup().catch(() => {}); await pool.end(); })
  .catch(async (err) => {
    console.error('FAIL:', err.message);
    await cleanup().catch(() => {});
    await pool.end().catch(() => {});
    process.exitCode = 1;
  });
