import assert from 'node:assert/strict';
import test from 'node:test';
import {
  findBestInvoiceMatchForOrder,
  findBestOrderMatchForInvoice,
  findBestOrderMatchesForInvoice
} from './order-invoice-matcher.mjs';

const order = (overrides = {}) => ({
  id: 1,
  customer_id: 8,
  order_number: 'ORD-26001',
  order_date: '2026-10-20',
  total_amount: 200,
  items: [{ product_id: 4, product_name: 'Product A', quantity: 2, unit_price: 100 }],
  ...overrides
});

const invoice = (overrides = {}) => ({
  id: 10,
  invoice_no: 'INV-26001',
  customer_id: 8,
  invoice_date: '2026-10-21',
  grand_total: 200,
  items: [{ product_id: 4, product_name: 'Product A', qty: 2 }],
  ...overrides
});

test('matches invoices by total, product quantity, and date', () => {
  const match = findBestInvoiceMatchForOrder(order(), [invoice()]);

  assert.equal(match.invoice.invoice_no, 'INV-26001');
  assert.equal(match.score, 100);
  assert.equal(match.reasons.length, 3);
});

test('suggests the best same-customer order and excludes other customers', () => {
  const olderOrder = order({ id: 2, order_number: 'ORD-OLD', order_date: '2026-10-01' });
  const foreignOrder = order({ id: 3, customer_id: 9 });
  const match = findBestOrderMatchForInvoice(invoice(), [olderOrder, foreignOrder, order()]);

  assert.equal(match.order.order_number, 'ORD-26001');
});

test('does not match an invoice already linked to a different order unless allowSharedInvoices is enabled', () => {
  const linkedOrder = order({ id: 2, order_number: 'ORD-26002', bill_reference: 'INV-26001' });

  assert.equal(findBestInvoiceMatchForOrder(order(), [invoice()], [order(), linkedOrder]), null);
  assert.equal(findBestOrderMatchForInvoice(invoice(), [linkedOrder]), null);

  const combinedInvoice = invoice({
    grand_total: 400,
    items: [{ product_id: 4, product_name: 'Product A', qty: 4 }]
  });
  const sharedMatch = findBestInvoiceMatchForOrder(
    order(),
    [combinedInvoice],
    [order(), linkedOrder],
    { allowSharedInvoices: true }
  );
  assert.equal(sharedMatch.invoice.invoice_no, 'INV-26001');
  assert.equal(sharedMatch.isSharedInvoice, true);
});

test('findBestOrderMatchesForInvoice matches two same-day orders to one consolidated invoice', () => {
  const order1 = order({
    id: 11,
    order_number: 'ORD-A',
    total_amount: 200,
    items: [{ product_id: 4, product_name: 'Product A', quantity: 2, unit_price: 100 }]
  });
  const order2 = order({
    id: 12,
    order_number: 'ORD-B',
    total_amount: 150,
    items: [{ product_id: 5, product_name: 'Product B', quantity: 3, unit_price: 50 }]
  });
  const consolidatedInvoice = invoice({
    invoice_no: 'INV-CONSOL-1',
    grand_total: 350,
    items: [
      { product_id: 4, product_name: 'Product A', qty: 2 },
      { product_id: 5, product_name: 'Product B', qty: 3 }
    ]
  });

  const match = findBestOrderMatchesForInvoice(consolidatedInvoice, [order1, order2]);
  assert.ok(match);
  assert.equal(match.isCombined, true);
  assert.equal(match.orders.length, 2);
  assert.deepEqual(match.orders.map(o => o.order_number).sort(), ['ORD-A', 'ORD-B']);
});
