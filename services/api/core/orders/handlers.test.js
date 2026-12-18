const assert = require('node:assert/strict');
const test = require('node:test');
const Database = require('better-sqlite3');
const createOrderHandlers = require('./handlers');

function createTestDatabase() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE users (
      id INTEGER PRIMARY KEY,
      role TEXT,
      full_name TEXT,
      username TEXT,
      google_name TEXT
    );
    CREATE TABLE contacts (id INTEGER PRIMARY KEY, created_by_user_id INTEGER);
    CREATE TABLE user_contact_access (contact_id INTEGER, user_id INTEGER);
    CREATE TABLE orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_number TEXT,
      customer_id INTEGER,
      current_stage TEXT,
      order_date TEXT,
      order_notes TEXT,
      qc_date TEXT,
      qc_notes TEXT,
      delivery_notes TEXT,
      checklist_items TEXT,
      delivery_date TEXT,
      bill_reference TEXT,
      lr_no TEXT,
      lr_date TEXT,
      transport TEXT,
      cases INTEGER DEFAULT 1,
      total_amount REAL,
      status TEXT,
      created_by_user_id INTEGER,
      last_edited_by_user_id INTEGER,
      created_at TEXT,
      updated_at TEXT
    );
    CREATE TABLE order_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER,
      product_id INTEGER,
      variant_id INTEGER,
      batch_id INTEGER,
      quantity REAL,
      received_quantity REAL,
      unit_price REAL,
      line_total REAL,
      plant_status TEXT,
      plant_notes TEXT
    );
    CREATE TABLE invoices (id INTEGER PRIMARY KEY AUTOINCREMENT, customer_id INTEGER, invoice_no TEXT, reference_no TEXT);
    CREATE TABLE products (id INTEGER PRIMARY KEY, name TEXT);
    CREATE TABLE variants (id INTEGER PRIMARY KEY, pack_size_value TEXT, pack_size_type TEXT);
    CREATE TABLE batches (id INTEGER PRIMARY KEY, batch_no TEXT, mrp REAL, exp_date TEXT);
    CREATE TABLE activity_log (
      user_id TEXT, platform TEXT, module TEXT, action TEXT, resource_type TEXT,
      resource_id TEXT, resource_name TEXT, metadata TEXT, ip_address TEXT,
      user_agent TEXT, created_at TEXT
    );
  `);
  return db;
}

function responseRecorder() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    }
  };
}

function request(body, id) {
  return {
    body,
    params: id === undefined ? {} : { id: String(id) },
    user: { id: 1, role: 'owner' },
    headers: {}
  };
}

test('persists dispatch details and prevents duplicate invoice references', async () => {
  const db = createTestDatabase();
  try {
    const handlers = createOrderHandlers(db);
    const createResponse = responseRecorder();
    await handlers.createOrder(request({
      customer_id: 7,
      order_number: 'ORD-TEST-1',
      lr_no: 'LR-123',
      lr_date: '2025-03-12',
      transport: 'Sample Transport',
      cases: 4,
      items: [{ product_id: 8, qty: 2, price: 15 }]
    }), createResponse);

    assert.equal(createResponse.statusCode, 201);
    assert.equal(createResponse.body.lr_no, 'LR-123');
    assert.equal(createResponse.body.lr_date, '2025-03-12');
    assert.equal(createResponse.body.transport, 'Sample Transport');
    assert.equal(createResponse.body.cases, 4);

    const linkResponse = responseRecorder();
    await handlers.updateOrder(request({ bill_reference: 'INV-TEST-1' }, createResponse.body.id), linkResponse);
    assert.equal(linkResponse.body.bill_reference, 'INV-TEST-1');

    const secondOrderResponse = responseRecorder();
    await handlers.createOrder(request({
      customer_id: 7,
      order_number: 'ORD-TEST-2',
      items: [{ product_id: 8, qty: 1, price: 15 }]
    }), secondOrderResponse);
    assert.equal(secondOrderResponse.statusCode, 201);

    const duplicateLinkResponse = responseRecorder();
    await handlers.updateOrder(
      request({ bill_reference: ' inv-test-1 ' }, secondOrderResponse.body.id),
      duplicateLinkResponse
    );
    assert.equal(duplicateLinkResponse.statusCode, 409);
    assert.equal(duplicateLinkResponse.body.code, 'INVOICE_ALREADY_LINKED');
    assert.equal(duplicateLinkResponse.body.linked_orders.length, 1);
    assert.match(duplicateLinkResponse.body.error, /already linked/);

    const sharedLinkResponse = responseRecorder();
    await handlers.updateOrder(
      request({ bill_reference: 'INV-TEST-1', allow_shared_invoice: true }, secondOrderResponse.body.id),
      sharedLinkResponse
    );
    assert.equal(sharedLinkResponse.statusCode, 200);
    assert.equal(sharedLinkResponse.body.bill_reference, 'INV-TEST-1');

    const persistedOrder = db.prepare('SELECT lr_no, lr_date, transport, cases FROM orders WHERE id = ?')
      .get(createResponse.body.id);
    assert.deepEqual(persistedOrder, {
      lr_no: 'LR-123',
      lr_date: '2025-03-12',
      transport: 'Sample Transport',
      cases: 4
    });

    const defaultCasesOrder = responseRecorder();
    await handlers.createOrder(request({
      customer_id: 7,
      order_number: 'ORD-TEST-DEFAULT-CASES',
      items: [{ product_id: 8, qty: 1, price: 15 }]
    }), defaultCasesOrder);
    assert.equal(defaultCasesOrder.statusCode, 201);
    assert.equal(defaultCasesOrder.body.cases, 1);
  } finally {
    db.close();
  }
});

test('rolling backorders sync, consolidate, track subsequent orders, handle adjusted close, and clean up on delete', async () => {
  const db = createTestDatabase();
  try {
    db.prepare(`INSERT INTO contacts (id, created_by_user_id) VALUES (9, 1)`).run();
    db.prepare(`INSERT INTO products (id, name) VALUES (1, 'ASWAGANDHARISTA'), (2, 'MAHA YOGARAJA'), (3, 'CHANDRAODAYA')`).run();
    db.prepare(`INSERT INTO variants (id, pack_size_value, pack_size_type) VALUES (10, '450.0', 'ML'), (20, '100.0', 'GM'), (30, '16.0', 'TAB')`).run();
    const handlers = createOrderHandlers(db);

    // Order 1 (completed): Product 1 partial (5 ord, 4 del -> 1 short), Product 2 OOS (22 ord, 0 del), Product 3 partial (10 ord, 5 del)
    const ord1 = responseRecorder();
    await handlers.createOrder(request({
      customer_id: 9,
      order_number: 'ORD-260028',
      current_stage: 'stage3',
      status: 'complete',
      order_date: '2026-09-21T10:00:00Z',
      items: [
        { product_id: 1, variant_id: 10, qty: 5, received_quantity: 4, price: 100 },
        { product_id: 2, variant_id: 20, qty: 22, received_quantity: 0, price: 50 },
        { product_id: 3, variant_id: 30, qty: 10, received_quantity: 5, price: 80 }
      ]
    }), ord1);
    assert.equal(ord1.statusCode, 201);

    // Order 2 (completed): Product 1 re-ordered and undelivered again (2 ord, 0 del), Product 3 fulfilled (5 ord, 5 del)
    const ord2 = responseRecorder();
    await handlers.createOrder(request({
      customer_id: 9,
      order_number: 'ORD-260030',
      current_stage: 'stage3',
      status: 'complete',
      order_date: '2026-09-23T10:00:00Z',
      items: [
        { product_id: 1, variant_id: 10, qty: 2, received_quantity: 0, price: 100 },
        { product_id: 3, variant_id: 30, qty: 5, received_quantity: 5, price: 80 }
      ]
    }), ord2);
    assert.equal(ord2.statusCode, 201);

    // Order 3 (completed): Product 2 partially fulfilled in less qty (21 ord, 21 del -> net remaining 1)
    const ord3 = responseRecorder();
    await handlers.createOrder(request({
      customer_id: 9,
      order_number: 'ORD-260037',
      current_stage: 'stage3',
      status: 'complete',
      order_date: '2026-11-10T10:00:00Z',
      items: [
        { product_id: 2, variant_id: 20, qty: 21, received_quantity: 21, price: 50 }
      ]
    }), ord3);
    assert.equal(ord3.statusCode, 201);

    // Counts should auto-close Product 3 before modal is even opened -> only 2 pending items (Product 1 consolidated + Product 2)
    const countsRes = responseRecorder();
    handlers.getRollingListCounts({ user: { id: 1, role: 'owner' } }, countsRes);
    assert.equal(countsRes.body.counts[9], 2);

    const listRes = responseRecorder();
    handlers.getCustomerRollingList({ params: { customerId: '9' }, user: { id: 1, role: 'owner' } }, listRes);
    assert.equal(listRes.body.items.length, 2);
    assert.equal(listRes.body.history.length, 1);
    assert.equal(listRes.body.history[0].product_name, 'CHANDRAODAYA');
    assert.equal(listRes.body.history[0].status, 'completed');

    const prod1 = listRes.body.items.find(i => i.product_id === 1);
    assert.equal(prod1.source_order_number, 'ORD-260030');
    assert.equal(prod1.quantity, 2);
    assert.equal(prod1.notes_history.length, 2);

    const prod2 = listRes.body.items.find(i => i.product_id === 2);
    assert.equal(prod2.reason, 'Out of stock');
    assert.equal(prod2.subsequent_status, 'partial');
    assert.equal(prod2.subsequent_qty_comparison, 'less');
    assert.equal(prod2.net_remaining_qty, 1);

    // Mark Product 2 as adjusted -> moves to history
    const adjRes = responseRecorder();
    handlers.updateRollingListItem({
      params: { itemId: String(prod2.id) },
      body: { status: 'adjusted' },
      user: { id: 1, role: 'owner', full_name: 'Admin' }
    }, adjRes);
    assert.equal(adjRes.body.item.status, 'adjusted');

    // Deleting Order 2 cleans up pending Product 1 linked to it
    const delRes = responseRecorder();
    handlers.deleteOrder(request({}, ord2.body.id), delRes);
    assert.equal(delRes.statusCode, 200);
    const remainingPending = db.prepare(`SELECT * FROM customer_rolling_items WHERE customer_id = 9 AND status = 'pending'`).all();
    assert.equal(remainingPending.length, 0);

    // Regression: consolidated shortfall orders already fulfilled in history must not be resurrected
    const oA = responseRecorder();
    await handlers.createOrder(request({
      customer_id: 9,
      order_number: 'ORD-HIST-A',
      order_date: '2026-09-21',
      current_stage: 'stage3',
      status: 'complete',
      items: [{ product_id: 1, qty: 5, received_quantity: 4, price: 100 }]
    }), oA);
    const oB = responseRecorder();
    await handlers.createOrder(request({
      customer_id: 9,
      order_number: 'ORD-HIST-B',
      order_date: '2026-09-23',
      current_stage: 'stage3',
      status: 'complete',
      items: [{ product_id: 1, qty: 2, received_quantity: 0, price: 100 }]
    }), oB);
    const oFulfill = responseRecorder();
    await handlers.createOrder(request({
      customer_id: 9,
      order_number: 'ORD-HIST-C',
      order_date: '2026-12-11',
      current_stage: 'stage3',
      status: 'complete',
      items: [{ product_id: 1, qty: 2, received_quantity: 2, price: 100 }]
    }), oFulfill);

    const checkHistRes = responseRecorder();
    handlers.getCustomerRollingList({ params: { customerId: '9' }, user: { id: 1, role: 'owner' } }, checkHistRes);
    assert.equal(checkHistRes.body.items.filter(i => i.product_id === 1).length, 0);
    assert.ok(checkHistRes.body.history.some(i => i.product_id === 1 && i.status === 'completed'));

    // Re-syncing again must not resurrect ORD-HIST-A into pending
    const checkAgainRes = responseRecorder();
    handlers.getCustomerRollingList({ params: { customerId: '9' }, user: { id: 1, role: 'owner' } }, checkAgainRes);
    assert.equal(checkAgainRes.body.items.filter(i => i.product_id === 1).length, 0);
  } finally {
    db.close();
  }
});
