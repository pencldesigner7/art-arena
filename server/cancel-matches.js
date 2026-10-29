'use strict';
/**
 * ============================================================================
 *  ART ARENA™ — v84 · CANCEL ALL CURRENT MATCHES (one-shot, idempotent)
 * ============================================================================
 *  Usage:  node cancel-matches.js            (dry run — prints what WOULD change)
 *          node cancel-matches.js --apply    (performs the cancellation)
 *
 *  What is cancelled
 *    * battle_rooms in ('lobby','starting','in_battle')  → status 'cancelled'
 *      and deleted_at stamped (they vanish from every list; the row and its
 *      battle history stay queryable)
 *    * battles NOT in a terminal state → 'cancelled'
 *    * matchmaking_queue rows in ('queued') → 'cancelled'
 *    * open invitations / challenge notifications for those rooms+battles →
 *      payload.handled = 'cancelled'
 *    * rematch requests for the affected battles → resolved/expired
 *
 *  What is preserved (never touched by this script)
 *    * users, user_profiles, friendships, blocks
 *    * completed/forfeited battles and every battle_results / battle_challenges
 *      / submission row (battle history, stats, achievements, ELO)
 *    * stream sessions, community posts, conversations, messages, notifications
 *      that are not match invitations
 *
 *  Reversibility: every touched row is snapshotted into `match_cancellation_log`
 *  (table, id, previous JSON, cancelled_at, run_id). Nothing is deleted, so a
 *  single UPDATE ... FROM match_cancellation_log restores the exact prior state.
 *  The script is idempotent — running it twice changes nothing the second time.
 * ============================================================================
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Load the same DATABASE_URL the server uses (server/.env in deployment).
function loadEnv() {
  const f = path.join(__dirname, '.env');
  if (fs.existsSync(f)) {
    for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
      const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
      if (m && process.env[m[1]] === undefined) {
        process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
      }
    }
  }
}
loadEnv();
const { Pool } = require('pg');

const APPLY = process.argv.includes('--apply');
const TERMINAL_BATTLE = ['complete', 'forfeited', 'cancelled', 'disqualified'];
const LIVE_ROOM = ['lobby', 'starting', 'in_battle'];

async function main() {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const runId = crypto.randomUUID();
  const report = { run_id: runId, applied: APPLY, rooms: 0, battles: 0, queue: 0, invitations: 0, rematches: 0 };

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // 0. Audit table (additive; created here so the script is self-contained).
    await client.query(`
      CREATE TABLE IF NOT EXISTS match_cancellation_log (
        run_id uuid NOT NULL,
        cancelled_at timestamptz NOT NULL DEFAULT now(),
        entity text NOT NULL,
        entity_id text NOT NULL,
        previous jsonb NOT NULL,
        PRIMARY KEY (run_id, entity, entity_id))`);

    // 1. Rooms still in play.
    const rooms = await client.query(
      `SELECT * FROM battle_rooms
        WHERE deleted_at IS NULL AND status = ANY($1::room_status[]) FOR UPDATE`, [LIVE_ROOM]);
    for (const r of rooms.rows) {
      await client.query(
        `INSERT INTO match_cancellation_log (run_id, entity, entity_id, previous)
         VALUES ($1,'battle_rooms',$2,$3) ON CONFLICT DO NOTHING`,
        [runId, r.id, JSON.stringify({ status: r.status, deleted_at: r.deleted_at })]);
    }
    if (APPLY && rooms.rowCount) {
      await client.query(
        `UPDATE battle_rooms SET status='cancelled', deleted_at=now()
          WHERE id = ANY($1::uuid[])`, [rooms.rows.map((r) => r.id)]);
    }
    report.rooms = rooms.rowCount;

    // 2. Battles that have not reached a terminal state.
    const battles = await client.query(
      `SELECT * FROM battles WHERE status <> ALL($1::battle_status[]) FOR UPDATE`, [TERMINAL_BATTLE]);
    for (const b of battles.rows) {
      await client.query(
        `INSERT INTO match_cancellation_log (run_id, entity, entity_id, previous)
         VALUES ($1,'battles',$2,$3) ON CONFLICT DO NOTHING`,
        [runId, b.id, JSON.stringify({ status: b.status })]);
    }
    if (APPLY && battles.rowCount) {
      await client.query(`UPDATE battles SET status='cancelled' WHERE id = ANY($1::uuid[])`,
        [battles.rows.map((b) => b.id)]);
    }
    report.battles = battles.rowCount;

    // 3. Matchmaking queue.
    const queue = await client.query(
      `SELECT * FROM matchmaking_queue WHERE status='queued' FOR UPDATE`);
    for (const q of queue.rows) {
      await client.query(
        `INSERT INTO match_cancellation_log (run_id, entity, entity_id, previous)
         VALUES ($1,'matchmaking_queue',$2,$3) ON CONFLICT DO NOTHING`,
        [runId, q.id, JSON.stringify({ status: q.status })]);
    }
    if (APPLY && queue.rowCount) {
      await client.query(`UPDATE matchmaking_queue SET status='cancelled' WHERE id = ANY($1::uuid[])`,
        [queue.rows.map((q) => q.id)]);
    }
    report.queue = queue.rowCount;

    // 4. Open match invitations / room invitations (notifications only).
    const notes = await client.query(
      `SELECT id, payload FROM notifications
        WHERE type IN ('room_invitation','mm_team_invite','battle_invitation')
          AND payload->>'handled' IS NULL FOR UPDATE`);
    for (const n of notes.rows) {
      await client.query(
        `INSERT INTO match_cancellation_log (run_id, entity, entity_id, previous)
         VALUES ($1,'notifications',$2,$3) ON CONFLICT DO NOTHING`,
        [runId, n.id, JSON.stringify(n.payload)]);
    }
    if (APPLY && notes.rowCount) {
      await client.query(
        `UPDATE notifications SET payload = payload || '{"handled":"cancelled"}'::jsonb
          WHERE id = ANY($1::uuid[])`, [notes.rows.map((n) => n.id)]);
    }
    report.invitations = notes.rowCount;

    // 5. Outstanding rematch requests for cancelled battles.
    try {
      const rem = await client.query(
        `SELECT id, status FROM rematch_requests WHERE status = 'pending' FOR UPDATE`);
      for (const r of rem.rows) {
        await client.query(
          `INSERT INTO match_cancellation_log (run_id, entity, entity_id, previous)
           VALUES ($1,'rematch_requests',$2,$3) ON CONFLICT DO NOTHING`,
          [runId, r.id, JSON.stringify({ status: r.status })]);
      }
      if (APPLY && rem.rowCount) {
        await client.query(`UPDATE rematch_requests SET status='expired' WHERE id = ANY($1::uuid[])`,
          [rem.rows.map((r) => r.id)]);
      }
      report.rematches = rem.rowCount;
    } catch (err) {
      // rematch_requests is created lazily by the runtime; absence is fine.
      if (err.code !== '42P01') throw err;
    }

    if (APPLY) await client.query('COMMIT');
    else await client.query('ROLLBACK');
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw err;
  } finally {
    client.release();
    await pool.end();
  }

  console.log('REPORT ' + JSON.stringify(report));
  console.log(JSON.stringify(report, null, 2));
  if (!APPLY) console.log('\nDry run — nothing changed. Re-run with --apply to cancel.');
  else console.log(`\nCancelled ${report.rooms} room(s), ${report.battles} battle(s), ` +
    `${report.queue} queue row(s), ${report.invitations} invitation(s), ${report.rematches} rematch(es). ` +
    `Undo with: SELECT * FROM match_cancellation_log WHERE run_id = '${report.run_id}';`);
}

main().catch((err) => { console.error(err); process.exit(1); });
