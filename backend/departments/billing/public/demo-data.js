'use strict';

/**
 * Synthetic Demo Data Provider for Local Development & UI Refinement
 * Active only when NODE_ENV !== 'production' or PORTAL_DEMO_MODE=true,
 * and only for the reserved `demo` / `DEMO2026` identifiers.
 */

const DEMO_TOKENS = new Set(['demo', 'demo-token', 'apex-pharma']);
const DEMO_PAY_CODES = new Set(['DEMO2026', 'PAYDEMO1', 'demo']);

function isDemoEnabled() {
  return process.env.NODE_ENV !== 'production' || process.env.PORTAL_DEMO_MODE === 'true';
}

function isDemoToken(token) {
  return isDemoEnabled() && DEMO_TOKENS.has(String(token || '').trim().toLowerCase());
}

function isDemoPayCode(code) {
  return isDemoEnabled() && DEMO_PAY_CODES.has(String(code || '').trim());
}

const demoOrders = [
  {
    id: 901,
    order_number: 'ORD-260188',
    current_stage: 'dispatched',
    status: 'dispatched',
    order_date: '2026-12-10',
    total_amount: 42800,
    bill_reference: 'INV-260142',
    item_count: 3,
    items: [
      { product_name: 'Utkal Antiseptic Solution', pack: '500 ml', batch_no: 'B-204', quantity: 40, unit_price: 420, line_total: 16800 },
      { product_name: 'DermaCare Herbal Lotion', pack: '200 ml', batch_no: 'B-198', quantity: 50, unit_price: 320, line_total: 16000 },
      { product_name: 'PainRelief Balm Concentrate', pack: '100 g', batch_no: 'B-211', quantity: 40, unit_price: 250, line_total: 10000 }
    ]
  },
  {
    id: 902,
    order_number: 'ORD-260194',
    current_stage: 'pending',
    status: 'pending',
    order_date: '2026-12-13',
    total_amount: 28450,
    bill_reference: null,
    item_count: 2,
    items: [
      { product_name: 'Utkal Antiseptic Solution', pack: '1 L', batch_no: 'B-209', quantity: 25, unit_price: 780, line_total: 19500 },
      { product_name: 'CoughEase Syrup', pack: '100 ml', batch_no: 'B-187', quantity: 50, unit_price: 179, line_total: 8950 }
    ]
  }
];

const demoConfirmedCodes = new Map();

function buildSvgQrDataUrl(label) {
  const safe = String(label || 'UPI').replace(/[^a-zA-Z0-9:_-]/g, '');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120" width="240" height="240">
    <rect width="120" height="120" fill="#ffffff"/>
    <rect x="10" y="10" width="28" height="28" fill="none" stroke="#111827" stroke-width="6"/>
    <rect x="18" y="18" width="12" height="12" fill="#111827"/>
    <rect x="82" y="10" width="28" height="28" fill="none" stroke="#111827" stroke-width="6"/>
    <rect x="90" y="18" width="12" height="12" fill="#111827"/>
    <rect x="10" y="82" width="28" height="28" fill="none" stroke="#111827" stroke-width="6"/>
    <rect x="18" y="90" width="12" height="12" fill="#111827"/>
    <rect x="48" y="14" width="8" height="8" fill="#111827"/>
    <rect x="62" y="18" width="10" height="10" fill="#111827"/>
    <rect x="46" y="46" width="28" height="28" rx="4" fill="#111827"/>
    <rect x="52" y="52" width="16" height="16" rx="2" fill="#ffffff"/>
    <rect x="56" y="56" width="8" height="8" fill="#10b981"/>
    <rect x="82" y="52" width="10" height="10" fill="#111827"/>
    <rect x="96" y="64" width="12" height="12" fill="#111827"/>
    <rect x="52" y="86" width="12" height="10" fill="#111827"/>
    <rect x="74" y="84" width="14" height="14" fill="#111827"/>
    <rect x="94" y="94" width="12" height="12" fill="#111827"/>
    <text x="60" y="116" text-anchor="middle" font-size="7" font-family="monospace" fill="#6b7280">${safe.slice(0, 18)}</text>
  </svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

function getDemoLedger() {
  return {
    customer: {
      id: 101,
      name: 'Apex Pharma Distributors (Demo)',
      phone: '+91 98765 43210',
      email: 'accounts@apexpharma.example',
      address: 'Plot 42, Pharma Industrial Estate, Cuttack, Odisha 753010',
      gstin: '21AABCA1234F1Z5',
      ledger_token: 'demo',
      opening_balance: 0,
      credit_limit: 500000,
      vip_tier: 'GOLD'
    },
    bills: [
      { id: 501, invoice_no: 'INV-260142', invoice_date: '2026-12-10', due_date: '2026-12-24', amount: 42800, grand_total: 42800, paid_amount: 0, status: 'unpaid', age_days: 4 },
      { id: 500, invoice_no: 'INV-260140', invoice_date: '2026-12-02', due_date: '2026-12-16', amount: 99700, grand_total: 99700, paid_amount: 0, status: 'unpaid', age_days: 12 },
      { id: 498, invoice_no: 'INV-260128', invoice_date: '2026-11-18', due_date: '2026-12-02', amount: 118500, grand_total: 118500, paid_amount: 118500, status: 'paid', age_days: 26 },
      { id: 495, invoice_no: 'INV-260115', invoice_date: '2026-11-01', due_date: '2026-11-15', amount: 86400, grand_total: 86400, paid_amount: 86400, status: 'paid', age_days: 43 }
    ],
    payments: [
      { id: 701, reference_number: 'UTR432198765412', payment_date: '2026-11-29', amount: 118500, type: 'PAYMENT', payment_medium: 'UPI' },
      { id: 700, reference_number: 'NEFT2611149981', payment_date: '2026-11-14', amount: 86400, type: 'PAYMENT', payment_medium: 'BANK_TRANSFER' },
      { id: 699, reference_number: 'CN-260019', payment_date: '2026-11-05', credit_amount: 4200, amount: 4200, type: 'CREDIT_NOTE', payment_medium: 'CREDIT_NOTE' }
    ],
    orders: demoOrders,
    bank_details: {
      company_name: 'Utkal Chemical Aushadhalaya',
      upi_id: '7749089400@hdfc',
      account_holder: 'MD FAIZAL',
      account_number: '50100673684509',
      ifsc: 'HDFC0000236',
      branch: 'CUTTACK - ODISHA',
      account_type: 'Current Account'
    },
    is_demo: true
  };
}

function getDemoCustomerItems() {
  return {
    customer_name: 'Apex Pharma Distributors (Demo)',
    catalog: [
      {
        id: 1,
        name: 'Utkal Antiseptic Solution',
        category: 'Antiseptics',
        classification: 'Gold',
        variant_id: 11,
        batch_id: 204,
        price: 420,
        variants: [
          { id: 11, unit: '500 ml', batch_id: 204, batch_no: 'B-204', mrp: 420, price: 420, exp_date: '2028-06-30', stock: 240 },
          { id: 12, unit: '1 L', batch_id: 209, batch_no: 'B-209', mrp: 780, price: 780, exp_date: '2028-09-30', stock: 120 },
          { id: 13, unit: '5 L', batch_id: 215, batch_no: 'B-215', mrp: 3450, price: 3450, exp_date: '2028-11-30', stock: 45 }
        ]
      },
      {
        id: 2,
        name: 'DermaCare Herbal Lotion',
        category: 'Topicals',
        classification: 'Non-Gold',
        variant_id: 21,
        batch_id: 198,
        price: 320,
        variants: [
          { id: 21, unit: '200 ml', batch_id: 198, batch_no: 'B-198', mrp: 320, price: 320, exp_date: '2028-03-31', stock: 180 },
          { id: 22, unit: '500 ml', batch_id: 199, batch_no: 'B-199', mrp: 690, price: 690, exp_date: '2028-04-30', stock: 95 }
        ]
      },
      {
        id: 3,
        name: 'PainRelief Balm Concentrate',
        category: 'Ointments',
        classification: 'Gold',
        variant_id: 31,
        batch_id: 211,
        price: 250,
        variants: [
          { id: 31, unit: '100 g', batch_id: 211, batch_no: 'B-211', mrp: 250, price: 250, exp_date: '2029-01-31', stock: 310 },
          { id: 32, unit: '500 g', batch_id: 212, batch_no: 'B-212', mrp: 1120, price: 1120, exp_date: '2029-01-31', stock: 64 }
        ]
      },
      {
        id: 4,
        name: 'CoughEase Herbal Syrup',
        category: 'Syrups',
        classification: 'Non-Gold',
        variant_id: 41,
        batch_id: 187,
        price: 179,
        variants: [
          { id: 41, unit: '100 ml', batch_id: 187, batch_no: 'B-187', mrp: 179, price: 179, exp_date: '2027-12-31', stock: 420 },
          { id: 42, unit: '200 ml', batch_id: 188, batch_no: 'B-188', mrp: 330, price: 330, exp_date: '2028-02-28', stock: 210 }
        ]
      }
    ],
    recent_items: [
      { product_id: 1, product_name: 'Utkal Antiseptic Solution', qty: 40, rate: 420, pack_value: '500 ml' },
      { product_id: 2, product_name: 'DermaCare Herbal Lotion', qty: 50, rate: 320, pack_value: '200 ml' }
    ],
    is_demo: true
  };
}

function submitDemoKioskOrder(body = {}) {
  const items = Array.isArray(body.items) ? body.items : [];
  if (items.length === 0) {
    return { status: 400, payload: { success: false, error: 'Order must contain at least one item' } };
  }
  const subtotal = items.reduce((sum, it) => sum + (Number(it.quantity || it.qty || 1) * Number(it.unit_price || it.price || 0)), 0);
  const discount = body.promo_code && String(body.promo_code).toUpperCase() === 'FIRST10' ? Math.round(subtotal * 0.1) : 0;
  const total = Math.max(0, subtotal - discount);
  const orderNo = `ORD-260${Math.floor(200 + Math.random() * 700)}`;

  demoOrders.unshift({
    id: Date.now(),
    order_number: orderNo,
    current_stage: 'pending',
    status: 'pending',
    order_date: new Date().toISOString().slice(0, 10),
    total_amount: total,
    bill_reference: null,
    item_count: items.length,
    items: items.map(it => ({
      product_name: it.product_name || 'Catalog Item',
      pack: it.unit || 'Standard',
      batch_no: it.batch_no || 'B-DEMO',
      quantity: Number(it.quantity || it.qty || 1),
      unit_price: Number(it.unit_price || it.price || 0),
      line_total: Number(it.quantity || it.qty || 1) * Number(it.unit_price || it.price || 0)
    }))
  });

  return {
    status: 201,
    payload: {
      success: true,
      order_number: orderNo,
      total_amount: total,
      discount_applied: discount,
      payment_code: 'DEMO2026',
      message: 'Demo order placed successfully',
      is_demo: true
    }
  };
}

function getDemoPaymentLink(code) {
  const cleanCode = String(code || 'DEMO2026');
  const confirmed = demoConfirmedCodes.get(cleanCode) || null;
  const amount = 142500;
  const upiId = '7749089400@hdfc';
  const company = 'Utkal Chemical Aushadhalaya';

  const t1Uri = `upi://pay?pa=${encodeURIComponent(upiId)}&pn=${encodeURIComponent(company)}&am=100000.00&cu=INR&tn=${encodeURIComponent(`PAY-${cleanCode}-P1`)}`;
  const t2Uri = `upi://pay?pa=${encodeURIComponent(upiId)}&pn=${encodeURIComponent(company)}&am=42500.00&cu=INR&tn=${encodeURIComponent(`PAY-${cleanCode}-P2`)}`;

  return {
    code: cleanCode,
    status: confirmed ? 'submitted' : 'active',
    amount,
    customer_name: 'Apex Pharma Distributors (Demo)',
    customer_token: 'demo',
    company_name: company,
    description: 'Statement Settlement (INV-260140 + INV-260142)',
    invoices: [
      { invoice_no: 'INV-260140', invoice_date: '2026-12-02', amount: 99700 },
      { invoice_no: 'INV-260142', invoice_date: '2026-12-10', amount: 42800 }
    ],
    is_split: true,
    tranches: [
      { part: 1, total_parts: 2, amount: 100000, note: `PAY-${cleanCode}-P1`, upi_uri: t1Uri, qr_data_url: buildSvgQrDataUrl(`${cleanCode}-P1`) },
      { part: 2, total_parts: 2, amount: 42500, note: `PAY-${cleanCode}-P2`, upi_uri: t2Uri, qr_data_url: buildSvgQrDataUrl(`${cleanCode}-P2`) }
    ],
    bank_details: {
      account_holder: 'MD FAIZAL',
      account_number: '50100673684509',
      ifsc: 'HDFC0000236',
      branch: 'CUTTACK - ODISHA',
      upi_id: upiId,
      account_type: 'Current Account'
    },
    confirmation: confirmed,
    is_demo: true
  };
}

function confirmDemoPayment(code, body = {}) {
  const cleanCode = String(code || 'DEMO2026');
  const record = {
    utr: body.utr || (Array.isArray(body.utrs) ? body.utrs.join(', ') : 'UTR-DEMO-0001'),
    amount_claimed: Number(body.amount || 142500),
    payer_name: body.payer_name || 'Apex Pharma Distributors',
    notes: body.notes || '',
    submitted_at: new Date().toISOString()
  };
  demoConfirmedCodes.set(cleanCode, record);
  return {
    success: true,
    status: 'submitted',
    code: cleanCode,
    confirmation: record,
    message: 'Remittance reference recorded (Demo)',
    is_demo: true
  };
}

module.exports = {
  isDemoToken,
  isDemoPayCode,
  getDemoLedger,
  getDemoCustomerItems,
  submitDemoKioskOrder,
  getDemoPaymentLink,
  confirmDemoPayment
};
