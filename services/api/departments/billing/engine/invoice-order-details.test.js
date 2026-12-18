const assert = require('node:assert/strict');
const test = require('node:test');
const Database = require('better-sqlite3');
const { findLinkedOrderDetails } = require('./invoice-order-details');

test('loads dispatch data only from the matching customer order linked to the invoice', () => {
  const db = new Database(':memory:');
  try {
    db.exec(`
      CREATE TABLE orders (
        id INTEGER PRIMARY KEY,
        order_number TEXT,
        customer_id INTEGER,
        order_date TEXT,
        bill_reference TEXT,
        lr_no TEXT,
        lr_date TEXT,
        transport TEXT,
        cases INTEGER,
        updated_at TEXT
      );
      INSERT INTO orders
        (id, order_number, customer_id, order_date, bill_reference, lr_no, lr_date, transport, cases, updated_at)
      VALUES
        (1, 'ORD-OTHER-CUSTOMER', 2, '2025-02-10', 'INV-25-1', 'WRONG', NULL, NULL, 0, '2025-02-12'),
        (2, 'ORD-LINKED', 1, '2025-02-11', ' inv-25-1 ', 'LR-51', '2025-02-12', 'Sample Transport', 3, '2025-02-13')
    `);

    const single = findLinkedOrderDetails(db, 1, 'INV-25-1');
    assert.equal(single.order_no, 'ORD-LINKED');
    assert.equal(single.order_date, '2025-02-11');
    assert.equal(single.lr_no, 'LR-51');
    assert.equal(single.lr_date, '2025-02-12');
    assert.equal(single.transport, 'Sample Transport');
    assert.equal(single.cases, 3);
    assert.equal(single.linked_orders.length, 1);
    assert.equal(findLinkedOrderDetails(db, 1, 'INV-NOT-LINKED'), null);

    db.prepare(`
      INSERT INTO orders
        (id, order_number, customer_id, order_date, bill_reference, lr_no, lr_date, transport, cases, updated_at)
      VALUES
        (3, 'ORD-260044', 1, '2026-12-11', 'INV-26-MULTI', 'LR-52', '2026-12-13', 'Sample Transport', 2, '2026-12-14'),
        (4, 'ORD-260045', 1, '2026-12-13', 'INV-26-MULTI', 'LR-52', '2026-12-13', 'Sample Transport', 3, '2026-12-14')
    `).run();

    const combined = findLinkedOrderDetails(db, 1, 'INV-26-MULTI');
    assert.equal(combined.order_no, 'ORD-260044, 45');
    assert.equal(combined.order_date, '2026-12-11, 2026-12-13');
    assert.equal(combined.lr_no, 'LR-52');
    assert.equal(combined.lr_date, '2026-12-13');
    assert.equal(combined.transport, 'Sample Transport');
    assert.equal(combined.cases, 5);
    assert.equal(combined.linked_orders.length, 2);
  } finally {
    db.close();
  }
});
