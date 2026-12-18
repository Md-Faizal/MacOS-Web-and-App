function splitOrderRefParts(raw) {
  const trimmed = String(raw || '').trim();
  const match = trimmed.match(/^(.*?)(\d+)$/);
  if (!match) return { prefix: trimmed, digits: '' };
  return {
    prefix: match[1].replace(/\s*-\s*/g, '-'),
    digits: match[2]
  };
}

function formatCompactOrderRefs(orderNos) {
  const tokens = (Array.isArray(orderNos) ? orderNos : []).map(v => String(v || '').trim()).filter(Boolean);
  if (tokens.length <= 1) return tokens[0] || '';
  const first = splitOrderRefParts(tokens[0]);
  const baseYear = first.digits.length >= 4 ? first.digits.slice(0, 2) : null;
  const out = [`${first.prefix}${first.digits}`];

  for (let i = 1; i < tokens.length; i++) {
    const curr = splitOrderRefParts(tokens[i]);
    const currYear = curr.digits.length >= 4 ? curr.digits.slice(0, 2) : null;
    if (
      curr.digits
      && curr.prefix.toLowerCase() === first.prefix.toLowerCase()
      && baseYear
      && baseYear === currYear
    ) {
      const tail = curr.digits.slice(2).replace(/^0+/, '');
      out.push(tail || '0');
    } else {
      out.push(`${curr.prefix}${curr.digits}`);
    }
  }
  return out.join(', ');
}

function normalizeIsoDateList(dates) {
  const seen = new Set();
  const unique = [];
  for (const raw of dates) {
    const part = String(raw || '').trim().split('T')[0].trim();
    if (!part || seen.has(part)) continue;
    seen.add(part);
    unique.push(part);
  }
  return unique;
}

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
  const orderDates = normalizeIsoDateList(rows.map(r => r.order_date));
  const lrNos = unique(rows.map(r => r.lr_no));
  const lrDates = normalizeIsoDateList(rows.map(r => r.lr_date));
  const transports = unique(rows.map(r => r.transport));
  const totalCases = rows.reduce((sum, r) => sum + (Number.isFinite(Number(r.cases)) ? Number(r.cases) : 0), 0);

  return {
    order_no: formatCompactOrderRefs(orderNos),
    order_date: orderDates.join(', ') || rows[0].order_date,
    lr_no: lrNos.join(', '),
    lr_date: lrDates.join(', ') || null,
    transport: transports.join(', '),
    cases: totalCases || rows[rows.length - 1].cases,
    linked_orders: rows
  };
}

module.exports = { findLinkedOrderDetails, formatCompactOrderRefs };
