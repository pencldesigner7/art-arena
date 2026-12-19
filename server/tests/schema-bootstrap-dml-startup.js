'use strict';

// Safe isolated DML-only application-role startup regression test.
// This test deliberately separates:
//   1. A DML-only role, which must be unable to execute DDL.
//   2. A migration-capable isolated test administrator, used to boot the
//      real server because startup migrations require DDL privileges.
//
// IMPORTANT: This does NOT prove that the production server can boot or
// operate using DML-only credentials.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');
const { Client } = require('pg');

const ADMIN_URL = process.env.TEST_PG_ADMIN_URL;
const PSQL_BIN = process.env.PSQL_BIN;
const PORT = Number(process.env.TEST_BOOT_PORT);
const BASE = `http://127.0.0.1:${PORT}`;
const SCHEMA = path.join(__dirname, '..', 'schema.sql');

if (!ADMIN_URL) throw new Error('TEST_PG_ADMIN_URL is required; no fallback is permitted.');
if (!PSQL_BIN || !fs.existsSync(PSQL_BIN)) throw new Error('PSQL_BIN must identify an existing executable.');
if (!Number.isInteger(PORT) || PORT !== 55434) throw new Error('TEST_BOOT_PORT must be exactly 55434.');

const adminBase = new URL(ADMIN_URL);
if (adminBase.hostname !== '127.0.0.1' || Number(adminBase.port) !== 55432) {
  throw new Error('Safety refusal: TEST_PG_ADMIN_URL must target 127.0.0.1:55432.');
}

if (!fs.existsSync(SCHEMA)) throw new Error(`Canonical schema file missing: ${SCHEMA}`);

const suffix = `${process.pid}_${Date.now()}`;
const DB = `aa_bootstrap_${suffix}`;
const ROLE = `aa_bootstrap_${suffix}`;
const ROLE_PW = crypto.randomBytes(24).toString('hex');

function urlForDatabase(database) {
  const u = new URL(ADMIN_URL);
  u.pathname = `/${database}`;
  return u;
}

const TARGET_ADMIN_URL = urlForDatabase(DB).toString();

function appUrl() {
  const u = new URL(TARGET_ADMIN_URL);
  u.username = ROLE;
  u.password = ROLE_PW;
  return u.toString();
}

const APP_URL = appUrl();

async function admin(sql, database) {
  const u = database ? urlForDatabase(database) : new URL(ADMIN_URL);
  const c = new Client({ connectionString: u.toString() });
  await c.connect();
  try {
    return await c.query(sql);
  } finally {
    await c.end();
  }
}

async function asApp(sql, params) {
  const c = new Client({ connectionString: APP_URL });
  await c.connect();
  try {
    return await c.query(sql, params);
  } finally {
    await c.end();
  }
}

async function http(method, p, body, token) {
  const r = await fetch(BASE + '/api' + p, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let d = null;
  try { d = await r.json(); } catch (_) {}
  return { status: r.status, body: d };
}

function waitForProcessClose(proc, timeoutMs) {
  if (proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve(true);

  return new Promise((resolve) => {
    let settled = false;
    const finish = (closed) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      proc.removeListener('close', onClose);
      resolve(closed);
    };
    const onClose = () => finish(true);
    const timer = setTimeout(() => finish(false), timeoutMs);
    proc.once('close', onClose);
  });
}

let serverProc = null;
let serverStopped = true;
let databaseCreated = false;
let roleCreated = false;
let stage = null;
let bootLog = '';

async function main() {
  console.log(`Isolated PostgreSQL target: ${adminBase.hostname}:${adminBase.port}`);
  console.log(`Disposable database: ${DB}`);
  console.log(`Disposable role: ${ROLE}`);
  console.log(`Server test port: ${PORT}`);

  // 1. Create unique disposable fixtures. No fixed-name DROP operations.
  await admin(`CREATE ROLE ${ROLE} LOGIN PASSWORD '${ROLE_PW}'`);
  roleCreated = true;

  await admin(`CREATE DATABASE ${DB}`);
  databaseCreated = true;

  // 2. Load the canonical schema using the explicit psql executable and
  //    the validated isolated administrator URL.
  const schemaText = fs.readFileSync(SCHEMA, 'utf8');
  stage = path.join(os.tmpdir(), `aa_bootstrap_schema_${suffix}.sql`);
  fs.writeFileSync(stage, schemaText, { mode: 0o600 });

  const psqlEnv = { ...process.env };
  if (adminBase.password) {
    psqlEnv.PGPASSWORD = decodeURIComponent(adminBase.password);
  }

  execFileSync(PSQL_BIN, [
    TARGET_ADMIN_URL,
    '-v', 'ON_ERROR_STOP=1',
    '-q',
    '-f', stage,
  ], { env: psqlEnv, stdio: 'pipe', timeout: 120000 });

  // 3. Grant DML only to the separate application test role.
  await admin(`GRANT CONNECT ON DATABASE ${DB} TO ${ROLE}`);
  await admin(`GRANT USAGE ON SCHEMA public TO ${ROLE}`, DB);
  await admin(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${ROLE}`, DB);
  await admin(`GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO ${ROLE}`, DB);

  // 4. Catalog completeness checks run under the DML-only role.
  const need = [
    ['users', 'ui_theme_custom'],
    ['battles', 'voting_ends_at'],
    ['user_profiles', 'avatar_data'],
    ['battle_rooms', 'bracket'],
  ];

  for (const [table, column] of need) {
    const r = await asApp(
      `SELECT 1 FROM information_schema.columns
       WHERE table_schema='public' AND table_name=$1 AND column_name=$2`,
      [table, column],
    );
    assert.equal(r.rowCount, 1, `fresh schema missing ${table}.${column}`);
  }

  for (const table of [
    'team_drafts', 'team_draft_members', 'rematch_requests',
    'premium_subscriptions', 'twitch_connections', 'twitch_stream_sessions',
    'youtube_connections', 'youtube_broadcasts', 'friend_requests', 'friendships',
  ]) {
    const r = await asApp(
      `SELECT 1 FROM information_schema.tables
       WHERE table_schema='public' AND table_name=$1`,
      [table],
    );
    assert.equal(r.rowCount, 1, `fresh schema missing table ${table}`);
  }

  for (const index of [
    'battle_votes_pkey', 'idx_battle_votes_battle',
    'uq_one_active_seat_per_user', 'uq_one_challenge_per_battle',
    'uq_one_result_per_battle', 'uq_randomizer_element_name',
  ]) {
    const r = await asApp(
      `SELECT 1 FROM pg_indexes WHERE schemaname='public' AND indexname=$1`,
      [index],
    );
    assert.equal(r.rowCount, 1, `fresh schema missing index ${index}`);
  }

  const fk = await asApp(
    `SELECT confdeltype FROM pg_constraint
     WHERE conname='matchmaking_queue_matched_room_id_fkey'
       AND conrelid='matchmaking_queue'::regclass`,
  );
  assert.equal(fk.rowCount, 1, 'fresh schema missing matchmaking_queue matched_room_id FK');
  assert.equal(fk.rows[0].confdeltype, 'n', 'matched_room_id FK must be ON DELETE SET NULL');

  for (const value of [
    'premium_activated', 'team_invitation', 'mm_team_invite',
    'battle_result', 'rematch_request',
  ]) {
    const r = await asApp(
      `SELECT 1 FROM pg_type t JOIN pg_enum e ON e.enumtypid=t.oid
       WHERE t.typname='notification_type' AND e.enumlabel=$1`,
      [value],
    );
    assert.equal(r.rowCount, 1, `fresh schema missing notification_type value '${value}'`);
  }

  // The DML-only role must not be able to execute DDL.
  await assert.rejects(
    () => asApp('CREATE TABLE aa_should_fail (id int)'),
    /permission denied/i,
    'DML-only role unexpectedly has DDL rights',
  );

  console.log('PASS fresh schema catalog checks; DML-only role cannot execute DDL');

  // 5. Start the real server with the isolated DML-only application role.
  // Expected DDL migration failures are recorded; startup and DML runtime must succeed.
  serverStopped = false;
  serverProc = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      DATABASE_URL: APP_URL,
      PORT: String(PORT),
      NODE_ENV: 'development',
      MAIL_PROVIDER: 'dev',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  serverProc.stdout.on('data', (d) => { bootLog += d.toString(); });
  serverProc.stderr.on('data', (d) => { bootLog += d.toString(); });
  serverProc.on('error', (e) => { bootLog += `\nSPAWN ERROR: ${e.message}`; });

  let health = null;
  for (let i = 0; i < 60; i++) {
    if (serverProc.exitCode !== null || serverProc.signalCode !== null) break;
    await new Promise((resolve) => setTimeout(resolve, 1000));
    try {
      const result = await http('GET', '/health');
      health = result.body;
      if (health && health.ok && health.schema !== 'unchecked') break;
    } catch (_) {}
  }

  assert(health && health.ok,
    'server never became healthy on fresh isolated bootstrap DB:\n' + bootLog.slice(-3000));
  assert.equal(health.db, 'up');
  assert.deepEqual(health.schema_missing || [], [],
    'canonical schema verification found missing objects');
  assert(Array.isArray(health.migration_failures) && health.migration_failures.length > 0,
    'expected DDL migration failures under DML-only credentials: ' + JSON.stringify(health));
  assert.match(health.schema, /^incomplete: migration steps failed$/,
    'health did not report migration failures: ' + JSON.stringify(health));

  console.log('PASS real server startup and health on fresh isolated database');

  // 6. Register, login, and /me regression checks.
  const uname = 'bootstrap_' + Date.now();
  const reg = await http('POST', '/auth/register', {
    username: uname,
    email: uname + '@example.test',
    password: 'BootstrapTest123!',
  });

  assert.equal(reg.status, 201, 'register failed: ' + JSON.stringify(reg.body));

  const login = await http('POST', '/auth/login', {
    login: uname,
    password: 'BootstrapTest123!',
  });

  assert.equal(login.status, 200,
    'login failed (ui_theme_custom regression?): ' + JSON.stringify(login.body));
  assert(login.body.session_token, 'login returned no session token');

  const me = await http('GET', '/auth/me', undefined, login.body.session_token);
  assert.equal(me.status, 200, '/auth/me failed: ' + JSON.stringify(me.body));

  console.log('PASS register/login/me on fresh bootstrap schema');

  // 7. DML-only sweeper-shaped query and notification vocabulary checks.
  await asApp(
    `SELECT id, status, voting_ends_at FROM battles
     WHERE status='judging' AND voting_ends_at IS NOT NULL
       AND voting_ends_at <= now() LIMIT 1`,
  );

  const notif = await asApp(
    `INSERT INTO notifications (user_id, type, payload)
     VALUES ($1, 'mm_team_invite', '{}'::jsonb) RETURNING id`,
    [reg.body.user.id],
  );

  assert.equal(notif.rowCount, 1, 'mm_team_invite notification insert failed');
  await asApp('DELETE FROM notifications WHERE id=$1', [notif.rows[0].id]);

  console.log('PASS sweeper query and notification vocabulary under DML-only role');
  console.log('PASS real server startup and authenticated runtime under DML-only credentials despite expected DDL migration failures.');
}

async function cleanup() {
  let safeToDrop = serverStopped;

  if (serverProc && !safeToDrop) {
    try {
      serverProc.kill('SIGTERM');
    } catch (_) {}

    safeToDrop = await waitForProcessClose(serverProc, 10000);

    if (!safeToDrop) {
      console.error('Server did not exit after SIGTERM; attempting forced termination.');
      try { serverProc.kill('SIGKILL'); } catch (_) {}
      safeToDrop = await waitForProcessClose(serverProc, 5000);
    }
  }

  if (safeToDrop) {
    if (databaseCreated) {
      try {
        await admin(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
        console.log('CLEANUP: disposable database dropped');
      } catch (e) {
        console.error('CLEANUP ERROR dropping disposable database:', e.message);
      }
    }

    if (roleCreated) {
      try {
        await admin(`DROP ROLE IF EXISTS ${ROLE}`);
        console.log('CLEANUP: disposable role dropped');
      } catch (e) {
        console.error('CLEANUP ERROR dropping disposable role:', e.message);
      }
    }
  } else {
    console.error('SAFETY: server exit could not be confirmed; database and role cleanup skipped.');
  }

  if (stage) {
    try { fs.unlinkSync(stage); } catch (_) {}
  }
}

main()
  .then(() => console.log('PASS schema bootstrap regression test'))
  .catch((e) => {
    console.error('FAIL:', e.stack || e.message);
    process.exitCode = 1;
  })
  .finally(cleanup);



