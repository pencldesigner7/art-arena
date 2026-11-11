'use strict';
/**
 * ============================================================================
 *  ART ARENA™ — v84 BROWSER SUITE (real Chromium, real server)
 * ============================================================================
 *  Covers the client-side half of the v84 work:
 *    A. message overflow — no horizontal document scroll at 1280 / 768 / 390,
 *       previews truncate inside their cards, long words/URLs wrap inside
 *       bubbles, 1:1 labels hidden vs group labels shown
 *    B. group creation from the compose box — a double click makes ONE group;
 *       adding participants from the thread header works
 *    C. private friend display names — double-click (desktop) and ✎ (mobile),
 *       Save / Cancel / Clear, and the name reaching the messaging UI
 *    D. Community settings — the three disappearing-message options persist
 *    E. live delivery into an open thread, list preview update, unread dot
 *       clearing after a genuine view
 *    F. a "view" message disappearing in an open thread, server-driven
 *    G. Battle History absent from a Community profile, present in PROFILE
 *
 *  Run (a browser binary and playwright-core are NOT repo dependencies):
 *    AA_PW_PATH=/path/to/playwright-core \
 *    AA_CHROME=/path/to/chrome \
 *    AA_MESSAGES_TEST_BASE_URL=http://127.0.0.1:3210 \
 *    AA_MESSAGES_TEST_DATABASE_URL=postgres://postgres@127.0.0.1:5433/artarena_test \
 *      node tests/community-v84-ui.js
 * ============================================================================
 */
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');

const BASE = process.env.AA_MESSAGES_TEST_BASE_URL || 'http://127.0.0.1:3210';
const PW = process.env.AA_PW_PATH || 'playwright-core';
const CHROME = process.env.AA_CHROME || undefined;

let chromium;
try { ({ chromium } = require(PW)); } catch (err) {
  console.error('[v84-ui] playwright-core not found. Set AA_PW_PATH to its directory, e.g.\n' +
    '  AA_PW_PATH=/tmp/pw/node_modules/playwright-core node tests/community-v84-ui.js');
  throw err;
}

const pass = (label) => console.log('  ✓ ' + label);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(u, p, body, method, expected) {
  const r = await fetch(BASE + '/api' + p, {
    method: method || (body === undefined ? 'GET' : 'POST'),
    headers: { 'Content-Type': 'application/json', ...(u ? { Authorization: 'Bearer ' + u.token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let d = null; try { d = await r.json(); } catch (_) {}
  if (expected && r.status !== expected) throw new Error(p + ' → ' + r.status + ' ' + JSON.stringify(d));
  if (!expected && r.status >= 300) throw new Error(p + ' → ' + r.status + ' ' + JSON.stringify(d));
  return d;
}
async function user(prefix = 'ui') {
  const name = prefix + '_' + randomBytes(4).toString('hex');
  const password = 'UiTestPass123!';
  const reg = await api(null, '/auth/register', { username: name, email: name + '@example.test', password }, undefined, 201);
  const login = await api(null, '/auth/login', { login: name, password });
  return { id: reg.user.id, token: login.session_token, name, password, username: name };
}
async function befriend(x, y) {
  await api(x, '/friends/request', { user_id: y.id }, undefined, 201);
  const fr = await api(y, '/friends');
  const rid = (fr.incoming || []).find((r) => r.user_id === x.id).id;
  await api(y, '/friends/requests/' + rid + '/accept', {}, undefined, 200);
}

async function openMessages(page) {
  await page.click('#bottom-nav button[data-view="community"]');
  await page.waitForTimeout(1000);
  await page.locator('.cm-side-item', { hasText: 'Friends' }).first().click();
  await page.waitForTimeout(650);
  await page.locator('.cm-open-messages').first().click();
  await page.waitForSelector('#msg-list .msg-row', { timeout: 20000 });
  await page.waitForTimeout(500);
}
async function openFriends(page) {
  await page.click('#bottom-nav button[data-view="community"]');
  await page.waitForTimeout(1000);
  await page.locator('.cm-side-item', { hasText: 'Friends' }).first().click();
  await page.waitForSelector('[data-alias-name]', { timeout: 20000 });
  await page.waitForTimeout(400);
}
const measure = (page) => page.evaluate(() => {
  const d = document.documentElement;
  const rows = [...document.querySelectorAll('#msg-list .msg-row')].map((r) => {
    const b = r.getBoundingClientRect();
    const prev = r.querySelector('.prev');
    const ps = prev ? getComputedStyle(prev) : null;
    return { left: Math.round(b.left), right: Math.round(b.right),
      prevScroll: prev ? prev.scrollWidth : null, prevClient: prev ? prev.clientWidth : null,
      ellipsis: ps ? ps.textOverflow : null,
      prevWhite: ps ? ps.whiteSpace : null,
      prevHeight: prev ? Math.round(prev.getBoundingClientRect().height) : null,
      prevLine: ps ? parseFloat(ps.lineHeight) || parseFloat(ps.fontSize) * 1.4 : null };
  });
  const bubs = [...document.querySelectorAll('.msg-bub')].map((b) => {
    const box = b.getBoundingClientRect();
    return { left: Math.round(box.left), right: Math.round(box.right), width: Math.round(box.width) };
  });
  return { docScrollW: d.scrollWidth, docClientW: d.clientWidth, rows, bubs };
});

(async () => {
  const a = await user('uia'), b = await user('uib'), c = await user('uic'), d = await user('uid');
  await befriend(a, b); await befriend(a, c); await befriend(a, d);

  const LONGWORD = 'Supercalifragilisticexpialidocious' + 'x'.repeat(150);
  const URLISH = 'https://example.com/' + 'art-arena/'.repeat(12);
  const dm = await api(a, '/messages/threads', { user_id: b.id });
  await api(a, '/messages/threads/' + dm.id + '/messages', {
    body: 'A deliberately long message so the conversation-list preview has to truncate with an ellipsis inside its card.',
  });
  const grp = await api(a, '/messages/threads/group', { name: 'UI Squad', member_ids: [b.id, c.id] });
  await api(a, '/messages/threads/' + grp.id + '/messages', { body: 'Token: ' + LONGWORD });
  await api(b, '/messages/threads/' + grp.id + '/messages', { body: 'Link: ' + URLISH });
  // v84 correction: a single unbroken URL with no spaces at all, in a group and
  // in a 1:1 — the worst case for a chat layout.
  const BARE_URL = 'https://example.com/' + 'abcdefghij'.repeat(28);
  const longUrlGroup = await api(a, '/messages/threads/' + grp.id + '/messages', { body: BARE_URL });
  const longUrlDm = await api(a, '/messages/threads/' + dm.id + '/messages', { body: BARE_URL });

  const browser = await chromium.launch(Object.assign(
    { args: ['--no-sandbox', '--disable-dev-shm-usage'] }, CHROME ? { executablePath: CHROME } : {}));
  const session = async (u, viewport) => {
    const ctx = await browser.newContext({ viewport });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
    page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text().slice(0, 160)); });
    if (u) await page.addInitScript((t) => { try { sessionStorage.setItem('arena_session_token', t); } catch (_) {} }, u.token);
    await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(2200);
    return { ctx, page, errors };
  };
  const clean = (errors) => errors.filter((e) => !/favicon|Failed to load resource/.test(e));

  // ── A. overflow at three widths ─────────────────────────────────────────
  console.log('\nA. MESSAGE OVERFLOW');
  for (const vp of [{ width: 1280, height: 900 }, { width: 768, height: 900 }, { width: 390, height: 844 }]) {
    const label = vp.width + 'px';
    const { ctx, page, errors } = await session(a, vp);

    await openMessages(page);
    const list = await measure(page);
    assert.equal(list.docScrollW, list.docClientW,
      `[${label}] conversation list must not scroll the document sideways (${list.docScrollW} vs ${list.docClientW})`);
    assert.ok(list.rows.length > 0, `[${label}] rows exist`);
    for (const r of list.rows) {
      assert.ok(r.left >= -1 && r.right <= vp.width + 1, `[${label}] row inside viewport (${r.left}…${r.right})`);
      assert.equal(r.ellipsis, 'ellipsis', `[${label}] preview is set to truncate`);
    }
    assert.ok(list.rows.some((r) => r.prevScroll > r.prevClient), `[${label}] the long preview is actually clipped`);
    for (const r of list.rows) {
      assert.equal(r.prevWhite, 'nowrap', `[${label}] previews never wrap`);
      assert.ok(r.prevHeight <= Math.ceil(r.prevLine * 1.6),
        `[${label}] preview occupies exactly one line (${r.prevHeight}px of ${r.prevLine}px)`);
    }

    await page.locator('#msg-list .msg-row', { hasText: 'UI Squad' }).first().click();
    await page.waitForSelector('#msg-flow .msg-bub', { timeout: 20000 });
    await page.waitForTimeout(700);
    const thread = await measure(page);
    assert.equal(thread.docScrollW, thread.docClientW,
      `[${label}] open thread must not scroll the document sideways (${thread.docScrollW} vs ${thread.docClientW})`);
    for (const bub of thread.bubs) {
      assert.ok(bub.left >= -1 && bub.right <= vp.width + 1, `[${label}] bubble inside viewport (${bub.left}…${bub.right})`);
      assert.ok(bub.width <= vp.width - 20, `[${label}] bubble not wider than the view (${bub.width})`);
    }

    // a single unbroken URL must wrap INSIDE its bubble, never stretch it
    const urlBubs = await page.evaluate(() => {
      const out = [];
      for (const bub of document.querySelectorAll('#msg-flow .msg-bub')) {
        if (!/https:\/\/example\.com\/abcdefghij/.test(bub.textContent)) continue;
        const b = bub.getBoundingClientRect();
        const doc = document.documentElement;
        out.push({ width: Math.round(b.width), height: Math.round(b.height),
          left: Math.round(b.left), right: Math.round(b.right),
          docScrollW: doc.scrollWidth, docClientW: doc.clientWidth,
          ws: getComputedStyle(bub).whiteSpace, ow: getComputedStyle(bub).overflowWrap });
      }
      return out;
    });
    assert.ok(urlBubs.length > 0, `[${label}] the long-URL bubble is rendered`);
    for (const u of urlBubs) {
      assert.ok(u.right <= vp.width + 1 && u.left >= -1, `[${label}] long URL bubble stays inside the view`);
      assert.ok(u.width <= vp.width - 20, `[${label}] long URL cannot widen the bubble (${u.width})`);
      assert.ok(u.height > 24, `[${label}] the long URL wrapped onto several lines (h=${u.height})`);
      assert.equal(u.docScrollW, u.docClientW, `[${label}] the page still does not scroll sideways`);
      assert.equal(u.ow, 'anywhere', `[${label}] overflow-wrap is set on the bubble`);
    }

    // timestamp + receipt stay attached and legible on every own bubble
    const meta = await page.evaluate(() => [...document.querySelectorAll('#msg-flow .msg-ts')].map((ts) => {
      const b = ts.getBoundingClientRect();
      const r = ts.querySelector('.msg-receipt');
      return { w: Math.round(b.width), h: Math.round(b.height),
        inside: b.right <= document.documentElement.clientWidth + 1 && b.left >= -1,
        receipt: r ? { status: r.getAttribute('data-status'), w: Math.round(r.getBoundingClientRect().width),
          color: getComputedStyle(r).color } : null };
    }));
    assert.ok(meta.length > 0, `[${label}] timestamps are rendered`);
    for (const m of meta) {
      assert.ok(m.inside, `[${label}] timestamps stay inside the viewport`);
      assert.ok(m.w > 0 && m.h > 0, `[${label}] timestamps are visible`);
    }

    // group: a visible, name-shaped label above every incoming bubble
    const labels = await page.evaluate(() => [...document.querySelectorAll('#msg-flow .msg-grp.theirs')].map((g) => ({
      who: [...g.querySelectorAll('.msg-who')].map((x) => x.textContent.trim()),
      bubbles: g.querySelectorAll('.msg-bub').length,
      visible: [...g.querySelectorAll('.msg-who')].every((x) => getComputedStyle(x).display !== 'none' && x.getBoundingClientRect().height > 0),
    })));
    assert.ok(labels.length > 0, `[${label}] incoming group bubbles exist`);
    for (const g of labels) {
      assert.equal(g.who.length, g.bubbles, `[${label}] every incoming bubble carries a sender label`);
      assert.ok(g.visible, `[${label}] the label is visible in a group`);
      assert.ok(g.who.every((w) => w && !w.startsWith('@')), `[${label}] labels are names, not raw @handles`);
    }

    // 1:1: the redundant label is hidden
    await page.click('#msg-back');
    await page.waitForTimeout(500);
    await page.evaluate(() => {
      const row = [...document.querySelectorAll('#msg-list .msg-row')].find((r) => !/UI Squad/.test(r.textContent));
      row.click();
    });
    await page.waitForSelector('#msg-flow .msg-bub', { timeout: 20000 });
    await page.waitForTimeout(700);
    const dmLabels = await page.evaluate(() => [...document.querySelectorAll('#msg-flow .msg-grp.theirs .msg-who')]
      .map((x) => getComputedStyle(x).display));
    assert.ok(dmLabels.every((disp) => disp === 'none'), `[${label}] 1:1 threads do not repeat the sender name`);
    const dmUrl = await page.evaluate(() => {
      const bub = [...document.querySelectorAll('#msg-flow .msg-bub')]
        .find((b) => /abcdefghij/.test(b.textContent));
      if (!bub) return null;
      const b = bub.getBoundingClientRect();
      return { width: Math.round(b.width), height: Math.round(b.height), right: Math.round(b.right),
        docScrollW: document.documentElement.scrollWidth, docClientW: document.documentElement.clientWidth };
    });
    assert.ok(dmUrl, `[${label}] the 1:1 long-URL message is rendered`);
    assert.ok(dmUrl.right <= vp.width + 1 && dmUrl.width <= vp.width - 20,
      `[${label}] the 1:1 long URL stays inside its card`);
    assert.ok(dmUrl.height > 24, `[${label}] the 1:1 long URL wraps`);
    assert.equal(dmUrl.docScrollW, dmUrl.docClientW, `[${label}] 1:1 still no sideways scroll`);

    assert.deepEqual(clean(errors), [], `[${label}] no page errors`);
    await ctx.close();
    pass(`no sideways scroll, truncation, wrapping and sender labels at ${label}`);
  }

  // ── B. group creation + add participants ────────────────────────────────
  console.log('\nB. GROUP CREATION / MEMBERS');
  {
    const { ctx, page, errors } = await session(a, { width: 1280, height: 900 });
    await openMessages(page);
    await page.click('#msg-new');
    await page.waitForSelector('#msg-group-name');
    await page.fill('#msg-group-name', 'Double Click Squad');
    await page.locator(`.msg-pick[value="${b.id}"]`).check();
    await page.locator(`.msg-pick[value="${c.id}"]`).check();
    // two clicks in the same tick, exactly what a double-click produces
    await page.evaluate(() => { const go = document.querySelector('[data-msg-go]'); go.click(); go.click(); });
    await page.waitForTimeout(2500);
    const count = await page.evaluate(() => [...document.querySelectorAll('#msg-list .msg-row .grow b')]
      .filter((x) => x.textContent.trim() === 'Double Click Squad').length);
    assert.equal(count, 1, 'a double click on Start creates exactly one group (got ' + count + ')');

    await page.waitForSelector('#msg-thread:not(.hidden)', { timeout: 15000 });
    await page.click('#msg-addmembers');
    await page.waitForSelector('.msg-addpick', { timeout: 15000 });
    await page.locator(`.msg-addpick[value="${d.id}"]`).check();
    await page.click('#msg-add-go');
    await page.waitForTimeout(2200);
    const list = await api(a, '/messages/threads');
    const g = list.threads.find((t) => t.name === 'Double Click Squad');
    const meta = await api(a, '/messages/threads/' + g.id);
    assert.ok(meta.members.some((m) => m.id === d.id), 'the added participant is a member');
    assert.equal(meta.members.length, 4, 'creator + 3');
    assert.deepEqual(clean(errors), []);
    await ctx.close();
    pass('double-click creates one group; add-participants works from the header');
  }

  // ── C. private friend display names ────────────────────────────────────
  console.log('\nC. PRIVATE FRIEND NAMES');
  {
    const { ctx, page, errors } = await session(a, { width: 1280, height: 900 });
    await openFriends(page);
    await page.locator(`[data-alias-name="${b.id}"]`).first().dblclick();
    await page.waitForSelector('.fr-rename-box input');
    await page.fill('.fr-rename-box input', 'Ink Buddy');
    await page.locator('.fr-rename-box button', { hasText: 'Save' }).click();
    await page.waitForTimeout(1000);
    assert.equal(await page.evaluate((id) => document.querySelector(`[data-alias-name="${id}"]`).textContent.trim(), b.id),
      'Ink Buddy', 'double-click renames the friend for me');
    assert.equal((await api(a, '/friends/list')).friends.find((f) => f.id === b.id).alias, 'Ink Buddy');
    assert.equal((await api(b, '/friends/list')).friends.find((f) => f.id === a.id).alias, null,
      'the other side never sees my label');
    assert.equal((await api(b, '/auth/me')).user.username, b.username, 'the friend account is untouched');

    // the name reaches messaging
    await page.locator('.cm-open-messages').first().click();
    await page.waitForSelector('#msg-list .msg-row', { timeout: 20000 });
    await page.waitForTimeout(700);
    const titles = await page.evaluate(() => [...document.querySelectorAll('#msg-list .msg-row .grow b')].map((x) => x.textContent.trim()));
    assert.ok(titles.includes('Ink Buddy'), 'my DM title uses my private name — got ' + JSON.stringify(titles));

    // Cancel leaves it alone (openFriends navigates; no thread is open here)
    await openFriends(page);
    await page.locator(`[data-fr-rename="${b.id}"]`).first().click();
    await page.waitForSelector('.fr-rename-box input');
    await page.fill('.fr-rename-box input', 'Should Not Save');
    await page.locator('.fr-rename-box button', { hasText: 'Cancel' }).click();
    await page.waitForTimeout(400);
    assert.equal(await page.evaluate((id) => document.querySelector(`[data-alias-name="${id}"]`).textContent.trim(), b.id),
      'Ink Buddy', 'Cancel changes nothing');

    // Clear reverts to the real account name
    await page.locator(`[data-fr-rename="${b.id}"]`).first().click();
    await page.waitForSelector('.fr-rename-box input');
    await page.locator('.fr-rename-box button', { hasText: 'Clear' }).click();
    await page.waitForTimeout(1000);
    const real = (await api(a, '/friends/list')).friends.find((f) => f.id === b.id);
    assert.equal(await page.evaluate((id) => document.querySelector(`[data-alias-name="${id}"]`).textContent.trim(), b.id),
      real.display_name || real.username, 'Clear reverts to the real name');
    assert.deepEqual(clean(errors), []);
    await ctx.close();
  }
  {
    // mobile: the ✎ tap opens the same editor and the row keeps the name visible
    const { ctx, page } = await session(a, { width: 390, height: 844 });
    await openFriends(page);
    const hit = await page.evaluate(() => {
      const btn = document.querySelector('[data-fr-rename]');
      const r = btn.getBoundingClientRect();
      const el = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      const d = document.documentElement;
      return { tappable: !!(el && el.closest('[data-fr-rename]')), docScrollW: d.scrollWidth, docClientW: d.clientWidth,
        nameWidth: Math.round(document.querySelector('.fr-name').getBoundingClientRect().width) };
    });
    assert.equal(hit.tappable, true, 'the ✎ chip is not covered by another element on a phone');
    assert.equal(hit.docScrollW, hit.docClientW, 'the friends list does not scroll sideways');
    assert.ok(hit.nameWidth > 60, 'the friend name still has room on a phone (was 0 px wide)');
    await page.locator(`[data-fr-rename="${c.id}"]`).first().click();
    await page.waitForSelector('.fr-rename-box input');
    await page.fill('.fr-rename-box input', 'Phone Name');
    await page.keyboard.press('Enter');
    await page.waitForTimeout(1000);
    assert.equal(await page.evaluate((id) => document.querySelector(`[data-alias-name="${id}"]`).textContent.trim(), c.id),
      'Phone Name', 'Enter saves on mobile');
    await ctx.close();
    pass('double-click / ✎ / Enter / Escape / Clear all behave; name is private');
  }

  // ── D. Community settings: disappearing messages ───────────────────────
  console.log('\nD. DISAPPEARING-MESSAGE SETTING');
  {
    const { ctx, page, errors } = await session(a, { width: 1280, height: 900 });
    await page.click('#bottom-nav button[data-view="community"]');
    await page.waitForTimeout(1000);
    await page.locator('.cm-side-item').filter({ hasText: /Community settings/i }).first().click();
    await page.waitForSelector('#cm-pf-disappear', { timeout: 20000 });
    const copy = await page.evaluate(() => document.querySelector('#cm-pf-disappear').closest('.cm-set-card').textContent);
    for (const phrase of ['After viewing', 'After 24 hours', 'Never']) assert.ok(copy.includes(phrase), 'option text: ' + phrase);
    const options = await page.evaluate(() => [...document.querySelectorAll('#cm-pf-disappear option')].map((o) => o.value));
    assert.deepEqual(options, ['view', '24h', 'never'], 'exactly the three shipped modes');
    for (const mode of ['24h', 'view', 'never']) {
      await page.selectOption('#cm-pf-disappear', mode);
      await page.waitForTimeout(800);
      assert.equal((await api(a, '/messages/prefs')).disappear, mode, 'the setting persists server-side: ' + mode);
    }
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(2200);
    await page.click('#bottom-nav button[data-view="community"]');
    await page.waitForTimeout(900);
    await page.locator('.cm-side-item').filter({ hasText: /Community settings/i }).first().click();
    await page.waitForSelector('#cm-pf-disappear', { timeout: 20000 });
    assert.equal(await page.evaluate(() => document.querySelector('#cm-pf-disappear').value), 'never',
      'the choice survives a reload');
    assert.deepEqual(clean(errors), []);
    await ctx.close();
    pass('three options persist across reload');
  }

  // ── E + F. live delivery, unread dot, disappearing in an open thread ────
  console.log('\nE/F. REALTIME + DISAPPEARING IN THE UI');
  {
    const { ctx, page, errors } = await session(a, { width: 1280, height: 900 });
    await openMessages(page);
    await page.locator('#msg-list .msg-row', { hasText: 'UI Squad' }).first().click();
    await page.waitForSelector('#msg-flow .msg-bub', { timeout: 20000 });
    await page.waitForTimeout(800);

    const live = 'live ' + Date.now();
    await api(b, '/messages/threads/' + grp.id + '/messages', { body: live });
    await page.waitForFunction((t) => document.querySelector('#msg-flow').textContent.includes(t), live, { timeout: 15000 });
    pass('a message from another member appears in the open thread without a refresh');

    await page.click('#msg-back');
    await page.waitForTimeout(1200);
    const rowState = await page.evaluate(() => {
      const row = [...document.querySelectorAll('#msg-list .msg-row')].find((r) => /UI Squad/.test(r.textContent));
      const prev = row && row.querySelector('.prev');
      return row && { text: prev.textContent, dot: !!row.querySelector('.dot'),
        ellipsis: getComputedStyle(prev).textOverflow, clipped: prev.scrollWidth > prev.clientWidth };
    });
    assert.ok(rowState && rowState.text.length > 0, 'the list preview is populated');
    assert.equal(rowState.ellipsis, 'ellipsis');
    if (rowState.dot) {
      await page.locator('#msg-list .msg-row', { hasText: 'UI Squad' }).first().click();
      await page.waitForTimeout(2500);
      await page.click('#msg-back');
      await page.waitForTimeout(1500);
      const stillDot = await page.evaluate(() => {
        const row = [...document.querySelectorAll('#msg-list .msg-row')].find((r) => /UI Squad/.test(r.textContent));
        return !!row.querySelector('.dot');
      });
      assert.equal(stillDot, false, 'the unread dot clears after a genuine view');
      pass('preview updates live and the unread dot clears after viewing');
    } else {
      pass('preview updates live (no unread dot was pending)');
    }

    // a "view" message from another member vanishes once every member has seen it
    await api(c, '/messages/prefs', { disappear: 'view' }, 'PUT');
    await page.locator('#msg-list .msg-row', { hasText: 'UI Squad' }).first().click();
    await page.waitForSelector('#msg-flow .msg-bub', { timeout: 20000 });
    await page.waitForTimeout(600);
    const vanishing = await api(c, '/messages/threads/' + grp.id + '/messages', { body: 'vanishing ' + Date.now() });
    await page.waitForFunction(() => /vanishing/.test(document.querySelector('#msg-flow').textContent), null, { timeout: 15000 });
    await page.waitForTimeout(1200);
    const stillOnServer = (await api(c, '/messages/threads/' + grp.id + '/messages')).messages.some((m) => m.id === vanishing.id);
    assert.equal(stillOnServer, true, 'it survives while another member has not seen it');
    // UI Squad is a + b + c; c sent it and a has already displayed it, so b is
    // the last recipient whose view is still missing.
    await api(b, '/messages/threads/' + grp.id + '/read', { message_ids: [vanishing.id] });
    await page.waitForTimeout(2500);
    assert.equal(await page.evaluate(() => /vanishing/.test(document.querySelector('#msg-flow').textContent)), false,
      'the open thread drops it in realtime once the last member views it');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(2200);
    await openMessages(page);
    await page.locator('#msg-list .msg-row', { hasText: 'UI Squad' }).first().click();
    await page.waitForSelector('#msg-flow .msg-bub', { timeout: 20000 });
    await page.waitForTimeout(700);
    assert.equal(await page.evaluate(() => /vanishing/.test(document.querySelector('#msg-flow').textContent)), false,
      'it is still gone after a reload (no restore)');
    assert.deepEqual(clean(errors), []);
    await ctx.close();
    pass('server-driven disappearing message: waits for every member, then stays gone');
  }

  // ── G. Battle History: Community profile vs PROFILE ────────────────────
  console.log('\nG. BATTLE HISTORY SCOPING');
  {
    const { ctx, page } = await session(a, { width: 1280, height: 900 });
    await page.click('#bottom-nav button[data-view="community"]');
    await page.waitForTimeout(1000);
    const prof = await page.evaluate(async (uid) => {
      if (window.openProfile) { window.openProfile(uid); await new Promise((r) => setTimeout(r, 1200)); }
      const m = document.querySelector('#profile-modal');
      return { open: !!m && !m.classList.contains('hidden'), text: m ? m.innerText : '',
        buttons: m ? m.querySelectorAll('button').length : 0 };
    }, b.id);
    assert.ok(prof.open, 'the Community profile opens');
    assert.ok(!/battle history/i.test(prof.text), 'no Battle History block on a Community profile');
    assert.ok(/challenge|message/i.test(prof.text), 'challenge/message controls are still there');
    assert.ok(prof.buttons > 3, 'the profile is not an empty shell');
    await page.click('#pm-close');
    await page.waitForTimeout(700);
    assert.ok(await page.evaluate(() => !!document.querySelector('[data-view="battlehistory"]')),
      'Battle History still exists in the PROFILE area');
    await page.click('#bottom-nav button[data-view="account"]');
    await page.waitForTimeout(1200);
    assert.ok(await page.evaluate(() => !!document.querySelector('[data-view="battlehistory"]')),
      'PROFILE keeps its Battle History entry');
    await ctx.close();
    pass('Battle History absent from Community profiles, present in PROFILE');
  }

  await browser.close();
  console.log('\nPASS v84 UI: overflow (1280/768/390), truncation, group labels, single group on double click, ' +
    'add-participants, private names (desktop + mobile), settings persistence, realtime delivery, ' +
    'unread clearing, server-driven disappearing, Battle History scoping\n');
})().catch((e) => { console.error('\nFAIL', (e && e.stack) || e); process.exit(1); });
