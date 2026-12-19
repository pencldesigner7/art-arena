'use strict';

// Test-only preload: fail after HTTP, realtime and matchmaking startup.
const path = require('node:path');
const roomsPath = path.join(process.cwd(), 'rooms.js');
const rooms = require(roomsPath);

if (!rooms || typeof rooms.startCountdownSweeper !== 'function') {
  throw new Error('Startup regression injection could not locate the room sweeper.');
}

const originalStart = rooms.startCountdownSweeper;

rooms.startCountdownSweeper = function injectedStartupFailure() {
  originalStart();
  console.error('[test-injection] Countdown sweeper started; injecting startup failure.');
  throw new Error('INTENTIONAL_POST_LISTENER_STARTUP_FAILURE');
};
