'use strict';

/**
 * ART ARENA™ — REAL-TIME COMMUNICATION
 *
 * Shared HTTP/WebSocket hub with tracked database execution scopes.
 * Existing protocol and public exports are preserved.
 */

const { WebSocketServer } = require('ws');
const { DEV, sessionUser, db: defaultDb } = require('./lib');

const HEARTBEAT_MS = 30000;
const MAX_SUBS_PER_CLIENT = 8;
const LOBBY_CHANNEL = 'lobby';
const DEFAULT_CLOSE_TIMEOUT_MS = 5000;
let closeTimeoutMs = DEFAULT_CLOSE_TIMEOUT_MS;

let wss = null;
let httpServer = null;
let upgradeHandler = null;
let heartbeatTimer = null;
let closing = false;
let closePromise = null;

const clients = new Set();
const pendingTasks = new Set();

function logTaskFailure(label, error) {
  console.error(`[realtime] ${label}:`, error && error.message || error);
}

function trackTask(operation, label) {
  const tracked = Promise.resolve(operation);
  pendingTasks.add(tracked);

  const cleanup = () => pendingTasks.delete(tracked);
  tracked.then(cleanup, cleanup);

  tracked.catch((error) => logTaskFailure(label, error));
  return tracked;
}

function emitRoom(roomCode, event) {
  broadcast(roomCode, { type: 'room.event', room: roomCode, event });
}

function broadcastRoomsList(reason) {
  broadcast(LOBBY_CHANNEL, {
    type: 'rooms.list',
    reason: reason || 'updated',
  });
}

function sendToUser(userId, obj) {
  const data = JSON.stringify(obj);
  let delivered = 0;

  for (const c of clients) {
    if (
      !c.closed &&
      c.user &&
      c.user.id === userId &&
      c.ws.readyState === 1
    ) {
      try {
        c.ws.send(data);
        delivered++;
      } catch (_) {}
    }
  }

  if (DEV) {
    console.log(
      `  ⚡ rt ${obj && obj.type} → user:${String(userId).slice(0, 8)}… (delivered=${delivered})`
    );
  }
}

function isUserOnline(userId) {
  for (const c of clients) {
    if (
      !c.closed &&
      c.user &&
      c.user.id === userId &&
      c.ws.readyState === 1
    ) {
      return true;
    }
  }

  return false;
}

function broadcast(channel, message) {
  const data = JSON.stringify(message);
  let delivered = 0;

  for (const c of clients) {
    if (
      !c.closed &&
      c.subs.has(channel) &&
      c.ws.readyState === 1
    ) {
      try {
        c.ws.send(data);
        delivered++;
      } catch (_) {}
    }
  }

  if (DEV) {
    console.log(`  ⚡ rt ${message.type} → ${channel} (delivered=${delivered})`);
  }
}

function send(c, obj) {
  if (!c || c.closed) return;

  try {
    if (c.ws.readyState === 1) {
      c.ws.send(JSON.stringify(obj));
    }
  } catch (_) {}
}

async function userForUpgrade(req, authenticate) {
  const url = new URL(req.url, 'http://localhost');

  return authenticate({
    headers: req.headers,
    query: Object.fromEntries(url.searchParams.entries()),
    originalUrl: req.url,
  });
}

async function handleMessage(c, raw, canViewRoom, dev) {
  if (c.closed || closing) return;

  let msg;

  try {
    msg = JSON.parse(raw.toString());
  } catch (_) {
    return send(c, { type: 'error', error: 'Bad message.' });
  }

  if (dev) {
    console.log(
      `  ⚡ msg from @${c.user.username}: ${msg && msg.type}${msg && msg.room ? ' ' + msg.room : ''}`
    );
  }

  if (!msg || typeof msg.type !== 'string') {
    return send(c, { type: 'error', error: 'Bad message.' });
  }

  if (
    msg.type === 'subscribe' &&
    typeof msg.room === 'string' &&
    msg.room.length > 0 &&
    msg.room.length <= 20
  ) {
    const channel = msg.room;

    if (c.subs.has(channel)) return;

    if (c.subs.size >= MAX_SUBS_PER_CLIENT) {
      return send(c, { type: 'error', error: 'Too many subscriptions.' });
    }

    if (channel !== LOBBY_CHANNEL) {
      let access;

      try {
        access = await canViewRoom(channel, c.user);
      } catch (_) {
        access = {
          ok: false,
          reason: 'You cannot view that room.',
        };
      }

      if (c.closed || closing) return;

      if (!access || !access.ok) {
        return send(c, {
          type: 'error',
          error: (access && access.reason) || 'You cannot view that room.',
        });
      }
    }

    if (c.closed || closing) return;

    c.subs.add(channel);
    send(c, { type: 'subscribed', room: channel });

    if (dev) {
      console.log(`  ⚡ @${c.user.username} sub +${channel}`);
    }

    return;
  }

  if (msg.type === 'unsubscribe' && typeof msg.room === 'string') {
    if (c.subs.delete(msg.room)) {
      send(c, { type: 'unsubscribed', room: msg.room });

      if (dev) {
        console.log(`  ⚡ @${c.user.username} sub -${msg.room}`);
      }
    }
  }
}

function initRealtime(server, opts = {}) {
  if (wss) {
    throw new Error('Realtime hub is already initialized.');
  }

  const db = opts.db || defaultDb;
  const authenticate = opts.sessionUser || sessionUser;
  const WebSocketServerClass = opts.WebSocketServer || WebSocketServer;
  const dev = opts.DEV === undefined ? DEV : Boolean(opts.DEV);
  const canViewRoom = opts.canViewRoom || (async () => ({ ok: true }));
  const onUserDisconnect = opts.onUserDisconnect || null;

  if (
    !db ||
    typeof db.runInScope !== 'function' ||
    typeof db.registerChildTask !== 'function'
  ) {
    throw new TypeError('Realtime requires a database facade with runInScope() and registerChildTask().');
  }

  if (typeof authenticate !== 'function') {
    throw new TypeError('Realtime requires a session authentication function.');
  }

  if (!server || typeof server.on !== 'function') {
    throw new TypeError('Realtime requires an HTTP server emitter.');
  }

  if (typeof canViewRoom !== 'function') {
    throw new TypeError('canViewRoom must be a function.');
  }

  if (
    onUserDisconnect !== null &&
    typeof onUserDisconnect !== 'function'
  ) {
    throw new TypeError('onUserDisconnect must be a function.');
  }

  closeTimeoutMs = Number.isFinite(opts.closeTimeoutMs)
    ? Math.max(0, opts.closeTimeoutMs)
    : DEFAULT_CLOSE_TIMEOUT_MS;

  // The production facade is the default. Keep the selected facade local
  // to this hub instance through the task wrapper.
  const runTask = (fn, label, allowDuringClose = false) => {
    if (closing && !allowDuringClose) return Promise.resolve();

    let operation;

    try {
      operation = db.runInScope(() => db.registerChildTask(fn));
    } catch (error) {
      operation = Promise.reject(error);
    }

    return trackTask(operation, label);
  };

  wss = new WebSocketServerClass({
    noServer: true,
    maxPayload: 16 * 1024,
  });

  httpServer = server;
  closing = false;
  closePromise = null;

  upgradeHandler = (req, socket, head) => {
    let pathname;

    try {
      pathname = new URL(req.url, 'http://localhost').pathname;
    } catch (_) {
      pathname = '';
    }

    if (pathname !== '/api/realtime' || closing || !wss) {
      socket.destroy();
      return;
    }

    const activeServer = wss;

    try {
      activeServer.handleUpgrade(req, socket, head, (ws) => {
        if (closing || wss !== activeServer) {
          try {
            ws.close(1001, 'server shutting down');
          } catch (_) {}
          return;
        }

        activeServer.emit('connection', ws, req);
      });
    } catch (error) {
      logTaskFailure('upgrade failed', error);
      try {
        socket.destroy();
      } catch (_) {}
    }
  };

  server.on('upgrade', upgradeHandler);

  wss.on('connection', (ws, req) => {
    const c = {
      ws,
      user: null,
      subs: new Set(),
      alive: true,
      ready: false,
      queue: [],
      closed: false,
    };

    clients.add(c);

    ws.on('message', (raw) => {
      if (c.closed || closing) return;

      if (!c.ready) {
        c.queue.push(raw);
        return;
      }

      runTask(
        () => handleMessage(c, raw, canViewRoom, dev),
        'message processing'
      );
    });

    ws.on('pong', () => {
      c.alive = true;
    });

    ws.on('close', () => {
      if (c.closed) return;

      c.closed = true;
      c.ready = false;
      c.queue.length = 0;
      clients.delete(c);

      if (c.user && onUserDisconnect) {
        runTask(
          () => onUserDisconnect(c.user.id),
          'disconnect cleanup',
          true
        );
      }

      if (dev) {
        console.log(
          `  ⚡ ws disconnect @${c.user ? c.user.username : 'unauth'}`
        );
      }
    });

    ws.on('error', () => {
      try {
        ws.terminate();
      } catch (_) {}
    });

    runTask(async () => {
      let user = null;

      try {
        user = await userForUpgrade(req, authenticate);
      } catch (_) {
        user = null;
      }

      if (c.closed || closing) return;

      if (!user || user.account_status !== 'active') {
        if (dev) {
          console.log('  ! ws rejected: bad/expired session or inactive account');
        }

        send(c, { type: 'error', error: 'Not authenticated.' });

        try {
          ws.close(4401, 'unauthorized');
        } catch (_) {}

        return;
      }

      if (c.closed || closing) return;

      c.user = user;

      if (dev) {
        console.log(`  ⚡ ws connect @${user.username}`);
      }

      send(c, {
        type: 'hello',
        user: {
          id: user.id,
          username: user.username,
          display_name: user.display_name,
        },
      });

      c.ready = true;

      const pending = c.queue;
      c.queue = [];

      for (const raw of pending) {
        if (c.closed || closing) break;

        runTask(
          () => handleMessage(c, raw, canViewRoom, dev),
          'queued message processing'
        );
      }
    }, 'connection authentication');
  });

  heartbeatTimer = setInterval(() => {
    if (closing) return;

    for (const c of clients) {
      if (c.closed) continue;

      if (!c.alive) {
        try {
          c.ws.terminate();
        } catch (_) {}
        continue;
      }

      c.alive = false;

      try {
        c.ws.ping();
      } catch (_) {}
    }
  }, HEARTBEAT_MS);

  heartbeatTimer.unref();

  if (dev) {
    console.log('RT realtime hub: WebSocket endpoint /api/realtime ready');
  }
}

async function waitForPendingTasks() {
  // Disconnect handlers may add tasks while WebSocket close events fire.
  // Repeat until the set is genuinely empty.
  while (pendingTasks.size > 0) {
    const batch = Array.from(pendingTasks);
    await Promise.allSettled(batch);
  }
}

function closeRealtime() {
  if (closePromise) return closePromise;
  if (!wss) return Promise.resolve();

  closing = true;

  const activeServer = wss;
  const activeHttpServer = httpServer;
  const activeUpgradeHandler = upgradeHandler;

  closePromise = (async () => {
    let timeout = null;

    try {
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }

      if (activeHttpServer && activeUpgradeHandler) {
        activeHttpServer.removeListener('upgrade', activeUpgradeHandler);
      }

      const serverClosed = new Promise((resolve, reject) => {
        const onClose = () => resolve();

        activeServer.once('close', onClose);

        try {
          activeServer.close();
        } catch (error) {
          activeServer.removeListener('close', onClose);
          reject(error);
        }
      });

      for (const c of clients) {
        try {
          if (c.ws.readyState === 1) {
            c.ws.close(1001, 'server shutting down');
          } else if (c.ws.readyState === 0) {
            c.ws.terminate();
          }
        } catch (_) {
          try {
            c.ws.terminate();
          } catch (_) {}
        }
      }

      let closeTimer;

      const timedOut = new Promise((resolve) => {
        closeTimer = setTimeout(
          () => resolve(false),
          closeTimeoutMs
        );
      });

      timeout = closeTimer;

      const closedGracefully = await Promise.race([
        serverClosed.then(() => true),
        timedOut,
      ]);

      if (!closedGracefully) {
        for (const c of clients) {
          try {
            c.ws.terminate();
          } catch (_) {}
        }
      }

      await serverClosed;

      if (timeout) {
        clearTimeout(timeout);
        timeout = null;
      }

      await waitForPendingTasks();
    } finally {
      if (timeout) clearTimeout(timeout);

      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }

      clients.clear();

      if (wss === activeServer) {
        wss = null;
      }

      httpServer = null;
      upgradeHandler = null;
    }
  })();

  return closePromise;
}

module.exports = {
  initRealtime,
  closeRealtime,
  emitRoom,
  broadcastRoomsList,
  sendToUser,
  isUserOnline,
  LOBBY_CHANNEL,
};
