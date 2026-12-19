'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createDbFacade, PHASE } = require('../db-facade');

function deferred() {
  let resolve;
  let reject;

  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });

  return { promise, resolve, reject };
}

function makePool() {
  const calls = [];
  const clients = [];
  let connectGate = null;
  let queryGate = null;
  let rollbackError = null;
  let releaseError = null;
  let endCalls = 0;
  let activeClientQueries = 0;
  let maxConcurrentClientQueries = 0;
  function makeClient() {
    const client = {
      released: false,
      releaseError: null,

           async query(sql) {
        calls.push(sql);
        activeClientQueries++;
        maxConcurrentClientQueries = Math.max(
          maxConcurrentClientQueries,
          activeClientQueries
        );

        try {
          if (queryGate) await queryGate.promise;
          if (String(sql).trim().toUpperCase() === 'ROLLBACK' && rollbackError) {
            throw rollbackError;
          }
          return { rows: [], command: String(sql).trim() };
        } finally {
          activeClientQueries--;
        }
      },

      release(error) {
        if (client.released) {
          throw new Error('Client released more than once');
        }
        if (!error && releaseError) {
          throw releaseError;
        }
        client.released = true;
        client.releaseError = error || null;
      },
    };

    clients.push(client);
    return client;
  }

  return {
    calls,
    clients,

    setQueryGate(gate) {
      queryGate = gate;
    },

    setRollbackError(error) {
      rollbackError = error;
    },

    setReleaseError(error) {
      releaseError = error;
    },

    get endCalls() {
      return endCalls;
    },

    get maxConcurrentClientQueries() {
      return maxConcurrentClientQueries;
    },
    async query(sql) {
      calls.push(sql);
      return { rows: [] };
    },

    async connect() {
      if (connectGate) {
        await connectGate.promise;
      }
      return makeClient();
    },

    setConnectGate(gate) {
      connectGate = gate;
    },

    async end() {
  endCalls++;
  while (clients.some((client) => !client.released)) {
    await new Promise((resolve) => setImmediate(resolve));
  }
},
  };
}

test('facade requires a valid pool', () => {
  assert.throws(() => createDbFacade({}), /pool/i);
});

test('ordinary queries require an active execution scope', async () => {
  const pool = makePool();
  const db = createDbFacade({ pool });

  await assert.rejects(
    db.query('SELECT 1'),
    /authority|scope|denied/i
  );
});

test('ordinary queries work inside a live scope', async () => {
  const pool = makePool();
  const db = createDbFacade({ pool });

  await db.runInScope(async () => {
    await db.query('SELECT 1');
  });

  assert.deepEqual(pool.calls, ['SELECT 1']);
});

test('a checked-out client supports a normal transaction', async () => {
  const pool = makePool();
  const db = createDbFacade({ pool });

  await db.runInScope(async () => {
    const client = await db.connect();

    await client.query('BEGIN');
    await client.query('SELECT 1');
    await client.query('COMMIT');
    await client.release();
  });

  assert.deepEqual(pool.calls, ['BEGIN', 'SELECT 1', 'COMMIT']);
  assert.deepEqual(pool.clients[0] && pool.clients[0].released, true);
});

test('revoked scope rejects new queries and acquisitions', async () => {
  const pool = makePool();
  const db = createDbFacade({ pool });

  await db.runInScope(async () => {
    db.revokeCurrentScope();

    await assert.rejects(
      db.query('SELECT 1'),
      /authority|scope|denied/i
    );

    await assert.rejects(
      db.connect(),
      /authority|scope|denied/i
    );
  });
});

test('an open transaction can roll back after scope revocation', async () => {
  const pool = makePool();
  const db = createDbFacade({ pool });

  await db.runInScope(async () => {
    const client = await db.connect();

    await client.query('BEGIN');
    db.revokeCurrentScope();

    await client.query('ROLLBACK');
    await client.release();
  });

  assert.equal(pool.clients[0].released, true);
});

test('revoked scope cannot commit an open transaction', async () => {
  const pool = makePool();
  const db = createDbFacade({ pool });

  await db.runInScope(async () => {
    const client = await db.connect();

    await client.query('BEGIN');
    db.revokeCurrentScope();

    await assert.rejects(
      client.query('COMMIT'),
      /authority|denied/i
    );

    await client.query('ROLLBACK');
    await client.release();
  });
});

test('revoked scope cannot run unrelated SQL through a lease', async () => {
  const pool = makePool();
  const db = createDbFacade({ pool });

  await db.runInScope(async () => {
    const client = await db.connect();

    await client.query('BEGIN');
    db.revokeCurrentScope();

    await assert.rejects(
      client.query('SELECT 1'),
      /authority|denied/i
    );

    await client.query('ROLLBACK');
    await client.release();
  });
});

test('a lease can be released after its scope is revoked', async () => {
  const pool = makePool();
  const db = createDbFacade({ pool });

  await db.runInScope(async () => {
    const client = await db.connect();

    db.revokeCurrentScope();
    await client.release();
    await client.release();
  });

  assert.equal(pool.clients[0].released, true);
});

test('late connection acquisition is disposed after revocation', async () => {
  const pool = makePool();
  const gate = deferred();
  pool.setConnectGate(gate);

  const db = createDbFacade({ pool });

  let acquisition;

  await db.runInScope(async () => {
    acquisition = db.connect();
    db.revokeCurrentScope();
  });

  gate.resolve();

  await assert.rejects(
    acquisition,
    /revoked|authority|denied/i
  );

  assert.equal(pool.clients[0].released, true);
});

test('failed disposal of a late connection remains visible to diagnostics', async () => {
  const pool = makePool();
  const gate = deferred();
  pool.setConnectGate(gate);
  const db = createDbFacade({ pool });
  const releaseFailure = new Error(
    'simulated late-connection disposal failure'
  );

  let acquisition;

  await db.runInScope(async () => {
    acquisition = db.connect();
    db.revokeCurrentScope();
  });

  pool.setReleaseError(releaseFailure);
  gate.resolve();

  await assert.rejects(acquisition, (error) => {
    assert.ok(error instanceof AggregateError);
    assert.match(error.message, /disposal failed/i);
    assert.ok(error.errors.some((item) => /authority was revoked/i.test(item.message)));
    assert.ok(error.errors.includes(releaseFailure));
    return true;
  });

  assert.equal(pool.clients[0].released, false);
  assert.equal(db.getDiagnostics().activeLeases, 1);
  assert.equal(db.getDiagnostics().leases[0].state, 'RELEASE_FAILED');
});


test('shutdown phase blocks new scopes', async () => {
  const pool = makePool();
  const db = createDbFacade({ pool });

  db.setPhase(PHASE.QUIESCING);

  await assert.rejects(
    db.runInScope(async () => {}),
    /shutdown|authority|denied/i
  );
});

test('diagnostics report active leases', async () => {
  const pool = makePool();
  const db = createDbFacade({ pool });

  await db.runInScope(async () => {
    const client = await db.connect();

    assert.equal(db.getDiagnostics().activeLeases, 1);

    await client.release();

    assert.equal(db.getDiagnostics().activeLeases, 0);
  });
});test('registered child task survives parent scope completion', async () => {
  const pool = makePool();
  const db = createDbFacade({ pool });
  const gate = deferred();

  let childTask;

  await db.runInScope(async () => {
    childTask = db.registerChildTask(async () => {
      await gate.promise;
      await db.query('SELECT 2');
    });
  });

  assert.equal(db.getDiagnostics().activeTasks, 1);

  gate.resolve();
  await childTask;

  assert.equal(db.getDiagnostics().activeTasks, 0);
  assert.deepEqual(pool.calls, ['SELECT 2']);
});test('revoking one request does not interrupt another request', async () => {
  const pool = makePool();
  const db = createDbFacade({ pool });
  const gate = deferred();

  const requestA = db.runInScope(async () => {
    db.revokeCurrentScope();

    await assert.rejects(
      db.query('SELECT A'),
      /authority|scope|denied/i
    );
  });

  const requestB = db.runInScope(async () => {
    await gate.promise;
    await db.query('SELECT B');
  });

  await requestA;
  gate.resolve();
  await requestB;

  assert.deepEqual(pool.calls, ['SELECT B']);
});test('registered child task can finish during quiescing', async () => {
  const pool = makePool();
  const db = createDbFacade({ pool });
  const gate = deferred();

  let childTask;

  await db.runInScope(async () => {
    childTask = db.registerChildTask(async () => {
      await gate.promise;
      await db.query('SELECT during shutdown');
    });
  });

  db.setPhase(PHASE.QUIESCING);
  gate.resolve();

  await assert.doesNotReject(childTask);

  assert.deepEqual(pool.calls, ['SELECT during shutdown']);
  assert.equal(db.getDiagnostics().activeTasks, 0);
});test('concurrent queries on one lease preserve submission order', async () => {
  const pool = makePool();
  const db = createDbFacade({ pool });

  let client;

  await db.runInScope(async () => {
    client = await db.connect();

    await client.query('BEGIN');

    const first = client.query('SELECT FIRST');
    const second = client.query('SELECT SECOND');

    await Promise.all([first, second]);

    await client.query('COMMIT');
    await client.release();
  });

  assert.deepEqual(pool.calls, [
    'BEGIN',
    'SELECT FIRST',
    'SELECT SECOND',
    'COMMIT',
  ]);
});test('concurrent client queries do not overlap', async () => {
  const pool = makePool();
  const db = createDbFacade({ pool });
  const gate = deferred();

  pool.setQueryGate(gate);

  await db.runInScope(async () => {
    const client = await db.connect();

    const first = client.query('SELECT FIRST');
    const second = client.query('SELECT SECOND');

    gate.resolve();

    await Promise.all([first, second]);

    await client.release();
  });

  assert.equal(
    pool.maxConcurrentClientQueries,
    1,
    'Queries on one client must execute one at a time.'
  );
});
test('release waits for an active client query to finish', async () => {
  const pool = makePool();
  const db = createDbFacade({ pool });
  const gate = deferred();

  pool.setQueryGate(gate);

  await db.runInScope(async () => {
    const client = await db.connect();

    const pendingQuery = client.query('SELECT HOLD');

    // Allow the queued query to begin executing.
    await new Promise((resolve) => setImmediate(resolve));

    const pendingRelease = client.release();

    // The client must remain checked out while its query is active.
    assert.equal(pool.clients[0].released, false);

    gate.resolve();

    await pendingQuery;
    await pendingRelease;

    assert.equal(pool.clients[0].released, true);
  });
});

test('release rolls back an unfinished transaction before returning the client', async () => {
  const pool = makePool();
  const db = createDbFacade({ pool });

  await db.runInScope(async () => {
    const client = await db.connect();

    await client.query('BEGIN');

    await client.release();
  });

  assert.deepEqual(pool.calls, ['BEGIN', 'ROLLBACK']);
  assert.equal(pool.clients[0].released, true);
});

test('failed automatic rollback discards the client and rejects release', async () => {
  const pool = makePool();
  const db = createDbFacade({ pool });
  const rollbackFailure = new Error('simulated rollback failure');

  pool.setRollbackError(rollbackFailure);

  await db.runInScope(async () => {
    const client = await db.connect();

    await client.query('BEGIN');

    await assert.rejects(
      client.release(),
      (error) => error === rollbackFailure
    );

    assert.equal(pool.clients[0].released, true);
    assert.equal(pool.clients[0].releaseError, rollbackFailure);
  });

  assert.deepEqual(pool.calls, ['BEGIN', 'ROLLBACK']);
  assert.equal(db.getDiagnostics().activeLeases, 0);
});


test('close waits for outstanding leases to be released', async () => {
  const pool = makePool();
  const db = createDbFacade({ pool });
  let closeResolved = false;

  await db.runInScope(async () => {
    const client = await db.connect();

    const closing = db.close().then(() => {
      closeResolved = true;
    });

    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(closeResolved, false);
    assert.equal(db.getDiagnostics().activeLeases, 1);

    await client.release();
    await closing;
  });

  assert.equal(closeResolved, true);
  assert.equal(db.getDiagnostics().activeLeases, 0);
});


test('concurrent close calls wait for the same shutdown', async () => {
  const pool = makePool();
  const db = createDbFacade({ pool });
  let firstResolved = false;
  let secondResolved = false;
  let client;
  let firstClose;
  let secondClose;

  try {
    await db.runInScope(async () => {
      client = await db.connect();

      firstClose = db.close().then(() => {
        firstResolved = true;
      });

      secondClose = db.close().then(() => {
        secondResolved = true;
      });

      await new Promise((resolve) => setImmediate(resolve));

      assert.equal(firstResolved, false);
      assert.equal(secondResolved, false);
    });
  } finally {
    if (client && !client.released) {
      await client.release();
    }

    await Promise.allSettled([firstClose, secondClose].filter(Boolean));
  }
});

test('concurrent close failure is shared and shutdown is not retried', async () => {
  const pool = makePool();
  const db = createDbFacade({ pool });
  const shutdownFailure = new Error('Pool shutdown failed');
  let endCalls = 0;

  pool.end = async () => {
    endCalls++;
    throw shutdownFailure;
  };

  const firstClose = db.close();
  const secondClose = db.close();

  assert.strictEqual(firstClose, secondClose);

  await assert.rejects(firstClose, (error) => error === shutdownFailure);
  await assert.rejects(secondClose, (error) => error === shutdownFailure);

  const thirdClose = db.close();

  assert.strictEqual(thirdClose, firstClose);
  await assert.rejects(thirdClose, (error) => error === shutdownFailure);

  assert.equal(endCalls, 1);
});

test('drain waits for registered child tasks and their connections', async () => {
  const pool = makePool();
  const db = createDbFacade({ pool });
  const gate = deferred();

  let childTask;

  await db.runInScope(async () => {
    childTask = db.registerChildTask(async () => {
      await gate.promise;

      const client = await db.connect();
      await client.query('SELECT CHILD DURING DRAIN');
      await client.release();
    });
  });

  const firstDrain = db.drain();
  const secondDrain = db.drain();

  assert.strictEqual(firstDrain, secondDrain);
  assert.equal(db.getDiagnostics().phase, PHASE.DRAINING);

  gate.resolve();

  await Promise.all([childTask, firstDrain]);

  assert.equal(pool.clients.length, 1);
  assert.equal(pool.clients[0].released, true);
  assert.equal(db.getDiagnostics().activeTasks, 0);
  assert.equal(db.getDiagnostics().activeConnections, 0);
  assert.equal(db.getDiagnostics().activeLeases, 0);
  assert.equal(db.getDiagnostics().phase, PHASE.DRAINING);
});

test('a root scope joining an external drain can await close without deadlock', async () => {
  const pool = makePool();
  const db = createDbFacade({ pool });
  const gate = deferred();

  let closeFinished = false;

  const rootScope = db.runInScope(async () => {
    await gate.promise;
    await db.close();
    closeFinished = true;
  });

  const draining = db.drain();

  assert.equal(db.getDiagnostics().phase, PHASE.DRAINING);
  assert.equal(db.getDiagnostics().activeScopes, 1);

  gate.resolve();

  await Promise.all([rootScope, draining]);

  assert.equal(closeFinished, true);
  assert.equal(db.getDiagnostics().activeScopes, 0);
  assert.equal(pool.endCalls, 1);
  assert.equal(db.getDiagnostics().phase, PHASE.EXITED);
});
test('drain waits for an active root scope doing non-database work', async () => {
  const pool = makePool();
  const db = createDbFacade({ pool });
  const gate = deferred();

  let scopeFinished = false;
  let drainFinished = false;

  const rootScope = db.runInScope(async () => {
    await gate.promise;
    scopeFinished = true;
  });

  assert.equal(db.getDiagnostics().activeScopes, 1);

  const draining = db.drain().then(() => {
    drainFinished = true;
  });

  assert.equal(db.getDiagnostics().phase, PHASE.DRAINING);

  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(scopeFinished, false);
  assert.equal(drainFinished, false);
  assert.equal(db.getDiagnostics().activeScopes, 1);

  gate.resolve();

  await Promise.all([rootScope, draining]);

  assert.equal(scopeFinished, true);
  assert.equal(drainFinished, true);
  assert.equal(db.getDiagnostics().activeScopes, 0);
  assert.equal(pool.endCalls, 0);
});
test('close waits for a pending connection acquisition and disposes it', async () => {
  const pool = makePool();
  const db = createDbFacade({ pool });
  const gate = deferred();

  pool.setConnectGate(gate);

  const request = db.runInScope(async () => {
    return db.connect();
  });

  // Allow the connection acquisition to reach the pool gate.
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(db.getDiagnostics().activeConnections, 1);

  const closing = db.close();

  assert.equal(db.getDiagnostics().phase, PHASE.QUIESCING);

  gate.resolve();

  await assert.rejects(
    request,
    /revoked|authority|denied/i
  );

  await closing;

  assert.equal(pool.clients.length, 1);
  assert.equal(pool.clients[0].released, true);
  assert.equal(db.getDiagnostics().activeConnections, 0);
  assert.equal(db.getDiagnostics().activeLeases, 0);
  assert.equal(db.getDiagnostics().phase, PHASE.EXITED);
});

test('shutdown phase transitions reject illegal transitions', async () => {
  const pool = makePool();
  const db = createDbFacade({ pool });

  db.setPhase(PHASE.QUIESCING);
  db.setPhase(PHASE.DRAINING);

  assert.throws(
    () => db.setPhase(PHASE.RUNNING),
    /invalid shutdown phase transition/i
  );

  assert.throws(
    () => db.setPhase(PHASE.CLOSING),
    /before drain completes/i
  );

  await db.drain();
  db.setPhase(PHASE.CLOSING);
  db.setPhase(PHASE.EXITED);

  assert.throws(
    () => db.setPhase(PHASE.RUNNING),
    /invalid shutdown phase transition/i
  );

  assert.equal(db.getDiagnostics().phase, PHASE.EXITED);
});


test('drain rejects when a lease cannot be released and close does not end the pool', async () => {
  const pool = makePool();
  const db = createDbFacade({ pool });
  const releaseFailure = new Error('simulated client release failure');

  let client;

  await db.runInScope(async () => {
    client = await db.connect();
  });

  pool.setReleaseError(releaseFailure);

  await assert.rejects(
    client.release(),
    (error) => error === releaseFailure
  );

  await assert.rejects(
    db.close(),
    (error) => error === releaseFailure
  );

  assert.equal(pool.clients[0].released, false);
  assert.equal(pool.endCalls, 0);
  assert.equal(db.getDiagnostics().activeLeases, 1);
  assert.equal(db.getDiagnostics().phase, PHASE.DRAINING);
});


test('close waits for an outstanding direct pool query', async () => {
  const pool = makePool();
  const db = createDbFacade({ pool });
  const gate = deferred();
  const queryStarted = deferred();

  pool.query = async () => {
    queryStarted.resolve();
    await gate.promise;
    return { rows: [] };
  };

  const request = db.runInScope(async () => {
    return db.query('SELECT PENDING DIRECT QUERY');
  });

  await queryStarted.promise;

  assert.equal(db.getDiagnostics().activeQueries, 1);

  const closing = db.close();

  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(pool.endCalls, 0);
  assert.equal(db.getDiagnostics().activeQueries, 1);

  gate.resolve();

  await Promise.all([request, closing]);

  assert.equal(pool.endCalls, 1);
  assert.equal(db.getDiagnostics().activeQueries, 0);
  assert.equal(db.getDiagnostics().phase, PHASE.EXITED);
});
