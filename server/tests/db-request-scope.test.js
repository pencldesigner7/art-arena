'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createDbScopeMiddleware } = require('../db-request-scope');

function makeResponse() {
  const res = new EventEmitter();
  res.headersSent = false;
  res.writableEnded = false;
  return res;
}

function makeFacade() {
  let operation;

  return {
    runInScope(fn) {
      operation = Promise.resolve().then(fn);
      return operation;
    },
    get operation() {
      return operation;
    },
  };
}

test('request scope remains active until response finishes', async () => {
  const db = makeFacade();
  const res = makeResponse();
  let nextCalls = 0;

  const middleware = createDbScopeMiddleware(db);
  middleware({}, res, () => {
    nextCalls++;
  });

  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(nextCalls, 1);
  assert.equal(typeof db.operation.then, 'function');

  let completed = false;
  db.operation.then(() => {
    completed = true;
  });

  await Promise.resolve();
  assert.equal(completed, false);

  res.emit('finish');
  await db.operation;

  assert.equal(completed, true);
});

test('client disconnect closes the request scope', async () => {
  const db = makeFacade();
  const res = makeResponse();

  createDbScopeMiddleware(db)({}, res, () => {});

  await new Promise((resolve) => setImmediate(resolve));
  res.emit('close');

  await db.operation;
  assert.equal(db.operation instanceof Promise, true);
});

test('finish and close events settle the scope only once', async () => {
  const db = makeFacade();
  const res = makeResponse();

  createDbScopeMiddleware(db)({}, res, () => {});

  await new Promise((resolve) => setImmediate(resolve));

  res.emit('finish');
  res.emit('close');

  await db.operation;
  assert.equal(res.listenerCount('finish'), 0);
});

test('scope startup rejection is forwarded to Express', async () => {
  const expected = new Error('Scope startup rejected');
  const db = {
    runInScope() {
      return Promise.reject(expected);
    },
  };
  const res = makeResponse();
  const errors = [];

  createDbScopeMiddleware(db)({}, res, (error) => {
    if (error) errors.push(error);
  });

  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(errors, [expected]);
});

test('synchronous downstream exception is forwarded to Express error handling', async () => {
  const expected = new Error('Downstream middleware threw');
  const db = makeFacade();
  const res = makeResponse();
  const calls = [];

  createDbScopeMiddleware(db)({}, res, (error) => {
    calls.push(error || null);
    if (!error) throw expected;
  });

  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(calls.length, 2);
  assert.equal(calls[0], null);
  assert.equal(calls[1], expected);
  await db.operation;
});

test('factory rejects an invalid database facade', () => {
  assert.throws(
    () => createDbScopeMiddleware({}),
    /runInScope/
  );
});