'use strict';
/**
 * Walkthrough recorder for the v84 community-chat work.
 *
 *   node qa-v84/record-walkthrough.js
 *
 * Records real Chromium sessions (Playwright video) scene by scene against the
 * locally running server, then concatenates the scenes into one MP4 with ffmpeg.
 * Nothing here is staged: every screen is the running app, every terminal panel
 * shows output captured from the commands named on screen.
 */
const { chromium } = require(process.env.AA_PW_PATH || '/tmp/pw/node_modules/playwright-core');
const { execFileSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const BASE = process.env.AA_BASE_URL || 'http://127.0.0.1:3210';
const CHROME = process.env.AA_CHROME || '/home/user/.cache/ms-playwright/chromium-1148/chrome-linux/chrome';
const FFMPEG = '/tmp/ff/node_modules/ffmpeg-static/ffmpeg';
const OUT = path.join(__dirname, 'video-tmp');
const DB_URL = process.env.AA_DB_URL || 'postgres://postgres@127.0.0.1:5433/artarena_test';
const SEGMENTS = [];
const ONLY = (process.env.SCENES || '').split(',').map((x) => x.trim()).filter(Boolean);
const want = (n) => !ONLY.length || ONLY.includes(n);
const log = (...a) => console.log('·', ...a);

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

async function api(u, p, body, method) {
  const r = await fetch(BASE + '/api' + p, {
    method: method || (body === undefined ? 'GET' : 'POST'),
    headers: { 'Content-Type': 'application/json', ...(u ? { Authorization: 'Bearer ' + u.token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let d = null; try { d = await r.json(); } catch (_) {}
  return { status: r.status, data: d };
}
async function mustApi(u, p, body, method) {
  const r = await api(u, p, body, method);
  if (r.status >= 300) throw new Error(p + ' → ' + r.status + ' ' + JSON.stringify(r.data));
  return r.data;
}
async function newUser(prefix = 'vid') {
  const name = prefix + '_' + randomBytes(4).toString('hex');
  const password = 'VideoPass123!';
  const reg = await mustApi(null, '/auth/register', { username: name, email: name + '@example.test', password });
  const login = await mustApi(null, '/auth/login', { login: name, password });
  return { id: reg.user.id, token: login.session_token, name, password };
}
async function befriend(x, y) {
  await mustApi(x, '/friends/request', { user_id: y.id });
  const fr = await mustApi(y, '/friends');
  const rid = (fr.incoming || []).find((r) => r.user_id === x.id).id;
  await mustApi(y, '/friends/requests/' + rid + '/accept', {});
}

const launch = () => chromium.launch({ executablePath: CHROME, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A recorded browser page. */
async function recording(browser, user, viewport, name) {
  const ctx = await browser.newContext({ viewport, recordVideo: { dir: OUT, size: viewport } });
  const page = await ctx.newPage();
  if (user) await page.addInitScript((t) => { try { sessionStorage.setItem('arena_session_token', t); } catch (_) {} }, user.token);
  page.on('pageerror', (e) => log('pageerror', e.message));
  return { ctx, page };
}
async function finish(rec, name) {
  const video = rec.page.video();
  await rec.ctx.close();
  const file = await video.path();
  const target = path.join(OUT, name + '.webm');
  fs.renameSync(file, target);
  SEGMENTS.push(target);
  log('scene done →', path.basename(target));
}

/** Caption bar pinned above the bottom nav. */
async function caption(page, title, sub) {
  await page.evaluate(({ title, sub }) => {
    let el = document.querySelector('#vh-cap');
    if (!el) { el = document.createElement('div'); el.id = 'vh-cap'; document.body.appendChild(el); }
    el.innerHTML = '<b></b><span></span>';
    el.querySelector('b').textContent = title;
    el.querySelector('span').textContent = sub || '';
    el.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:2147483647;pointer-events:none;' +
      'padding:44px 20px 92px;text-align:center;font-family:system-ui,-apple-system,Segoe UI,sans-serif;' +
      'background:linear-gradient(180deg,rgba(13,9,23,0),rgba(13,9,23,.94) 45%,rgba(13,9,23,.99))';
    el.querySelector('b').style.cssText = 'display:block;font-size:17px;font-weight:800;color:#FF3CAC;letter-spacing:.2px';
    el.querySelector('span').style.cssText = 'display:block;margin-top:4px;font-size:13.5px;font-weight:500;color:#cfc3e8';
  }, { title, sub });
}
/** Small measurement chip (real numbers read from the live DOM). */
async function chip(page) {
  await page.evaluate(() => {
    const d = document.documentElement;
    const ok = d.scrollWidth <= d.clientWidth + 1;
    let el = document.querySelector('#vh-chip');
    if (!el) { el = document.createElement('div'); el.id = 'vh-chip'; document.body.appendChild(el); }
    el.style.cssText = 'position:fixed;top:74px;left:50%;transform:translateX(-50%);z-index:2147483646;' +
      'pointer-events:none;padding:8px 14px;border-radius:999px;font:700 13px/1.2 ui-monospace,Menlo,monospace;' +
      'border:1px solid ' + (ok ? '#22c55e' : '#ef4444') + ';background:' + (ok ? 'rgba(34,197,94,.14)' : 'rgba(239,68,68,.16)') + ';' +
      'color:' + (ok ? '#86efac' : '#fca5a5') + ';box-shadow:0 4px 22px -8px #000';
    el.textContent = 'documentElement.scrollWidth = ' + d.scrollWidth + '   clientWidth = ' + d.clientWidth +
      (ok ? '   ✓ no sideways scroll' : '   ✗ page scrolls sideways');
  });
}
async function clearOverlays(page) {
  await page.evaluate(() => { ['#vh-chip', '#vh-cap'].forEach((s) => { const e = document.querySelector(s); if (e) e.remove(); }); });
}

const CARD = (kicker, title, lines, accent = '#FF3CAC') => `<!doctype html><html><head><meta charset="utf-8"><style>
  html,body{height:100%;margin:0;background:radial-gradient(90% 70% at 50% 0%,#1b1030 0%,#0d0917 60%,#080510 100%);
    color:#f4f0fa;font-family:system-ui,-apple-system,Segoe UI,sans-serif;display:grid;place-items:center}
  .w{max-width:900px;padding:0 40px;text-align:center}
  .k{font:800 12.5px/1 ui-monospace,monospace;letter-spacing:3px;color:${accent};text-transform:uppercase}
  h1{margin:18px 0 14px;font-size:44px;line-height:1.1;letter-spacing:-.5px}
  h1 em{font-style:normal;color:${accent}}
  ul{margin:22px auto 0;padding:0;list-style:none;display:inline-block;text-align:left}
  li{margin:9px 0;font-size:16.5px;color:#cfc3e8;line-height:1.5}
  li::before{content:'▸';color:${accent};margin-right:10px}
  .bar{margin-top:26px;height:3px;border-radius:3px;background:linear-gradient(90deg,${accent},#7B2CFF)}
</style></head><body><div class="w"><div class="k">${kicker}</div><h1>${title}</h1>
  <ul>${lines.map((l) => `<li>${l}</li>`).join('')}</ul><div class="bar"></div></div></body></html>`;

const TERM = (cmd, out, accent = '#86efac') => `<!doctype html><html><head><meta charset="utf-8"><style>
  html,body{height:100%;margin:0;background:#0d0917;color:#e7e0f5;font-family:ui-monospace,Menlo,Consolas,monospace}
  .w{padding:34px 40px}
  .cmd{font-size:15px;color:#FF3CAC;margin-bottom:16px}
  .cmd b{color:#8b7dab;font-weight:400}
  pre{margin:0;font-size:13.5px;line-height:1.62;white-space:pre-wrap;word-break:break-word;color:${accent}}
  .cursor{display:inline-block;width:9px;height:16px;background:${accent};animation:b 1s steps(1) infinite;vertical-align:-2px}
  @keyframes b{50%{opacity:0}}
</style></head><body><div class="w"><div class="cmd"><b>art-arena/server $ </b>${cmd}</div><pre id="o"></pre><span class="cursor"></span></div>
<script>
  const text = ${JSON.stringify(out)};
  const el = document.getElementById('o');
  let i = 0;
  const tick = () => { el.textContent = text.slice(0, i); i += 26; if (i < text.length + 26) setTimeout(tick, 9); };
  tick();
</script></body></html>`;

(async () => {
  log('seeding fixtures…');
  const A = await newUser('vida');   // demo user
  const B = await newUser('vidb');
  const C = await newUser('vidc');
  const D = await newUser('vidd');
  await befriend(A, B); await befriend(A, C); await befriend(A, D);

  const LONGWORD = 'Supercalifragilisticexpialidocious' + 'x'.repeat(120);
  const URLISH = 'https://example.com/' + 'art-arena/'.repeat(14);
  const dm = await mustApi(A, '/messages/threads', { user_id: B.id });
  await mustApi(A, '/messages/threads/' + dm.id + '/messages', {
    body: 'This is a deliberately long message so the conversation-list preview has to truncate with an ellipsis instead of pushing the card wider than the screen.',
  });
  const grp = await mustApi(A, '/messages/threads/group', { name: 'Friday Night Sketch', member_ids: [B.id, C.id] });
  await mustApi(A, '/messages/threads/' + grp.id + '/messages', { body: 'Unbroken token: ' + LONGWORD });
  await mustApi(B, '/messages/threads/' + grp.id + '/messages', { body: 'A hosted link that must wrap: ' + URLISH });
  await mustApi(C, '/messages/threads/' + grp.id + '/messages', { body: 'Wraps inside the bubble, never overflows 👌' });

  const browser = await launch();

  // ── 1. title ───────────────────────────────────────────────────────────────
  if (want('1')) {
    const rec = await recording(browser, null, { width: 1280, height: 800 }, '01');
    await rec.page.setContent(CARD('Art Arena™ · v84', 'Community chat: <em>what changed</em>', [
      'Group chats — creation, members, isolation, labels',
      'Message overflow — the grid-track root cause',
      'Disappearing messages — After Viewing / After 24 Hours / Never',
      'Private friend display names',
      'Battle History removed from Community profiles only',
      'All current matches cancelled — reversibly',
      '<span style="color:#8b7dab;font-size:14px">Every screen below is the running app · every terminal panel is real output</span>',
    ]));
    await sleep(3600);
    await finish(rec, '01-title');
  }

  // ── 2. overflow: conversation list (desktop) ───────────────────────────────
  if (want('2')) {
    const rec = await recording(browser, A, { width: 1280, height: 800 }, '02');
    const p = rec.page;
    await p.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await p.waitForTimeout(2500);
    await p.click('#bottom-nav button[data-view="community"]');
    await p.waitForTimeout(1100);
    await p.locator('.cm-side-item', { hasText: 'Friends' }).first().click();
    await p.waitForTimeout(700);
    await caption(p, 'Message overflow — before / after', 'The conversation list used to drag the whole page 650 px sideways at this width.');
    await p.waitForTimeout(1400);
    await p.locator('.cm-open-messages').first().click();
    await p.waitForSelector('#msg-list .msg-row', { timeout: 20000 });
    await p.waitForTimeout(900);
    await chip(p);
    await p.mouse.move(640, 300); await p.waitForTimeout(2600);
    await caption(p, 'Root cause: a grid track minimum', '.msg-wrap used grid-template-columns:1fr — that is minmax(auto,1fr), so the track could never be narrower than the nowrap preview\u2019s min-content width (1304 px). Fixed with minmax(0,1fr).');
    await p.waitForTimeout(3200);
    await caption(p, 'Previews truncate inside the card', 'The row is now exactly the container width, so the ellipsis engages at every viewport.');
    await p.waitForTimeout(2200);
    await finish(rec, '02-overflow-list');
  }

  // ── 3. overflow: open thread, wrapping + group labels ─────────────────────
  if (want('3')) {
    const rec = await recording(browser, A, { width: 1280, height: 800 }, '03');
    const p = rec.page;
    await p.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await p.waitForTimeout(2400);
    await p.click('#bottom-nav button[data-view="community"]');
    await p.waitForTimeout(1000);
    await p.locator('.cm-side-item', { hasText: 'Friends' }).first().click();
    await p.waitForTimeout(600);
    await p.locator('.cm-open-messages').first().click();
    await p.waitForSelector('#msg-list .msg-row', { timeout: 20000 });
    await p.locator('#msg-list .msg-row', { hasText: 'Friday Night Sketch' }).first().click();
    await p.waitForSelector('#msg-flow .msg-bub', { timeout: 20000 });
    await p.waitForTimeout(900);
    await caption(p, 'Full messages still wrap — never truncated', 'Long unbroken words and long URLs wrap inside the bubble; only the list preview is shortened.');
    await p.mouse.move(640, 380);
    await p.waitForTimeout(3000);
    await chip(p);
    await p.waitForTimeout(2400);
    await caption(p, 'Group chats: a name above every incoming bubble', 'The label uses the sender\u2019s display name (or my private name for them) instead of a raw @handle. 1:1 threads hide it.');
    await p.waitForTimeout(3400);
    await clearOverlays(p);
    await p.click('#msg-back');
    await p.waitForTimeout(800);
    await p.locator('#msg-list .msg-row', { hasText: 'This is a deliberately long message' }).first().click().catch(async () => {
      await p.evaluate(() => {
        const r = [...document.querySelectorAll('#msg-list .msg-row')].find((x) => !/Friday Night Sketch/.test(x.textContent));
        if (r) r.click();
      });
    });
    await p.waitForSelector('#msg-flow .msg-bub', { timeout: 20000 });
    await p.waitForTimeout(1200);
    await caption(p, '1:1 thread — no redundant sender label', 'Same bubbles, cleaner surface.');
    await p.waitForTimeout(2600);
    await finish(rec, '03-thread');
  }

  // ── 4. mobile (390 × 844) ─────────────────────────────────────────────────
  if (want('4')) {
    const rec = await recording(browser, A, { width: 390, height: 844 }, '04');
    const p = rec.page;
    await p.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await p.waitForTimeout(2400);
    await p.click('#bottom-nav button[data-view="community"]');
    await p.waitForTimeout(1000);
    await p.locator('.cm-side-item', { hasText: 'Friends' }).first().click();
    await p.waitForTimeout(700);
    await p.locator('.cm-open-messages').first().click();
    await p.waitForSelector('#msg-list .msg-row', { timeout: 20000 });
    await p.waitForTimeout(900);
    await caption(p, 'Same fix on a 390 px phone', 'Previously the document was 1570 px wide here.');
    await chip(p);
    await p.waitForTimeout(3200);
    await p.locator('#msg-list .msg-row', { hasText: 'Friday Night Sketch' }).first().click();
    await p.waitForSelector('#msg-flow .msg-bub', { timeout: 20000 });
    await p.waitForTimeout(1000);
    await caption(p, 'Long word + URL on a phone', 'Both wrap inside the bubble; the page does not scroll sideways.');
    await chip(p);
    await p.waitForTimeout(3400);
    await finish(rec, '04-mobile');
  }

  // ── 5. group creation: double-click → one group, then add people ───────────
  if (want('5')) {
    const rec = await recording(browser, A, { width: 1280, height: 800 }, '05');
    const p = rec.page;
    await p.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await p.waitForTimeout(2400);
    await p.click('#bottom-nav button[data-view="community"]');
    await p.waitForTimeout(1000);
    await p.locator('.cm-side-item', { hasText: 'Friends' }).first().click();
    await p.waitForTimeout(600);
    await p.locator('.cm-open-messages').first().click();
    await p.waitForSelector('#msg-list .msg-row', { timeout: 20000 });
    await caption(p, 'Group creation is idempotent now', 'This used to make TWO identical groups. One client_id per compose, single-flight button, ON CONFLICT inserts in one transaction.');
    await p.waitForTimeout(3200);
    await p.click('#msg-new');
    await p.waitForSelector('#msg-group-name');
    await p.fill('#msg-group-name', 'Weekend Ink Club');
    await p.locator(`.msg-pick[value="${B.id}"]`).check();
    await p.locator(`.msg-pick[value="${C.id}"]`).check();
    await p.waitForTimeout(1200);
    await caption(p, 'Two fast clicks on “Start”', 'The second click is ignored while the request is in flight — and the server would dedupe it anyway.');
    await p.waitForTimeout(1600);
    await p.evaluate(() => { const go = document.querySelector('[data-msg-go]'); go.click(); go.click(); });
    await p.waitForTimeout(2600);
    await clearOverlays(p);
    await p.click('#msg-back').catch(() => {});
    await p.waitForTimeout(1200);
    const count = await p.evaluate(() => [...document.querySelectorAll('#msg-list .msg-row .grow b')]
      .filter((x) => x.textContent.trim() === 'Weekend Ink Club').length);
    await caption(p, count === 1 ? 'One group — not two' : 'PROBLEM: ' + count + ' groups', 'Conversation list after the double click.');
    await p.waitForTimeout(2600);
    await clearOverlays(p);
    await p.locator('#msg-list .msg-row', { hasText: 'Weekend Ink Club' }).first().click();
    await p.waitForSelector('#msg-thread:not(.hidden)', { timeout: 20000 });
    await p.waitForTimeout(1200);
    await caption(p, 'Adding participants — a new endpoint', 'POST /messages/threads/:id/members · group only · my friends only · 8-person cap · ON CONFLICT, so a repeat never duplicates a membership.');
    await p.waitForTimeout(3000);
    await p.click('#msg-addmembers');
    await p.waitForSelector('.msg-addpick', { timeout: 15000 });
    await p.waitForTimeout(1200);
    await p.locator(`.msg-addpick[value="${D.id}"]`).check();
    await p.waitForTimeout(1000);
    await p.click('#msg-add-go');
    await p.waitForTimeout(2600);
    await caption(p, 'Added — and the new member can see the group', 'Realtime chat.members push refreshes every open thread.');
    await p.waitForTimeout(2800);
    await finish(rec, '05-group');
  }

  // ── 6. realtime delivery + unread dot ─────────────────────────────────────
  if (want('6')) {
    const rec = await recording(browser, A, { width: 1280, height: 800 }, '06');
    const p = rec.page;
    await p.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await p.waitForTimeout(2400);
    await p.click('#bottom-nav button[data-view="community"]');
    await p.waitForTimeout(1000);
    await p.locator('.cm-side-item', { hasText: 'Friends' }).first().click();
    await p.waitForTimeout(600);
    await p.locator('.cm-open-messages').first().click();
    await p.waitForSelector('#msg-list .msg-row', { timeout: 20000 });
    await p.locator('#msg-list .msg-row', { hasText: 'Friday Night Sketch' }).first().click();
    await p.waitForSelector('#msg-flow .msg-bub', { timeout: 20000 });
    await p.waitForTimeout(1200);
    await caption(p, 'Live delivery into an open thread', 'Another member is sending through the same API the UI uses…');
    await p.waitForTimeout(900);
    await mustApi(B, '/messages/threads/' + grp.id + '/messages', { body: 'Live from another device — no refresh 🌐' });
    await p.waitForFunction(() => /Live from another device/.test(document.querySelector('#msg-flow').textContent), { timeout: 15000 }).catch(() => {});
    await p.waitForTimeout(1600);
    await caption(p, 'It arrives with its sender label, no reload', 'WebSocket fan-out from the server; nothing is polled.');
    await p.waitForTimeout(3000);
    await clearOverlays(p);
    await p.click('#msg-back');
    await p.waitForTimeout(1200);
    await caption(p, 'Unread dot + live preview', 'Reading the thread sends a real read ack; the dot clears only after that.');
    await p.waitForTimeout(3200);
    await finish(rec, '06-realtime');
  }

  // ── 7. disappearing messages ─────────────────────────────────────────────
  if (want('7')) {
    const rec = await recording(browser, A, { width: 1280, height: 800 }, '07');
    const p = rec.page;
    await p.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await p.waitForTimeout(2400);
    await p.click('#bottom-nav button[data-view="community"]');
    await p.waitForTimeout(1000);
    await p.locator('.cm-side-item').filter({ hasText: /Community settings/i }).first().click();
    await p.waitForSelector('#cm-pf-disappear', { timeout: 20000 });
    await p.waitForTimeout(900);
    await p.evaluate(() => document.querySelector('#cm-pf-disappear').scrollIntoView({ block: 'center' }));
    await p.waitForTimeout(900);
    await caption(p, 'Disappearing messages — in Community settings', 'Three options, saved server-side. The rule is stated on the card: it applies to messages I send from now on, and it never deletes anyone else\u2019s message.');
    await p.waitForTimeout(3600);
    await p.selectOption('#cm-pf-disappear', '24h');
    await p.waitForTimeout(1800);
    await caption(p, 'After 24 hours', 'expires_at = sent_at + 24h on the server clock. Viewing never extends it; a sweeper purges the body and a boot sweep settles anything that expired while the process was down.');
    await p.waitForTimeout(3000);
    await p.selectOption('#cm-pf-disappear', 'view');
    await p.waitForTimeout(2400);
    await caption(p, 'After viewing', 'Removed once every member has actually displayed it — in a group, one early reader cannot delete it for the rest. Fetching history and notifications are NOT views.');
    await p.waitForTimeout(3400);
    await finish(rec, '07-settings');
  }

  // ── 8. a message disappearing in an open thread ───────────────────────────
  if (want('8')) {
    // C is the "view" sender; A watches in the browser.
    await mustApi(C, '/messages/prefs', { disappear: 'view' }, 'PUT');
    const rec = await recording(browser, A, { width: 1280, height: 800 }, '08');
    const p = rec.page;
    await p.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await p.waitForTimeout(2400);
    await p.click('#bottom-nav button[data-view="community"]');
    await p.waitForTimeout(1000);
    await p.locator('.cm-side-item', { hasText: 'Friends' }).first().click();
    await p.waitForTimeout(600);
    await p.locator('.cm-open-messages').first().click();
    await p.waitForSelector('#msg-list .msg-row', { timeout: 20000 });
    await p.locator('#msg-list .msg-row', { hasText: 'Friday Night Sketch' }).first().click();
    await p.waitForSelector('#msg-flow .msg-bub', { timeout: 20000 });
    await p.waitForTimeout(1200);
    await caption(p, '“After viewing”, live', 'A member with the setting on “After viewing” is about to send one message into this group.');
    await p.waitForTimeout(1500);
    const v = await mustApi(C, '/messages/threads/' + grp.id + '/messages', { body: 'This one disappears once everyone has seen it 👁' });
    await p.waitForFunction(() => /disappears once everyone/.test(document.querySelector('#msg-flow').textContent), { timeout: 15000 }).catch(() => {});
    await p.waitForTimeout(2400);
    await caption(p, 'Still there — the other member has not opened the chat', 'The group rule waits for every member. Nothing is deleted on one person\u2019s read.');
    await p.waitForTimeout(3400);
    await mustApi(D, '/messages/threads/' + grp.id + '/read', { message_ids: [v.id] }).catch(() => {});
    await mustApi(B, '/messages/threads/' + grp.id + '/read', { message_ids: [v.id] });
    await p.waitForTimeout(2200);
    await caption(p, 'Last member views it → it vanishes everywhere', 'Server-side purge, pushed as chat.disappear. No browser timer, and it cannot come back after a refresh.');
    await p.waitForTimeout(3600);
    // prove it cannot come back
    await p.reload({ waitUntil: 'domcontentloaded' });
    await p.waitForTimeout(2600);
    await caption(p, 'After a full page reload', 'The history request filters on expiry, so the content cannot be restored from a cache or a stale client.');
    await p.waitForTimeout(3000);
    await finish(rec, '08-disappear');
  }

  // ── 9. private friend display names ───────────────────────────────────────
  if (want('9')) {
    const rec = await recording(browser, A, { width: 1280, height: 800 }, '09');
    const p = rec.page;
    await p.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await p.waitForTimeout(2400);
    await p.click('#bottom-nav button[data-view="community"]');
    await p.waitForTimeout(1000);
    await p.locator('.cm-side-item', { hasText: 'Friends' }).first().click();
    await p.waitForSelector('[data-alias-name]', { timeout: 20000 });
    await p.waitForTimeout(900);
    await caption(p, 'Private friend display names', 'Double-click a friend\u2019s name (desktop) or tap the ✎ chip (mobile). The name is mine alone — the friend\u2019s account is never written.');
    await p.waitForTimeout(3000);
    await p.locator(`[data-alias-name="${B.id}"]`).first().dblclick();
    await p.waitForSelector('.fr-rename-box input');
    await p.waitForTimeout(700);
    await p.fill('.fr-rename-box input', 'Ink Buddy');
    await p.waitForTimeout(900);
    await p.locator('.fr-rename-box button', { hasText: 'Save' }).click();
    await p.waitForTimeout(1800);
    await caption(p, 'Saved — only I see “Ink Buddy”', 'Their real name and @handle stay visible beside it, so the mapping is never ambiguous. Every button still targets the real user ID.');
    await p.waitForTimeout(3400);
    await clearOverlays(p);
    await p.locator('.cm-open-messages').first().click();
    await p.waitForSelector('#msg-list .msg-row', { timeout: 20000 });
    await p.waitForTimeout(1200);
    await caption(p, 'The name follows me into messaging', 'DM titles and bubble labels use my private name; the other side still sees my real account name.');
    await p.waitForTimeout(3400);
    await clearOverlays(p);
    await p.click('#msg-back').catch(() => {});
    await p.click('#bottom-nav button[data-view="community"]');
    await p.waitForTimeout(1100);
    await p.locator('.cm-side-item', { hasText: 'Friends' }).first().click();
    await p.waitForSelector('[data-fr-rename]', { timeout: 20000 });
    await p.locator(`[data-fr-rename="${B.id}"]`).first().click();
    await p.waitForSelector('.fr-rename-box input');
    await p.waitForTimeout(600);
    await p.locator('.fr-rename-box button', { hasText: 'Clear' }).click();
    await p.waitForTimeout(1800);
    await caption(p, 'Clear reverts to their real name', 'Save / Clear / Cancel, Enter to save, Escape to cancel. Stored per (me → friend) on the server, so it survives refresh, sign-out and other devices.');
    await p.waitForTimeout(3200);
    await finish(rec, '09-names');
  }

  // ── 10. Battle History: Community vs PROFILE ─────────────────────────────
  if (want('10')) {
    const rec = await recording(browser, A, { width: 1280, height: 800 }, '10');
    const p = rec.page;
    await p.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await p.waitForTimeout(2400);
    await p.click('#bottom-nav button[data-view="community"]');
    await p.waitForTimeout(1100);
    await caption(p, 'Battle History — removed from Community profiles only', 'Opening another artist\u2019s Community profile: identity, stats, follow/challenge/message, community posts — and no battle-history block, no empty gap.');
    await p.waitForTimeout(2200);
    await p.evaluate(async (uid) => { if (window.openProfile) window.openProfile(uid); }, B.id);
    await p.waitForTimeout(2400);
    await p.mouse.move(640, 400);
    await p.waitForTimeout(3400);
    await clearOverlays(p);
    await p.click('#pm-close');
    await p.waitForTimeout(900);
    await p.click('#bottom-nav button[data-view="profile"]').catch(async () => {
      await p.locator('#bottom-nav button', { hasText: 'PROFILE' }).first().click();
    });
    await p.waitForTimeout(1600);
    await caption(p, 'Battle History still lives in PROFILE', 'The records themselves were never touched — same table, same rows.');
    await p.waitForTimeout(1400);
    await p.locator('[data-view="battlehistory"]').first().click().catch(() => {});
    await p.waitForTimeout(2200);
    await finish(rec, '10-battlehistory');
  }

  // ── 11. match cancellation (real command output) ──────────────────────────
  if (want('11')) {
    log('seeding match state for the cancellation scene…');
    // one live seat per artist, so each lobby room gets its own host
    const M1 = await newUser('vidm'), M2 = await newUser('vidm');
    const hosts = [M1, await newUser('vidm'), await newUser('vidm')];
    for (const h of hosts) await mustApi(h, '/rooms', { visibility: 'public', max_players: 2, battle_mode: '1v1' });
    await mustApi(M2, '/matchmaking/enter', { battle_mode: '1v1' });
    // one in-progress battle row so the battles branch is exercised too
    const { Client } = require('/home/user/art-arena/server/node_modules/pg');
    const dbc = new Client({ connectionString: DB_URL });
    await dbc.connect();
    const room = (await dbc.query(
      `INSERT INTO battle_rooms (code, host_id, status, max_players, visibility)
       VALUES ('V' || substr(md5(random()::text),1,6), $1, 'in_battle', 2, 'public') RETURNING id`, [M1.id])).rows[0];
    await dbc.query(`INSERT INTO battles (room_id, status, time_limit_seconds, start_time, official_end_time)
       VALUES ($1,'active',600, now(), now() + interval '10 minutes')`, [room.id]);
    await dbc.end();

    const SERVER_DIR = path.join(__dirname, '..', 'server');
    const script = path.join(SERVER_DIR, 'cancel-matches.js');
    const run = (args) => execFileSync(process.execPath, [script, ...args],
      { cwd: SERVER_DIR, env: { ...process.env, DATABASE_URL: DB_URL }, encoding: 'utf8' });
    const dry = run([]);
    const applied = run(['--apply']);
    const verify = execFileSync(process.execPath, ['-e', `
      const { Client } = require('/home/user/art-arena/server/node_modules/pg');
      (async () => {
        const c = new Client({ connectionString: process.env.DB_URL }); await c.connect();
        const rooms = (await c.query("select status, count(*)::int n from battle_rooms group by status order by status")).rows;
        const battles = (await c.query("select status, count(*)::int n from battles group by status order by status")).rows;
        const users = (await c.query("select count(*)::int n from users")).rows[0].n;
        console.log('rooms   ' + rooms.map(r => r.status + '=' + r.n).join('  '));
        console.log('battles ' + battles.map(r => r.status + '=' + r.n).join('  '));
        console.log('accounts preserved: ' + users);
        await c.end();
      })();`], { cwd: SERVER_DIR, env: { ...process.env, DB_URL }, encoding: 'utf8' });
    const after = await api(M2, '/rooms', { visibility: 'public', max_players: 2, battle_mode: '1v1' });
    const afterQ = await api(M2, '/matchmaking/enter', { battle_mode: '1v1' });

    const rec = await recording(browser, null, { width: 1280, height: 800 }, '11');
    const p = rec.page;
    await p.setContent(TERM('node cancel-matches.js            # dry run', dry + '\n'));
    await p.waitForTimeout(4200);
    await p.setContent(TERM('node cancel-matches.js --apply    # cancel', applied + '\n', '#fca5a5'));
    await p.waitForTimeout(5200);
    // labelled with what actually ran: a SQL read through node's pg driver
    await p.setContent(TERM('SQL read after the run  (server/node_modules/pg)', verify + '\n'));
    await p.waitForTimeout(4200);
    await p.setContent(TERM('POST /api/rooms  +  POST /api/matchmaking/enter', [
      'new room        → HTTP ' + after.status + '  code ' + (after.data && after.data.code) + '  status ' + (after.data && after.data.status),
      'new queue entry → HTTP ' + afterQ.status + '  in_queue=' + (afterQ.data && afterQ.data.in_queue) + '  position=' + (afterQ.data && afterQ.data.position),
      '',
      'Matchmaking was cancelled, not removed — new matches still work.',
      'Undo any run:  SELECT * FROM match_cancellation_log WHERE run_id = \'<printed id>\';',
    ].join('\n') + '\n'));
    await p.waitForTimeout(5200);
    await finish(rec, '11-cancel');
  }

  // ── 12. test results ─────────────────────────────────────────────────────
  if (want('12')) {
    log('running the test suites for the closing card…');
    const env = { ...process.env, AA_MESSAGES_TEST_BASE_URL: BASE, AA_MESSAGES_TEST_DATABASE_URL: DB_URL };
    const core = execFileSync(process.execPath, ['tests/messages-core.js'], { cwd: path.join(__dirname, '..', 'server'), env, encoding: 'utf8' });
    const v84 = execFileSync(process.execPath, ['tests/community-v84.js'], { cwd: path.join(__dirname, '..', 'server'), env, encoding: 'utf8' });
    const strip = (s) => s.split('\n').filter((l) => /PASS|FAIL|✓/.test(l)).join('\n');
    const rec = await recording(browser, null, { width: 1280, height: 800 }, '12');
    const p = rec.page;
    await p.setContent(TERM('node tests/community-v84.js', strip(v84) + '\n'));
    await p.waitForTimeout(6500);
    await p.setContent(TERM('node tests/messages-core.js', strip(core) + '\n'));
    await p.waitForTimeout(4500);
    await p.setContent(CARD('Verification', 'Tested, not assumed', [
      'API: groups, disappearing modes, private names, cancellation',
      'Browser: overflow at 1280 / 768 / 390, truncation, labels',
      'Browser: live delivery, unread dot, server-driven disappearing',
      'Browser: single group on double-click, add-participants',
      '<span style="color:#8b7dab;font-size:14px">Not deployed · nothing pushed · full write-up in V84-REPORT.md</span>',
    ], '#86efac'));
    await p.waitForTimeout(5000);
    await finish(rec, '12-tests');
  }

  await browser.close();

  // ── stitch ────────────────────────────────────────────────────────────────
  log('stitching ' + SEGMENTS.length + ' scenes…');
  const list = path.join(OUT, 'list.txt');
  const scaled = [];
  for (let i = 0; i < SEGMENTS.length; i++) {
    const out = path.join(OUT, 'scaled-' + String(i).padStart(2, '0') + '.mp4');
    void out;
    // pad the 390-wide phone recording onto the 1280×800 stage, keep everything
    // at 30 fps / h264 so the segments concatenate cleanly.
    execFileSync(FFMPEG, ['-y', '-i', SEGMENTS[i],
      '-vf', "scale=w='min(1280,iw*min(1280/iw\\,800/ih))':h=-2,pad=1280:800:(ow-iw)/2:(oh-ih)/2:color=0x080510,setsar=1,fps=30",
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '24', '-pix_fmt', 'yuv420p', '-an', out], { stdio: 'ignore' });
    scaled.push(out);
    fs.appendFileSync(list, "file '" + out + "'\n");
  }
  const final = path.join(__dirname, '..', 'qa-v84', 'v84-walkthrough.mp4');
  execFileSync(FFMPEG, ['-y', '-f', 'concat', '-safe', '0', '-i', list,
    '-c:v', 'libx264', '-preset', 'medium', '-crf', '23', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', final], { stdio: 'inherit' });
  const size = (fs.statSync(final).size / 1e6).toFixed(1);
  log('done →', final, size + ' MB');
})().catch((e) => { console.error('RECORD FAILED', e); process.exit(1); });
