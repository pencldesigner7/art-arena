'use strict';
// Unit tests for the v84 disappearing-message rules (no database, no server).
//   node --test tests/disappearing.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const d = require('../disappearing');

test('modes: only the three shipped options are accepted', () => {
  assert.deepEqual(d.MODES, ['never', 'view', '24h']);
  assert.equal(d.DEFAULT_MODE, 'never');
  assert.equal(d.isValidMode('never'), true);
  assert.equal(d.isValidMode('view'), true);
  assert.equal(d.isValidMode('24h'), true);
  assert.equal(d.isValidMode(' 24H '), true, 'case/space tolerant');
  assert.equal(d.isValidMode('after-viewing'), false);
  assert.equal(d.isValidMode(''), false);
  assert.equal(d.isValidMode(null), false);
  assert.equal(d.isValidMode(24), false);
});

test('an unknown mode can never weaken the rule: it normalises to never', () => {
  for (const bad of ['', null, undefined, 'nope', 'VIEWED', 0, {}, []]) {
    assert.equal(d.normaliseMode(bad), 'never');
  }
  assert.equal(d.normaliseMode('View'), 'view');
  assert.equal(d.normaliseMode(' 24h '), '24h');
});

test('24h expiry is exactly 24 hours from the send time', () => {
  const sent = new Date('2026-01-01T10:00:00.000Z');
  const at = d.expiryFor('24h', sent);
  assert.equal(at.toISOString(), '2026-01-02T10:00:00.000Z');
  // never/view carry no time limit — 'view' waits for reads, not a clock
  assert.equal(d.expiryFor('never', sent), null);
  assert.equal(d.expiryFor('view', sent), null);
});

test('isExpired compares against the server clock, not the browser', () => {
  const now = new Date('2026-01-02T12:00:00.000Z');
  assert.equal(d.isExpired({ expires_at: '2026-01-02T11:59:59.000Z' }, now), true);
  assert.equal(d.isExpired({ expires_at: '2026-01-02T12:00:00.000Z' }, now), true, 'boundary is inclusive');
  assert.equal(d.isExpired({ expires_at: '2026-01-02T12:00:01.000Z' }, now), false);
  assert.equal(d.isExpired({ expires_at: null }, now), false, 'view/never messages have no clock');
  assert.equal(d.isExpired({ expires_at: '2020-01-01T00:00:00.000Z', purged_at: '2020-01-02T00:00:00.000Z' }, now), false,
    'an already purged message is not expired twice');
});

test('group "after viewing" needs EVERY remaining recipient, and ignores leavers', () => {
  const sender = 'u-sender';
  const receipts = (map) => Object.entries(map).map(([recipient_id, read]) => ({
    recipient_id, read_at: read ? new Date() : null,
  }));
  // one of two read → not yet
  assert.equal(d.allRecipientsViewed(receipts({ 'u-a': true, 'u-b': false }), ['u-sender', 'u-a', 'u-b'], sender), false);
  // both read → yes
  assert.equal(d.allRecipientsViewed(receipts({ 'u-a': true, 'u-b': true }), ['u-sender', 'u-a', 'u-b'], sender), true);
  // a member who LEFT is ignored, so they cannot keep the message alive
  assert.equal(d.allRecipientsViewed(receipts({ 'u-a': true, 'u-gone': false }),
    ['u-sender', 'u-a'], sender), true);
  // the sender's own receipt never counts
  assert.equal(d.allRecipientsViewed(receipts({ 'u-a': true }), ['u-sender', 'u-a'], sender), true);
  // no remaining recipient at all → nothing proves it was viewed
  assert.equal(d.allRecipientsViewed([], ['u-sender'], sender), false);
  assert.equal(d.allRecipientsViewed(null, ['u-sender'], sender), false);
});

test('the visible-message filter excludes purged and expired rows', () => {
  const sql = d.VISIBLE_SQL('m');
  assert.match(sql, /m\.purged_at IS NULL/);
  assert.match(sql, /m\.expires_at > now\(\)/);
  assert.match(d.VISIBLE_SQL(), /^m\.purged_at/, 'defaults to the m alias');
});
