const createActivityLogger = require('../audit/activity-logger');
const dataBus = require('../sync/data-bus');
const { decryptInvoiceLedgerReference } = require('../billing/invoice-ledger-ref');
const createManifestHandlers = require('./manifest-handlers');

module.exports = function (db) {
  const activityLogger = createActivityLogger(db);
  const manifestHandlers = createManifestHandlers(db);

  // Ensure customer_rolling_items table exists on existing databases
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS customer_rolling_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        customer_id INTEGER NOT NULL,
        product_id INTEGER,
        variant_id INTEGER,
        product_name TEXT NOT NULL,
        pack_label TEXT,
        quantity REAL NOT NULL DEFAULT 1,
        ordered_quantity REAL DEFAULT 0,
        delivered_quantity REAL DEFAULT 0,
        unit_price REAL DEFAULT 0,
        reason TEXT DEFAULT 'Out of stock',
        notes_history TEXT DEFAULT '[]',
        source_order_id INTEGER,
        source_order_item_id INTEGER,
        source_order_number TEXT,
        status TEXT DEFAULT 'pending',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (customer_id) REFERENCES contacts(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_rolling_customer_status ON customer_rolling_items(customer_id, status);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_rolling_source_item ON customer_rolling_items(source_order_item_id) WHERE source_order_item_id IS NOT NULL;
    `);
    try {
      db.exec(`ALTER TABLE customer_rolling_items ADD COLUMN notes_history TEXT DEFAULT '[]'`);
    } catch (_) { }
    try {
      db.exec(`ALTER TABLE customer_rolling_items ADD COLUMN ordered_quantity REAL DEFAULT 0`);
    } catch (_) { }
    try {
      db.exec(`ALTER TABLE customer_rolling_items ADD COLUMN delivered_quantity REAL DEFAULT 0`);
    } catch (_) { }
  } catch (err) {
    console.warn('[Orders] Could not ensure customer_rolling_items table:', err.message);
  }

  const parseNotesHistory = (raw) => {
    let arr = [];
    if (Array.isArray(raw)) arr = raw;
    else if (raw && typeof raw === 'string') {
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) arr = parsed;
      } catch (_) { }
    }
    const seenSystemTexts = new Set();
    return arr.filter(n => {
      if (!n || !n.text) return false;
      if (n.author === 'System') {
        const key = String(n.text).trim();
        if (seenSystemTexts.has(key)) return false;
        seenSystemTexts.add(key);
      }
      return true;
    });
  };

  const appendNoteToRow = (itemId, text, author = 'User') => {
    const row = db.prepare('SELECT * FROM customer_rolling_items WHERE id = ?').get(itemId);
    if (!row) return null;
    const notes = parseNotesHistory(row.notes_history);
    const trimmed = String(text || '').trim();
    if (!trimmed) return row;
    notes.push({
      text: trimmed,
      timestamp: new Date().toISOString(),
      author
    });
    db.prepare(`
      UPDATE customer_rolling_items
      SET notes_history = ?, reason = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(JSON.stringify(notes), trimmed, itemId);
    return db.prepare('SELECT * FROM customer_rolling_items WHERE id = ?').get(itemId);
  };

  const reconcileApprovedRollingItemsForOrder = (fullOrder) => {
    try {
      if (!fullOrder || !fullOrder.customer_id) return;
      const isFinal = fullOrder.current_stage === 'stage3' || fullOrder.status === 'complete';
      if (!isFinal) return;

      const approvedItems = db.prepare(`
        SELECT * FROM customer_rolling_items
        WHERE customer_id = ? AND status = 'approved'
      `).all(fullOrder.customer_id);
      if (!approvedItems.length) return;

      const orderItems = Array.isArray(fullOrder.items) ? fullOrder.items : [];
      const reconciledOrderItemIds = new Set();

      for (const rItem of approvedItems) {
        const matching = orderItems.filter(oi => {
          if (rItem.product_id && oi.product_id && String(oi.product_id) === String(rItem.product_id)) {
            if (rItem.variant_id && oi.variant_id) {
              return String(oi.variant_id) === String(rItem.variant_id);
            }
            return true;
          }
          if (rItem.product_name && oi.product_name) {
            return String(oi.product_name).trim().toLowerCase() === String(rItem.product_name).trim().toLowerCase();
          }
          return false;
        });

        if (!matching.length) continue;

        let deliveredQty = 0;
        matching.forEach(oi => {
          reconciledOrderItemIds.add(oi.id);
          deliveredQty += Number(oi.received_quantity || 0);
        });

        if (deliveredQty <= 0) continue;

        const currentQty = Number(rItem.quantity || 0);
        const notes = parseNotesHistory(rItem.notes_history);
        const orderLabel = fullOrder.order_number || `ORD-${fullOrder.id}`;

        if (deliveredQty >= currentQty) {
          notes.push({
            text: `Fulfilled (${deliveredQty}) in #${orderLabel}`,
            timestamp: new Date().toISOString(),
            author: 'System'
          });
          db.prepare(`
            UPDATE customer_rolling_items
            SET status = 'completed', notes_history = ?, updated_at = CURRENT_TIMESTAMP
            WHERE id = ?
          `).run(JSON.stringify(notes), rItem.id);
        } else {
          const remaining = Math.max(0, currentQty - deliveredQty);
          notes.push({
            text: `Partially fulfilled (${deliveredQty}/${currentQty}) in #${orderLabel}; ${remaining} remaining`,
            timestamp: new Date().toISOString(),
            author: 'System'
          });
          db.prepare(`
            UPDATE customer_rolling_items
            SET quantity = ?, delivered_quantity = COALESCE(delivered_quantity, 0) + ?, notes_history = ?, updated_at = CURRENT_TIMESTAMP
            WHERE id = ?
          `).run(remaining, deliveredQty, JSON.stringify(notes), rItem.id);
        }
      }

      // Mark any newly-shortfalled order_item that was already covered by an approved rolling item
      // by ensuring syncUndeliveredOrderItems doesn't create a duplicate pending review entry for it.
      if (reconciledOrderItemIds.size > 0) {
        for (const oiId of reconciledOrderItemIds) {
          const existingRef = db.prepare('SELECT id FROM customer_rolling_items WHERE source_order_item_id = ?').get(oiId);
          if (!existingRef) {
            // Keep existing approved item; no duplicate pending row needed
            const oi = orderItems.find(x => x.id === oiId);
            if (oi) {
              const matchingApproved = approvedItems.find(r =>
                (r.product_id && oi.product_id && String(r.product_id) === String(oi.product_id)) ||
                (r.product_name && oi.product_name && String(r.product_name).trim().toLowerCase() === String(oi.product_name).trim().toLowerCase())
              );
              if (matchingApproved && !matchingApproved.source_order_item_id) {
                db.prepare('UPDATE customer_rolling_items SET source_order_item_id = ? WHERE id = ?').run(oiId, matchingApproved.id);
              }
            }
          }
        }
      }
    } catch (err) {
      console.error('[Orders] reconcileApprovedRollingItemsForOrder error:', err);
    }
  };

  const syncUndeliveredOrderItems = (customerId = null) => {
    try {
      let sql = `
        SELECT
          oi.id AS order_item_id,
          oi.order_id,
          oi.product_id,
          oi.variant_id,
          oi.quantity,
          COALESCE(oi.received_quantity, 0) AS received_quantity,
          COALESCE(oi.unit_price, 0) AS unit_price,
          oi.plant_status,
          oi.plant_notes,
          o.customer_id,
          o.order_number,
          COALESCE(p.name, 'Product') AS product_name,
          v.pack_size_value,
          v.pack_size_type
        FROM order_items oi
        JOIN orders o ON oi.order_id = o.id
        LEFT JOIN products p ON oi.product_id = p.id
        LEFT JOIN variants v ON oi.variant_id = v.id
        WHERE (o.current_stage = 'stage3' OR o.status = 'complete')
          AND COALESCE(o.status, '') != 'cancelled'
          AND oi.quantity > COALESCE(oi.received_quantity, 0)
          AND NOT EXISTS (
            SELECT 1 FROM customer_rolling_items cri WHERE cri.source_order_item_id = oi.id
          )
          AND NOT EXISTS (
            SELECT 1 FROM customer_rolling_items cri_app
            WHERE cri_app.customer_id = o.customer_id
              AND cri_app.status = 'approved'
              AND (
                (cri_app.product_id IS NOT NULL AND oi.product_id IS NOT NULL AND cri_app.product_id = oi.product_id AND (cri_app.variant_id IS NULL OR oi.variant_id IS NULL OR cri_app.variant_id = oi.variant_id))
                OR (LOWER(TRIM(cri_app.product_name)) = LOWER(TRIM(COALESCE(p.name, ''))))
              )
          )
      `;
      const params = [];
      if (customerId !== null && customerId !== undefined && customerId !== '') {
        sql += ' AND o.customer_id = ?';
        params.push(customerId);
      }
      sql += ' ORDER BY COALESCE(o.order_date, o.created_at) ASC, o.id ASC';

      const missingRows = db.prepare(sql).all(...params);
      if (missingRows.length > 0) {
        const findActiveStmt = db.prepare(`
          SELECT * FROM customer_rolling_items
          WHERE customer_id = ?
            AND status IN ('pending', 'approved')
            AND (
              (product_id IS NOT NULL AND ? IS NOT NULL AND product_id = ? AND (variant_id IS NULL OR ? IS NULL OR variant_id = ?))
              OR (LOWER(TRIM(product_name)) = LOWER(TRIM(?)) AND LOWER(TRIM(COALESCE(pack_label, ''))) = LOWER(TRIM(?)))
            )
          ORDER BY CASE WHEN status = 'approved' THEN 0 ELSE 1 END, id DESC
          LIMIT 1
        `);

        const findHistoryCoveringStmt = db.prepare(`
          SELECT id, status, source_order_id, source_order_item_id, source_order_number, notes_history, updated_at
          FROM customer_rolling_items
          WHERE customer_id = ?
            AND status IN ('completed', 'removed', 'adjusted')
            AND (
              (product_id IS NOT NULL AND ? IS NOT NULL AND product_id = ? AND (variant_id IS NULL OR ? IS NULL OR variant_id = ?))
              OR (LOWER(TRIM(product_name)) = LOWER(TRIM(?)) AND LOWER(TRIM(COALESCE(pack_label, ''))) = LOWER(TRIM(?)))
            )
          ORDER BY id DESC
        `);

        const insertStmt = db.prepare(`
          INSERT OR IGNORE INTO customer_rolling_items (
            customer_id, product_id, variant_id, product_name, pack_label,
            quantity, ordered_quantity, delivered_quantity, unit_price, reason, notes_history, source_order_id, source_order_item_id, source_order_number, status
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')
        `);

        const insertAll = db.transaction((rows) => {
          for (const r of rows) {
            const orderedQty = Number(r.quantity || 0);
            const receivedQty = Number(r.received_quantity || 0);
            const shortfall = Math.max(0, orderedQty - receivedQty);
            if (shortfall <= 0) continue;
            const packLabel = r.pack_size_value ? `${r.pack_size_value} ${r.pack_size_type || ''}`.trim() : '';
            const defaultReason = receivedQty > 0 ? 'Partial stock availability' : 'Out of stock';
            const reason = (r.plant_notes && String(r.plant_notes).trim()) || defaultReason;

            // Never resurrect an order_item that was already covered by a completed/removed/adjusted rolling item
            const historyRows = findHistoryCoveringStmt.all(
              r.customer_id,
              r.product_id || null,
              r.product_id || null,
              r.variant_id || null,
              r.variant_id || null,
              r.product_name || 'Product',
              packLabel
            );
            const orderRefTag = `#${r.order_number || r.order_id}`;
            const alreadyCoveredInHistory = historyRows.some(hr => {
              if (Number(hr.source_order_item_id) === Number(r.order_item_id)) return true;
              if (r.order_number && String(hr.source_order_number || '') === String(r.order_number)) return true;
              const hNotes = parseNotesHistory(hr.notes_history);
              if (hNotes.some(n => String(n.text || '').includes(orderRefTag))) return true;
              // If a completed item was from a later order, don't resurrect older shortfalls
              if (hr.status === 'completed' && hr.source_order_id && Number(r.order_id) < Number(hr.source_order_id)) {
                return true;
              }
              return false;
            });
            if (alreadyCoveredInHistory) {
              continue;
            }

            const existingActive = findActiveStmt.get(
              r.customer_id,
              r.product_id || null,
              r.product_id || null,
              r.variant_id || null,
              r.variant_id || null,
              r.product_name || 'Product',
              packLabel
            );

            if (existingActive) {
              const notes = parseNotesHistory(existingActive.notes_history);
              const orderRefTag = `#${r.order_number || r.order_id}`;
              const alreadyTracked =
                Number(existingActive.source_order_item_id) === Number(r.order_item_id) ||
                (r.order_number && String(existingActive.source_order_number || '') === String(r.order_number)) ||
                notes.some(n => String(n.text || '').includes(orderRefTag));

              if (alreadyTracked) {
                continue;
              }

              notes.push({
                text: `Re-ordered in ${orderRefTag} (Ord ${orderedQty}/Del ${receivedQty}) — ${reason}`,
                timestamp: new Date().toISOString(),
                author: 'System'
              });

              const isNewerOrder = Number(r.order_id || 0) >= Number(existingActive.source_order_id || 0);
              if (isNewerOrder) {
                db.prepare(`
                      UPDATE customer_rolling_items
                      SET quantity = ?, ordered_quantity = ?, delivered_quantity = ?, reason = ?,
                          notes_history = ?, source_order_id = ?, source_order_item_id = ?, source_order_number = ?,
                          updated_at = CURRENT_TIMESTAMP
                      WHERE id = ?
                    `).run(
                  shortfall,
                  orderedQty,
                  receivedQty,
                  reason,
                  JSON.stringify(notes),
                  r.order_id,
                  r.order_item_id,
                  r.order_number || '',
                  existingActive.id
                );
              } else {
                db.prepare(`
                      UPDATE customer_rolling_items
                      SET notes_history = ?, updated_at = CURRENT_TIMESTAMP
                      WHERE id = ?
                    `).run(JSON.stringify(notes), existingActive.id);
              }
            } else {
              const initialRefTag = `#${r.order_number || r.order_id}`;
              const initialNotes = JSON.stringify([{
                text: `${initialRefTag}: ${reason}${receivedQty > 0 ? ` (Delivered ${receivedQty}/${orderedQty})` : ''}`,
                timestamp: new Date().toISOString(),
                author: 'System'
              }]);
              insertStmt.run(
                r.customer_id,
                r.product_id || null,
                r.variant_id || null,
                r.product_name || 'Product',
                packLabel,
                shortfall,
                orderedQty,
                receivedQty,
                Number(r.unit_price || 0),
                reason,
                initialNotes,
                r.order_id,
                r.order_item_id,
                r.order_number || ''
              );
            }
          }
        });

        insertAll(missingRows);
      }

      // Remove any pending rolling items whose source order was already covered by a completed/removed/adjusted item
      let pendingDupQuery = `
        SELECT cri.*
        FROM customer_rolling_items cri
        WHERE cri.status = 'pending'
      `;
      const pendingDupParams = [];
      if (customerId !== null && customerId !== undefined && customerId !== '') {
        pendingDupQuery += ' AND cri.customer_id = ?';
        pendingDupParams.push(customerId);
      }
      const pendingRowsToVerify = db.prepare(pendingDupQuery).all(...pendingDupParams);
      if (pendingRowsToVerify.length > 0) {
        const findClosedStmt = db.prepare(`
          SELECT id, status, source_order_id, source_order_number, notes_history
          FROM customer_rolling_items
          WHERE customer_id = ?
            AND id != ?
            AND status IN ('completed', 'removed', 'adjusted')
            AND (
              (product_id IS NOT NULL AND ? IS NOT NULL AND product_id = ? AND (variant_id IS NULL OR ? IS NULL OR variant_id = ?))
              OR (LOWER(TRIM(product_name)) = LOWER(TRIM(?)) AND LOWER(TRIM(COALESCE(pack_label, ''))) = LOWER(TRIM(?)))
            )
        `);
        for (const pRow of pendingRowsToVerify) {
          const pRefTag = pRow.source_order_number ? `#${pRow.source_order_number}` : null;
          if (!pRefTag) continue;
          const closedMatches = findClosedStmt.all(
            pRow.customer_id,
            pRow.id,
            pRow.product_id || null,
            pRow.product_id || null,
            pRow.variant_id || null,
            pRow.variant_id || null,
            pRow.product_name || 'Product',
            pRow.pack_label || ''
          );
          const isSuperseded = closedMatches.some(cm => {
            if (cm.source_order_number && String(cm.source_order_number) === String(pRow.source_order_number)) return true;
            const cNotes = parseNotesHistory(cm.notes_history);
            return cNotes.some(n => String(n.text || '').includes(pRefTag));
          });
          if (isSuperseded) {
            db.prepare(`UPDATE customer_rolling_items SET status = 'deleted', updated_at = CURRENT_TIMESTAMP WHERE id = ?`).run(pRow.id);
          }
        }
      }

      // Consolidate any existing duplicate active rolling items for the same customer + product + pack
      let dupQuery = `
        SELECT cri.*, COALESCE(o.order_date, o.created_at, cri.created_at) AS effective_order_date
        FROM customer_rolling_items cri
        LEFT JOIN orders o ON cri.source_order_id = o.id
        WHERE cri.status IN ('pending', 'approved')
      `;
      const dupParams = [];
      if (customerId !== null && customerId !== undefined && customerId !== '') {
        dupQuery += ' AND cri.customer_id = ?';
        dupParams.push(customerId);
      }
      dupQuery += ' ORDER BY effective_order_date DESC, COALESCE(cri.source_order_id, 0) DESC, cri.id DESC';
      const activeRows = db.prepare(dupQuery).all(...dupParams);
      const groups = new Map();
      for (const row of activeRows) {
        const key = `${row.customer_id}|${row.product_id || ''}|${row.variant_id || ''}|${String(row.product_name || '').trim().toLowerCase()}|${String(row.pack_label || '').trim().toLowerCase()}`;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(row);
      }
      for (const group of groups.values()) {
        if (group.length <= 1) continue;
        // Keep approved over pending, otherwise latest order (already sorted DESC)
        group.sort((a, b) => {
          if (a.status === 'approved' && b.status !== 'approved') return -1;
          if (b.status === 'approved' && a.status !== 'approved') return 1;
          return 0;
        });
        const keeper = group[0];
        const mergedNotes = parseNotesHistory(keeper.notes_history);
        for (let i = 1; i < group.length; i++) {
          const dup = group[i];
          const dupRef = dup.source_order_number ? `#${dup.source_order_number}` : `item #${dup.id}`;
          const dupNote = `Earlier backorder ${dupRef} (Ord ${dup.ordered_quantity || dup.quantity}/Del ${dup.delivered_quantity || 0})`;
          if (!mergedNotes.some(n => String(n.text || '').includes(dupRef))) {
            mergedNotes.push({
              text: dupNote,
              timestamp: dup.created_at || new Date().toISOString(),
              author: 'System'
            });
          }
          db.prepare(`UPDATE customer_rolling_items SET status = 'deleted', updated_at = CURRENT_TIMESTAMP WHERE id = ?`).run(dup.id);
        }
        db.prepare(`UPDATE customer_rolling_items SET notes_history = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`).run(JSON.stringify(mergedNotes), keeper.id);
      }
    } catch (err) {
      console.error('[Orders] syncUndeliveredOrderItems error:', err);
    }
  };

  // Helper to fetch full order with items and details
  const getFullOrderById = (id) => {
    const orderStmt = db.prepare(`
      SELECT o.*,
             COALESCE(u_creator.role, 'owner') as created_by_role,
             COALESCE(u_creator.full_name, u_creator.username, u_creator.google_name, 'Admin') as created_by_name,
             u_editor.role as last_edited_by_role,
             COALESCE(u_editor.full_name, u_editor.username, u_editor.google_name) as last_edited_by_name
      FROM orders o
      LEFT JOIN users u_creator ON o.created_by_user_id = u_creator.id
      LEFT JOIN users u_editor ON o.last_edited_by_user_id = u_editor.id
      WHERE o.id = ?
    `);
    const order = orderStmt.get(id);

    if (!order) return null;

    const itemsStmt = db.prepare(`
      SELECT oi.*, p.name as product_name, v.pack_size_value, v.pack_size_type, b.batch_no, b.mrp, b.exp_date
      FROM order_items oi
      LEFT JOIN products p ON oi.product_id = p.id
      LEFT JOIN variants v ON oi.variant_id = v.id
      LEFT JOIN batches b ON oi.batch_id = b.id
      WHERE oi.order_id = ?
    `);
    const items = itemsStmt.all(id);

    return {
      ...order,
      checklist_items: typeof order.checklist_items === 'string' ? JSON.parse(order.checklist_items || '{}') : order.checklist_items,
      items: items
    };
  };

  function getWorkerContactScope(req, tableAlias = 'c') {
    if (req.user && req.user.role === 'worker') {
      const safeUserId = String(req.user.id || req.user.userId).replace(/'/g, "''");
      return `(${tableAlias}.id IN (SELECT contact_id FROM user_contact_access WHERE user_id = '${safeUserId}') OR ${tableAlias}.created_by_user_id IN (SELECT id FROM users WHERE role = 'worker') OR ${tableAlias}.created_by_user_id = '${safeUserId}')`;
    }
    return null;
  }

  function isCustomerAccessible(req, customerId) {
    if (!req.user || req.user.role !== 'worker') return true;
    const workerScope = getWorkerContactScope(req, 'contacts');
    const row = db.prepare(`SELECT id FROM contacts WHERE id = ? AND ${workerScope}`).get(customerId);
    return Boolean(row);
  }

  return {
    resolveInvoiceQr: (req, res) => {
      const { reference, ledgerToken, customerId } = req.body || {};
      if (
        typeof reference !== 'string' || reference.length > 160 ||
        typeof ledgerToken !== 'string' || ledgerToken.length > 160 ||
        !customerId
      ) {
        return res.status(400).json({ error: 'A ledger QR reference and customer are required.' });
      }

      let decoded;
      try {
        decoded = decryptInvoiceLedgerReference(reference);
      } catch (error) {
        return res.status(400).json({ error: 'This invoice QR reference is invalid or expired.' });
      }

      if (String(decoded.customerId) !== String(customerId)) {
        return res.status(404).json({ error: 'This invoice QR belongs to a different customer.' });
      }

      try {
        const invoice = db.prepare(`
          SELECT i.id, i.customer_id, i.invoice_no,
                 COALESCE(i.invoice_date, i.created_at) AS invoice_date,
                 COALESCE(i.grand_total, i.total_amount, 0) AS grand_total
          FROM invoices i
          JOIN contacts c ON c.id = i.customer_id
          WHERE i.id = ? AND i.customer_id = ? AND c.ledger_token = ?
        `).get(decoded.invoiceId, decoded.customerId, ledgerToken);

        if (!invoice) {
          return res.status(404).json({ error: 'The invoice QR does not match this customer ledger.' });
        }
        if (!isCustomerAccessible(req, invoice.customer_id)) {
          return res.status(403).json({ error: 'Access denied to this invoice.' });
        }

        return res.json({
          success: true,
          invoice: {
            id: invoice.id,
            invoice_no: invoice.invoice_no,
            invoice_date: invoice.invoice_date,
            grand_total: Number(invoice.grand_total || 0)
          }
        });
      } catch (error) {
        console.error('[Orders] Unable to resolve invoice QR:', error);
        return res.status(500).json({ error: 'Unable to resolve this invoice QR.' });
      }
    },

    createOrder: async (req, res) => {
      const {
        customer_id,
        order_number,
        current_stage = 'stage1',
        order_date,
        order_notes = '',
        qc_date = null,
        qc_notes = '',
        delivery_notes = '',
        checklist_items = '{}',
        delivery_date = null,
        bill_reference = '',
        allow_shared_invoice = false,
        lr_no = '',
        lr_date = null,
        transport = '',
        cases = 1,
        total_amount,
        status = 'pending',
        items = []
      } = req.body;

      if (!customer_id) {
        return res.status(400).json({ error: 'customer_id is required' });
      }
      if (!isCustomerAccessible(req, customer_id)) {
        return res.status(403).json({ error: 'Access denied to this customer' });
      }
      if (!Array.isArray(items) || items.length === 0) {
        return res.status(400).json({ error: 'Order must have at least one item.' });
      }
      const caseCount = Number(cases);
      if (!Number.isInteger(caseCount) || caseCount < 0) {
        return res.status(400).json({ error: 'cases must be a non-negative whole number' });
      }

      try {
        const creatorId = req.user ? (req.user.id || req.user.userId) : null;
        // Use order_number from frontend if provided, otherwise generate a standardized global one
        const finalOrderNumber = order_number || generateOrderNumber(db, new Date(order_date || Date.now()));
        // Calculate total_amount if not provided
        let total = 0;
        items.forEach(item => {
          const qty = item.qty || item.quantity || 1;
          const price = item.price || item.unit_price || 0;
          total += qty * price;
        });
        const orderTotal = total_amount !== undefined ? total_amount : total;

        // Check for existing order_number to provide idempotence (GLOBAL search)
        const checkStmt = db.prepare('SELECT id, customer_id FROM orders WHERE order_number = ?');
        const existingOrder = checkStmt.get(finalOrderNumber);

        if (existingOrder) {
          if (existingOrder.customer_id !== customer_id) {
            return res.status(409).json({ error: `Order number ${finalOrderNumber} is already used by another customer.` });
          }
          // If it's the same customer, skip creation and just return the existing record (simulating successful POST)
          const order = getFullOrderById(existingOrder.id);
          return res.json({
            ...order,
            _retried: true
          });
        }
        let sharedWithOrderIds = [];
        if (String(bill_reference || '').trim()) {
          const linkedOrders = db.prepare(`
            SELECT id, order_number, order_date, delivery_date, total_amount
            FROM orders
            WHERE customer_id = ?
              AND LOWER(TRIM(bill_reference)) = LOWER(TRIM(?))
            ORDER BY order_date DESC, id DESC
          `).all(customer_id, bill_reference);
          if (linkedOrders.length > 0 && allow_shared_invoice !== true) {
            return res.status(409).json({
              error: 'This invoice reference is already linked to another order.',
              code: 'INVOICE_ALREADY_LINKED',
              linked_orders: linkedOrders
            });
          }
          sharedWithOrderIds = linkedOrders.map(o => o.id);
        }

        // Insert order with created_at and updated_at
        const now = new Date().toISOString();
        const insertOrderSQL = `
          INSERT INTO orders (
            order_number, customer_id, current_stage, order_date,
            order_notes, qc_date, qc_notes, delivery_notes, checklist_items, delivery_date,
            bill_reference, lr_no, lr_date, transport, cases, total_amount, status, created_by_user_id, created_at, updated_at
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `;
        const stmtOrder = db.prepare(insertOrderSQL);
        const orderResult = stmtOrder.run(
          finalOrderNumber,
          customer_id,
          current_stage,
          order_date || now,
          order_notes || '',
          qc_date || null,
          qc_notes || '',
          delivery_notes || '',
          typeof checklist_items === 'string' ? checklist_items : JSON.stringify(checklist_items),
          delivery_date || null,
          bill_reference || '',
          String(lr_no || '').trim(),
          lr_date || null,
          String(transport || '').trim(),
          caseCount,
          orderTotal,
          status,
          creatorId,
          now,
          now
        );
        const orderId = orderResult.lastInsertRowid;

        // Insert order items
        const insertItemSQL = `
          INSERT INTO order_items (order_id, product_id, variant_id, batch_id, quantity, received_quantity, unit_price, line_total)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `;
        const stmtItem = db.prepare(insertItemSQL);
        const enrichedItems = [];
        items.forEach(item => {
          const variantId = item.variant_id ? parseInt(item.variant_id) : null;
          const batchId = item.batch_id ? parseInt(item.batch_id) : null;
          const productId = item.product_id ? parseInt(item.product_id) : null;
          const qty = item.qty || item.quantity || 1;
          const price = item.price || item.unit_price || 0;
          const receivedQty = item.received_quantity || 0;
          const lineTotal = qty * price;
          stmtItem.run(
            orderId,
            productId,
            variantId,
            batchId,
            qty,
            receivedQty,
            price,
            lineTotal
          );
          enrichedItems.push({
            product_id: productId,
            variant_id: variantId,
            batch_id: batchId,
            qty,
            price,
            received_quantity: receivedQty,
            line_total: lineTotal
          });
        });

        // Audit Log
        activityLogger.logActivity(req, {
          module: 'orders',
          action: 'create',
          resourceType: 'order',
          resourceId: orderId,
          resourceName: finalOrderNumber,
          metadata: {
            total_amount: orderTotal,
            customer_id,
            items_count: items.length,
            ...(sharedWithOrderIds.length > 0 ? { shared_with_order_ids: sharedWithOrderIds } : {})
          }
        });

        const fullOrder = getFullOrderById(orderId);
        reconcileApprovedRollingItemsForOrder(fullOrder);
        res.status(201).json(fullOrder);
      } catch (err) {
        console.error('❌ CREATE ORDER ERROR:', err.message, err.stack);
        res.status(500).json({ error: err.message });
      }
    },

    getOrders: (req, res) => {
      const { customer_id, current_stage, limit = 100, offset = 0 } = req.query;

      let sql = `
        SELECT o.*,
               COALESCE(u_creator.role, 'owner') as created_by_role,
               COALESCE(u_creator.full_name, u_creator.username, u_creator.google_name, 'Admin') as created_by_name,
               u_editor.role as last_edited_by_role,
               COALESCE(u_editor.full_name, u_editor.username, u_editor.google_name) as last_edited_by_name
        FROM orders o
        LEFT JOIN users u_creator ON o.created_by_user_id = u_creator.id
        LEFT JOIN users u_editor ON o.last_edited_by_user_id = u_editor.id
        WHERE 1=1
      `;
      const params = [];

      if (customer_id) {
        sql += ' AND o.customer_id = ?';
        params.push(customer_id);
      }

      if (current_stage) {
        sql += ' AND o.current_stage = ?';
        params.push(current_stage);
      }

      if (req.user && req.user.role === 'worker') {
        const safeUserId = String(req.user.id || req.user.userId).replace(/'/g, "''");
        sql += ` AND (o.customer_id IN (SELECT contact_id FROM user_contact_access WHERE user_id = '${safeUserId}') OR o.customer_id IN (SELECT id FROM contacts WHERE created_by_user_id IN (SELECT id FROM users WHERE role = 'worker') OR created_by_user_id = '${safeUserId}'))`;
      }

      sql += ' ORDER BY o.order_date DESC LIMIT ? OFFSET ?';
      params.push(parseInt(limit) || 100, parseInt(offset) || 0);

      try {
        const stmt = db.prepare(sql);
        const rows = stmt.all(...params);

        // Batch-fetch items for all orders in a single query instead of N+1 queries
        const itemsByOrderId = new Map();
        if (rows.length > 0) {
          const orderIds = rows.map(r => r.id);
          const placeholders = orderIds.map(() => '?').join(', ');
          const allItems = db.prepare(`
            SELECT oi.*, p.name as product_name, v.pack_size_value, v.pack_size_type, b.batch_no, b.mrp, b.exp_date
            FROM order_items oi
            LEFT JOIN products p ON oi.product_id = p.id
            LEFT JOIN variants v ON oi.variant_id = v.id
            LEFT JOIN batches b ON oi.batch_id = b.id
            WHERE oi.order_id IN (${placeholders})
          `).all(...orderIds);

          for (const item of allItems) {
            let list = itemsByOrderId.get(item.order_id);
            if (!list) {
              list = [];
              itemsByOrderId.set(item.order_id, list);
            }
            list.push(item);
          }
        }

        const orders = rows.map(row => ({
          ...row,
          checklist_items: typeof row.checklist_items === 'string' ? JSON.parse(row.checklist_items || '{}') : row.checklist_items,
          items: itemsByOrderId.get(row.id) || []
        }));

        res.json({ data: orders });
      } catch (err) {
        console.error('❌ GET /api/orders - Error:', err);
        res.status(500).json({ error: err.message });
      }
    },

    getOrder: (req, res) => {
      const { id } = req.params;

      try {
        const order = getFullOrderById(id);
        if (!order) {
          return res.status(404).json({ error: 'Order not found' });
        }
        if (order.customer_id && !isCustomerAccessible(req, order.customer_id)) {
          return res.status(403).json({ error: 'Access denied to this order' });
        }
        res.json(order);
      } catch (err) {
        res.status(500).json({ error: err.message });
      }
    },

    updateOrder: (req, res) => {
      const { id } = req.params;
      const {
        order_number,
        current_stage,
        order_date,
        order_notes,
        qc_date,
        qc_notes,
        delivery_notes,
        checklist_items,
        delivery_date,
        bill_reference,
        allow_shared_invoice = false,
        lr_no,
        lr_date,
        transport,
        cases,
        total_amount,
        status,
        items
      } = req.body;

      const existing = db.prepare('SELECT customer_id FROM orders WHERE id = ?').get(id);
      if (!existing) {
        return res.status(404).json({ error: 'Order not found' });
      }
      if (existing.customer_id && !isCustomerAccessible(req, existing.customer_id)) {
        return res.status(403).json({ error: 'Access denied to this order' });
      }
      let sharedWithOrderIds = [];
      if (bill_reference !== undefined && String(bill_reference || '').trim()) {
        const linkedOrders = db.prepare(`
          SELECT id, order_number, order_date, delivery_date, total_amount
          FROM orders
          WHERE customer_id = ?
            AND id != ?
            AND LOWER(TRIM(bill_reference)) = LOWER(TRIM(?))
          ORDER BY order_date DESC, id DESC
        `).all(existing.customer_id, id, bill_reference);
        if (linkedOrders.length > 0 && allow_shared_invoice !== true) {
          return res.status(409).json({
            error: 'This invoice reference is already linked to another order.',
            code: 'INVOICE_ALREADY_LINKED',
            linked_orders: linkedOrders
          });
        }
        sharedWithOrderIds = linkedOrders.map(o => o.id);
      }

      const updates = [];
      const values = [];
      if (order_number !== undefined) {
        updates.push('order_number = ?');
        values.push(order_number);
      }
      if (status !== undefined) {
        updates.push('status = ?');
        values.push(status);
      }
      if (current_stage !== undefined) {
        updates.push('current_stage = ?');
        values.push(current_stage);
      }
      if (order_date !== undefined) {
        updates.push('order_date = ?');
        values.push(order_date);
      }
      if (order_notes !== undefined) {
        updates.push('order_notes = ?');
        values.push(order_notes);
      }
      if (qc_date !== undefined) {
        updates.push('qc_date = ?');
        values.push(qc_date);
      }
      if (qc_notes !== undefined) {
        updates.push('qc_notes = ?');
        values.push(qc_notes);
      }
      if (delivery_notes !== undefined) {
        updates.push('delivery_notes = ?');
        values.push(delivery_notes);
      }
      if (checklist_items !== undefined) {
        updates.push('checklist_items = ?');
        values.push(typeof checklist_items === 'string' ? checklist_items : JSON.stringify(checklist_items));
      }
      if (delivery_date !== undefined) {
        updates.push('delivery_date = ?');
        values.push(delivery_date);
      }
      if (bill_reference !== undefined) {
        updates.push('bill_reference = ?');
        values.push(bill_reference);
      }
      if (lr_no !== undefined) {
        updates.push('lr_no = ?');
        values.push(String(lr_no || '').trim());
      }
      if (lr_date !== undefined) {
        updates.push('lr_date = ?');
        values.push(lr_date || null);
      }
      if (transport !== undefined) {
        updates.push('transport = ?');
        values.push(String(transport || '').trim());
      }
      if (cases !== undefined) {
        const parsedCases = Number(cases);
        if (!Number.isInteger(parsedCases) || parsedCases < 0) {
          return res.status(400).json({ error: 'cases must be a non-negative whole number' });
        }
        updates.push('cases = ?');
        values.push(parsedCases);
      }
      if (total_amount !== undefined) {
        updates.push('total_amount = ?');
        values.push(total_amount);
      }

      const editorId = req.user ? (req.user.id || req.user.userId) : null;
      if (editorId) {
        updates.push('last_edited_by_user_id = ?');
        values.push(editorId);
      }

      if (updates.length === 0) {
        return res.status(400).json({ error: 'No fields to update' });
      }

      const now = new Date().toISOString();
      updates.push('updated_at = ?');
      values.push(now);
      values.push(id);

      const sql = `UPDATE orders SET ${updates.join(', ')} WHERE id = ?`;

      try {
        const stmt = db.prepare(sql);
        const result = stmt.run(...values);

        if (result.changes === 0) {
          return res.status(404).json({ error: 'Order not found' });
        }

        // Update items if provided
        if (Array.isArray(items) && items.length > 0) {
          // Delete existing items
          const deleteStmt = db.prepare('DELETE FROM order_items WHERE order_id = ?');
          deleteStmt.run(id);

          // Insert new items
          const insertItemSQL = `
            INSERT INTO order_items (order_id, product_id, variant_id, batch_id, quantity, unit_price, received_quantity, line_total)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          `;
          const stmtItem = db.prepare(insertItemSQL);

          items.forEach(item => {
            stmtItem.run(
              id,
              item.product_id || null,
              item.variant_id || null,
              item.batch_id || null,
              item.qty || item.quantity || 1,
              item.price || item.unit_price || 0,
              item.received_quantity !== undefined ? item.received_quantity : (item.received_qty !== undefined ? item.received_qty : 0),
              (item.qty || item.quantity || 1) * (item.price || item.unit_price || 0)
            );
          });
        }

        // If items were replaced on an order, clear unreviewed pending rolling items for this order so sync refreshes them accurately
        if (Array.isArray(items) && items.length > 0) {
          db.prepare(`DELETE FROM customer_rolling_items WHERE source_order_id = ? AND status = 'pending'`).run(id);
        }

        const fullOrder = getFullOrderById(id);
        reconcileApprovedRollingItemsForOrder(fullOrder);
        if (fullOrder && (fullOrder.current_stage === 'stage3' || fullOrder.status === 'complete')) {
          syncUndeliveredOrderItems(fullOrder.customer_id);
        }

        // Audit Log
        activityLogger.logActivity(req, {
          module: 'orders',
          action: current_stage !== undefined ? 'stage_change' : 'update',
          resourceType: 'order',
          resourceId: id,
          resourceName: fullOrder?.order_number || null,
          metadata: {
            current_stage: fullOrder?.current_stage,
            status: fullOrder?.status,
            total_amount: fullOrder?.total_amount,
            ...(sharedWithOrderIds.length > 0 ? { shared_with_order_ids: sharedWithOrderIds } : {})
          }
        });

        dataBus.broadcast('orders:order', 'updated', { id: Number(id) });
        res.json(fullOrder);
      } catch (err) {
        res.status(500).json({ error: err.message });
      }
    },

    deleteOrder: (req, res) => {
      const { id } = req.params;

      try {
        const existing = db.prepare('SELECT customer_id, order_number FROM orders WHERE id = ?').get(id);
        if (!existing) {
          return res.status(404).json({ error: 'Order not found' });
        }
        if (existing.customer_id && !isCustomerAccessible(req, existing.customer_id)) {
          return res.status(403).json({ error: 'Access denied to this order' });
        }

        const deleteItemsStmt = db.prepare('DELETE FROM order_items WHERE order_id = ?');
        deleteItemsStmt.run(id);

        // Clean up unreviewed pending rolling items from deleted order, and detach source refs on kept/history rows
        db.prepare(`DELETE FROM customer_rolling_items WHERE source_order_id = ? AND status = 'pending'`).run(id);
        db.prepare(`UPDATE customer_rolling_items SET source_order_id = NULL, source_order_item_id = NULL WHERE source_order_id = ?`).run(id);

        const deleteOrderStmt = db.prepare('DELETE FROM orders WHERE id = ?');
        const result = deleteOrderStmt.run(id);

        if (result.changes === 0) {
          return res.status(404).json({ error: 'Order not found' });
        }

        // Audit Log
        activityLogger.logActivity(req, {
          module: 'orders',
          action: 'delete',
          resourceType: 'order',
          resourceId: id,
          resourceName: existing.order_number || null,
          metadata: { customer_id: existing.customer_id }
        });

        res.json({ message: 'Order deleted successfully', id });
      } catch (err) {
        res.status(500).json({ error: err.message });
      }
    },

    getOrderSummary: (req, res) => {
      const { start_date, end_date, customer_id, current_stage } = req.query;

      let sql = `
        SELECT 
          COUNT(*) as total_orders,
          SUM(total_amount) as total_revenue,
          AVG(total_amount) as average_order_value,
          current_stage,
          COUNT(CASE WHEN current_stage = 'stage3' THEN 1 END) as completed_orders
        FROM orders
        WHERE 1=1
      `;
      const params = [];

      if (start_date) {
        sql += ' AND order_date >= ?';
        params.push(start_date);
      }

      if (end_date) {
        sql += ' AND order_date <= ?';
        params.push(end_date);
      }

      if (customer_id) {
        sql += ' AND customer_id = ?';
        params.push(customer_id);
      }

      if (current_stage) {
        sql += ' AND current_stage = ?';
        params.push(current_stage);
      }

      sql += ' GROUP BY current_stage';

      try {
        const stmt = db.prepare(sql);
        const rows = stmt.all(...params);
        res.json({
          summary: rows,
          date_range: { start: start_date, end: end_date }
        });
      } catch (err) {
        res.status(500).json({ error: err.message });
      }
    },

    getNextOrderNumber: (req, res) => {
      try {
        const { order_date = new Date().toISOString() } = req.query;
        const nextRef = generateOrderNumber(db, new Date(order_date));

        res.json({
          success: true,
          order_number: nextRef,
          reference_number: nextRef
        });
      } catch (error) {
        console.error('Error getting next order number:', error);
        res.status(500).json({ error: error.message });
      }
    },

    getRollingListCounts: (req, res) => {
      try {
        syncUndeliveredOrderItems(null);
        const activeCustomerIds = db.prepare(`
          SELECT DISTINCT customer_id
          FROM customer_rolling_items
          WHERE status IN ('pending', 'approved')
        `).all().map(r => r.customer_id);

        for (const cid of activeCustomerIds) {
          if (!isCustomerAccessible(req, cid)) continue;
          const customerOrderItems = db.prepare(`
            SELECT o.id AS order_id, o.order_number, COALESCE(o.order_date, o.created_at) AS order_date,
                   o.current_stage, o.status AS order_status, oi.product_id, oi.variant_id,
                   COALESCE(p.name, '') AS product_name, COALESCE(oi.quantity, 0) AS ordered_qty,
                   COALESCE(oi.received_quantity, 0) AS delivered_qty
            FROM order_items oi
            JOIN orders o ON oi.order_id = o.id
            LEFT JOIN products p ON oi.product_id = p.id
            WHERE o.customer_id = ? AND COALESCE(o.status, '') != 'cancelled'
            ORDER BY COALESCE(o.order_date, o.created_at) ASC, o.id ASC
          `).all(cid);
          const orderDateById = {};
          customerOrderItems.forEach(r => { if (!orderDateById[r.order_id]) orderDateById[r.order_id] = r.order_date; });
          const activeRows = db.prepare(`
            SELECT * FROM customer_rolling_items
            WHERE customer_id = ? AND status IN ('pending', 'approved')
          `).all(cid);
          for (const row of activeRows) {
            const anchorDateStr = (row.source_order_id && orderDateById[row.source_order_id]) ? orderDateById[row.source_order_id] : row.created_at;
            const anchorTime = anchorDateStr ? new Date(anchorDateStr).getTime() : 0;
            const byOrder = new Map();
            for (const oi of customerOrderItems) {
              if (row.source_order_id && Number(oi.order_id) === Number(row.source_order_id)) continue;
              const oiTime = oi.order_date ? new Date(oi.order_date).getTime() : 0;
              const isOpenOrder = oi.current_stage !== 'stage3' && oi.order_status !== 'complete';
              const isAfter = row.source_order_id
                ? (oiTime > anchorTime || (oiTime === anchorTime && Number(oi.order_id) > Number(row.source_order_id)))
                : (oiTime >= anchorTime);
              if (!isAfter && !isOpenOrder) continue;
              const productMatches = (row.product_id && oi.product_id && String(row.product_id) === String(oi.product_id))
                ? (!row.variant_id || !oi.variant_id || String(row.variant_id) === String(oi.variant_id))
                : (row.product_name && oi.product_name && String(row.product_name).trim().toLowerCase() === String(oi.product_name).trim().toLowerCase());
              if (!productMatches) continue;
              if (!byOrder.has(oi.order_id)) {
                byOrder.set(oi.order_id, { order_number: oi.order_number, current_stage: oi.current_stage, status: oi.order_status, delivered_qty: 0 });
              }
              byOrder.get(oi.order_id).delivered_qty += Number(oi.delivered_qty || 0);
            }
            const subs = Array.from(byOrder.values());
            const totalDel = subs.reduce((s, e) => s + e.delivered_qty, 0);
            const allCompleted = subs.length > 0 && subs.every(so => so.current_stage === 'stage3' || so.status === 'complete');
            if (totalDel >= Number(row.quantity || 0) && Number(row.quantity || 0) > 0 && allCompleted) {
              const notes = parseNotesHistory(row.notes_history);
              const orderRefs = subs.map(so => `#${so.order_number}`).join(', ');
              notes.push({ text: `Auto-closed: fulfilled (${totalDel}) in ${orderRefs}`, timestamp: new Date().toISOString(), author: 'System' });
              db.prepare(`UPDATE customer_rolling_items SET status = 'completed', notes_history = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`).run(JSON.stringify(notes), row.id);
            }
          }
        }

        const rows = db.prepare(`
          SELECT
            customer_id,
            SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) as pending_count,
            SUM(CASE WHEN status = 'approved' THEN 1 ELSE 0 END) as approved_count
          FROM customer_rolling_items
          WHERE status IN ('pending', 'approved')
          GROUP BY customer_id
        `).all();
        const counts = {};
        const breakdown = {};
        rows.forEach(r => {
          if (isCustomerAccessible(req, r.customer_id)) {
            counts[r.customer_id] = Number(r.pending_count || 0) + Number(r.approved_count || 0);
            breakdown[r.customer_id] = {
              pending: Number(r.pending_count || 0),
              approved: Number(r.approved_count || 0)
            };
          }
        });
        res.json({ success: true, counts, breakdown });
      } catch (err) {
        console.error('[Orders] getRollingListCounts error:', err);
        res.status(500).json({ error: err.message });
      }
    },

    getCustomerRollingList: (req, res) => {
      try {
        const customerId = req.params.customerId;
        if (!customerId) return res.status(400).json({ error: 'customerId is required' });
        if (!isCustomerAccessible(req, customerId)) {
          return res.status(403).json({ error: 'Access denied to this customer' });
        }

        syncUndeliveredOrderItems(customerId);

        const customerOrderItems = db.prepare(`
          SELECT
            o.id AS order_id,
            o.order_number,
            COALESCE(o.order_date, o.created_at) AS order_date,
            o.current_stage,
            o.status AS order_status,
            oi.product_id,
            oi.variant_id,
            COALESCE(p.name, '') AS product_name,
            COALESCE(oi.quantity, 0) AS ordered_qty,
            COALESCE(oi.received_quantity, 0) AS delivered_qty
          FROM order_items oi
          JOIN orders o ON oi.order_id = o.id
          LEFT JOIN products p ON oi.product_id = p.id
          WHERE o.customer_id = ?
            AND COALESCE(o.status, '') != 'cancelled'
          ORDER BY COALESCE(o.order_date, o.created_at) ASC, o.id ASC
        `).all(customerId);

        const customerOrdersMetaRows = db.prepare(`
            SELECT id, order_number, COALESCE(order_date, created_at) AS order_date, delivery_date, bill_reference
            FROM orders
            WHERE customer_id = ? AND COALESCE(status, '') != 'cancelled'
          `).all(customerId);

        let customerInvoices = [];
        try {
          customerInvoices = db.prepare(`
              SELECT id, invoice_no, reference_no
              FROM invoices
              WHERE customer_id = ?
            `).all(customerId);
        } catch (_) { }

        const invoiceByRef = new Map();
        customerInvoices.forEach(inv => {
          if (inv.invoice_no) invoiceByRef.set(String(inv.invoice_no).trim().toLowerCase(), inv);
          if (inv.reference_no) invoiceByRef.set(String(inv.reference_no).trim().toLowerCase(), inv);
          if (inv.id != null) invoiceByRef.set(String(inv.id).trim().toLowerCase(), inv);
        });

        const orderMetaMap = {};
        customerOrdersMetaRows.forEach(o => {
          const billRef = String(o.bill_reference || '').trim();
          const matchedInv = billRef ? invoiceByRef.get(billRef.toLowerCase()) : null;
          const meta = {
            order_id: o.id,
            order_number: o.order_number,
            order_date: o.order_date || null,
            delivery_date: o.delivery_date || null,
            bill_reference: billRef,
            invoice_id: matchedInv?.id || null,
            invoice_no: matchedInv?.invoice_no || billRef,
            invoice_display_no: matchedInv?.reference_no || matchedInv?.invoice_no || billRef
          };
          if (o.order_number) orderMetaMap[o.order_number] = meta;
          orderMetaMap[String(o.id)] = meta;
        });

        const orderDateById = {};
        customerOrderItems.forEach(r => {
          if (!orderDateById[r.order_id]) orderDateById[r.order_id] = r.order_date;
        });

        const enrichWithSubsequentOrders = (row) => {
          const anchorDateStr = (row.source_order_id && orderDateById[row.source_order_id])
            ? orderDateById[row.source_order_id]
            : row.created_at;
          const anchorTime = anchorDateStr ? new Date(anchorDateStr).getTime() : 0;

          const matchingSubsequent = [];
          const byOrder = new Map();

          for (const oi of customerOrderItems) {
            if (row.source_order_id && Number(oi.order_id) === Number(row.source_order_id)) continue;

            const oiTime = oi.order_date ? new Date(oi.order_date).getTime() : 0;
            const isOpenOrder = oi.current_stage !== 'stage3' && oi.order_status !== 'complete';
            const isAfter = row.source_order_id
              ? (oiTime > anchorTime || (oiTime === anchorTime && Number(oi.order_id) > Number(row.source_order_id)))
              : (oiTime >= anchorTime);
            if (!isAfter && !isOpenOrder) continue;

            const productMatches = (row.product_id && oi.product_id && String(row.product_id) === String(oi.product_id))
              ? (!row.variant_id || !oi.variant_id || String(row.variant_id) === String(oi.variant_id))
              : (row.product_name && oi.product_name && String(row.product_name).trim().toLowerCase() === String(oi.product_name).trim().toLowerCase());
            if (!productMatches) continue;

            if (!byOrder.has(oi.order_id)) {
              byOrder.set(oi.order_id, {
                order_id: oi.order_id,
                order_number: oi.order_number,
                order_date: oi.order_date,
                current_stage: oi.current_stage,
                status: oi.order_status,
                ordered_qty: 0,
                delivered_qty: 0
              });
            }
            const entry = byOrder.get(oi.order_id);
            entry.ordered_qty += Number(oi.ordered_qty || 0);
            entry.delivered_qty += Number(oi.delivered_qty || 0);
          }

          for (const entry of byOrder.values()) {
            matchingSubsequent.push(entry);
          }

          const subsequentOrderedQty = matchingSubsequent.reduce((s, e) => s + e.ordered_qty, 0);
          const subsequentDeliveredQty = matchingSubsequent.reduce((s, e) => s + e.delivered_qty, 0);
          const inProcessQty = matchingSubsequent
            .filter(e => e.current_stage !== 'stage3' && e.status !== 'complete')
            .reduce((s, e) => s + e.ordered_qty, 0);
          const requiredQty = Number(row.quantity || 0);

          let subsequentStatus = 'none';
          if (matchingSubsequent.length > 0) {
            if (subsequentDeliveredQty >= requiredQty && requiredQty > 0) {
              subsequentStatus = 'fulfilled';
            } else if (inProcessQty > 0) {
              subsequentStatus = 'ordered_pending';
            } else if (subsequentDeliveredQty > 0) {
              subsequentStatus = 'partial';
            } else if (subsequentOrderedQty > 0) {
              subsequentStatus = 'reordered_undelivered';
            }
          }

          let subsequentQtyComparison = 'none';
          if (subsequentOrderedQty > 0 && requiredQty > 0) {
            if (subsequentOrderedQty > requiredQty) subsequentQtyComparison = 'more';
            else if (subsequentOrderedQty < requiredQty) subsequentQtyComparison = 'less';
            else subsequentQtyComparison = 'equal';
          }

          return {
            ...row,
            source_order_date: anchorDateStr || null,
            notes_history: parseNotesHistory(row.notes_history),
            subsequent_orders: matchingSubsequent,
            subsequent_status: subsequentStatus,
            subsequent_qty_comparison: subsequentQtyComparison,
            subsequent_ordered_qty: subsequentOrderedQty,
            subsequent_delivered_qty: subsequentDeliveredQty,
            in_process_qty: inProcessQty,
            net_remaining_qty: Math.max(0, requiredQty - subsequentDeliveredQty)
          };
        };

        const pendingItemsRaw = db.prepare(`
          SELECT cri.*,
          CASE WHEN COALESCE(cri.ordered_quantity, 0) > 0 THEN cri.ordered_quantity ELSE COALESCE(oi.quantity, 0) END AS ordered_quantity,
          CASE WHEN COALESCE(cri.ordered_quantity, 0) > 0 THEN COALESCE(cri.delivered_quantity, 0) ELSE COALESCE(oi.received_quantity, 0) END AS delivered_quantity
          FROM customer_rolling_items cri
          LEFT JOIN order_items oi ON cri.source_order_item_id = oi.id
          WHERE cri.customer_id = ? AND cri.status = 'pending'
          ORDER BY cri.created_at DESC, cri.id DESC
          `).all(customerId).map(enrichWithSubsequentOrders);

        const pendingItems = [];
        for (const item of pendingItemsRaw) {
          const allSubsequentCompleted = item.subsequent_orders.length > 0 && item.subsequent_orders.every(so => so.current_stage === 'stage3' || so.status === 'complete');
          if (item.subsequent_status === 'fulfilled' && allSubsequentCompleted) {
            const notes = parseNotesHistory(item.notes_history);
            const orderRefs = item.subsequent_orders.map(so => `#${so.order_number}`).join(', ');
            notes.push({
              text: `Auto - closed: fulfilled(${item.subsequent_delivered_qty}) in ${orderRefs}`,
              timestamp: new Date().toISOString(),
              author: 'System'
            });
            db.prepare(`
              UPDATE customer_rolling_items
              SET status = 'completed', notes_history = ?, updated_at = CURRENT_TIMESTAMP
              WHERE id = ?
          `).run(JSON.stringify(notes), item.id);
          } else {
            pendingItems.push(item);
          }
        }

        const approvedItemsRaw = db.prepare(`
          SELECT cri.*,
          CASE WHEN COALESCE(cri.ordered_quantity, 0) > 0 THEN cri.ordered_quantity ELSE COALESCE(oi.quantity, 0) END AS ordered_quantity,
          CASE WHEN COALESCE(cri.ordered_quantity, 0) > 0 THEN COALESCE(cri.delivered_quantity, 0) ELSE COALESCE(oi.received_quantity, 0) END AS delivered_quantity
          FROM customer_rolling_items cri
          LEFT JOIN order_items oi ON cri.source_order_item_id = oi.id
          WHERE cri.customer_id = ? AND cri.status = 'approved'
          ORDER BY cri.updated_at DESC, cri.id DESC
          `).all(customerId).map(enrichWithSubsequentOrders);

        // Auto-move approved items to History ('completed') once fully fulfilled by completed subsequent orders
        const approvedItems = [];
        for (const item of approvedItemsRaw) {
          const allSubsequentCompleted = item.subsequent_orders.length > 0 && item.subsequent_orders.every(so => so.current_stage === 'stage3' || so.status === 'complete');
          if (item.subsequent_status === 'fulfilled' && allSubsequentCompleted) {
            const notes = parseNotesHistory(item.notes_history);
            const orderRefs = item.subsequent_orders.map(so => `#${so.order_number}`).join(', ');
            notes.push({
              text: `Fully fulfilled(${item.subsequent_delivered_qty}) in ${orderRefs}`,
              timestamp: new Date().toISOString(),
              author: 'System'
            });
            db.prepare(`
              UPDATE customer_rolling_items
              SET status = 'completed', notes_history = ?, updated_at = CURRENT_TIMESTAMP
              WHERE id = ?
          `).run(JSON.stringify(notes), item.id);
          } else {
            approvedItems.push(item);
          }
        }

        const historyItems = db.prepare(`
          SELECT cri.*,
          CASE WHEN COALESCE(cri.ordered_quantity, 0) > 0 THEN cri.ordered_quantity ELSE COALESCE(oi.quantity, 0) END AS ordered_quantity,
          CASE WHEN COALESCE(cri.ordered_quantity, 0) > 0 THEN COALESCE(cri.delivered_quantity, 0) ELSE COALESCE(oi.received_quantity, 0) END AS delivered_quantity
          FROM customer_rolling_items cri
          LEFT JOIN order_items oi ON cri.source_order_item_id = oi.id
          WHERE cri.customer_id = ? AND cri.status IN('completed', 'removed', 'adjusted')
          ORDER BY cri.updated_at DESC, cri.id DESC
          LIMIT 40
          `).all(customerId).map(enrichWithSubsequentOrders);

        res.json({
          success: true,
          items: pendingItems,
          approved: approvedItems,
          history: historyItems,
          order_meta: orderMetaMap
        });
      } catch (err) {
        console.error('[Orders] getCustomerRollingList error:', err);
        res.status(500).json({ error: err.message });
      }
    },

    addRollingListItem: (req, res) => {
      try {
        const {
          customer_id,
          product_id = null,
          variant_id = null,
          product_name,
          pack_label = '',
          quantity = 1,
          unit_price = 0,
          reason = 'Out of stock',
          status = 'approved'
        } = req.body || {};

        if (!customer_id || !product_name || !String(product_name).trim()) {
          return res.status(400).json({ error: 'customer_id and product_name are required' });
        }
        if (!isCustomerAccessible(req, customer_id)) {
          return res.status(403).json({ error: 'Access denied to this customer' });
        }

        const qty = Math.max(0.01, Number(quantity) || 1);
        const cleanReason = String(reason || 'Out of stock').trim();
        const author = req.user?.full_name || req.user?.username || 'User';
        const initialNotes = JSON.stringify([{
          text: cleanReason,
          timestamp: new Date().toISOString(),
          author
        }]);
        const initialStatus = ['pending', 'approved'].includes(status) ? status : 'approved';

        const result = db.prepare(`
          INSERT INTO customer_rolling_items(
            customer_id, product_id, variant_id, product_name, pack_label,
            quantity, unit_price, reason, notes_history, status
          ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
          customer_id,
          product_id || null,
          variant_id || null,
          String(product_name).trim(),
          String(pack_label || '').trim(),
          qty,
          Number(unit_price) || 0,
          cleanReason,
          initialNotes,
          initialStatus
        );

        const created = db.prepare('SELECT * FROM customer_rolling_items WHERE id = ?').get(result.lastInsertRowid);
        res.json({
          success: true,
          item: { ...created, notes_history: parseNotesHistory(created.notes_history) }
        });
      } catch (err) {
        console.error('[Orders] addRollingListItem error:', err);
        res.status(500).json({ error: err.message });
      }
    },

    addRollingListNote: (req, res) => {
      try {
        const itemId = req.params.itemId;
        const existing = db.prepare('SELECT * FROM customer_rolling_items WHERE id = ?').get(itemId);
        if (!existing) return res.status(404).json({ error: 'Rolling item not found' });
        if (!isCustomerAccessible(req, existing.customer_id)) {
          return res.status(403).json({ error: 'Access denied to this customer' });
        }
        const text = String(req.body?.text || '').trim();
        if (!text) return res.status(400).json({ error: 'Note text is required' });

        const author = req.user?.full_name || req.user?.username || 'User';
        const updated = appendNoteToRow(itemId, text, author);
        res.json({
          success: true,
          item: { ...updated, notes_history: parseNotesHistory(updated.notes_history) }
        });
      } catch (err) {
        console.error('[Orders] addRollingListNote error:', err);
        res.status(500).json({ error: err.message });
      }
    },

    updateRollingListItem: (req, res) => {
      try {
        const itemId = req.params.itemId;
        const existing = db.prepare('SELECT * FROM customer_rolling_items WHERE id = ?').get(itemId);
        if (!existing) return res.status(404).json({ error: 'Rolling item not found' });
        if (!isCustomerAccessible(req, existing.customer_id)) {
          return res.status(403).json({ error: 'Access denied to this customer' });
        }

        const { status, quantity, reason, cancel_note } = req.body || {};
        const nextStatus = ['pending', 'approved', 'completed', 'removed', 'adjusted'].includes(status) ? status : existing.status;
        const nextQty = quantity !== undefined ? Math.max(0.01, Number(quantity) || 1) : existing.quantity;
        const nextReason = reason !== undefined ? String(reason).trim() : existing.reason;

        let nextNotes = parseNotesHistory(existing.notes_history);
        if ((nextStatus === 'removed' || nextStatus === 'adjusted') && existing.status !== nextStatus) {
          const defaultMsg = nextStatus === 'adjusted'
            ? 'Adjusted in bill / Closed (no backorder)'
            : 'Cancelled from rolling list';
          nextNotes.push({
            text: String(cancel_note || defaultMsg).trim(),
            timestamp: new Date().toISOString(),
            author: req.user?.full_name || req.user?.username || 'User'
          });
        }

        db.prepare(`
          UPDATE customer_rolling_items
          SET status = ?, quantity = ?, reason = ?, notes_history = ?, updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
          `).run(nextStatus, nextQty, nextReason, JSON.stringify(nextNotes), itemId);

        const updated = db.prepare('SELECT * FROM customer_rolling_items WHERE id = ?').get(itemId);
        res.json({
          success: true,
          item: { ...updated, notes_history: parseNotesHistory(updated.notes_history) }
        });
      } catch (err) {
        console.error('[Orders] updateRollingListItem error:', err);
        res.status(500).json({ error: err.message });
      }
    },

    deleteRollingListItem: (req, res) => {
      try {
        const itemId = req.params.itemId;
        const existing = db.prepare('SELECT * FROM customer_rolling_items WHERE id = ?').get(itemId);
        if (!existing) return res.status(404).json({ error: 'Rolling item not found' });
        if (!isCustomerAccessible(req, existing.customer_id)) {
          return res.status(403).json({ error: 'Access denied to this customer' });
        }

        const permanent = req.query?.permanent === '1' || req.query?.permanent === 'true';
        if (existing.source_order_item_id) {
          // Keep row with 'deleted' (if permanent) or 'removed' (if cancelled) so auto-sync doesn't re-create it
          db.prepare(`
            UPDATE customer_rolling_items
            SET status = ?, updated_at = CURRENT_TIMESTAMP
            WHERE id = ?
          `).run(permanent ? 'deleted' : 'removed', itemId);
        } else {
          db.prepare('DELETE FROM customer_rolling_items WHERE id = ?').run(itemId);
        }
        res.json({ success: true });
      } catch (err) {
        console.error('[Orders] deleteRollingListItem error:', err);
        res.status(500).json({ error: err.message });
      }
    },

    ...manifestHandlers
  };
};

/**
 * Global Order Number Generator
 * Format: ORD-YY#### where YY = calendar year, #### = 4-digit global serial per calendar year
 */
function generateOrderNumber(db, orderDate = new Date()) {
  try {
    const year = orderDate.getFullYear();
    const yrShort = String(year).slice(-2);
    const yrStart = new Date(year, 0, 1).toISOString().split('T')[0];
    const yrEnd = new Date(year, 11, 31, 23, 59, 59, 999).toISOString().split('T')[0];

    // Scan existing order numbers in this year (or matching ORD-YY / ORD - YY) to avoid collisions after deletions
    const rows = db.prepare(`
      SELECT order_number
      FROM orders
      WHERE (date(order_date) >= date(?) AND date(order_date) <= date(?))
         OR REPLACE(order_number, ' ', '') LIKE ?
    `).all(yrStart, yrEnd, `ORD-${yrShort}%`);

    let maxSeq = 0;
    const seqRegex = new RegExp(`^ORD-${yrShort}(\\d+)$`, 'i');
    for (const row of rows) {
      const compact = String(row.order_number || '').replace(/\s+/g, '');
      const match = compact.match(seqRegex);
      if (match) {
        const num = parseInt(match[1], 10);
        if (!Number.isNaN(num) && num > maxSeq) maxSeq = num;
      }
    }

    let sequence = Math.max(maxSeq, rows.length) + 1;
    const existsStmt = db.prepare('SELECT 1 FROM orders WHERE order_number = ? LIMIT 1');
    let candidate = `ORD - ${yrShort}${String(sequence).padStart(4, '0')} `;
    while (existsStmt.get(candidate)) {
      sequence += 1;
      candidate = `ORD - ${yrShort}${String(sequence).padStart(4, '0')} `;
    }

    return candidate;
  } catch (err) {
    console.error('Error generating order number:', err);
    return `ORD - ${Date.now().toString().slice(-8)} `;
  }
}

module.exports.generateOrderNumber = generateOrderNumber;
