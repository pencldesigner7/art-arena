'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');

const TX = Object.freeze({
  IDLE: 'TX_IDLE',
  BEGIN_PENDING: 'TX_BEGIN_PENDING',
  OPEN: 'TX_OPEN',
  COMMIT_PENDING: 'TX_COMMIT_PENDING',
  ROLLBACK_PENDING: 'TX_ROLLBACK_PENDING',
  RELEASING: 'RELEASING',
  RELEASED: 'RELEASED',
  RELEASE_FAILED: 'RELEASE_FAILED',
});

const PHASE = Object.freeze({
  RUNNING: 'RUNNING',
  QUIESCING: 'QUIESCING',
  DRAINING: 'DRAINING',
  CLOSING: 'CLOSING',
  FORCING: 'FORCING',
  EXITED: 'EXITED',
});

function createDbFacade({ pool }) {
  if (!pool || typeof pool.query !== 'function' ||
      typeof pool.connect !== 'function') {
    throw new TypeError('A valid PostgreSQL pool is required.');
  }

  const storage = new AsyncLocalStorage();
  const leases = new Set();
  const tasks = new Set();
  const activeScopes = new Set();
  const scopeByOperation = new WeakMap();
  const drainExemptScopes = new Set();
  const activeQueries = new Set();
  const activeConnections = new Set();

  let phase = PHASE.RUNNING;
  let closed = false;
  let drainPromise = null;
  let drainCompleted = false;
  let closePromise = null;

  function currentScope() {
    return storage.getStore() || null;
  }

  function exemptShutdownCallerScope() {
    const scope = currentScope();
    if (scope) drainExemptScopes.add(scope);
  }

  function canStartWork() {
    return !closed && phase === PHASE.RUNNING;
  }

  function assertOrdinaryAuthority(scope) {
    const registeredTaskCanContinue =
      scope &&
      scope.registeredChild === true &&
      [PHASE.QUIESCING, PHASE.DRAINING].includes(phase);

    if (
      !scope ||
      !scope.active ||
      (!canStartWork() && !registeredTaskCanContinue)
    ) {
      throw new Error(
        'Database operation denied: execution authority revoked.'
      );
    }
  }

  function track(promise, collection) {
    collection.add(promise);

    promise.then(
      () => collection.delete(promise),
      () => collection.delete(promise)
    );

    return promise;
  }

  function runInScope(fn) {
    if (typeof fn !== 'function') {
      throw new TypeError('runInScope requires a function.');
    }

    if (!canStartWork()) {
      return Promise.reject(
        new Error('Cannot start database scope during shutdown.')
      );
    }

    const scope = {
      active: true,
      leases: new Set(),
    };

    const operation = storage.run(scope, async () => {
      try {
        return await fn();
      } finally {
        scope.active = false;
      }
    });

    scopeByOperation.set(operation, scope);
    return track(operation, activeScopes);
  }

  function registerChildTask(fn) {
    const parent = currentScope();
    assertOrdinaryAuthority(parent);

    if (typeof fn !== 'function') {
      throw new TypeError('registerChildTask requires a function.');
    }

    const child = {
      active: true,
      registeredChild: true,
      leases: new Set(),
    };
    const task = storage.run(child, async () => {
      try {
        return await fn();
      } finally {
        child.active = false;
      }
    });

    return track(task, tasks);
  }

  function revokeCurrentScope() {
    const scope = currentScope();

    if (scope) {
      scope.active = false;
    }
  }

  function isStandaloneTransactionCommand(sql, command) {
    if (typeof sql !== 'string') return false;

    const escaped = command.toUpperCase();
    const pattern = new RegExp(
      '^\\s*' + escaped + '\\s*;?\\s*$',
      'i'
    );

    return pattern.test(sql);
  }

  function createLease(client, owner) {
    const lease = {
      client,
      owner,
      state: TX.IDLE,
      released: false,
      releasePromise: null,
      cleanupUsed: false,
    };

    let queryTail = Promise.resolve();
    let releaseRequested = false;

    leases.add(lease);
    owner.leases.add(lease);

    function assertQueryAuthority(sql) {
      if (
        lease.released ||
        lease.state === TX.RELEASING ||
        lease.state === TX.RELEASED ||
        lease.state === TX.RELEASE_FAILED
      ) {
        throw new Error('Database lease is no longer active.');
      }

      const registeredChildCanContinue =
        owner.registeredChild === true &&
        [PHASE.QUIESCING, PHASE.DRAINING].includes(phase);

      if (
        owner.active &&
        (canStartWork() || registeredChildCanContinue)
      ) return;

      if (
        lease.state === TX.OPEN &&
        !lease.cleanupUsed &&
        isStandaloneTransactionCommand(sql, 'ROLLBACK') &&
        phase !== PHASE.FORCING &&
        phase !== PHASE.EXITED
      ) {
        lease.cleanupUsed = true;
        return 'cleanup';
      }

      throw new Error('Database query denied: lease authority revoked.');
    }

    async function executeQuery(sql, values) {
      const authority = assertQueryAuthority(sql);

      const command = typeof sql === 'string'
        ? sql.trim().replace(/;$/, '').trim().toUpperCase()
        : '';

      if (authority !== 'cleanup') {
        if (command === 'BEGIN') {
          if (lease.state !== TX.IDLE) {
            throw new Error('BEGIN denied: transaction is not idle.');
          }
          lease.state = TX.BEGIN_PENDING;
        } else if (command === 'COMMIT') {
          if (lease.state !== TX.OPEN) {
            throw new Error('COMMIT denied: no open transaction.');
          }
          lease.state = TX.COMMIT_PENDING;
        } else if (command === 'ROLLBACK') {
          if (lease.state !== TX.OPEN) {
            throw new Error('ROLLBACK denied: no open transaction.');
          }
          lease.state = TX.ROLLBACK_PENDING;
        }
      } else {
        lease.state = TX.ROLLBACK_PENDING;
      }

      try {
        const result = await client.query(sql, values);

        if (command === 'BEGIN') {
          lease.state = TX.OPEN;
        } else if (command === 'COMMIT' || command === 'ROLLBACK') {
          lease.state = TX.IDLE;
        }

        return result;
      } catch (error) {
        if (command === 'BEGIN') {
          lease.state = TX.IDLE;
        } else if (
          command === 'COMMIT' ||
          command === 'ROLLBACK' ||
          authority === 'cleanup'
        ) {
          lease.state = TX.OPEN;
        }

        throw error;
      }
    }

    function query(sql, values) {
      if (releaseRequested) {
        return Promise.reject(
          new Error('Database lease is no longer accepting queries.')
        );
      }

      const result = queryTail.then(() => executeQuery(sql, values));

      // Keep the queue usable even when an earlier query fails.
      queryTail = result.catch(() => undefined);

      return result;
    }

    function release() {
      if (lease.releasePromise) return lease.releasePromise;

      releaseRequested = true;

      lease.releasePromise = queryTail.then(async () => {
        if (lease.released) return;

        if (lease.state === TX.OPEN) {
          lease.state = TX.ROLLBACK_PENDING;

          try {
            await client.query('ROLLBACK');
            lease.state = TX.IDLE;
          } catch (error) {
            lease.state = TX.RELEASE_FAILED;
            client.release(error);
            lease.released = true;
            leases.delete(lease);
            owner.leases.delete(lease);
            throw error;
          }
        }

        lease.state = TX.RELEASING;

        client.release();
        lease.released = true;
        lease.state = TX.RELEASED;
        leases.delete(lease);
        owner.leases.delete(lease);
      }).catch((error) => {
        lease.state = TX.RELEASE_FAILED;
        throw error;
      });

      return lease.releasePromise;
    }

    return Object.freeze({
      query,
      release,
    });
  }
  async function connect() {
    const owner = currentScope();
    assertOrdinaryAuthority(owner);

    const acquisition = (async () => {
      const client = await pool.connect();

      // A scope may have been revoked while pool.connect() was pending.
      const registeredChildCanContinue =
        owner.registeredChild === true &&
        [PHASE.QUIESCING, PHASE.DRAINING].includes(phase);

      if (
        !owner.active ||
        (!canStartWork() && !registeredChildCanContinue)
      ) {
        const lease = createLease(client, owner);
        const authorityError = new Error(
          'Database connection acquired after authority was revoked.'
        );

        try {
          await lease.release();
        } catch (releaseError) {
          throw new AggregateError(
            [authorityError, releaseError],
            'Connection authority was revoked and disposal failed.'
          );
        }

        throw authorityError;
      }

      return createLease(client, owner);
    })();

    return track(acquisition, activeConnections);
  }
  async function query(sql, values) {
    const scope = currentScope();
    assertOrdinaryAuthority(scope);

    let operation;
    try {
      operation = Promise.resolve(pool.query(sql, values));
    } catch (error) {
      operation = Promise.reject(error);
    }

    return track(operation, activeQueries);
  }

  async function waitForDrain() {
    while (true) {
      const taskSnapshot = [...tasks];
      const scopeSnapshot = [...activeScopes].filter(
        (operation) => !drainExemptScopes.has(scopeByOperation.get(operation))
      );
      const querySnapshot = [...activeQueries];
      const connectionSnapshot = [...activeConnections];

      if (
        taskSnapshot.length === 0 &&
        scopeSnapshot.length === 0 &&
        querySnapshot.length === 0 &&
        connectionSnapshot.length === 0 &&
        leases.size === 0
      ) {
        break;
      }
      const releaseEntries = [...leases]
        .map((lease) => ({ lease, promise: lease.releasePromise }))
        .filter((entry) => entry.promise);

      const pending = [
        ...taskSnapshot,
        ...querySnapshot,
        ...connectionSnapshot,
        ...releaseEntries.map((entry) => entry.promise),
      ];

      if (pending.length === 0) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        continue;
      }

      const results = await Promise.allSettled(pending);
      const releaseOffset =
        taskSnapshot.length +
        querySnapshot.length +
        connectionSnapshot.length;

      for (let i = 0; i < releaseEntries.length; i++) {
        const result = results[releaseOffset + i];
        const lease = releaseEntries[i].lease;

        if (result.status === 'rejected' && leases.has(lease)) {
          throw result.reason;
        }
      }
    }
  }

  function drain() {
    exemptShutdownCallerScope();
    if (drainPromise) return drainPromise;

    if (phase === PHASE.RUNNING) {
      phase = PHASE.QUIESCING;
    }

    if (phase === PHASE.QUIESCING) {
      phase = PHASE.DRAINING;
    } else if (phase !== PHASE.DRAINING) {
      return Promise.reject(
        new Error('Database drain cannot start in the current phase.')
      );
    }

    drainPromise = Promise.resolve().then(waitForDrain).then(() => {
      drainCompleted = true;
    });
    return drainPromise;
  }

  function close() {
    exemptShutdownCallerScope();
    if (closePromise) return closePromise;

    if (phase === PHASE.RUNNING) {
      phase = PHASE.QUIESCING;
    }

    closePromise = Promise.resolve().then(async () => {
      await drain();

      phase = PHASE.CLOSING;
      closed = true;

      if (typeof pool.end === 'function') {
        await pool.end();
      }

      phase = PHASE.EXITED;
    });

    return closePromise;
  }

  function setPhase(nextPhase) {
    if (!Object.values(PHASE).includes(nextPhase)) {
      throw new TypeError('Invalid shutdown phase.');
    }

    if (nextPhase === phase) return;

    if (
      phase === PHASE.DRAINING &&
      nextPhase === PHASE.CLOSING &&
      !drainCompleted
    ) {
      throw new Error(
        'Database cannot enter CLOSING before drain completes.'
      );
    }

    const allowedTransitions = {
      [PHASE.RUNNING]: [PHASE.QUIESCING],
      [PHASE.QUIESCING]: [PHASE.DRAINING, PHASE.FORCING],
      [PHASE.DRAINING]: [PHASE.CLOSING, PHASE.FORCING],
      [PHASE.CLOSING]: [PHASE.EXITED],
      [PHASE.FORCING]: [PHASE.CLOSING, PHASE.EXITED],
      [PHASE.EXITED]: [],
    };

    if (!allowedTransitions[phase].includes(nextPhase)) {
      throw new Error(
        `Invalid shutdown phase transition: ${phase} -> ${nextPhase}.`
      );
    }

    phase = nextPhase;

    if (phase !== PHASE.RUNNING) {
      closed = true;
    }
  }

  function getDiagnostics() {
    return {
      phase,
      activeTasks: tasks.size,
      activeScopes: activeScopes.size,
      activeQueries: activeQueries.size,
      activeConnections: activeConnections.size,
      activeLeases: leases.size,
      leases: Array.from(leases, (lease) => ({
        state: lease.state,
        released: lease.released,
      })),
    };
  }

  return Object.freeze({
    query,
    connect,
    runInScope,
    registerChildTask,
    revokeCurrentScope,
    setPhase,
    drain,
    getDiagnostics,
    close,
  });
}

module.exports = {
  createDbFacade,
  PHASE,
  TX,
};
