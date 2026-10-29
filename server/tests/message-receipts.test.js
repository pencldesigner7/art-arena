'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  aggregateReceiptStatus,
  advanceReceipt,
  laterReceiptStatus,
} = require('../message-receipts');

test('offline recipient stays sent until a recipient receipt is acknowledged', () => {
  const pending = [{ delivered_at: null, read_at: null }];
  assert.equal(aggregateReceiptStatus(pending), 'sent');
  assert.equal(aggregateReceiptStatus([]), 'sent');
});

test('legacy unread-cursor compatibility never fabricates receipt ticks', () => {
  assert.equal(aggregateReceiptStatus([{ delivered_at: null, read_at: null, legacy_read: true }]), 'sent');
});

test('delivery acknowledgment produces normal double ticks, not blue/read ticks', () => {
  const delivered = advanceReceipt({ delivered_at: null, read_at: null }, 'delivered', new Date('2026-01-01T00:00:01Z'));
  assert.equal(delivered.changed, true);
  assert.ok(delivered.delivered_at);
  assert.equal(delivered.read_at, null);
  assert.equal(aggregateReceiptStatus([delivered]), 'delivered');
});

test('read acknowledgment implies delivery and is the only transition to read', () => {
  const read = advanceReceipt({ delivered_at: null, read_at: null }, 'read', new Date('2026-01-01T00:00:02Z'));
  assert.equal(read.changed, true);
  assert.ok(read.delivered_at);
  assert.ok(read.read_at);
  assert.equal(aggregateReceiptStatus([read]), 'read');
  assert.equal(laterReceiptStatus('delivered', 'read'), 'read');
});

test('duplicate delivery/read events are idempotent and preserve the first timestamps', () => {
  const firstDelivery = new Date('2026-01-01T00:00:01Z');
  const duplicateDelivery = new Date('2026-01-01T00:00:03Z');
  const delivered = advanceReceipt({ delivered_at: null, read_at: null }, 'delivered', firstDelivery);
  const deliveredAgain = advanceReceipt(delivered, 'delivered', duplicateDelivery);
  assert.equal(deliveredAgain.changed, false);
  assert.equal(deliveredAgain.delivered_at, firstDelivery);
  assert.equal(deliveredAgain.read_at, null);

  const firstRead = new Date('2026-01-01T00:00:04Z');
  const read = advanceReceipt(deliveredAgain, 'read', firstRead);
  const readAgain = advanceReceipt(read, 'read', duplicateDelivery);
  assert.equal(read.changed, true);
  assert.equal(readAgain.changed, false);
  assert.equal(readAgain.delivered_at, firstDelivery);
  assert.equal(readAgain.read_at, firstRead);
  assert.equal(aggregateReceiptStatus([readAgain]), 'read');
});

test('group state advances only after every recipient reaches that state', () => {
  const none = { delivered_at: null, read_at: null };
  const deliveredA = advanceReceipt(none, 'delivered', new Date('2026-01-01T00:00:01Z'));
  const readA = advanceReceipt(deliveredA, 'read', new Date('2026-01-01T00:00:02Z'));
  assert.equal(aggregateReceiptStatus([deliveredA, none]), 'sent');
  assert.equal(aggregateReceiptStatus([deliveredA, advanceReceipt(none, 'delivered', new Date())]), 'delivered');
  assert.equal(aggregateReceiptStatus([readA, deliveredA]), 'delivered');
  assert.equal(aggregateReceiptStatus([readA, advanceReceipt(deliveredA, 'read', new Date())]), 'read');
});

test('receipt states never regress when events arrive out of order', () => {
  const read = advanceReceipt({ delivered_at: null, read_at: null }, 'read', new Date('2026-01-01T00:00:02Z'));
  const lateDelivery = advanceReceipt(read, 'delivered', new Date('2026-01-01T00:00:03Z'));
  assert.equal(lateDelivery.changed, false);
  assert.equal(aggregateReceiptStatus([lateDelivery]), 'read');
});
