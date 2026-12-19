'use strict';

function createDbScopeMiddleware(db) {
  if (!db || typeof db.runInScope !== 'function') {
    throw new TypeError('A database facade with runInScope() is required.');
  }

  return function dbScopeMiddleware(req, res, next) {
    if (!res || typeof res.once !== 'function') {
      return next(new TypeError('An HTTP response emitter is required.'));
    }

    let settled = false;
    let nextInvoked = false;
    let nextThrew = false;
    let resolveScope;

    const scopeDone = new Promise((resolve) => {
      resolveScope = resolve;
    });

    function finishScope() {
      if (settled) return;
      settled = true;
      resolveScope();
    }

    res.once('finish', finishScope);
    res.once('close', finishScope);

    let operation;

    try {
      operation = db.runInScope(() => {
        nextInvoked = true;

        try {
          next();
        } catch (error) {
          nextThrew = true;
          finishScope();
          next(error);
        }

        return scopeDone;
      });
    } catch (error) {
      finishScope();
      return next(error);
    }

    Promise.resolve(operation).catch((error) => {
      if (
        (!nextInvoked || nextThrew) &&
        !res.headersSent &&
        !res.writableEnded
      ) {
        finishScope();
        next(error);
      }
    });
  };
}

module.exports = { createDbScopeMiddleware };