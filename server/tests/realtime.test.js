'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const WebSocket = require('ws');
const { createDbFacade } = require('../db-facade');
const {
  initRealtime,
  closeRealtime,
} = require('../realtime');

function deferred() {
  let resolve;
  let reject;

  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });

  return { promise, resolve, reject };
}

function makeDb() {
  const pool = {
    async query() {
      return { rows: [] };
    },

    async connect() {
      return {
        async query() {
          return { rows: [] };
        },
        release() {},
      };
    },

    async end() {},
  };

  return createDbFacade({ pool });
}

async function startHub(options = {}) {
  const server = createServer();

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  initRealtime(server, {
    db: makeDb(),
    sessionUser: async () => ({
      id: 'user-1',
      username: 'arena-user',
      display_name: 'Arena User',
      account_status: 'active',
    }),
    DEV: false,
    ...options,
  });

  const address = server.address();

  return {
    server,
    url: `ws://127.0.0.1:${address.port}/api/realtime`,
    async cleanup() {
      await closeRealtime();

      if (server.listening) {
        await new Promise((resolve, reject) => {
          server.close((error) => error ? reject(error) : resolve());
        });
      }
    },
  };
}

function waitForMessage(ws, predicate = () => true, timeoutMs = 1500) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.removeListener('message', onMessage);
      reject(new Error('Timed out waiting for WebSocket message.'));
    }, timeoutMs);

    function onMessage(raw) {
      let message;

      try {
        message = JSON.parse(raw.toString());
      } catch (_) {
        return;
      }

      if (!predicate(message)) return;

      clearTimeout(timer);
      ws.removeListener('message', onMessage);
      resolve(message);
    }

    ws.on('message', onMessage);
  });
}

function waitForClose(ws, timeoutMs = 1500) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.removeListener('close', onClose);
      reject(new Error('Timed out waiting for WebSocket close.'));
    }, timeoutMs);

    function onClose(code, reason) {
      clearTimeout(timer);
      resolve({ code, reason: reason.toString() });
    }

    ws.once('close', onClose);
  });
}

async function waitUntil(predicate, timeoutMs = 1500) {
  const started = Date.now();

  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error('Timed out waiting for condition.');
    }

    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test('authenticated connection preserves hello and subscription protocol', async () => {
  let authRequest;

  const hub = await startHub({
    sessionUser: async (req) => {
      authRequest = req;

      return {
        id: 'user-1',
        username: 'arena-user',
        display_name: 'Arena User',
        account_status: 'active',
      };
    },
    canViewRoom: async (room, user) => ({
      ok: room === 'ROOM123' && user.id === 'user-1',
    }),
  });

  try {
    const ws = new WebSocket(`${hub.url}?token=test-token`);

    try {
      const hello = await waitForMessage(ws, (m) => m.type === 'hello');

      assert.deepEqual(hello.user, {
        id: 'user-1',
        username: 'arena-user',
        display_name: 'Arena User',
      });

      assert.equal(authRequest.query.token, 'test-token');
      assert.equal(authRequest.originalUrl, '/api/realtime?token=test-token');

      const subscribed = waitForMessage(
        ws,
        (m) => m.type === 'subscribed'
      );

      ws.send(JSON.stringify({
        type: 'subscribe',
        room: 'ROOM123',
      }));

      assert.deepEqual(await subscribed, {
        type: 'subscribed',
        room: 'ROOM123',
      });

      const unsubscribed = waitForMessage(
        ws,
        (m) => m.type === 'unsubscribed'
      );

      ws.send(JSON.stringify({
        type: 'unsubscribe',
        room: 'ROOM123',
      }));

      assert.deepEqual(await unsubscribed, {
        type: 'unsubscribed',
        room: 'ROOM123',
      });
    } finally {
      if (ws.readyState === WebSocket.OPEN) ws.close();
    }
  } finally {
    await hub.cleanup();
  }
});

test('unauthenticated connection receives rejection and close code 4401', async () => {
  const hub = await startHub({
    sessionUser: async () => null,
  });

  try {
    const ws = new WebSocket(hub.url);

    const errorMessage = await waitForMessage(
      ws,
      (m) => m.type === 'error'
    );

    assert.deepEqual(errorMessage, {
      type: 'error',
      error: 'Not authenticated.',
    });

    const closed = await waitForClose(ws);

    assert.equal(closed.code, 4401);
    assert.equal(closed.reason, 'unauthorized');
  } finally {
    await hub.cleanup();
  }
});

test('disconnect cleanup runs after an authenticated client disconnects', async () => {
  const disconnected = deferred();

  const hub = await startHub({
    onUserDisconnect: async (userId) => {
      disconnected.resolve(userId);
    },
  });

  try {
    const ws = new WebSocket(hub.url);

    await waitForMessage(ws, (m) => m.type === 'hello');

    ws.close();

    assert.equal(await disconnected.promise, 'user-1');
  } finally {
    await hub.cleanup();
  }
});

test('shutdown waits for an in-flight database-scoped message task', async () => {
  const accessStarted = deferred();
  const accessGate = deferred();

  const hub = await startHub({
    canViewRoom: async () => {
      accessStarted.resolve();
      await accessGate.promise;
      return { ok: true };
    },
    closeTimeoutMs: 100,
  });

  try {
    const ws = new WebSocket(hub.url);

    await waitForMessage(ws, (m) => m.type === 'hello');

    ws.send(JSON.stringify({
      type: 'subscribe',
      room: 'PENDING',
    }));

    await accessStarted.promise;

    let shutdownFinished = false;

    const shutdown = closeRealtime().then(() => {
      shutdownFinished = true;
    });

    await waitForClose(ws);

    await new Promise((resolve) => setTimeout(resolve, 30));

    assert.equal(
      shutdownFinished,
      false,
      'Shutdown must wait while the database-scoped message task is pending.'
    );

    accessGate.resolve();

    await shutdown;

    assert.equal(shutdownFinished, true);
  } finally {
    accessGate.resolve();
    await hub.cleanup();
  }
});
