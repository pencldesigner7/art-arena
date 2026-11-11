'use strict';
/**
 * ============================================================================
 *  ART ARENA™ — v84 · LOCK-ORDER AND RACE TESTS (real PostgreSQL concurrency)
 * ============================================================================
 *  Every check below runs against the DISPOSABLE local database with real
 *  connections, real row locks and real transactions. Nothing here inspects
 *  source text and calls it proof.
 *
 *  What is proven:
 *    L1-L3  countdown flip / battle completion / voting decision each ask for
 *           the ROOM lock before the BATTLE lock  (the inversion the review
 *           found). Proven at runtime: while the flipper is blocked on the
 *           room, a third session can take the battle row with FOR UPDATE
 *           NOWAIT — i.e. the flipper is NOT holding the battle.
 *    L4-L6  cancellation racing countdown processing, battle completion and
 *           rematch acceptance: no deadlock, no orphan battle, no partial
 *           participant/room state.
 *    L7     two simultaneous rematch acceptances: exactly one wins, exactly
 *           one new battle, no duplicate seats, previous results intact.
 *    L8     cancellation racing new battle creation: no battle survives
 *           outside the sweep.
 *    L9     several concurrent cancellations on overlapping rooms.
 *    L10    the loser of a race rolls back completely.
 *    L11    targeted notification insert racing cancellation (also covered in
 *           cancel-restore.js J1-J3 from a different angle).
 *
 *  Run:
 *    DATABASE_URL=postgres://postgres@127.0.0.1:5433/artarena_test \
 *    AA_MESSAGES_TEST_BASE_URL=http://127.0.0.1:3210 \
 *      node server/tests/lock-order.js
 * ============================================================================
 */
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { Pool } = require('pg');

const DB_URL = process.env.DATABASE_URL || '';
const BASE = (process.env.AA_MESSAGES_TEST_BASE_URL || 'http://127.0.0.1:3210').replace(/\/$/, '');
const dbUrl = new URL(DB_URL || 'http://missing');
assert(['localhost', '127.0.0.1'].includes(dbUrl.hostname), 'A local DATABASE_URL is required');
assert(/test/i.test(dbUrl.pathname), 'Refusing to run against a non-test database: ' + dbUrl.pathname);
assert(/^\d+$/.test(dbUrl.port || ''), 'DATABASE_URL needs an explicit port');

const SCRIPT = path.join(__dirname, '..', 'cancel-matches.js');
const pool = new Pool({ connectionString: DB_URL, max: 12 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The real application code paths — not re-implementations.
const rooms = require('../rooms');
const battleEnd = require('../battle-end');
const { notifyUser } = require('../notify');
const { CANONICAL_ORDER, lockRoomThenBattle } = require('../lock-order');

// --------------------------------------------------------------------------
// safety net: no test may hang forever, and every held lock is released
// --------------------------------------------------------------------------
const OPEN = new Set();
async function acquire() {
  const c = await pool.connect();
  // A waiting test transaction must never outlive the suite.
  await c.query("SET statement_timeout = '20s'");
  await c.query("SET lock_timeout = '20s'");
  OPEN.add(c);
  return c;
}
async function release(c) {
  if (!c) return;
  try { await c.query('ROLLBACK'); } catch (_) {}
  try { c.release(); } catch (_) {}
  OPEN.delete(c);
}
async function closeAll() {
  for (const c of [...OPEN]) await release(c);
}
function withTimeout(promise, ms, label) {
  let t;
  return Promise.race([
    promise.finally(() => clearTimeout(t)),
    new Promise((_, rej) => { t = setTimeout(() => rej(new Error('TIMEOUT: ' + label)), ms); }),
  ]);
}

// --------------------------------------------------------------------------
// fixtures
// --------------------------------------------------------------------------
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
  const name = `lo_${label}_${randomBytes(4).toString('hex')}`.slice(0, 28);
  const password = 'LockOrder123!';
  const reg = await api(null, '/auth/register', { username: name, email: name + '@example.test', password }, 201);
  const login = await api(null, '/auth/login', { login: name, password });
  return { id: reg.user.id, token: login.session_token, name };
}
async function liveBattle(host, guest) {
  const room = await api(host, '/rooms', {
    name: 'lock-order', battle_mode: '1v1', max_players: 2, drawing_app_key: 'krita', battle_type: 'none',
  }, 201);
  await api(guest, `/rooms/${room.code}/join`, { drawing_app_key: 'krita' });
  await api(host, `/rooms/${room.code}/ready`, {});
  await api(guest, `/rooms/${room.code}/ready`, {});
  await api(host, `/rooms/${room.code}/start`, {});
  await api(host, `/rooms/${room.code}/launch`, {});
  const { rows } = await pool.query(
    `SELECT b.id FROM battles b JOIN battle_rooms r ON r.id=b.room_id
      WHERE r.code=$1 ORDER BY b.created_at DESC LIMIT 1`, [room.code]);
  assert(rows[0], 'battle was not created');
  const { rows: rr } = await pool.query('SELECT id FROM battle_rooms WHERE code=$1', [room.code]);
  return { code: room.code, roomId: rr[0].id, battleId: rows[0].id };
}
/** Put the battle in a due 'countdown' state (nothing else flips it first). */
async function makeCountdownDue(battleId) {
  await pool.query(
    `UPDATE battles SET status='countdown', countdown_ends_at = now() - interval '1 second'
      WHERE id=$1`, [battleId]);
}
/** Put the battle in a due 'active' state so finishBattleIfDue() acts on it. */
async function makeActiveDue(battleId) {
  await pool.query(
    `UPDATE battles SET status='active', start_time = now() - interval '2 minutes',
            official_end_time = now() - interval '1 second' WHERE id=$1`, [battleId]);
}
function spawnCancel() {
  const child = spawn(process.execPath, [SCRIPT, '--apply', '--json'],
    { env: { ...process.env, DATABASE_URL: DB_URL }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  const promise = new Promise((res, rej) => {
    child.on('close', (code) => {
      if (code !== 0) return rej(new Error(`cancel script exited ${code}: ${err.trim() || out.trim()}`));
      try { res(JSON.parse(out.slice(out.indexOf('{')))); }
      catch (_) { rej(new Error('unparseable cancel output: ' + out)); }
    });
  });
  return { child, promise };
}
async function statuses(roomId) {
  const { rows } = await pool.query(
    `SELECT r.status AS room, r.deleted_at,
            (SELECT b.status FROM battles b WHERE b.room_id=r.id
              ORDER BY b.created_at DESC LIMIT 1) AS battle,
            (SELECT count(*)::int FROM battles b WHERE b.room_id=r.id) AS battle_count
       FROM battle_rooms r WHERE r.id=$1`, [roomId]);
  return rows[0];
}
/** Live (non-terminal) battles still attached to a room. */
async function liveBattles(roomId) {
  const { rows } = await pool.query(
    `SELECT id, status FROM battles
      WHERE room_id=$1 AND status NOT IN ('complete','forfeited','cancelled','disqualified')`, [roomId]);
  return rows;
}
/** Can a third session take this battle row right now? (true = nobody holds it) */
async function battleRowFree(battleId) {
  const c = await acquire();
  try {
    await c.query('SELECT id FROM battles WHERE id=$1 FOR UPDATE NOWAIT', [battleId]);
    return true;
  } catch (e) {
    if (e.code === '55P03') return false; // lock_not_available → someone holds it
    throw e;
  } finally { await release(c); }
}
/**
 * The invariant that must hold however a cancellation/creation race resolves:
 *   · if the cancellation CANCELLED the room, no live battle may survive it
 *     (that is the "no orphan outside the sweep" rule);
 *   · if the room was not live when the cancellation scanned (so it was never
 *     a target), the room must simply be coherent — at most one live battle
 *     and a live room status.
 */
async function assertNoOrphan(roomId, label) {
  const st = await statuses(roomId);
  const live = await liveBattles(roomId);
  if (st.room === 'cancelled') {
    assert.equal(live.length, 0,
      `${label}: a cancelled room must not keep a live battle (left: ${JSON.stringify(live)})`);
    return 'cancelled';
  }
  assert(['lobby', 'starting', 'in_battle'].includes(st.room),
    `${label}: a non-cancelled room must be in a live state, got ${st.room}`);
  assert(live.length <= 1, `${label}: at most one live battle, got ${JSON.stringify(live)}`);
  return 'live';
}

async function waitFor(fn, ms, label) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return true; await sleep(50); }
  throw new Error('timed out waiting for ' + label);
}

// --------------------------------------------------------------------------
// L1-L3: the acquisition ORDER, proven at runtime
// --------------------------------------------------------------------------
/**
 * Hold the room row in session A, then let `flip()` try to work. While it is
 * blocked, a THIRD session attempts FOR UPDATE NOWAIT on the battle row:
 *   · succeeds → the flipper is waiting on the ROOM without holding the BATTLE
 *     (the corrected order),
 *   · fails    → the flipper already holds the battle and now wants the room
 *     (the inversion that deadlocks against cancellation).
 */
async function assertRoomFirst(label, roomId, battleId, flip) {
  const holder = await acquire();
  let running = null;
  try {
    await holder.query('BEGIN');
    await holder.query('SELECT id FROM battle_rooms WHERE id=$1 FOR UPDATE', [roomId]);

    running = flip();
    running.catch(() => {}); // observed below
    await sleep(700);        // long enough for the flipper to reach the lock

    const free = await battleRowFree(battleId);
    assert(free, `${label} must wait on the ROOM first — it was already holding the BATTLE row`);

    await holder.query('COMMIT');
    const out = await withTimeout(running, 15000, label + ' to finish after the room lock was released');
    console.log(`PASS ${label} asks for the room before the battle (battle row still free while it waits)`);
    return out;
  } finally {
    try { if (running) await running.catch(() => {}); } catch (_) {}
    await release(holder);
  }
}

// --------------------------------------------------------------------------
async function main() {
  console.log('artifact lock order under test: ' + CANONICAL_ORDER.join(' → '));
  const known = new Set(CANONICAL_ORDER);
  assert(known.has('battle_rooms') && known.has('battles'));

  // ===== L1: countdown flip ==============================================
  {
    const a = await user('l1a'), b = await user('l1b');
    const m = await liveBattle(a, b);
    await makeCountdownDue(m.battleId);
    await assertRoomFirst('flipCountdownDown()', m.roomId, m.battleId,
      () => rooms.flipCountdownDown(m.battleId));
    // and it still actually flips, on a fresh fixture nobody else has touched
    const m2 = await liveBattle(await user('l1c'), await user('l1d'));
    await makeCountdownDue(m2.battleId);
    const r = await rooms.flipCountdownDown(m2.battleId);
    assert(r && r.code === m2.code, 'the countdown still flips to active');
    const st = await statuses(m2.roomId);
    assert.equal(st.room, 'in_battle', 'the room still moves to in_battle');
  }

  // ===== L2: battle completion ===========================================
  {
    const a = await user('l2a'), b = await user('l2b');
    const m = await liveBattle(a, b);
    await makeActiveDue(m.battleId);
    await assertRoomFirst('finishBattleIfDue()', m.roomId, m.battleId,
      () => battleEnd.finishBattleIfDue(m.battleId));
    // completion still works end-to-end, on a fresh fixture
    const m2 = await liveBattle(await user('l2c'), await user('l2d'));
    await makeActiveDue(m2.battleId);
    const done = await battleEnd.finishBattleIfDue(m2.battleId);
    assert(done, 'the battle still completes when due');
    const st = await statuses(m2.roomId);
    assert.equal(st.battle, 'complete', 'the battle reaches complete');
    assert.equal(st.room, 'ended', 'the room still ends');
  }

  // ===== L3: voting decision =============================================
  {
    const a = await user('l3a'), b = await user('l3b');
    const m = await liveBattle(a, b);
    await pool.query(
      `UPDATE battles SET status='judging', voting_ends_at = now() - interval '1 second' WHERE id=$1`,
      [m.battleId]);
    await assertRoomFirst('decideBattleIfDue()', m.roomId, m.battleId,
      () => battleEnd.decideBattleIfDue(m.battleId));
    const m2 = await liveBattle(await user('l3c'), await user('l3d'));
    await pool.query(
      `UPDATE battles SET status='judging', voting_ends_at = now() - interval '1 second' WHERE id=$1`,
      [m2.battleId]);
    const done = await battleEnd.decideBattleIfDue(m2.battleId);
    assert(done, 'the voting decision still completes when due');
  }

  // ===== L4: cancellation racing countdown processing ====================
  {
    const errors = [];
    for (let i = 0; i < 3; i++) {
      const a = await user('l4a'), b = await user('l4b');
      const m = await liveBattle(a, b);
      await makeCountdownDue(m.battleId);
      const cancel = spawnCancel();
      const flip = rooms.flipCountdownDown(m.battleId)
        .catch((e) => { errors.push(e.code || e.message); return null; });
      const [report] = await Promise.all([cancel.promise, flip]);
      assert(report.run_id, 'the cancellation run completed');
      const st = await statuses(m.roomId);
      const live = await liveBattles(m.roomId);
      assert.equal(live.length, 0,
        `no battle may survive in a live state in a cancelled room (left: ${JSON.stringify(live)})`);
      assert.equal(st.room, 'cancelled', 'the room ends cancelled');
    }
    assert.equal(errors.filter((e) => e === '40P01').length, 0, 'no deadlock (40P01)');
    assert.deepEqual(errors, [], 'neither path errored: ' + JSON.stringify(errors));
    console.log('PASS cancellation racing countdown processing: 3/3 runs, no deadlock, no surviving live battle');
  }

  // ===== L5: cancellation racing battle completion =======================
  {
    const errors = [];
    for (let i = 0; i < 3; i++) {
      const a = await user('l5a'), b = await user('l5b');
      const m = await liveBattle(a, b);
      await makeActiveDue(m.battleId);
      const cancel = spawnCancel();
      const fin = battleEnd.finishBattleIfDue(m.battleId)
        .catch((e) => { errors.push(e.code || e.message); return null; });
      const [report] = await Promise.all([cancel.promise, fin]);
      assert(report.run_id, 'the cancellation run completed');
      const st = await statuses(m.roomId);
      const live = await liveBattles(m.roomId);
      // Either the completion won (battle complete, room ended, cancellation
      // correctly skipped it) or the cancellation won (battle cancelled).
      assert.equal(live.length, 0, 'no live battle left behind: ' + JSON.stringify(live));
      assert(['ended', 'cancelled'].includes(st.room),
        `room state must be a settled one, got ${st.room}`);
    }
    assert.equal(errors.filter((e) => e === '40P01').length, 0, 'no deadlock (40P01)');
    assert.deepEqual(errors, [], 'neither path errored: ' + JSON.stringify(errors));
    console.log('PASS cancellation racing battle completion: 3/3 runs, no deadlock, settled room state');
  }

  // ===== L6: cancellation racing rematch acceptance ======================
  {
    const a = await user('l6a'), b = await user('l6b');
    const m = await liveBattle(a, b);
    await makeActiveDue(m.battleId);
    const done = await battleEnd.finishBattleIfDue(m.battleId);
    assert(done, 'precondition: the first battle completes');
    // requester asks for a rematch; the opponent will accept concurrently
    const req = await api(a, `/rooms/${m.code}/rematch`, {});
    assert(req && req.code, 'rematch requested');

    const holder = await acquire();
    let cancel = null, accept = null, acceptErr = null;
    try {
      // Force the overlap: take the room row so BOTH the cancellation and the
      // acceptance have to wait for it, then release and let them race.
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM battle_rooms WHERE id=$1 FOR UPDATE', [m.roomId]);
      cancel = spawnCancel();
      accept = api(b, `/rooms/${m.code}/rematch/accept`, {}, undefined).catch((e) => { acceptErr = e; return null; });
      await sleep(600);
      await holder.query('COMMIT');
      const [report] = await Promise.all([cancel.promise, accept]);
      assert(report.run_id, 'cancellation completed');

      const outcome = await assertNoOrphan(m.roomId, 'cancellation vs rematch acceptance');
      if (acceptErr) {
        // the acceptance lost the race → it must have changed NOTHING
        assert.equal(outcome, 'cancelled', 'a refused acceptance implies the cancellation won');
        const { rows } = await pool.query(
          `SELECT status FROM rematch_requests WHERE room_id=$1 ORDER BY created_at DESC LIMIT 1`, [m.roomId]);
        assert.equal(rows[0].status, 'pending', 'the request is untouched (the loser rolled back)');
        console.log('PASS cancellation vs rematch acceptance: acceptance lost the race and rolled back completely');
      } else {
        console.log(`PASS cancellation vs rematch acceptance: acceptance won; end state = ${outcome}, no orphan battle`);
      }
    } finally {
      try { if (accept) await accept.catch(() => {}); } catch (_) {}
      await release(holder);
    }
  }

  // ===== L7: two simultaneous rematch acceptances ========================
  {
    const a = await user('l7a'), b = await user('l7b');
    const m = await liveBattle(a, b);
    await makeActiveDue(m.battleId);
    await battleEnd.finishBattleIfDue(m.battleId);
    await api(a, `/rooms/${m.code}/rematch`, {});
    const before = (await pool.query('SELECT count(*)::int n FROM battles WHERE room_id=$1', [m.roomId])).rows[0].n;

    // Two independent acceptances at the same instant, on two connections.
    const results = await Promise.all([
      api(b, `/rooms/${m.code}/rematch/accept`, {}, undefined).then(() => 'ok').catch((e) => e.message),
      api(b, `/rooms/${m.code}/rematch/accept`, {}, undefined).then(() => 'ok').catch((e) => e.message),
    ]);
    const wins = results.filter((r) => r === 'ok').length;
    assert.equal(wins, 1, 'exactly one acceptance succeeds, the other is refused: ' + JSON.stringify(results));

    const after = (await pool.query('SELECT count(*)::int n FROM battles WHERE room_id=$1', [m.roomId])).rows[0].n;
    assert.equal(after, before + 1, 'exactly ONE new battle was created (no duplicate active battle)');
    const live = await liveBattles(m.roomId);
    assert.equal(live.length, 1, 'exactly one live battle exists: ' + JSON.stringify(live));
    const seats = await pool.query(
      `SELECT count(*)::int n FROM room_participants WHERE room_id=$1 AND state IN ('waiting','ready')`, [m.roomId]);
    assert.equal(seats.rows[0].n, 2, 'exactly two active seats — no duplicated participant state');
    const prev = await pool.query(
      `SELECT status FROM battles WHERE id=$1`, [m.battleId]);
    assert.equal(prev.rows[0].status, 'complete', 'the previous battle result is untouched');
    console.log('PASS two simultaneous rematch acceptances: 1 wins, 1 refused, exactly one new battle');
  }

  // ===== L8: cancellation racing new battle creation =====================
  {
    // (a) DETERMINISTIC: create the new battle first, then cancel — the sweep
    // must find and cancel the battle the acceptance just created.
    {
      const a = await user('l8d1'), b = await user('l8d2');
      const m = await liveBattle(a, b);
      await makeActiveDue(m.battleId);
      await battleEnd.finishBattleIfDue(m.battleId);
      await api(a, `/rooms/${m.code}/rematch`, {});
      await api(b, `/rooms/${m.code}/rematch/accept`, {}); // acceptance completes first
      const st0 = await statuses(m.roomId);
      assert.equal(st0.room, 'starting', 'precondition: the acceptance reopened the room and armed a new battle');
      assert.equal(st0.battle_count, 2, 'precondition: two battles exist');
      const report = await spawnCancel().promise;
      assert(report.run_id);
      assert.equal(await assertNoOrphan(m.roomId, 'sweep after acceptance'), 'cancelled');
      const { rows } = await pool.query(
        `SELECT status FROM battles WHERE id=$1`, [m.battleId]);
      assert.equal(rows[0].status, 'complete',
        'the completed first battle is history and was NOT reclassified');
      console.log('PASS a battle created after the previous one completed is inside the sweep (and the finished one is untouched)');
    }

    // (b) the real race
    for (let i = 0; i < 3; i++) {
      const a = await user('l8a'), b = await user('l8b');
      const m = await liveBattle(a, b);
      await makeActiveDue(m.battleId);
      await battleEnd.finishBattleIfDue(m.battleId);
      await api(a, `/rooms/${m.code}/rematch`, {});
      const cancel = spawnCancel();
      const accept = api(b, `/rooms/${m.code}/rematch/accept`, {}, undefined)
        .then(() => 'accepted').catch(() => 'refused');
      const [report, outcome] = await Promise.all([cancel.promise, accept]);
      assert(report.run_id, 'the cancellation run completed');
      await assertNoOrphan(m.roomId, `race ${i} (accept ${outcome})`);
    }
    console.log('PASS cancellation racing new battle creation: 3/3 races resolved coherently, no orphan battle');
  }

  // ===== L9: concurrent cancellations on overlapping rooms ===============
  {
    const a = await user('l9a'), b = await user('l9b');
    const m1 = await liveBattle(a, b);
    const c = await user('l9c'), d = await user('l9d');
    const m2 = await liveBattle(c, d);
    const runs = [spawnCancel(), spawnCancel(), spawnCancel()];
    const reports = await Promise.all(runs.map((r) => r.promise));
    const ids = new Set(reports.map((r) => r.run_id));
    assert(ids.size >= 1, 'every concurrent cancellation returned a run id');
    // Some runs may find nothing left to cancel (the first one won) — that is
    // correct, but the end state must be settled and the log must not
    // double-cancel the same entity.
    for (const m of [m1, m2]) {
      const st = await statuses(m.roomId);
      assert.equal(st.room, 'cancelled', 'both rooms end cancelled');
      assert.equal((await liveBattles(m.roomId)).length, 0, 'no live battles remain');
    }
    // entity_id is TEXT in the audit log (it holds ids of several tables), so
    // compare as text rather than casting the log column to uuid.
    const dupes = await pool.query(
      `SELECT run_id, entity, entity_id, count(*)::int n
         FROM match_cancellation_log
        WHERE entity_id IN (SELECT id::text FROM battle_rooms WHERE id = ANY($1::uuid[]))
           OR entity_id IN (SELECT id::text FROM battles WHERE room_id = ANY($1::uuid[]))
        GROUP BY run_id, entity, entity_id HAVING count(*) > 1`,
      [[m1.roomId, m2.roomId]]);
    assert.equal(dupes.rowCount, 0, 'the same row was never logged as cancelled twice');
    console.log('PASS three concurrent cancellations on overlapping rooms: settled state, no duplicate log rows');
  }

  // ===== L10: the loser of a race rolls back =============================
  {
    // (a) A REAL race: two acceptances, one wins. The loser must leave no
    // trace at all — not a seat, not a battle, not a half-updated request.
    const a = await user('l10a'), b = await user('l10b');
    const m = await liveBattle(a, b);
    await makeActiveDue(m.battleId);
    await battleEnd.finishBattleIfDue(m.battleId);
    await api(a, `/rooms/${m.code}/rematch`, {});
    const snap = async () => ({
      battles: (await pool.query('SELECT count(*)::int n FROM battles WHERE room_id=$1', [m.roomId])).rows[0].n,
      seats: (await pool.query(
        `SELECT user_id, state FROM room_participants WHERE room_id=$1 ORDER BY seat`, [m.roomId])).rows,
      req: (await pool.query(
        `SELECT status FROM rematch_requests WHERE room_id=$1 ORDER BY created_at DESC LIMIT 1`, [m.roomId])).rows[0],
      host: (await pool.query('SELECT host_id FROM battle_rooms WHERE id=$1', [m.roomId])).rows[0].host_id,
    });
    const results = await Promise.all([
      api(b, `/rooms/${m.code}/rematch/accept`, {}, undefined).then(() => 'ok').catch((e) => e.message),
      api(b, `/rooms/${m.code}/rematch/accept`, {}, undefined).then(() => 'ok').catch((e) => e.message),
    ]);
    assert.equal(results.filter((r) => r === 'ok').length, 1,
      'exactly one acceptance wins: ' + JSON.stringify(results));
    const after = await snap();
    assert.equal(after.battles, 2, 'the winning acceptance created exactly one battle');
    assert.equal(after.seats.length, 2, 'exactly two seat rows — no duplicated participant state');
    assert.deepEqual([...new Set(after.seats.map((x) => x.user_id))].sort(), [a.id, b.id].sort(),
      'each artist holds exactly one seat');
    assert(after.seats.every((x) => x.state === 'ready'),
      'both artists are re-seated ready by the winning acceptance');
    assert.equal(after.req.status, 'accepted', 'the request is closed exactly once');
    assert.equal(after.host, a.id, 'ownership transferred to the requester, once');

    // (b) A cancellation that committed just before the acceptance: the
    // acceptance must refuse and change nothing. (A room whose LAST battle is
    // complete is never a live cancellation target, so this state is reached
    // here directly — the guard exists for the window where a cancellation
    // commits between the route's unlocked room read and its transaction.)
    const c = await user('l10c'), d = await user('l10d');
    const m2 = await liveBattle(c, d);
    await makeActiveDue(m2.battleId);
    await battleEnd.finishBattleIfDue(m2.battleId);
    await api(c, `/rooms/${m2.code}/rematch`, {});
    const before = {
      battles: (await pool.query('SELECT count(*)::int n FROM battles WHERE room_id=$1', [m2.roomId])).rows[0].n,
      seats: (await pool.query(
        `SELECT user_id, state FROM room_participants WHERE room_id=$1 ORDER BY seat`, [m2.roomId])).rows,
      req: (await pool.query(
        `SELECT status FROM rematch_requests WHERE room_id=$1 ORDER BY created_at DESC LIMIT 1`, [m2.roomId])).rows[0],
    };
    await pool.query(`UPDATE battle_rooms SET status='cancelled' WHERE id=$1`, [m2.roomId]);
    const err = await api(d, `/rooms/${m2.code}/rematch/accept`, {}, undefined).then(() => null).catch((e) => e);
    assert(err, 'the acceptance is refused when the room was cancelled');
    assert.match(err.message, /cancelled/i, 'the refusal explains why: ' + err.message);
    const after2 = {
      battles: (await pool.query('SELECT count(*)::int n FROM battles WHERE room_id=$1', [m2.roomId])).rows[0].n,
      seats: (await pool.query(
        `SELECT user_id, state FROM room_participants WHERE room_id=$1 ORDER BY seat`, [m2.roomId])).rows,
      req: (await pool.query(
        `SELECT status FROM rematch_requests WHERE room_id=$1 ORDER BY created_at DESC LIMIT 1`, [m2.roomId])).rows[0],
    };
    assert.deepEqual(after2, before, 'the refused acceptance changed nothing (full rollback)');
    console.log('PASS the loser of a race rolls back completely — no battle, no re-seated participants, no request change');
  }

  // ===== L11: targeted notification insert vs cancellation ==============
  {
    const a = await user('l11a'), b = await user('l11b');
    const m = await liveBattle(a, b);
    const holder = await acquire();
    let run = null, pending = null;
    try {
      await holder.query('BEGIN');
      pending = notifyUser(a.id, 'room_invitation', { room_code: m.code, probe: 'L11' }, { client: holder });
      const r = await pending;
      assert(r && r.id, 'the racing notification was inserted');
      run = spawnCancel();
      await sleep(800);
      assert.equal(run.child.exitCode, null,
        'cancellation must wait for the in-flight targeted insert');
      await holder.query('COMMIT');
      const report = await run.promise;
      assert(report.run_id);
      const row = (await pool.query(
        'SELECT payload FROM notifications WHERE id=$1', [r.id])).rows[0];
      assert.equal(row.payload.handled, 'cancelled',
        'the notification committed while cancellation waited is still cancelled');
      console.log('PASS a targeted insert racing cancellation is waited for and then swept');
    } finally {
      try { if (pending) await pending.catch(() => {}); } catch (_) {}
      try { if (run && run.child.exitCode === null) run.child.kill('SIGKILL'); } catch (_) {}
      await release(holder);
    }
  }

  console.log('PASS lock order + race suite (room→battle everywhere, no deadlocks, no orphans)');
}

main()
  .then(async () => { await closeAll(); await pool.end(); })
  .catch(async (err) => {
    console.error('FAIL:', err.message);
    await closeAll();
    await pool.end().catch(() => {});
    process.exitCode = 1;
  });
