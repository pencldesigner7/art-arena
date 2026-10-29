'use strict';

const RECEIPT_ORDER = Object.freeze({ sent: 0, delivered: 1, read: 2 });

/**
 * A message is delivered/read only when every snapshotted recipient has that
 * persisted receipt. This gives group chats conservative, unambiguous ticks;
 * for a DM the single recipient determines the state.
 */
function aggregateReceiptStatus(receipts) {
  const rows = Array.isArray(receipts) ? receipts : [];
  if (!rows.length) return 'sent';
  if (rows.every((r) => r && r.read_at != null)) return 'read';
  if (rows.every((r) => r && r.delivered_at != null)) return 'delivered';
  return 'sent';
}

/**
 * Monotonic, idempotent receipt transition. A read acknowledgement also
 * proves delivery, but a delivery acknowledgement never implies a read.
 */
function advanceReceipt(receipt, event, at = new Date()) {
  if (event !== 'delivered' && event !== 'read') {
    throw new TypeError('Receipt event must be delivered or read.');
  }
  const current = receipt || {};
  const deliveredAt = current.delivered_at == null ? at : current.delivered_at;
  const readAt = event === 'read'
    ? (current.read_at == null ? at : current.read_at)
    : current.read_at == null ? null : current.read_at;
  return {
    delivered_at: deliveredAt,
    read_at: readAt,
    changed: current.delivered_at == null || (event === 'read' && current.read_at == null),
  };
}

function receiptRank(status) {
  return Object.prototype.hasOwnProperty.call(RECEIPT_ORDER, status) ? RECEIPT_ORDER[status] : 0;
}

function laterReceiptStatus(a, b) {
  return receiptRank(b) > receiptRank(a) ? b : (RECEIPT_ORDER[a] === undefined ? 'sent' : a);
}

module.exports = { aggregateReceiptStatus, advanceReceipt, receiptRank, laterReceiptStatus };
