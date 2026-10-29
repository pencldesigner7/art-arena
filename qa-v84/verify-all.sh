#!/bin/bash
# v84 verification matrix — one end-to-end pass, in order.
# Expects the local fixture environment: Postgres on 127.0.0.1:5433 with the
# databases artarena_test and art_arena, /tmp/run-server.sh / run-3000.sh /
# run-3000b.sh helpers, Playwright under /tmp/pw/node_modules and Chromium under
# ~/.cache/ms-playwright. Results are appended to /tmp/verify-results.txt.
# Phase A: :3210 + :3000 both on artarena_test (premium test mode on :3000)
# Phase B: :3000 on art_arena for chat-core / community-core
set -u
SRV=/home/user/art-arena/server
export PATH=/home/user/.pgbin/usr/lib/postgresql/17/bin:$PATH
export NODE_PATH=/tmp/pw/node_modules
export PLAYWRIGHT_BROWSERS_PATH=/home/user/.cache/ms-playwright
export LD_LIBRARY_PATH=/home/user/.browserlibs/usr/lib/x86_64-linux-gnu:/home/user/.browserlibs/usr/lib
TESTDB=postgres://postgres@127.0.0.1:5433/artarena_test
RESULTS=/tmp/verify-results.txt
: > "$RESULTS"

kill_servers() { for p in $(pgrep -f "node server.js"); do kill -9 "$p" 2>/dev/null; done; sleep 3; }
start_3210() { (setsid nohup bash /tmp/run-server.sh > /tmp/srv.log 2>&1 < /dev/null &); }
start_3000_test() { (setsid nohup bash /tmp/run-3000b.sh > /tmp/srv3000.log 2>&1 < /dev/null &); }
start_3000_arena() { (setsid nohup bash /tmp/run-3000.sh > /tmp/srv3000.log 2>&1 < /dev/null &); }
wait_up() { for i in $(seq 1 40); do curl -s -m 2 "http://127.0.0.1:$1/api/health" | grep -q '"ok":true' && return 0; sleep 2; done; return 1; }

record() { # name, exit code, log
  if [ "$2" -eq 0 ]; then echo "PASS  $1" | tee -a "$RESULTS"; else echo "FAIL  $1  (see $3)" | tee -a "$RESULTS"; fi
}

run_unit() { # file
  node --test "$SRV/tests/$1" > "/tmp/log-$1.txt" 2>&1
  p=$(grep -E "^# pass" "/tmp/log-$1.txt" | awk '{print $3}')
  f=$(grep -E "^# fail" "/tmp/log-$1.txt" | awk '{print $3}')
  [ "${f:-1}" = "0" ] && { echo "PASS  unit $1 (pass=$p fail=0)" | tee -a "$RESULTS"; } || { echo "FAIL  unit $1 (pass=$p fail=$f)" | tee -a "$RESULTS"; }
}

echo "== Phase A: artarena_test on :3210 and :3000 ==" | tee -a "$RESULTS"
kill_servers; start_3210; start_3000_test
wait_up 3210 && wait_up 3000 && echo "servers up" | tee -a "$RESULTS" || { echo "SERVERS DOWN" | tee -a "$RESULTS"; }

cd "$SRV" || exit 1
run_unit message-receipts.test.js
run_unit message-date-utils.test.js
run_unit disappearing.test.js

AA_MESSAGES_TEST_BASE_URL=http://127.0.0.1:3210 AA_MESSAGES_TEST_DATABASE_URL=$TESTDB \
  node tests/messages-core.js > /tmp/log-messages-core.txt 2>&1; record "messages-core" $? /tmp/log-messages-core.txt

AA_MESSAGES_TEST_BASE_URL=http://127.0.0.1:3210 AA_MESSAGES_TEST_DATABASE_URL=$TESTDB \
  node tests/community-v84.js > /tmp/log-community-v84.txt 2>&1; record "community-v84" $? /tmp/log-community-v84.txt

DATABASE_URL=$TESTDB node tests/room-regressions.js > /tmp/log-room-regressions.txt 2>&1; record "room-regressions" $? /tmp/log-room-regressions.txt

node tests/schema-bootstrap.js > /tmp/log-schema-bootstrap.txt 2>&1; record "schema-bootstrap" $? /tmp/log-schema-bootstrap.txt

AA_MESSAGES_TEST_BASE_URL=http://127.0.0.1:3210 AA_MESSAGES_TEST_DATABASE_URL=$TESTDB \
  AA_PW_PATH=/tmp/pw/node_modules/playwright-core \
  AA_CHROME=/home/user/.cache/ms-playwright/chromium-1148/chrome-linux/chrome \
  node tests/community-v84-ui.js > /tmp/log-community-v84-ui.txt 2>&1; record "community-v84-ui" $? /tmp/log-community-v84-ui.txt

node tests/browser-regressions.js > /tmp/log-browser-regressions.txt 2>&1; record "browser-regressions" $? /tmp/log-browser-regressions.txt

node tests/navigation-return.js > /tmp/log-navigation-return.txt 2>&1; record "navigation-return" $? /tmp/log-navigation-return.txt

echo "== Phase B: art_arena on :3000 (premium) + 5432 proxy ==" | tee -a "$RESULTS"
node /tmp/pgproxy.js > /tmp/pgproxy.log 2>&1 &
sleep 1
kill_servers; start_3000_arena
wait_up 3000 && echo "server up (art_arena)" | tee -a "$RESULTS" || echo "SERVER DOWN (art_arena)" | tee -a "$RESULTS"

unset NODE_PATH
node tests/chat-core.js > /tmp/log-chat-core.txt 2>&1; record "chat-core" $? /tmp/log-chat-core.txt

DATABASE_URL=postgres://postgres@127.0.0.1:5433/art_arena \
  node tests/community-core.js > /tmp/log-community-core.txt 2>&1; record "community-core" $? /tmp/log-community-core.txt

echo "== SUMMARY ==" | tee -a "$RESULTS"
cat "$RESULTS"
