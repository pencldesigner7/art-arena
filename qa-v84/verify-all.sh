#!/bin/bash
# ============================================================================
#  ART ARENA™ — v84 CORRECTION verification matrix (one end-to-end pass)
# ============================================================================
#  Postgres on 127.0.0.1:5433 with the disposable databases artarena_test and
#  art_arena; /tmp/pgproxy.js forwards 5432→5433 for suites that hardcode 5432.
#  Results are appended to /tmp/verify-results.txt.
# ============================================================================
set -u
SRV=/home/user/art-arena/server
export PATH=/usr/lib/postgresql/17/bin:$PATH
export NODE_PATH=/home/user/.pwtools/node_modules
export PLAYWRIGHT_BROWSERS_PATH=/home/user/.cache/ms-playwright
TESTDB=postgres://postgres@127.0.0.1:5433/artarena_test
ARENADB=postgres://postgres@127.0.0.1:5433/art_arena
RESULTS=/tmp/verify-results.txt
: > "$RESULTS"

kill_servers() { for p in $(pgrep -f "node server.js"); do kill -9 "$p" 2>/dev/null; done; sleep 3; }
start_3210() { (setsid nohup bash /tmp/run-server.sh > /tmp/srv.log 2>&1 < /dev/null &); }
start_3000_test() { (setsid nohup bash /tmp/run-3000b.sh > /tmp/srv3000.log 2>&1 < /dev/null &); }
start_3000_arena() { (setsid nohup bash /tmp/run-3000.sh > /tmp/srv3000.log 2>&1 < /dev/null &); }
wait_up() { for i in $(seq 1 40); do curl -s -m 2 "http://127.0.0.1:$1/api/health" | grep -q '"ok":true' && return 0; sleep 2; done; return 1; }
# Rebuild a DISPOSABLE local database from server/schema.sql. Every suite in
# this matrix is meant to start from a known state: several of them (the
# matchmaker in room-regressions, community-core's feed size) are sensitive to
# rows left behind by an earlier run, which is test data, not product data.
# NEVER point this at anything but a local throwaway database.
reset_db() { # dbname
  local db="$1"
  kill_servers
  dropdb -h 127.0.0.1 -p 5433 -U postgres --if-exists "$db" 2>/dev/null
  createdb -h 127.0.0.1 -p 5433 -U postgres "$db"
  psql -q -v ON_ERROR_STOP=1 -h 127.0.0.1 -p 5433 -U postgres -d "$db" -f "$SRV/schema.sql" \
    >> /tmp/log-schema-rebuild.txt 2>&1 \
    && echo "      $db rebuilt from schema.sql" | tee -a "$RESULTS"
  psql -q -h 127.0.0.1 -p 5433 -U postgres \
    -c "CREATE ROLE aa_admin LOGIN SUPERUSER PASSWORD 'aa-admin-pw'" >/dev/null 2>&1
}

run() { # name, command...
  local name="$1"; shift
  if "$@" > "/tmp/log-$name.txt" 2>&1; then
    echo "PASS  $name" | tee -a "$RESULTS"
  else
    echo "FAIL  $name   (see /tmp/log-$name.txt)" | tee -a "$RESULTS"
    tail -5 "/tmp/log-$name.txt" | sed 's/^/        /' | tee -a "$RESULTS"
  fi
}
run_unit() {
  node --test "$SRV/tests/$1" > "/tmp/log-unit-$1.txt" 2>&1
  local p f
  p=$(grep -E "^# pass" "/tmp/log-unit-$1.txt" | awk '{print $3}')
  f=$(grep -E "^# fail" "/tmp/log-unit-$1.txt" | awk '{print $3}')
  if [ "${f:-1}" = "0" ]; then echo "PASS  unit $1 (pass=$p fail=0)" | tee -a "$RESULTS"
  else echo "FAIL  unit $1 (pass=$p fail=$f)" | tee -a "$RESULTS"; fi
}

echo "== Phase A1: room-regressions alone on :3000 (single process, artarena_test) ==" | tee -a "$RESULTS"
# This suite drives the real matchmaker; a second app process on the same
# database can pair a user from the wrong process, so it gets the database to
# itself for its run.
reset_db artarena_test
start_3000_test
wait_up 3000 && echo "      server up" | tee -a "$RESULTS" || echo "      SERVER DOWN" | tee -a "$RESULTS"
cd "$SRV" || exit 1
export DATABASE_URL="$TESTDB"
run room-regressions node tests/room-regressions.js

echo "== Phase A2: app on :3210 and :3000, database artarena_test ==" | tee -a "$RESULTS"
start_3210
wait_up 3210 && echo "      servers up" | tee -a "$RESULTS" || echo "      SERVERS DOWN" | tee -a "$RESULTS"

run_unit message-receipts.test.js
run_unit message-date-utils.test.js
run_unit disappearing.test.js

export AA_MESSAGES_TEST_BASE_URL=http://127.0.0.1:3210
export AA_MESSAGES_TEST_DATABASE_URL="$TESTDB"
export DATABASE_URL="$TESTDB"

run messages-core node tests/messages-core.js
run community-v84 node tests/community-v84.js
run v84-corrections node tests/v84-corrections.js
run cancel-restore node tests/cancel-restore.js
run lock-order node tests/lock-order.js

TEST_PG_ADMIN_URL=postgresql://postgres@127.0.0.1:5433/postgres TEST_BOOT_PORT=3121 \
  run schema-bootstrap node tests/schema-bootstrap.js

export AA_PW_PATH=/home/user/.pwtools/node_modules/playwright-core
export AA_CHROME=/usr/bin/chromium
run community-v84-ui node tests/community-v84-ui.js
run browser-regressions node tests/browser-regressions.js
run navigation-return node tests/navigation-return.js

echo "== Phase B: app on :3000, database art_arena (premium test mode) ==" | tee -a "$RESULTS"
# chat-core and community-core read/write art_arena and each assume a clean
# dataset (community-core asserts the exact size of its own feed), so that
# disposable database is rebuilt from schema.sql before EACH of them.
# Local-only: art_arena here is the sandbox copy, never a production database.
reset_arena() {
  reset_db art_arena
  start_3000_arena
  wait_up 3000 && echo "      server up (art_arena)" | tee -a "$RESULTS" || echo "      SERVER DOWN (art_arena)" | tee -a "$RESULTS"
}
reset_arena
unset NODE_PATH AA_MESSAGES_TEST_BASE_URL AA_MESSAGES_TEST_DATABASE_URL DATABASE_URL
run chat-core node tests/chat-core.js

reset_arena
DATABASE_URL="$ARENADB" run community-core node tests/community-core.js

echo "== SUMMARY ==" | tee -a "$RESULTS"
grep -c "^PASS" "$RESULTS" | sed 's/^/PASS count: /' | tee -a "$RESULTS"
grep -E "^FAIL" "$RESULTS" | tee -a "$RESULTS" || echo "no failures" | tee -a "$RESULTS"
