const normalizeReference = value => String(value || '').trim().toLowerCase();

function getOrderEffectiveTotal(orderData) {
  const orderItems = Array.isArray(orderData?.items) ? orderData.items : [];
  const receivedItems = orderItems.filter(item => {
    const received = item.received_quantity ?? item.received_qty ?? 0;
    return Number(received) >= 1;
  });
  const grandTotal = receivedItems.reduce((sum, item) => {
    const received = Number(item.received_quantity ?? item.received_qty ?? 0);
    return sum + (Number(item.unit_price || item.price || 0) * received);
  }, 0);
  const fullSubtotal = orderItems.reduce((sum, item) => (
    sum + (Number(item.unit_price || item.price || 0) * Number(item.qty || item.quantity || 0))
  ), 0);
  return {
    targetOrderTotal: grandTotal > 0 ? grandTotal : (Number(orderData.total_amount) || fullSubtotal),
    fullSubtotal
  };
}

function getOrderTimestamp(orderData) {
  const raw = orderData?.delivery_date || orderData?.qc_date || orderData?.order_date || orderData?.created_at;
  return raw ? new Date(raw).getTime() : Date.now();
}

function scoreOrdersGroupAgainstInvoice(ordersGroup, invoice, options = {}) {
  const validOrders = (Array.isArray(ordersGroup) ? ordersGroup : [ordersGroup]).filter(Boolean);
  if (!invoice || validOrders.length === 0) return null;

  const combinedItems = validOrders.flatMap(o => (Array.isArray(o.items) ? o.items : []));
  if (combinedItems.length === 0) return null;

  let targetOrderTotal = 0;
  let fullSubtotal = 0;
  const orderProducts = new Map();

  for (const orderData of validOrders) {
    const totals = getOrderEffectiveTotal(orderData);
    targetOrderTotal += totals.targetOrderTotal;
    fullSubtotal += totals.fullSubtotal;

    const items = Array.isArray(orderData.items) ? orderData.items : [];
    for (const item of items) {
      const productId = String(item.product_id || '').trim();
      const productName = String(item.product_name || '').trim().toLowerCase();
      const quantity = Number(item.received_quantity > 0
        ? item.received_quantity
        : (item.qty || item.quantity || 0));
      if (productId) {
        orderProducts.set(`id:${productId}`, (orderProducts.get(`id:${productId}`) || 0) + quantity);
      }
      if (productName) {
        orderProducts.set(`name:${productName}`, (orderProducts.get(`name:${productName}`) || 0) + quantity);
      }
    }
  }

  let score = 0;
  const reasons = [];

  if (options.combinedWithOrders?.length) {
    const names = options.combinedWithOrders.map(o => o.order_number || `#${o.id}`).join(', ');
    reasons.push(`Combined match with ${names}`);
  } else if (validOrders.length > 1) {
    const names = validOrders.map(o => o.order_number || `#${o.id}`).join(' + ');
    reasons.push(`Combined orders (${names})`);
  }

  const invoiceItems = Array.isArray(invoice.items)
    ? invoice.items
    : (Array.isArray(invoice.products) ? invoice.products : []);

  let itemOverlap = 0;
  if (combinedItems.length > 0 && invoiceItems.length > 0) {
    // Aggregate invoice quantities by product too in case same product appears on multiple lines
    const invoiceProductTotals = new Map();
    const invoiceSeenKeys = new Set();
    let matchedProductCount = 0;
    let matchedQuantityCount = 0;

    for (const item of invoiceItems) {
      const productId = String(item.product_id || item.id || '').trim();
      const productName = String(item.product_name || item.name || '').trim().toLowerCase();
      const qty = Number(item.qty ?? item.quantity ?? 0);
      const key = productId ? `id:${productId}` : (productName ? `name:${productName}` : '');
      if (!key) continue;
      invoiceProductTotals.set(key, (invoiceProductTotals.get(key) || 0) + qty);
      invoiceSeenKeys.add(key);
    }

    const orderUniqueProductCount = new Set(
      combinedItems
        .map(item => {
          const pid = String(item.product_id || '').trim();
          const pname = String(item.product_name || '').trim().toLowerCase();
          return pid ? `id:${pid}` : (pname ? `name:${pname}` : '');
        })
        .filter(Boolean)
    ).size;

    for (const [key, invoiceQuantity] of invoiceProductTotals.entries()) {
      let expectedQuantity = null;
      if (orderProducts.has(key)) {
        expectedQuantity = orderProducts.get(key);
        matchedProductCount++;
      } else if (key.startsWith('id:')) {
        // Fallback by product name if IDs differ across catalogs
        const matchedInvItem = invoiceItems.find(it => `id:${String(it.product_id || it.id || '').trim()}` === key);
        const nameKey = matchedInvItem ? `name:${String(matchedInvItem.product_name || matchedInvItem.name || '').trim().toLowerCase()}` : '';
        if (nameKey && orderProducts.has(nameKey)) {
          expectedQuantity = orderProducts.get(nameKey);
          matchedProductCount++;
        }
      }
      if (expectedQuantity !== null && Math.abs(expectedQuantity - invoiceQuantity) < 0.001) {
        matchedQuantityCount++;
      }
    }

    itemOverlap = matchedProductCount / Math.max(orderUniqueProductCount, invoiceSeenKeys.size, 1);
    if (itemOverlap >= 0.95 && matchedQuantityCount >= matchedProductCount * 0.9) {
      score += 40;
      reasons.push(`100% items and quantities match (${matchedProductCount} items)`);
    } else if (itemOverlap >= 0.7) {
      score += 30;
      reasons.push(`${Math.round(itemOverlap * 100)}% items match`);
    } else if (itemOverlap >= 0.4) {
      score += 15;
      reasons.push('Partial items match');
    }
  }

  const invoiceTotal = Number(invoice.grand_total ?? invoice.total_amount ?? invoice.total ?? 0);
  if (targetOrderTotal > 0 && invoiceTotal > 0) {
    const difference = Math.abs(invoiceTotal - targetOrderTotal);
    if (difference < 0.05) {
      score += 40;
      reasons.push('Exact total match');
    } else if (difference <= 1.05) {
      score += 35;
      reasons.push(`Total matches within rounding (₹${difference.toFixed(2)})`);
    } else if (difference / targetOrderTotal <= 0.03) {
      score += 25;
      reasons.push('Total within 3%');
    } else if (fullSubtotal > 0 && Math.abs(invoiceTotal - fullSubtotal) <= 1.05) {
      score += 25;
      reasons.push('Subtotal match');
    } else if (itemOverlap >= 0.7 && difference / Math.max(targetOrderTotal, invoiceTotal) <= 0.2) {
      score += 15;
      reasons.push('Total within tax/discount range');
    }
  }

  const invoiceDateRaw = invoice.invoice_date || invoice.bill_date || invoice.created_at;
  if (invoiceDateRaw) {
    const invoiceDate = new Date(invoiceDateRaw).getTime();
    const avgOrderDate = validOrders.reduce((s, o) => s + getOrderTimestamp(o), 0) / validOrders.length;
    const daysApart = Math.abs(invoiceDate - avgOrderDate) / (1000 * 60 * 60 * 24);
    if (daysApart <= 1) {
      score += 20;
      reasons.push('Created on same date');
    } else if (daysApart <= 3) {
      score += 15;
      reasons.push('Within 3 days');
    } else if (daysApart <= 7) {
      score += 10;
      reasons.push('Within 7 days');
    } else if (daysApart <= 14) {
      score += 5;
      reasons.push('Within 14 days');
    } else if (daysApart > 45) {
      score -= 10;
    }
  }

  return score >= 45 ? { invoice, orders: validOrders, score, reasons } : null;
}

function scoreInvoiceAgainstOrder(orderData, invoice, allOrders = [], options = {}) {
  const invoiceNo = String(invoice?.invoice_no || invoice?.id || '').trim();
  if (!orderData || !invoiceNo) return null;

  const normalizedInvNo = normalizeReference(invoiceNo);
  const otherLinkedOrders = (Array.isArray(allOrders) ? allOrders : []).filter(order =>
    order
    && String(order.id) !== String(orderData.id)
    && normalizeReference(order.bill_reference) === normalizedInvNo
  );

  if (otherLinkedOrders.length > 0) {
    if (!options.allowSharedInvoices) return null;
    // Score combined group (existing linked orders + this order) against the shared invoice
    const sameCustomerSiblings = otherLinkedOrders.filter(o =>
      String(o.customer_id || '') === String(orderData.customer_id || '')
    );
    if (sameCustomerSiblings.length === 0) return null;
    const combinedResult = scoreOrdersGroupAgainstInvoice(
      [...sameCustomerSiblings, orderData],
      invoice,
      { combinedWithOrders: sameCustomerSiblings }
    );
    if (!combinedResult) return null;
    return {
      ...combinedResult,
      isSharedInvoice: true,
      sharedWithOrders: sameCustomerSiblings
    };
  }

  // Try direct 1-to-1 match first
  const direct = scoreOrdersGroupAgainstInvoice([orderData], invoice);

  // If allowSharedInvoices is enabled and invoice is larger than this single order,
  // check if combining with another unlinked same-customer order yields a stronger match
  if (options.allowSharedInvoices && Array.isArray(allOrders) && allOrders.length > 1) {
    const unlinkedSiblings = allOrders.filter(o =>
      o
      && String(o.id) !== String(orderData.id)
      && String(o.customer_id || '') === String(orderData.customer_id || '')
      && !normalizeReference(o.bill_reference)
      && Array.isArray(o.items) && o.items.length > 0
    );
    let bestCombined = null;
    for (const sibling of unlinkedSiblings.slice(0, 12)) {
      const candidate = scoreOrdersGroupAgainstInvoice([orderData, sibling], invoice, {
        combinedWithOrders: [sibling]
      });
      if (candidate && (!bestCombined || candidate.score > bestCombined.score)) {
        bestCombined = {
          ...candidate,
          isSharedInvoice: true,
          sharedWithOrders: [sibling]
        };
      }
    }
    if (bestCombined && (!direct || bestCombined.score > direct.score + 5)) {
      return bestCombined;
    }
  }

  return direct;
}

export function findBestInvoiceMatchForOrder(orderData, invoices, allOrders = [], options = {}) {
  if (!orderData || !Array.isArray(invoices) || invoices.length === 0) return null;
  return invoices
    .map(invoice => scoreInvoiceAgainstOrder(orderData, invoice, allOrders, options))
    .filter(Boolean)
    .sort((a, b) => b.score - a.score)[0] || null;
}

export function findBestOrderMatchesForInvoice(invoice, orders, options = {}) {
  if (!invoice || !Array.isArray(orders) || orders.length === 0) return null;
  const invoiceCustomerId = String(invoice.customer_id || invoice.i_customer_id || '');
  const invoiceTime = new Date(invoice.invoice_date || invoice.bill_date || invoice.created_at || Date.now()).getTime();

  const candidates = orders
    .filter(order => {
      if (!order || String(order.customer_id || '') !== invoiceCustomerId) return false;
      const linkedReference = normalizeReference(order.bill_reference);
      return !linkedReference;
    })
    .sort((a, b) => Math.abs(getOrderTimestamp(a) - invoiceTime) - Math.abs(getOrderTimestamp(b) - invoiceTime));

  if (candidates.length === 0) return null;

  let bestMatch = null;

  // 1. Single-order candidates
  for (const order of candidates) {
    const result = scoreOrdersGroupAgainstInvoice([order], invoice);
    if (result) {
      const weightedScore = result.score + 2; // Slight preference for 1-to-1 when tied
      if (!bestMatch || weightedScore > bestMatch._weightedScore) {
        bestMatch = {
          order,
          orders: [order],
          score: result.score,
          reasons: result.reasons,
          isCombined: false,
          _weightedScore: weightedScore
        };
      }
    }
  }

  // 2. Multi-order (2-3 orders) consolidated invoice candidates
  if (options.allowCombined !== false && candidates.length >= 2) {
    const pool = candidates.slice(0, 10);
    for (let i = 0; i < pool.length; i++) {
      for (let j = i + 1; j < pool.length; j++) {
        const pair = [pool[i], pool[j]];
        const pairResult = scoreOrdersGroupAgainstInvoice(pair, invoice);
        if (pairResult && (!bestMatch || pairResult.score > bestMatch._weightedScore)) {
          bestMatch = {
            order: pair[0],
            orders: pair,
            score: pairResult.score,
            reasons: pairResult.reasons,
            isCombined: true,
            _weightedScore: pairResult.score
          };
        }

        // Check triples only if pool is small and invoice has enough items
        const invoiceItems = Array.isArray(invoice.items)
          ? invoice.items
          : (Array.isArray(invoice.products) ? invoice.products : []);
        if (invoiceItems.length >= 3) {
          for (let k = j + 1; k < Math.min(pool.length, 6); k++) {
            const triple = [pool[i], pool[j], pool[k]];
            const tripleResult = scoreOrdersGroupAgainstInvoice(triple, invoice);
            if (tripleResult && (!bestMatch || tripleResult.score > bestMatch._weightedScore)) {
              bestMatch = {
                order: triple[0],
                orders: triple,
                score: tripleResult.score,
                reasons: tripleResult.reasons,
                isCombined: true,
                _weightedScore: tripleResult.score
              };
            }
          }
        }
      }
    }
  }

  if (!bestMatch) return null;
  const { _weightedScore, ...cleanMatch } = bestMatch;
  return cleanMatch;
}

export function findBestOrderMatchForInvoice(invoice, orders) {
  const best = findBestOrderMatchesForInvoice(invoice, orders, { allowCombined: false });
  if (!best) return null;
  return {
    order: best.order,
    score: best.score,
    reasons: best.reasons
  };
}
