function findLinkedOrderDetails(db, customerId, invoiceNumber) {
  const rows = db.prepare(`
    SELECT
      id,
      order_number AS order_no,
      order_date,
      lr_no,
      lr_date,
      transport,
      cases
    FROM orders
    WHERE customer_id = ?
      AND LOWER(TRIM(bill_reference)) = LOWER(TRIM(?))
    ORDER BY order_date ASC, id ASC
  `).all(customerId, invoiceNumber);

  if (!rows || rows.length === 0) return null;
  if (rows.length === 1) {
    return {
      order_no: rows[0].order_no,
      order_date: rows[0].order_date,
      lr_no: rows[0].lr_no,
      lr_date: rows[0].lr_date,
      transport: rows[0].transport,
      cases: rows[0].cases,
      linked_orders: rows
    };
  }

  const unique = (vals) => [...new Set(vals.map(v => String(v || '').trim()).filter(Boolean))];
  const orderNos = unique(rows.map(r => r.order_no));
  const lrNos = unique(rows.map(r => r.lr_no));
  const transports = unique(rows.map(r => r.transport));
  const firstLrDate = rows.find(r => r.lr_date)?.lr_date || null;
  const totalCases = rows.reduce((sum, r) => sum + (Number.isFinite(Number(r.cases)) ? Number(r.cases) : 0), 0);

  return {
    order_no: orderNos.join(', '),
    order_date: rows[0].order_date,
    lr_no: lrNos.join(', '),
    lr_date: firstLrDate,
    transport: transports.join(', '),
    cases: totalCases || rows[rows.length - 1].cases,
    linked_orders: rows
  };
}

module.exports = { findLinkedOrderDetails };
