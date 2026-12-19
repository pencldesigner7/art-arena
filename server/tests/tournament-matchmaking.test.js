
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');

const events = [];
let precheck;
let connectFailure = null;
let releaseFailure = null;
let queryFailure = null;
let precheckGate = null;
let queueAvailable = true;
let activeSweepClient = null;

const db = {
  async query(sql) {
    events.push('precheck');
    if (precheckGate) await precheckGate;
    return { rows: [{ has_q: precheck.has_q, has_room: precheck.has_room }] };
  },
  async connect() {
    events.push('connect');
    if (connectFailure) throw connectFailure;

    const client = {
      async query(sql) {
        const normalized = sql.trim().replace(/\s+/g, ' ').toUpperCase();
        events.push(normalized.startsWith('SELECT') ? 'select' :
          normalized.startsWith('INSERT') ? 'insert' :
          normalized.startsWith('UPDATE') ? 'update' :
          normalized);

        if (queryFailure && normalized.startsWith('INSERT')) {
          throw queryFailure;
        }

        if (normalized === 'SELECT R.ID, R.CODE, R.MAX_PLAYERS, (SELECT COUNT(*)::INT FROM ROOM_PARTICIPANTS RP WHERE RP.ROOM_ID = R.ID AND RP.STATE IN (\'WAITING\',\'READY\')) AS PLAYER_COUNT FROM BATTLE_ROOMS R WHERE R.BATTLE_MODE = \'TOURNAMENT\' AND R.VISIBILITY = \'PUBLIC\' AND R.STATUS = \'LOBBY\' AND R.BRACKET IS NULL AND R.DELETED_AT IS NULL ORDER BY R.CREATED_AT ASC FOR UPDATE SKIP LOCKED') {
          return { rows: [{ id: 'room-1', code: 'ARENA1', max_players: 2, player_count: 0 }] };
        }

        if (normalized.includes('FROM MATCHMAKING_QUEUE') && normalized.includes('LIMIT 1')) {
          if (!queueAvailable) return { rows: [] };
          queueAvailable = false;
          return { rows: [{ user_id: 'user-1' }] };
        }

        if (normalized.includes('FROM ROOM_PARTICIPANTS') && normalized.includes('USER_ID = $2')) {
          return { rows: [] };
        }

        return { rows: [] };
      },
      async release() {
        events.push('release');
        if (releaseFailure) throw releaseFailure;
      }
    };

    activeSweepClient = client;
    return client;
  }
};

const realtime = {
  sendToUser() { events.push('sendToUser'); },
  emitRoom() { events.push('emitRoom'); },
  broadcastRoomsList() { events.push('broadcastRoomsList'); }
};

const rooms = {
  createMatchRoom() {},
  async activeRoomOf() { return null; },
  async pickSeatForJoin() { return 1; },
  newRoomCode() { return 'NEWROOM'; }
};

const originalLoad = Module._load;
Module._load = function(request, parent, isMain) {
  if (parent && parent.filename === path.join(__dirname, '..', 'matchmaking.js')) {
    if (request === './lib') {
      return {
        db,
        HttpError: class HttpError extends Error {},
        ah: fn => fn,
        requireAuth: (req, res, next) => next && next(),
        avatarUrlOf: () => null
      };
    }
    if (request === './realtime') return realtime;
    if (request === './rooms') return rooms;
  }
  return originalLoad.call(this, request, parent, isMain);
};

const modulePath = path.join(__dirname, '..', 'matchmaking.js');
delete require.cache[require.resolve(modulePath)];
const matchmaking = require(modulePath);
Module._load = originalLoad;

function reset() {
  events.length = 0;
  precheck = { has_q: true, has_room: true };
  connectFailure = null;
  releaseFailure = null;
  queryFailure = null;
  precheckGate = null;
  queueAvailable = true;
  activeSweepClient = null;
}

test('successful tournament seating commits, releases, then notifies', async () => {
  reset();

  await matchmaking.matchTournamentSearchers();

  assert.ok(events.includes('BEGIN'));
  assert.ok(events.includes('COMMIT'));
  assert.ok(events.includes('release'));
  assert.ok(events.includes('sendToUser'));
  assert.ok(events.includes('emitRoom'));
  assert.ok(events.includes('broadcastRoomsList'));

  assert.ok(events.indexOf('COMMIT') < events.indexOf('release'));
  assert.ok(events.indexOf('release') < events.indexOf('sendToUser'));
  assert.ok(events.indexOf('release') < events.indexOf('broadcastRoomsList'));
});

test('transaction failure rolls back, releases, and sends no notifications', async () => {
  reset();
  queryFailure = new Error('simulated insert failure');

  await matchmaking.matchTournamentSearchers();

  assert.ok(events.includes('ROLLBACK'));
  assert.ok(events.includes('release'));
  assert.ok(!events.includes('sendToUser'));
  assert.ok(!events.includes('emitRoom'));
  assert.ok(!events.includes('broadcastRoomsList'));
});

test('empty pre-check avoids acquiring a database connection', async () => {
  reset();
  precheck = { has_q: false, has_room: true };

  await matchmaking.matchTournamentSearchers();

  assert.ok(events.includes('precheck'));
  assert.ok(!events.includes('connect'));
});

test('concurrent invocation does not start a second sweep', async () => {
  reset();

  let releaseGate;
  precheckGate = new Promise(resolve => { releaseGate = resolve; });

  const first = matchmaking.matchTournamentSearchers();
  await new Promise(resolve => setImmediate(resolve));

  const second = await matchmaking.matchTournamentSearchers();
  assert.equal(second, undefined);
  assert.equal(events.filter(e => e === 'precheck').length, 1);

  precheckGate = null;
  releaseGate();
  await first;
});

test('release failure rejects but does not permanently lock the sweeper', async () => {
  reset();
  releaseFailure = new Error('simulated release failure');

  await assert.rejects(
    matchmaking.matchTournamentSearchers(),
    /simulated release failure/
  );

  assert.ok(events.includes('COMMIT'), 'transaction should already be committed');
  assert.ok(events.includes('release'), 'release should have been attempted');
  assert.ok(events.includes('sendToUser'), 'user notification should still be sent');
  assert.ok(events.includes('emitRoom'), 'room notification should still be sent');
  assert.ok(events.includes('broadcastRoomsList'), 'room-list broadcast should still happen');
  assert.ok(events.indexOf('COMMIT') < events.indexOf('release'));
  assert.ok(events.indexOf('release') < events.indexOf('sendToUser'));

  releaseFailure = null;
  reset();

  await assert.doesNotReject(matchmaking.matchTournamentSearchers());
  assert.ok(events.includes('COMMIT'));
});

test('connection acquisition failure does not leave the sweep locked', async () => {
  reset();
  connectFailure = new Error('simulated connection failure');

  await assert.rejects(
    matchmaking.matchTournamentSearchers(),
    /simulated connection failure/
  );

  reset();
  await assert.doesNotReject(matchmaking.matchTournamentSearchers());
  assert.ok(events.includes('COMMIT'));
});


