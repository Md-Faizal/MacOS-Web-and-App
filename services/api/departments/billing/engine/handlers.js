// @ts-nocheck
const BillCalculator = require('../../../../../apps/web-desktop/shared/bill-calculator');
const calculator = require('../../../core/billing/calculator');
const billingDepartment = require('../service');
const { getOrCreateCustomerLedgerToken, generateLedgerToken } = require('../../../core/billing/ledger-token');
const { encryptInvoiceLedgerReference } = require('../../../core/billing/invoice-ledger-ref');
const dataBus = require('../../../core/sync/data-bus');
const { findLinkedOrderDetails } = require('./invoice-order-details');
const paymentGatewayService = require('../../../core/billing/payment-gateway-service');
const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const sharp = require('sharp');

// Detect whether this system uses 'python3' or 'python'
// Ubuntu/Linux uses python3; Windows uses python
function getPythonCmd() {
  if (process.env.PYTHON_PATH) return process.env.PYTHON_PATH;
  if (process.env.PYTHON_CMD) return process.env.PYTHON_CMD;
  try {
    execSync('python3 --version', { stdio: 'ignore' });
    return 'python3';
  } catch {
    return 'python';
  }
}
const PYTHON_CMD = getPythonCmd();

function settingEnabled(value) {
  return ['true', '1', 'yes'].includes(String(value || '').trim().toLowerCase());
}

function usesAutoDigitalSignature(appSettings) {
  const configuredMode = String(appSettings.document_signature_mode || '').trim().toLowerCase();
  if (configuredMode === 'auto_digital') return true;
  if (configuredMode === 'traditional') return false;

  const legacyClassic = settingEnabled(appSettings.invoice_authority_sign_no_qr)
    || settingEnabled(appSettings.invoice_classic_signature_mode)
    || ['classic', 'usual'].includes(String(appSettings.invoice_signature_layout || '').trim().toLowerCase());
  return !legacyClassic && settingEnabled(appSettings.invoice_auto_sign_disclaimer);
}

function usesProprietorSignature(appSettings) {
  if (settingEnabled(appSettings.document_proprietor_signature_preference_set)) {
    return settingEnabled(appSettings.document_use_proprietor_signature);
  }
  return Boolean(String(appSettings.proprietor_signature_data || '').trim());
}

async function prepareProprietorSignature(appSettings) {
  delete appSettings.proprietor_signature_jpeg_base64;
  if (!usesProprietorSignature(appSettings)
    || usesAutoDigitalSignature(appSettings)
    || !appSettings.proprietor_signature_data) {
    return;
  }

  const signatureData = String(appSettings.proprietor_signature_data).trim();
  const base64 = signatureData.includes(',')
    ? signatureData.slice(signatureData.indexOf(',') + 1)
    : signatureData;
  if (!base64 || base64.length > 14_000_000) {
    throw new Error('Saved proprietor signature image is empty or exceeds the PDF image size limit.');
  }

  try {
    const image = Buffer.from(base64, 'base64');
    if (!image.length) throw new Error('Image data is empty.');
    const jpeg = await sharp(image)
      .flatten({ background: { r: 255, g: 255, b: 255 } })
      .jpeg({ quality: 90 })
      .toBuffer();
    appSettings.proprietor_signature_jpeg_base64 = jpeg.toString('base64');
  } catch (error) {
    throw new Error(`Could not prepare the saved proprietor signature image: ${error.message}`);
  }
}

// Helper to format date as "dd-mm-yyyy"
function formatDateStr(dateStr) {
  const date = dateStr ? new Date(dateStr) : new Date();
  const day = String(date.getDate()).padStart(2, '0');
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const year = date.getFullYear();
  return `${day}-${month}-${year}`;
}

function formatEstimatePack(product) {
  const value = product.pack_value ?? product.pack_size_value;
  const type = String(product.pack_type ?? product.pack_size_type ?? '').trim();
  const hasValue = value !== undefined && value !== null && String(value).trim() !== '';
  if (hasValue && type) {
    const numericValue = Number(value);
    return `${Number.isFinite(numericValue) ? Math.trunc(numericValue) : String(value).trim()} ${type}`;
  }

  const pack = String(product.pack || '').trim();
  const match = pack.match(/^(-?(?:\d+(?:\.\d*)?|\.\d+))\s+(.+)$/);
  if (!match) return pack;

  const numericValue = Number(match[1]);
  const formattedValue = Number.isFinite(numericValue) ? Math.trunc(numericValue) : match[1];
  return `${formattedValue} ${match[2].trim()}`;
}

// Helper to get temp directory
function getTempDir() {
  const tempDir = path.join(os.tmpdir(), 'macos-invoices');
  if (!fs.existsSync(tempDir)) {
    fs.mkdirSync(tempDir, { recursive: true });
  }
  return tempDir;
}

// Helper to get correct database path for dev and production
function getDatabasePath() {
  const candidates = [
    process.env.DB_PATH,
    path.join(__dirname, '../../../../../database/MacOS.db'),
    path.join(process.cwd(), 'database/MacOS.db'),
    '/app/database/MacOS.db'
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  return path.join(__dirname, '../../../../../database/MacOS.db');
}

// Helper to get correct tools/python path for dev and production
function getScriptsPath(scriptName) {
  const candidates = [
    process.env.TOOLS_PYTHON_DIR ? path.join(process.env.TOOLS_PYTHON_DIR, scriptName) : null,
    path.join(__dirname, '../../../../../tools/python', scriptName),
    path.join(process.cwd(), 'tools/python', scriptName),
    path.join('/app/tools/python', scriptName)
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  return path.join(__dirname, '../../../../../tools/python', scriptName);
}

// Generate QR-complete invoice PDFs using native Rust SuiteCore WebAssembly engine.
async function generateInvoicePDF(dbPath, invoiceNo, duplex = null, mode = "print") {
  try {
    if (!fs.existsSync(dbPath)) throw new Error(`Database not found at: ${dbPath}`);
    const tempDir = getTempDir();
    const pdfPath = path.join(tempDir, `invoice-${invoiceNo}-${Date.now()}.pdf`);

    const SuiteCoreBridge = require(path.resolve(__dirname, '../../../../../apps/web-desktop/shared/suite_core_bridge.js'));
    if (!SuiteCoreBridge || !SuiteCoreBridge.isWasmLoaded()) {
      throw new Error('[Billing] WebAssembly core (suite_core.wasm) not loaded for invoice generation.');
    }

    const Database = require('better-sqlite3');
    const invoiceDb = new Database(dbPath);

    let renderData;
    try {
      const invRow = invoiceDb.prepare(`
        SELECT 
          i.id,
          i.invoice_no, 
          COALESCE(i.invoice_date, i.created_at) as invoice_date, 
          i.due_date, 
          c.name as party_name, 
          COALESCE(c.address, '') as address, 
          COALESCE(c.phone, '') as phone, 
          COALESCE(c.licence_no, '') as licence_no, 
          COALESCE(c.pan, '') as pan, 
          COALESCE(c.gstin, '') as gstin,
          c.id as customer_id,
          c.ledger_token as customer_ledger_token,
          i.customer_id as i_customer_id,
          i.total_amount, 
          i.total_discount, 
          (i.total_gst * 0.5) as total_sgst, 
          (i.total_gst * 0.5) as total_cgst, 
          i.round_off, 
          i.grand_total,
          i.previous_due
        FROM invoices i
        JOIN contacts c ON i.customer_id = c.id
        WHERE i.invoice_no = ? OR i.id = ? OR CAST(i.id AS TEXT) = ?
      `).get(String(invoiceNo), Number(invoiceNo) || 0, String(invoiceNo));

      if (!invRow) throw new Error(`Invoice not found: ${invoiceNo}`);
      const linkedOrderDetails = findLinkedOrderDetails(invoiceDb, invRow.customer_id, invRow.invoice_no);

      const ledgerToken = getOrCreateCustomerLedgerToken(invoiceDb, invRow.customer_id);
      if (!ledgerToken) throw new Error('Unable to create a customer ledger access token for this invoice.');
      const invoiceLedgerRef = encryptInvoiceLedgerReference(invRow.customer_id, invRow.id);

      const items = invoiceDb.prepare(`
        SELECT 
          p.name, 
          COALESCE(NULLIF(p.hsn_code, ''), '30049011') as hsn, 
          '' as mfg, 
          COALESCE(CAST(CAST(ii.pack_value AS REAL) AS INTEGER) || ' ' || ii.pack_type, '') as pack, 
          ii.batch_no, 
          COALESCE(NULLIF(TRIM(ii.exp_date), ''), b.exp_date) as exp_date,
          ii.qty, 
          ii.free,
          ii.mrp, 
          ii.rate, 
          ii.amount, 
          ii.discount_1_percent as dis1, 
          ii.discount_2_percent as dis2,
          (ii.gst_percent / 2.0) as sgst_per, 
          ii.sgst_amount as sgst_val,
          (ii.gst_percent / 2.0) as cgst_per, 
          ii.cgst_amount as cgst_val,
          ii.final_amount as final_amt,
          0 as is_gold
        FROM invoice_items ii
        JOIN products p ON ii.product_id = p.id
        LEFT JOIN batches b ON ii.batch_id = b.id
        WHERE ii.invoice_id = ?
        ORDER BY ii.id ASC
      `).all(invRow.id);

      const app_settings = {};
      try {
        const rows = invoiceDb.prepare('SELECT setting_key, setting_value FROM app_settings').all();
        for (const r of rows) {
          if (r.setting_key) app_settings[r.setting_key] = String(r.setting_value ?? '');
        }
      } catch (e) {
        // app_settings optional fallback
      }

      let duplexPrint = true;
      if (duplex !== null && duplex !== undefined && duplex !== '') {
        duplexPrint = String(duplex).toLowerCase() === 'true' || String(duplex).toLowerCase() === '1' || String(duplex).toLowerCase() === 'yes';
      } else if (app_settings['invoice_duplex_print'] !== undefined) {
        duplexPrint = String(app_settings['invoice_duplex_print']).toLowerCase() === 'true' || String(app_settings['invoice_duplex_print']).toLowerCase() === '1' || String(app_settings['invoice_duplex_print']).toLowerCase() === 'yes';
      }

      const exportMode = String(mode).toLowerCase() === 'export';

      renderData = {
        ...invRow,
        order_no: linkedOrderDetails?.order_no || null,
        order_date: linkedOrderDetails?.order_date || null,
        lr_no: linkedOrderDetails?.lr_no || null,
        lr_date: linkedOrderDetails?.lr_date || null,
        transport: linkedOrderDetails?.transport || null,
        cases: linkedOrderDetails?.cases ?? null,
        products: items || [],
        duplex_print: duplexPrint,
        export_mode: exportMode,
        app_settings,
        customer_ledger_token: ledgerToken,
        invoice_ledger_ref: invoiceLedgerRef,
      };
    } finally {
      invoiceDb.close();
    }

    await prepareProprietorSignature(renderData.app_settings);
    const res = SuiteCoreBridge.renderInvoicePdf(renderData);
    if (!res || !res.success || !res.pdf_base64) {
      throw new Error(`Rust invoice rendering failed: ${res ? res.error : 'Unknown error'}`);
    }

    fs.writeFileSync(pdfPath, Buffer.from(res.pdf_base64, 'base64'));
    return pdfPath;
  } catch (error) {
    console.error(`PDF generation failed: ${error.message}`);
    throw error;
  }
}

// Generate QR-complete Estimate / Quotation PDFs using native Rust SuiteCore WebAssembly engine.
async function generateEstimatePDF(dbPath, estimatePayload, duplex = null, mode = "print") {
  try {
    const tempDir = getTempDir();
    const estNo = estimatePayload.estimate_no || `EST-${Date.now()}`;
    const sanitizedNo = String(estNo).replace(/[^a-zA-Z0-9_-]/g, '_');
    const pdfPath = path.join(tempDir, `estimate-${sanitizedNo}-${Date.now()}.pdf`);

    const SuiteCoreBridge = require(path.resolve(__dirname, '../../../../../apps/web-desktop/shared/suite_core_bridge.js'));
    if (!SuiteCoreBridge || !SuiteCoreBridge.isWasmLoaded()) {
      throw new Error('[Billing] WebAssembly core (suite_core.wasm) not loaded for estimate generation.');
    }

    const app_settings = {};
    let customer_ledger_token = null;

    if (fs.existsSync(dbPath)) {
      const Database = require('better-sqlite3');
      const invoiceDb = new Database(dbPath);
      try {
        const rows = invoiceDb.prepare('SELECT setting_key, setting_value FROM app_settings').all();
        for (const r of rows) {
          if (r.setting_key) app_settings[r.setting_key] = String(r.setting_value ?? '');
        }
        if (estimatePayload.customer_id) {
          try {
            customer_ledger_token = getOrCreateCustomerLedgerToken(invoiceDb, estimatePayload.customer_id);
          } catch (tokErr) {
            console.warn('[Billing] Unable to generate customer ledger token for estimate:', tokErr.message);
          }
        }
      } catch (dbErr) {
        console.warn('[Billing] Warning reading app_settings for estimate:', dbErr.message);
      } finally {
        invoiceDb.close();
      }
    }

    let duplexPrint = false;
    if (duplex !== null && duplex !== undefined && duplex !== '') {
      duplexPrint = String(duplex).toLowerCase() === 'true' || String(duplex).toLowerCase() === '1' || String(duplex).toLowerCase() === 'yes';
    } else if (estimatePayload.duplex_print !== undefined) {
      duplexPrint = estimatePayload.duplex_print === true || Number(estimatePayload.duplex_print) === 1;
    }

    const exportMode = String(mode).toLowerCase() === 'export';

    const products = (estimatePayload.products || []).map((p) => ({
      name: String(p.name || ''),
      hsn: String(p.hsn || p.hsn_code || '30049011'),
      mfg: String(p.mfg || ''),
      pack: formatEstimatePack(p),
      batch_no: String(p.batch_no || p.batch || 'EST-BATCH'),
      exp_date: String(p.exp_date || p.expiry || ''),
      qty: Number(p.qty) || 0,
      free: Number(p.free) || 0,
      mrp: Number(p.mrp) || 0,
      rate: Number(p.rate) || 0,
      amount: Number(p.amount) || 0,
      dis1: Number(p.dis1 ?? p.discount_1_percent ?? p.discount ?? 0),
      dis2: Number(p.dis2 ?? p.discount_2_percent ?? 0),
      sgst_per: Number(p.sgst_per ?? (p.gst_percent ? p.gst_percent / 2 : 0)),
      sgst_val: Number(p.sgst_val ?? (p.sgst_amount || 0)),
      cgst_per: Number(p.cgst_per ?? (p.gst_percent ? p.gst_percent / 2 : 0)),
      cgst_val: Number(p.cgst_val ?? (p.cgst_amount || 0)),
      final_amt: Number(p.final_amt ?? p.final_amount ?? p.amount ?? 0),
      is_gold: Number(p.is_gold) || 0,
    }));

    const renderData = {
      estimate_no: String(estNo),
      estimate_date: estimatePayload.estimate_date || formatDateStr(new Date()),
      valid_until: estimatePayload.valid_until || null,
      subject: String(estimatePayload.subject || ''),
      party_name: String(estimatePayload.party_name || 'Walk-in Customer'),
      address: String(estimatePayload.address || ''),
      phone: String(estimatePayload.phone || ''),
      licence_no: String(estimatePayload.licence_no || ''),
      pan: String(estimatePayload.pan || ''),
      gstin: String(estimatePayload.gstin || ''),
      products,
      total_amount: Number(estimatePayload.total_amount) || 0,
      total_discount: Number(estimatePayload.total_discount) || 0,
      total_sgst: Number(estimatePayload.total_sgst) || 0,
      total_cgst: Number(estimatePayload.total_cgst) || 0,
      round_off: Number(estimatePayload.round_off) || 0,
      grand_total: Number(estimatePayload.grand_total) || 0,
      duplex_print: duplexPrint,
      export_mode: exportMode,
      customer_id: estimatePayload.customer_id ? Number(estimatePayload.customer_id) : null,
      customer_ledger_token: customer_ledger_token,
      app_settings,
      terms: Array.isArray(estimatePayload.terms) ? estimatePayload.terms.map(String) : [],
    };

    await prepareProprietorSignature(renderData.app_settings);
    const res = SuiteCoreBridge.renderEstimatePdf(renderData);
    if (!res || !res.success || !res.pdf_base64) {
      throw new Error(`Rust estimate rendering failed: ${res ? res.error : 'Unknown error'}`);
    }

    fs.writeFileSync(pdfPath, Buffer.from(res.pdf_base64, 'base64'));
    return pdfPath;
  } catch (error) {
    console.error(`Estimate PDF generation failed: ${error.message}`);
    throw error;
  }
}

// Generate Payment Receipt & Credit Note PDFs using native Rust SuiteCore WebAssembly engine.
function generatePaymentPDF(dbPath, paymentId, options = {}) {
  try {
    if (!fs.existsSync(dbPath)) throw new Error(`Database not found at: ${dbPath}`);
    const tempDir = getTempDir();
    const pdfPath = path.join(tempDir, `payment-${paymentId}-${Date.now()}.pdf`);

    const SuiteCoreBridge = require(path.resolve(__dirname, '../../../../../apps/web-desktop/shared/suite_core_bridge.js'));
    if (!SuiteCoreBridge || !SuiteCoreBridge.isWasmLoaded()) {
      throw new Error('[Billing] WebAssembly core (suite_core.wasm) not loaded for payment PDF generation.');
    }

    const exportMode = options && options.export_mode !== undefined ? Boolean(options.export_mode) : true;

    const Database = require('better-sqlite3');
    const db = new Database(dbPath, { readonly: true });

    let renderData;
    try {
      const payment = db.prepare(`
        SELECT 
          p.id,
          p.customer_id,
          p.type,
          p.amount,
          p.credit_amount,
          p.payment_medium,
          p.reference_number,
          COALESCE(p.payment_date, p.created_at) as payment_date,
          p.invoice_id,
          p.notes,
          p.reason,
          c.name as customer_name,
          COALESCE(c.gstin, '') as customer_gstin,
          COALESCE(c.licence_no, '') as customer_licence_no,
          COALESCE(c.pan, '') as customer_pan,
          COALESCE(c.phone, '') as customer_phone,
          COALESCE(c.address, '') as customer_address,
          c.ledger_token as customer_ledger_token
        FROM payments p
        LEFT JOIN contacts c ON p.customer_id = c.id
        WHERE p.id = ? OR CAST(p.id AS TEXT) = ?
      `).get(paymentId, String(paymentId));

      if (!payment) throw new Error(`Payment not found: ${paymentId}`);

      const isCreditNote = payment.type === 'CREDIT_NOTE';
      const voucher_type = isCreditNote ? 'credit_note' : 'payment_receipt';
      const amount = isCreditNote ? (Number(payment.credit_amount) || 0) : (Number(payment.amount) || 0);
      const payment_method = payment.payment_medium || (isCreditNote ? 'Credit Adjustment' : 'Cash');
      const remarks = (payment.notes || payment.reason || '').trim() || null;

      let linked_invoice_no = null;
      let linked_invoice_amount = null;
      if (payment.invoice_id) {
        try {
          const inv = db.prepare('SELECT invoice_no, grand_total FROM invoices WHERE id = ?').get(payment.invoice_id);
          if (inv) {
            linked_invoice_no = inv.invoice_no;
            linked_invoice_amount = inv.grand_total;
          }
        } catch (_) { }
      }

      // Authoritative Ledger Statement Calculation (matches Customer Ledger exactly)
      let current_outstanding_due = null;
      let account_status = null;
      let aging_days = null;
      let due_percentage = null;
      let settlement_percentage = null;
      let total_billed_amount = null;
      let total_settled_amount = null;
      let overdue_since_date = null;
      let due_bills = [];

      if (payment.customer_id) {
        try {
          const calculator = require('../../../core/billing/calculator');
          const statement = calculator.calculateCustomerStatement(db, payment.customer_id);
          if (statement && statement.success) {
            const currentDue = Number(statement.customer?.current_due ?? statement.summary?.current_due ?? 0);
            current_outstanding_due = currentDue;
            account_status = currentDue > 0.01 ? 'DUE' : (currentDue < -0.01 ? 'ADVANCE' : 'SETTLED');

            // Extract unsettled bills with remaining amounts and days passed
            const rawBills = statement.bills || [];
            due_bills = rawBills
              .filter(b => !b.settled && Number(b.remaining_amount || 0) > 0.01)
              .sort((a, b) => new Date(a.invoice_date || a.created_at) - new Date(b.invoice_date || b.created_at))
              .map(b => {
                const bDate = b.invoice_date ? String(b.invoice_date).slice(0, 10) : '';
                let daysPassed = Number(b.days_overdue || b.settlement_days || 0);
                if (!daysPassed && bDate) {
                  const diffMs = Date.now() - new Date(bDate).getTime();
                  daysPassed = Math.max(0, Math.floor(diffMs / (1000 * 60 * 60 * 24)));
                }
                return {
                  invoice_no: b.invoice_no || `BILL-${b.id}`,
                  date: bDate,
                  amount: Number(b.amount || b.grand_total || 0),
                  due_amount: Number(b.remaining_amount || 0),
                  status: b.status || (Number(b.remaining_amount || 0) < Number(b.amount || b.grand_total || 0) ? 'PARTIAL' : 'UNPAID'),
                  days_overdue: daysPassed,
                };
              });

            if (due_bills.length > 0) {
              overdue_since_date = due_bills[0].date;
            }

            // Aging days from overdue bills or oldest unsettled bill
            if (due_bills.length > 0) {
              const maxOverdue = Math.max(...rawBills.filter(b => !b.settled).map(b => Number(b.days_overdue || b.settlement_days || 0)), 0);
              aging_days = Math.max(0, maxOverdue);
            } else {
              aging_days = 0;
            }

            // Active cycle settlement: Current payment + remaining due (gamifies active debt clearance)
            const pmtAmt = amount > 0 ? amount : 0;
            const activeCycleTotal = currentDue > 0.001 ? Number((pmtAmt + currentDue).toFixed(2)) : pmtAmt;
            total_billed_amount = activeCycleTotal > 0 ? activeCycleTotal : pmtAmt;
            total_settled_amount = pmtAmt;

            if (activeCycleTotal > 0 && currentDue > 0) {
              due_percentage = Math.min(100, Math.max(0, (currentDue / activeCycleTotal) * 100));
            } else {
              due_percentage = 0;
            }

            if (currentDue <= 0.001) {
              settlement_percentage = 100.0;
            } else if (activeCycleTotal > 0) {
              settlement_percentage = Math.max(0, Math.min(100, Number(((pmtAmt / activeCycleTotal) * 100).toFixed(1))));
            } else {
              settlement_percentage = 0.0;
            }

            // If linked_invoice_no is not explicitly set, see if notes mention an invoice
            if (!linked_invoice_no && payment.notes) {
              const match = payment.notes.match(/(?:INV(?:OICE)?|BILL)[#\s:-]*([A-Z0-9\/-]+)/i);
              if (match) {
                linked_invoice_no = match[1];
              }
            }
          }
        } catch (calcErr) {
          console.warn('[Billing] Fallback statement calculation for payment PDF:', calcErr.message);
          const contact = db.prepare('SELECT opening_balance FROM contacts WHERE id = ?').get(payment.customer_id);
          const opBal = Number((contact && contact.opening_balance) || 0);
          const invSum = db.prepare('SELECT COALESCE(SUM(grand_total), 0) as total FROM invoices WHERE customer_id = ?').get(payment.customer_id);
          const paySum = db.prepare(`
            SELECT 
              COALESCE(SUM(CASE WHEN type = 'PAYMENT' THEN amount ELSE 0 END), 0) as payments,
              COALESCE(SUM(CASE WHEN type = 'CREDIT_NOTE' THEN credit_amount ELSE 0 END), 0) as credits
            FROM payments WHERE customer_id = ?
          `).get(payment.customer_id);
          const debit = opBal + ((invSum && invSum.total) || 0);
          const credit = ((paySum && paySum.payments) || 0) + ((paySum && paySum.credits) || 0);
          const due = debit - credit;
          current_outstanding_due = due;
          account_status = due > 0.01 ? 'DUE' : (due < -0.01 ? 'ADVANCE' : 'SETTLED');
          aging_days = 0;
          const pmtAmt = amount > 0 ? amount : 0;
          const activeCycleTotal = due > 0.01 ? Number((pmtAmt + due).toFixed(2)) : pmtAmt;
          total_billed_amount = activeCycleTotal > 0 ? activeCycleTotal : pmtAmt;
          total_settled_amount = pmtAmt;
          due_percentage = activeCycleTotal > 0 && due > 0 ? Math.min(100, Math.max(0, (due / activeCycleTotal) * 100)) : 0;
          settlement_percentage = due <= 0.001 ? 100.0 : (activeCycleTotal > 0 ? Number(((pmtAmt / activeCycleTotal) * 100).toFixed(1)) : 0.0);
        }
      }

      const app_settings = {};
      try {
        const rows = db.prepare('SELECT setting_key, setting_value FROM app_settings').all();
        for (const r of rows) {
          if (r.setting_key) app_settings[r.setting_key] = String(r.setting_value ?? '');
        }
      } catch (_) { }

      renderData = {
        voucher_type,
        reference_number: payment.reference_number || (isCreditNote ? `CREDIT-${payment.id}` : `PAY-${payment.id}`),
        payment_date: payment.payment_date || new Date().toISOString().slice(0, 10),
        customer_name: payment.customer_name || 'N/A',
        customer_gstin: payment.customer_gstin,
        customer_licence_no: payment.customer_licence_no,
        customer_pan: payment.customer_pan,
        customer_phone: payment.customer_phone,
        customer_address: payment.customer_address,
        amount,
        payment_method,
        linked_invoice_no,
        linked_invoice_amount,
        current_outstanding_due,
        account_status,
        aging_days,
        due_percentage,
        settlement_percentage,
        total_billed_amount,
        total_settled_amount,
        overdue_since_date,
        export_mode: exportMode,
        due_bills,
        remarks,
        customer_ledger_token: payment.customer_ledger_token,
        customer_id: payment.customer_id,
        app_settings,
      };
    } finally {
      db.close();
    }

    const res = SuiteCoreBridge.renderPaymentPdf(renderData);
    if (!res || !res.success || !res.pdf_base64) {
      throw new Error(`Rust payment voucher rendering failed: ${res ? res.error : 'Unknown error'}`);
    }

    fs.writeFileSync(pdfPath, Buffer.from(res.pdf_base64, 'base64'));
    return pdfPath;
  } catch (error) {
    console.error(`Payment PDF generation failed: ${error.message}`);
    throw error;
  }
}

// Generate opening balance PDF using native Rust SuiteCore WebAssembly engine.
function generateOpeningBalancePDF(dbPath, customerName, options = {}) {
  try {
    if (!fs.existsSync(dbPath)) throw new Error(`Database not found at: ${dbPath}`);
    const tempDir = getTempDir();
    const sanitizedName = customerName.replace(/[\s\/\\:*?"<>|]+/g, '-');
    const pdfPath = path.join(tempDir, `opening-balance-${sanitizedName}-${Date.now()}.pdf`);

    const SuiteCoreBridge = require(path.resolve(__dirname, '../../../../../apps/web-desktop/shared/suite_core_bridge.js'));
    if (!SuiteCoreBridge || !SuiteCoreBridge.isWasmLoaded()) {
      throw new Error('[Billing] WebAssembly core (suite_core.wasm) not loaded for opening balance PDF generation.');
    }

    const exportMode = options && options.export_mode !== undefined ? Boolean(options.export_mode) : true;

    const Database = require('better-sqlite3');
    const db = new Database(dbPath, { readonly: true });

    let renderData;
    try {
      const contact = db.prepare(`
        SELECT 
          id, name, opening_balance,
          COALESCE(gstin, '') as gstin,
          COALESCE(licence_no, '') as licence_no,
          COALESCE(pan, '') as pan,
          COALESCE(phone, '') as phone,
          COALESCE(address, '') as address,
          ledger_token
        FROM contacts
        WHERE name = ?
      `).get(customerName);

      if (!contact) throw new Error(`Customer not found: ${customerName}`);

      const app_settings = {};
      try {
        const rows = db.prepare('SELECT setting_key, setting_value FROM app_settings').all();
        for (const r of rows) {
          if (r.setting_key) app_settings[r.setting_key] = String(r.setting_value ?? '');
        }
      } catch (_) { }

      renderData = {
        voucher_type: 'opening_balance',
        reference_number: 'OPENING-BALANCE',
        payment_date: new Date().toISOString().slice(0, 10),
        customer_name: contact.name,
        customer_gstin: contact.gstin,
        customer_licence_no: contact.licence_no,
        customer_pan: contact.pan,
        customer_phone: contact.phone,
        customer_address: contact.address,
        amount: Number(contact.opening_balance) || 0,
        payment_method: 'Carryover Balance',
        linked_invoice_no: null,
        linked_invoice_amount: null,
        current_outstanding_due: Number(contact.opening_balance) || 0,
        account_status: 'CARRYOVER',
        aging_days: 0,
        due_percentage: 100.0,
        settlement_percentage: 0.0,
        export_mode: exportMode,
        due_bills: [],
        remarks: 'Opening ledger balance carried over to system.',
        customer_ledger_token: contact.ledger_token,
        customer_id: contact.id,
        app_settings,
      };
    } finally {
      db.close();
    }

    const res = SuiteCoreBridge.renderPaymentPdf(renderData);
    if (!res || !res.success || !res.pdf_base64) {
      throw new Error(`Rust opening balance rendering failed: ${res ? res.error : 'Unknown error'}`);
    }

    fs.writeFileSync(pdfPath, Buffer.from(res.pdf_base64, 'base64'));
    return pdfPath;
  } catch (error) {
    console.error(`Opening balance PDF generation failed: ${error.message}`);
    throw error;
  }
}

// Helper to convert PDF to JPG
function convertPDFToJPG(pdfPath) {
  try {
    const tempDir = getTempDir();
    const jpgPath = path.join(tempDir, `invoice-${Date.now()}.jpg`);
    const pythonScript = getScriptsPath('pdf-to-jpg.py');

    // Verify files exist
    if (!fs.existsSync(pdfPath)) {
      throw new Error(`PDF not found at: ${pdfPath}`);
    }
    if (!fs.existsSync(pythonScript)) {
      throw new Error(`Python script not found at: ${pythonScript}`);
    }

    // Call Python script with error capture
    const cmd = `${PYTHON_CMD} "${pythonScript}" --pdf "${pdfPath}" --out "${jpgPath}" --dpi 150 --quality 90`;
    let output, error;

    try {
      output = execSync(cmd, { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (execError) {
      error = execError;
      const stderr = execError.stderr ? execError.stderr.toString() : '';
      const stdout = execError.stdout ? execError.stdout.toString() : '';
      console.error(`Python script error - exit code ${execError.status}:`);
      console.error('STDERR:', stderr);
      console.error('STDOUT:', stdout);
      console.error('Command:', cmd);
      throw new Error(`Python execution failed (${execError.status}): ${stderr || stdout || execError.message}`);
    }

    if (!fs.existsSync(jpgPath)) {
      throw new Error(`JPG file was not created at ${jpgPath}. Script output: ${output}`);
    }

    return jpgPath;
  } catch (error) {
    console.error(`JPG conversion failed: ${error.message}`);
    throw error;
  }
}

// Helper to calculate annual serial number for a customer (calendar year)
function getAnnualSerialNumber(db, invoiceId) {
  try {
    // 1. Get the current invoice details
    const currentInvoice = db.prepare(`
      SELECT customer_id, COALESCE(invoice_date, created_at) as effective_date, id
      FROM invoices WHERE id = ?
    `).get(invoiceId);

    if (!currentInvoice) return 1;

    // 2. Extract year from effective date
    const date = new Date(currentInvoice.effective_date);
    const year = date.getFullYear();
    const startOfYear = `${year}-01-01 00:00:00`;
    const endOfYear = `${year}-12-31 23:59:59`;

    // 3. Count invoices for this customer in this calendar year up to this invoice
    // Logic: earlier date OR (same date AND earlier/same id)
    const result = db.prepare(`
      SELECT COUNT(*) as serial
      FROM invoices
      WHERE customer_id = ? 
      AND COALESCE(invoice_date, created_at) >= ? 
      AND COALESCE(invoice_date, created_at) <= ?
      AND (
        COALESCE(invoice_date, created_at) < ? 
        OR (COALESCE(invoice_date, created_at) = ? AND id <= ?)
      )
    `).get(
      currentInvoice.customer_id,
      startOfYear,
      endOfYear,
      currentInvoice.effective_date,
      currentInvoice.effective_date,
      currentInvoice.id
    );

    return result ? result.serial : 1;
  } catch (err) {
    console.error('Error calculating annual serial number:', err);
    return 1;
  }
}

const createActivityLogger = require('../../../core/audit/activity-logger');
const { buildDashboardMetricsResponse, buildCustomerStatementResponse } = require('../../../shared/api/billing-contract');

module.exports = function (db) {
  const activityLogger = createActivityLogger(db);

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

  function getEstimateById(id) {
    const estimate = db.prepare('SELECT * FROM estimates WHERE id = ?').get(id);
    if (!estimate) return null;
    const { products_json, terms_json, ...record } = estimate;
    return {
      ...record,
      products: JSON.parse(products_json),
      terms: JSON.parse(terms_json || '[]')
    };
  }

  function canAccessEstimate(req, estimate) {
    if (req.user?.role !== 'worker') return true;
    if (estimate.customer_id) return isCustomerAccessible(req, estimate.customer_id);
    const userId = req.user.id || req.user.userId;
    return Boolean(userId && String(estimate.created_by_user_id) === String(userId));
  }

  function generateEstimateNumber(dateValue) {
    const dateString = String(dateValue || '');
    const date = dateValue && !Number.isNaN(new Date(dateValue).getTime())
      ? new Date(dateValue)
      : new Date();
    const year = /^\d{4}/.test(dateString) ? Number(dateString.slice(0, 4)) : date.getFullYear();
    const yearSuffix = String(year).slice(-2);
    const prefix = `EST-${yearSuffix}`;
    const rows = db.prepare('SELECT estimate_no FROM estimates WHERE estimate_no LIKE ?').all(`${prefix}%`);
    const maxSequence = rows.reduce((max, row) => {
      const match = String(row.estimate_no || '').match(new RegExp(`^${prefix}(\\d+)$`));
      return match ? Math.max(max, Number(match[1])) : max;
    }, 0);
    return `${prefix}${String(maxSequence + 1).padStart(4, '0')}`;
  }

  function getDefaultEstimateValidityDate() {
    const date = new Date();
    date.setDate(date.getDate() + 7);
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  }

  function prepareEstimate(req, existing = null) {
    const payload = req.body || {};
    const customerId = Object.prototype.hasOwnProperty.call(payload, 'customer_id')
      ? payload.customer_id
      : existing?.customer_id;
    let customer = null;
    if (customerId !== null && customerId !== undefined && customerId !== '') {
      const parsedId = Number(customerId);
      if (!Number.isSafeInteger(parsedId) || parsedId < 1) {
        const error = new Error('Invalid customer_id.');
        error.statusCode = 400;
        throw error;
      }
      customer = db.prepare(`
        SELECT id, name, phone, address, gstin, licence_no, pan
        FROM contacts WHERE id = ?
      `).get(parsedId);
      if (!customer) {
        const error = new Error('Registered customer not found.');
        error.statusCode = 400;
        throw error;
      }
      if (!isCustomerAccessible(req, parsedId)) {
        const error = new Error('Access denied to this customer.');
        error.statusCode = 403;
        throw error;
      }
    }

    const products = Object.prototype.hasOwnProperty.call(payload, 'products')
      ? payload.products
      : (existing ? JSON.parse(existing.products_json) : null);
    if (!Array.isArray(products) || products.length === 0 || products.some(item => !item || typeof item !== 'object' || Array.isArray(item))) {
      const error = new Error('Estimate must contain at least one valid product.');
      error.statusCode = 400;
      throw error;
    }

    const defaultTerms = [
      'Prices and product availability are subject to change after the validity date.',
      'Goods supplied against an approved purchase order are subject to the terms of sale.',
      'Subject to local jurisdiction only.'
    ];
    const terms = Array.isArray(payload.terms)
      ? payload.terms.map(String)
      : (existing ? JSON.parse(existing.terms_json || '[]') : defaultTerms);

    const partyName = String(customer?.name ?? payload.party_name ?? existing?.party_name ?? '').trim();
    if (!partyName) {
      const error = new Error('Customer or party name is required.');
      error.statusCode = 400;
      throw error;
    }

    const numberInput = payload.estimate_no ?? existing?.estimate_no ?? '';
    const estimateNo = String(numberInput).trim() || generateEstimateNumber(payload.estimate_date || existing?.estimate_date);
    if (estimateNo.length > 80) {
      const error = new Error('Estimate number must be 80 characters or fewer.');
      error.statusCode = 400;
      throw error;
    }

    const getValue = (key, customerKey = key) => {
      if (customer) return customer[customerKey] || '';
      return payload[key] !== undefined ? payload[key] : (existing?.[key] ?? '');
    };
    const getAmount = key => {
      const value = payload[key] !== undefined ? payload[key] : (existing?.[key] ?? 0);
      const amount = Number(value);
      if (!Number.isFinite(amount)) {
        const error = new Error(`Invalid ${key}.`);
        error.statusCode = 400;
        throw error;
      }
      return amount;
    };

    let productsJson;
    try {
      productsJson = JSON.stringify(products);
    } catch (error) {
      const invalid = new Error('Estimate products could not be serialized.');
      invalid.statusCode = 400;
      throw invalid;
    }

    return {
      estimate_no: estimateNo,
      customer_id: customer?.id ?? null,
      party_name: partyName,
      phone: String(getValue('phone') || ''),
      address: String(getValue('address') || ''),
      gstin: String(getValue('gstin') || ''),
      licence_no: String(getValue('licence_no') || ''),
      pan: String(getValue('pan') || ''),
      estimate_date: payload.estimate_date ?? existing?.estimate_date ?? null,
      valid_until: payload.valid_until ?? existing?.valid_until ?? getDefaultEstimateValidityDate(),
      subject: String(payload.subject ?? existing?.subject ?? ''),
      products_json: productsJson,
      terms_json: JSON.stringify(terms),
      total_amount: getAmount('total_amount'),
      total_discount: getAmount('total_discount'),
      total_sgst: getAmount('total_sgst'),
      total_cgst: getAmount('total_cgst'),
      round_off: getAmount('round_off'),
      grand_total: getAmount('grand_total'),
      duplex_print: payload.duplex_print === undefined
        ? (existing?.duplex_print ?? 0)
        : (payload.duplex_print ? 1 : 0)
    };
  }

  function sendEstimateError(res, error, operation) {
    const isConstraintError = String(error.code || '').startsWith('SQLITE_CONSTRAINT');
    const statusCode = error.statusCode || (isConstraintError ? 409 : 500);
    if (statusCode >= 500) console.error(`[Billing] Unable to ${operation}:`, error);
    const message = statusCode === 500
      ? `Unable to ${operation}.`
      : (isConstraintError ? 'Estimate number already exists.' : error.message);
    return res.status(statusCode).json({ error: message });
  }

  function isValidEstimateDate(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const parsed = new Date(`${value}T00:00:00.000Z`);
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
  }

  function getCustomerDuplexPreference(req, customerId) {
    try {
      if (!customerId) return null;
      const isWorker = req.user && req.user.role === 'worker';
      const userId = req.user ? (req.user.id || req.user.userId) : null;

      if (isWorker && userId) {
        const uca = db.prepare('SELECT disable_duplex_export FROM user_contact_access WHERE user_id = ? AND contact_id = ?').get(userId, customerId);
        if (uca && uca.disable_duplex_export !== null && uca.disable_duplex_export !== undefined) {
          return Number(uca.disable_duplex_export) === 1 ? 'no' : 'yes';
        }
      }

      const contact = db.prepare('SELECT disable_duplex_export FROM contacts WHERE id = ?').get(customerId);
      if (contact && contact.disable_duplex_export !== null && contact.disable_duplex_export !== undefined) {
        return Number(contact.disable_duplex_export) === 1 ? 'no' : 'yes';
      }
    } catch (_) { }
    return null;
  }

  return {
    // ============= ESTIMATES =============
    getNextEstimateNumber: (req, res) => {
      try {
        return res.json({ estimate_no: generateEstimateNumber(req.query?.estimate_date) });
      } catch (error) {
        return sendEstimateError(res, error, 'generate estimate number');
      }
    },

    getEstimates: (req, res) => {
      try {
        let rows;
        if (req.user?.role === 'worker') {
          const userId = req.user.id || req.user.userId;
          const workerScope = getWorkerContactScope(req, 'c');
          rows = db.prepare(`
            SELECT e.id
            FROM estimates e
            WHERE (
              e.customer_id IS NOT NULL
              AND EXISTS (SELECT 1 FROM contacts c WHERE c.id = e.customer_id AND ${workerScope})
            ) OR (
              e.customer_id IS NULL AND e.created_by_user_id = ?
            )
            ORDER BY COALESCE(e.estimate_date, e.created_at) DESC, e.id DESC
          `).all(userId);
        } else {
          rows = db.prepare(`
            SELECT id FROM estimates
            ORDER BY COALESCE(estimate_date, created_at) DESC, id DESC
          `).all();
        }
        return res.json(rows.map(row => getEstimateById(row.id)));
      } catch (error) {
        return sendEstimateError(res, error, 'load estimates');
      }
    },

    createEstimate: (req, res) => {
      try {
        const userId = req.user ? (req.user.id || req.user.userId) : null;
        const create = db.transaction(() => {
          const estimate = prepareEstimate(req);
          const result = db.prepare(`
            INSERT INTO estimates (
              estimate_no, customer_id, party_name, phone, address, gstin, licence_no, pan,
              estimate_date, valid_until, subject, products_json, terms_json, total_amount, total_discount,
              total_sgst, total_cgst, round_off, grand_total, duplex_print,
              created_by_user_id, last_edited_by_user_id
            ) VALUES (
              @estimate_no, @customer_id, @party_name, @phone, @address, @gstin, @licence_no, @pan,
              @estimate_date, @valid_until, @subject, @products_json, @terms_json, @total_amount, @total_discount,
              @total_sgst, @total_cgst, @round_off, @grand_total, @duplex_print, @user_id, @user_id
            )
          `).run({ ...estimate, user_id: userId });
          return getEstimateById(result.lastInsertRowid);
        });
        return res.status(201).json({ success: true, estimate: create.immediate() });
      } catch (error) {
        return sendEstimateError(res, error, 'create estimate');
      }
    },

    getEstimate: (req, res) => {
      try {
        const estimate = getEstimateById(req.params.id);
        if (!estimate) return res.status(404).json({ error: 'Estimate not found.' });
        if (!canAccessEstimate(req, estimate)) return res.status(403).json({ error: 'Access denied to this estimate.' });
        return res.json(estimate);
      } catch (error) {
        return sendEstimateError(res, error, 'load estimate');
      }
    },

    updateEstimate: (req, res) => {
      try {
        const existingRow = db.prepare('SELECT * FROM estimates WHERE id = ?').get(req.params.id);
        if (!existingRow) return res.status(404).json({ error: 'Estimate not found.' });
        const existing = getEstimateById(req.params.id);
        if (!canAccessEstimate(req, existing)) return res.status(403).json({ error: 'Access denied to this estimate.' });

        const estimate = prepareEstimate(req, existingRow);
        const userId = req.user ? (req.user.id || req.user.userId) : null;
        const update = db.transaction(() => {
          db.prepare(`
            UPDATE estimates SET
              estimate_no = @estimate_no, customer_id = @customer_id, party_name = @party_name,
              phone = @phone, address = @address, gstin = @gstin, licence_no = @licence_no,
              pan = @pan, estimate_date = @estimate_date, valid_until = @valid_until, subject = @subject,
              products_json = @products_json, terms_json = @terms_json,
              total_amount = @total_amount, total_discount = @total_discount,
              total_sgst = @total_sgst, total_cgst = @total_cgst, round_off = @round_off,
              grand_total = @grand_total, duplex_print = @duplex_print,
              last_edited_by_user_id = @user_id, updated_at = CURRENT_TIMESTAMP
            WHERE id = @id
          `).run({ ...estimate, user_id: userId, id: req.params.id });
          return getEstimateById(req.params.id);
        });
        return res.json({ success: true, estimate: update() });
      } catch (error) {
        return sendEstimateError(res, error, 'update estimate');
      }
    },

    updateEstimateValidity: (req, res) => {
      try {
        const existing = getEstimateById(req.params.id);
        if (!existing) return res.status(404).json({ error: 'Estimate not found.' });
        if (!canAccessEstimate(req, existing)) return res.status(403).json({ error: 'Access denied to this estimate.' });

        const validUntil = req.body?.valid_until;
        if (!isValidEstimateDate(validUntil)) {
          return res.status(400).json({ error: 'A valid expiry date in YYYY-MM-DD format is required.' });
        }

        const userId = req.user ? (req.user.id || req.user.userId) : null;
        db.prepare(`
          UPDATE estimates
          SET valid_until = ?, last_edited_by_user_id = ?, updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(validUntil, userId, req.params.id);

        return res.json({ success: true, estimate: getEstimateById(req.params.id) });
      } catch (error) {
        return sendEstimateError(res, error, 'update estimate validity');
      }
    },

    deleteEstimate: (req, res) => {
      try {
        const estimate = getEstimateById(req.params.id);
        if (!estimate) return res.status(404).json({ error: 'Estimate not found.' });
        if (!canAccessEstimate(req, estimate)) return res.status(403).json({ error: 'Access denied to this estimate.' });
        db.prepare('DELETE FROM estimates WHERE id = ?').run(req.params.id);
        return res.json({ success: true, deleted: { id: estimate.id, estimate_no: estimate.estimate_no } });
      } catch (error) {
        return sendEstimateError(res, error, 'delete estimate');
      }
    },

    // ============= REAL-TIME DATA BUS & STATE FINGERPRINT =============
    subscribeSSE: (req, res) => {
      dataBus.handleSSEConnection(req, res, db);
    },

    getFingerprint: (req, res) => {
      dataBus.handleFingerprintRequest(req, res, db);
    },

    // ============= SERVER-AUTHORITATIVE CALCULATION =============

    // Authoritative bill calculation endpoint for Web and Mobile clients
    calculateBill: (req, res) => {
      try {
        const items = req.body.items || req.body.products || [];
        const result = calculator.calculateBillItemsAndSummary(db, {
          customerId: req.body.customer_id || req.body.customerId,
          customerName: req.body.customer_name || req.body.customerName,
          items,
          roundOffEnabled: req.body.round_off_enabled !== false && req.body.roundOffEnabled !== false,
          invoiceDate: req.body.invoice_date || req.body.invoiceDate,
          user: req.user
        });
        res.json(result);
      } catch (err) {
        console.error('Error in calculateBill:', err);
        res.status(500).json({ error: 'Calculation failed: ' + err.message });
      }
    },

    // ============= INVOICES (BILLS) =============

    // Create a new invoice/bill with line items using server-authoritative calculations
    createBill: (req, res) => {
      try {
        const {
          customer_id,
          customer_name,
          invoice_no,
          due_date,
          products,
          round_off,
          invoice_date
        } = req.body;

        // Validate required fields
        if (!customer_id && !customer_name) {
          return res.status(400).json({ error: 'customer_id or customer_name is required' });
        }
        if (!products || !Array.isArray(products) || products.length === 0) {
          return res.status(400).json({ error: 'products array is required' });
        }

        // Get customer_id if only name provided
        let finalCustomerId = customer_id;
        if (!customer_id && customer_name) {
          try {
            const customer = db.prepare('SELECT id FROM contacts WHERE name = ? COLLATE NOCASE').get(customer_name);
            if (customer) {
              finalCustomerId = customer.id;
            } else {
              // Auto-create customer if doesn't exist
              const isWorker = req.user && req.user.role === 'worker';
              const creatorId = req.user ? (req.user.id || req.user.userId) : null;
              const ledgerToken = generateLedgerToken();
              const createStmt = db.prepare(`
                INSERT INTO contacts (name, type, active, exclude_from_stats, created_by_user_id, ledger_token, created_at, updated_at)
                VALUES (?, 'customer', 'INACTIVE', ?, ?, ?, datetime('now'), datetime('now'))
              `);
              const customerResult = createStmt.run(customer_name, isWorker ? 1 : 0, creatorId, ledgerToken);
              finalCustomerId = customerResult.lastInsertRowid;
              if (isWorker && creatorId) {
                try {
                  db.prepare('INSERT OR IGNORE INTO user_contact_access (user_id, contact_id) VALUES (?, ?)').run(creatorId, finalCustomerId);
                } catch (_) { }
              }
            }
          } catch (err) {
            console.error('Error finding/creating customer:', err);
            return res.status(500).json({ error: 'Failed to process customer' });
          }
        }

        // Check if customer is accessible to worker
        if (!isCustomerAccessible(req, finalCustomerId)) {
          return res.status(403).json({ error: 'Access denied: You do not have permission to bill this customer.' });
        }

        if (!finalCustomerId) {
          return res.status(400).json({ error: 'customer_id or customer_name is required' });
        }

        // Run server-authoritative calculation engine
        const serverCalc = calculator.calculateBillItemsAndSummary(db, {
          customerId: finalCustomerId,
          items: products,
          roundOffEnabled: round_off !== undefined ? (round_off !== 0 && round_off !== false) : true,
          invoiceDate: invoice_date || req.body.invoice_date || null,
          user: req.user
        });

        const calculatedSubtotal = serverCalc.summary.subtotal;
        const calculatedDiscount = serverCalc.summary.total_discount;
        const calculatedGst = serverCalc.summary.total_gst;
        const calculatedRoundOff = serverCalc.summary.round_off;
        const calculatedGrandTotal = serverCalc.summary.grand_total;
        const calculatedPreviousDue = serverCalc.previous_due;

        // Generate invoice number if not provided
        const finalInvoiceNo = invoice_no || generateNewInvoiceNumber(db, finalCustomerId, calculatedGst, req.body.invoice_date);

        const creatorId = req.user ? (req.user.id || req.user.userId) : null;

        // Create invoice record
        const invoiceStmt = db.prepare(`
          INSERT INTO invoices 
          (customer_id, invoice_no, due_date, total_amount, total_discount, total_gst, 
           round_off, grand_total, previous_due, invoice_date, created_by_user_id, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
        `);

        let invoiceId;
        try {
          const invoiceResult = invoiceStmt.run(
            finalCustomerId,
            finalInvoiceNo,
            due_date || null,
            calculatedSubtotal,
            calculatedDiscount,
            calculatedGst,
            calculatedRoundOff,
            calculatedGrandTotal,
            calculatedPreviousDue,
            req.body.invoice_date || null,
            creatorId
          );

          invoiceId = invoiceResult.lastInsertRowid;
        } catch (err) {
          console.error('Error creating invoice:', err.message);
          if (err.sql) console.error('   SQL:', err.sql);
          if (err.code) console.error('   Code:', err.code);
          return res.status(500).json({ error: 'Failed to create invoice: ' + err.message });
        }

        if (!invoiceId) {
          console.error('Invoice was created but no ID returned');
          return res.status(500).json({ error: 'Invoice created but no ID returned' });
        }

        // Insert invoice line items using server-calculated values
        const itemStmt = db.prepare(`
          INSERT INTO invoice_items
          (invoice_id, product_id, variant_id, batch_id, pack_value, pack_type, batch_no, 
           exp_date, qty, scheme, free, mrp, rate, amount, discount_1_percent, discount_1_amount,
           discount_2_percent, discount_2_amount, gst_percent, gst_amount, sgst_amount, cgst_amount,
           final_amount, gst_reverse, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
        `);

        serverCalc.items.forEach((item, index) => {
          try {
            itemStmt.run(
              invoiceId,
              item.product_id,
              item.variant_id,
              item.batch_id,
              item.pack_value || null,
              item.pack_type || null,
              item.batch_no || null,
              item.exp_date || null,
              item.qty,
              item.scheme || null,
              item.free || 0,
              item.mrp || item.rate || 0,
              item.rate,
              item.amount,
              item.discount_1_percent,
              item.discount_1_amount,
              item.discount_2_percent,
              item.discount_2_amount,
              item.gst_percent,
              item.gst_amount,
              item.sgst_amount,
              item.cgst_amount,
              item.final_amount,
              item.gst_reverse ? 1 : 0
            );
          } catch (err) {
            console.error(`Error inserting line item ${index + 1}:`, err.message);
          }
        });

        // Update customer_item_memory (save preferences for each product)
        const prefStmt = db.prepare(`
          INSERT INTO customer_item_memory 
          (customer_id, product_id, discount_1, discount_2, scheme, tax_percent, gst_reverse, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
          ON CONFLICT(customer_id, product_id) DO UPDATE SET
            discount_1 = excluded.discount_1,
            discount_2 = excluded.discount_2,
            scheme = excluded.scheme,
            tax_percent = excluded.tax_percent,
            gst_reverse = excluded.gst_reverse,
            updated_at = datetime('now')
        `);

        serverCalc.items.forEach(item => {
          try {
            if (item.product_id) {
              prefStmt.run(
                finalCustomerId,
                item.product_id,
                item.discount_1_percent || 0,
                item.discount_2_percent || 0,
                item.scheme || null,
                item.gst_percent || 0,
                item.gst_reverse ? 1 : 0
              );
            }
          } catch (err) {
            console.error('Error saving preference:', err);
          }
        });

        // Calculate ledger totals for this customer
        const ledgerTotals = db.prepare(`
          SELECT 
            COALESCE((SELECT SUM(grand_total) FROM invoices WHERE customer_id = ?), 0) as total_debit,
            COALESCE((SELECT SUM(amount) FROM payments WHERE customer_id = ? AND type = 'PAYMENT'), 0) as total_payments,
            COALESCE((SELECT SUM(credit_amount) FROM payments WHERE customer_id = ? AND type = 'CREDIT_NOTE'), 0) as total_credits,
            (SELECT COUNT(*) FROM invoices WHERE customer_id = ?) as total_bills,
            (SELECT COUNT(*) FROM payments WHERE customer_id = ?) as total_payments_count
        `).get(finalCustomerId, finalCustomerId, finalCustomerId, finalCustomerId, finalCustomerId);

        const total_credit = ledgerTotals.total_payments + ledgerTotals.total_credits;
        const current_due = ledgerTotals.total_debit - total_credit;

        // Determine current status based on current_due
        let current_status = 'PENDING';
        if (current_due < 0) {
          current_status = 'CREDIT';
        } else if (current_due === 0) {
          current_status = 'SETTLED';
        }

        // Audit Log
        activityLogger.logActivity(req, {
          module: 'billing',
          action: 'create',
          resourceType: 'invoice',
          resourceId: invoiceId,
          resourceName: finalInvoiceNo,
          metadata: { customer_id: finalCustomerId, grand_total: calculatedGrandTotal, items_count: serverCalc.items.length }
        });

        const customerName = (function () {
          const cust = db.prepare('SELECT name FROM contacts WHERE id = ?').get(finalCustomerId);
          return cust?.name || customer_name || 'Customer';
        })();

        try {
          dataBus.broadcast('billing:invoice', 'created', {
            id: invoiceId,
            invoice_no: finalInvoiceNo,
            customer_id: finalCustomerId,
            customer_name: customerName,
            grand_total: calculatedGrandTotal
          });
          dataBus.broadcast('billing:ledger', 'updated', {
            customer_id: finalCustomerId
          });
        } catch (_) { }

        res.status(201).json({
          success: true,
          id: invoiceId,
          invoice_no: finalInvoiceNo,
          reference_no: finalInvoiceNo,
          customer_id: finalCustomerId,
          customer_name: customerName,
          due_date: due_date || null,
          invoice_date: req.body.invoice_date || new Date().toISOString().slice(0, 10),
          subtotal: calculatedSubtotal,
          total_discount: calculatedDiscount,
          total_gst: calculatedGst,
          round_off: calculatedRoundOff,
          grand_total: calculatedGrandTotal,
          previous_due: calculatedPreviousDue,
          projected_due: serverCalc.projected_due,
          status: 'completed',
          items: serverCalc.items,
          items_count: serverCalc.items.length,
          created_at: new Date().toISOString()
        });

      } catch (error) {
        console.error('Error creating bill:', error);
        res.status(500).json({ error: error.message });
      }
    },

    // Get all invoices
    getBills: (req, res) => {
      try {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');

        const { customer_id, offset = 0 } = req.query;

        // Join with contacts to get customer names
        let sql = `
          SELECT i.*,
                 i.invoice_date,
                 COALESCE(u_creator.role, 'owner') as created_by_role,
                 COALESCE(u_creator.full_name, u_creator.username, u_creator.google_name, 'Admin') as created_by_name,
                 u_editor.role as last_edited_by_role,
                 COALESCE(u_editor.full_name, u_editor.username, u_editor.google_name) as last_edited_by_name,
                 c.name as customer_name,
                 l.current_due as customer_current_due
          FROM invoices i
          LEFT JOIN contacts c ON i.customer_id = c.id
          LEFT JOIN ledger l ON i.customer_id = l.customer_id
          LEFT JOIN users u_creator ON i.created_by_user_id = u_creator.id
          LEFT JOIN users u_editor ON i.last_edited_by_user_id = u_editor.id

          WHERE 1=1
        `;
        const params = [];

        if (customer_id) {
          sql += ' AND i.customer_id = ?';
          params.push(customer_id);
        }

        const workerScope = getWorkerContactScope(req, 'c');
        if (workerScope) {
          sql += ` AND ${workerScope}`;
        }

        const hasExplicitLimit = req.query.limit !== undefined && req.query.limit !== null && req.query.limit !== 'all' && req.query.limit !== '-1';
        if (hasExplicitLimit) {
          sql += ' ORDER BY i.created_at DESC LIMIT ? OFFSET ?';
          params.push(parseInt(req.query.limit, 10), parseInt(offset, 10));
        } else {
          sql += ' ORDER BY i.created_at DESC';
        }

        const stmt = db.prepare(sql);
        const invoices = stmt.all(...params);

        // Format response for ledger - include reference_no and all needed fields
        const formattedBills = invoices.map(inv => {
          let items = [];
          try {
            const dbItems = db.prepare(`
              SELECT ii.*, p.name as product_name
              FROM invoice_items ii
              LEFT JOIN products p ON ii.product_id = p.id
              WHERE ii.invoice_id = ?
            `).all(inv.id);
            items = dbItems.map(item => ({
              id: item.id,
              product_id: item.product_id,
              variant_id: item.variant_id,
              batch_id: item.batch_id,
              batch_no: item.batch_no,
              product_name: item.product_name || `Product #${item.product_id}` || 'Unknown',
              quantity: item.qty || 0,
              qty: item.qty || 0,
              mrp: (item.mrp && item.mrp > 0) ? item.mrp : (item.rate || 0),
              rate: item.rate || 0,
              price: item.rate || 0,
              amount: item.amount || 0,
              total: item.amount || 0,
              discount_1_percent: item.discount_1_percent || 0,
              discount_1_amount: item.discount_1_amount || 0,
              discount_2_percent: item.discount_2_percent || 0,
              discount_2_amount: item.discount_2_amount || 0,
              gst_percent: item.gst_percent || 0,
              gst_amount: item.gst_amount || 0,
              final_amount: item.final_amount || 0,
              gst_reverse: !!item.gst_reverse
            }));
          } catch (itemErr) {
            console.error('Error fetching invoice items:', itemErr.message);
          }

          return {
            id: inv.id,
            invoice_no: inv.invoice_no,
            reference_no: inv.invoice_no,
            customer_id: inv.customer_id,
            customer_name: inv.customer_name || 'Unknown',
            customer_current_due: inv.customer_current_due || 0,
            bill_date: inv.invoice_date || inv.created_at,
            invoice_date: inv.invoice_date || inv.created_at,
            created_at: inv.created_at,
            created_by_role: inv.created_by_role,
            created_by_name: inv.created_by_name,
            last_edited_by_role: inv.last_edited_by_role,
            last_edited_by_name: inv.last_edited_by_name,

            due_date: inv.due_date,
            subtotal: inv.total_amount || 0,
            total_amount: inv.total_amount || 0,
            total_discount: inv.total_discount || 0,
            total_gst: inv.total_gst || 0,
            round_off: inv.round_off || 0,
            grand_total: inv.grand_total || 0,
            previous_due: inv.previous_due || 0,
            status: 'completed', // All invoices in this table are completed
            items
          };
        });

        res.json({
          success: true,
          data: formattedBills,
          count: formattedBills.length
        });
      } catch (error) {
        console.error('❌ Error in getBills:', error);
        res.status(500).json({ error: error.message });
      }
    },

    // Get single invoice with all items
    getBill: (req, res) => {
      try {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');

        const { id } = req.params;

        // Join with contacts to get customer name
        const invoiceStmt = db.prepare(`
          SELECT i.*,
                 i.invoice_date,
                 COALESCE(u_creator.role, 'owner') as created_by_role,
                 COALESCE(u_creator.full_name, u_creator.username, u_creator.google_name, 'Admin') as created_by_name,
                 u_editor.role as last_edited_by_role,
                 COALESCE(u_editor.full_name, u_editor.username, u_editor.google_name) as last_edited_by_name,
                 c.name as customer_name
          FROM invoices i
          LEFT JOIN contacts c ON i.customer_id = c.id
          LEFT JOIN users u_creator ON i.created_by_user_id = u_creator.id
          LEFT JOIN users u_editor ON i.last_edited_by_user_id = u_editor.id

          WHERE i.id = ?
        `);
        const invoice = invoiceStmt.get(id);

        if (!invoice) {
          return res.status(404).json({ error: 'Invoice not found' });
        }

        if (invoice.customer_id && !isCustomerAccessible(req, invoice.customer_id)) {
          return res.status(403).json({ error: 'Access denied to this invoice' });
        }

        // Get invoice items - JOIN with products to get product name
        const itemsStmt = db.prepare(`
          SELECT ii.*,
                 p.name as product_name
          FROM invoice_items ii
          LEFT JOIN products p ON ii.product_id = p.id
          WHERE ii.invoice_id = ?
          ORDER BY ii.id
        `);
        const dbItems = itemsStmt.all(id);

        // Transform items to include calculated sgst_percent and cgst_percent
        // (derived from stored amounts, not tax rates)
        const items = dbItems.map(item => {
          // Calculate the discounted amount (base for tax percentage calculation)
          const discountedAmount = (item.amount || 0) - (item.discount_1_amount || 0) - (item.discount_2_amount || 0);

          // Derive the actual SGST and CGST percentages that were applied
          let sgstPercent = 0;
          let cgstPercent = 0;

          if (discountedAmount > 0 && item.sgst_amount > 0) {
            sgstPercent = parseFloat(((item.sgst_amount / discountedAmount) * 100).toFixed(2));
          } else if (item.gst_percent > 0) {
            sgstPercent = parseFloat((item.gst_percent / 2).toFixed(2));
          }

          if (discountedAmount > 0 && item.cgst_amount > 0) {
            cgstPercent = parseFloat(((item.cgst_amount / discountedAmount) * 100).toFixed(2));
          } else if (item.gst_percent > 0) {
            cgstPercent = parseFloat((item.gst_percent / 2).toFixed(2));
          }

          return {
            ...item,
            mrp: (item.mrp && item.mrp > 0) ? item.mrp : (item.rate || 0),
            // Add calculated percentages for frontend
            sgst_percent: sgstPercent,
            cgst_percent: cgstPercent
          };
        });

        res.json({
          success: true,
          data: {
            ...invoice,
            customer_name: invoice.customer_name || 'Unknown',
            reference_no: invoice.invoice_no,
            invoice_date: invoice.invoice_date || invoice.created_at,
            bill_date: invoice.invoice_date || invoice.created_at,
            created_at: invoice.created_at,
            due_date: invoice.due_date,
            subtotal: invoice.total_amount || 0,
            total_amount: invoice.total_amount || 0,
            total_discount: invoice.total_discount || 0,
            total_gst: invoice.total_gst || 0,
            round_off: invoice.round_off || 0,
            grand_total: invoice.grand_total || 0,
            previous_due: invoice.previous_due || 0,
            status: 'completed',
            items: items
          }
        });
      } catch (error) {
        console.error('Error fetching bill:', error);
        res.status(500).json({ error: error.message });
      }
    },

    // Update invoice (supports updating products array)
    updateBill: (req, res) => {
      try {
        const { id } = req.params;
        const {
          customer_id,
          due_date,
          subtotal,
          total_discount,
          total_gst,
          round_off,
          grand_total,
          products,
          invoice_date
        } = req.body;

        // Check if invoice exists
        const existingStmt = db.prepare('SELECT id, customer_id FROM invoices WHERE id = ?');
        const existing = existingStmt.get(id);
        if (!existing) {
          return res.status(404).json({ error: 'Invoice not found' });
        }

        if (existing.customer_id && !isCustomerAccessible(req, existing.customer_id)) {
          return res.status(403).json({ error: 'Access denied to update this invoice' });
        }

        const customerId = customer_id || existing.customer_id;
        const editorId = req.user ? (req.user.id || req.user.userId) : null;

        // Check if products array is provided
        if (products && Array.isArray(products) && products.length > 0) {
          // Authoritative Server Recalculation
          const serverCalc = calculator.calculateBillItemsAndSummary(db, {
            customerId,
            customerName: null,
            items: products,
            roundOffEnabled: round_off !== undefined ? (round_off !== 0 && round_off !== false) : true,
            invoiceDate: invoice_date || existing.invoice_date || null,
            user: req.user
          });

          const calculatedSubtotal = serverCalc.summary.subtotal;
          const calculatedDiscount = serverCalc.summary.total_discount;
          const calculatedGst = serverCalc.summary.total_gst;
          const calculatedRoundOff = serverCalc.summary.round_off;
          const calculatedGrandTotal = serverCalc.summary.grand_total;

          // Update main invoice record with verified server totals
          const updateStmt = db.prepare(`
            UPDATE invoices 
            SET customer_id = COALESCE(?, customer_id),
                due_date = COALESCE(?, due_date),
                total_amount = ?,
                total_discount = ?,
                total_gst = ?,
                round_off = ?,
                grand_total = ?,
                invoice_date = COALESCE(?, invoice_date),
                last_edited_by_user_id = COALESCE(?, last_edited_by_user_id),
                updated_at = datetime('now')
            WHERE id = ?
          `);

          updateStmt.run(
            customerId,
            due_date,
            calculatedSubtotal,
            calculatedDiscount,
            calculatedGst,
            calculatedRoundOff,
            calculatedGrandTotal,
            invoice_date,
            editorId,
            id
          );

          // Delete existing items
          const deleteItemsStmt = db.prepare('DELETE FROM invoice_items WHERE invoice_id = ?');
          deleteItemsStmt.run(id);

          // Insert new items using server-calculated verified values
          const itemStmt = db.prepare(`
            INSERT INTO invoice_items
            (invoice_id, product_id, variant_id, batch_id, pack_value, pack_type, batch_no, 
             exp_date, qty, scheme, free, mrp, rate, amount, discount_1_percent, discount_1_amount,
             discount_2_percent, discount_2_amount, gst_percent, gst_amount, sgst_amount, cgst_amount,
             final_amount, gst_reverse, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
          `);

          serverCalc.items.forEach(item => {
            try {
              itemStmt.run(
                id,
                item.product_id,
                item.variant_id,
                item.batch_id,
                item.pack_value || null,
                item.pack_type || null,
                item.batch_no || null,
                item.exp_date || null,
                item.qty,
                item.scheme || null,
                item.free || 0,
                item.mrp || item.rate || 0,
                item.rate,
                item.amount,
                item.discount_1_percent,
                item.discount_1_amount,
                item.discount_2_percent,
                item.discount_2_amount,
                item.gst_percent,
                item.gst_amount,
                item.sgst_amount,
                item.cgst_amount,
                item.final_amount,
                item.gst_reverse ? 1 : 0
              );
            } catch (err) {
              console.error('Error updating line item:', err);
            }
          });

          // Recalculate customer ledger balance if customerId exists
          if (customerId) {
            try {
              const totals = db.prepare(`
                SELECT 
                  COALESCE((SELECT SUM(grand_total) FROM invoices WHERE customer_id = ?), 0) as total_debit,
                  COALESCE((SELECT SUM(amount) FROM payments WHERE customer_id = ? AND type = 'PAYMENT'), 0) +
                  COALESCE((SELECT SUM(credit_amount) FROM payments WHERE customer_id = ? AND type = 'CREDIT_NOTE'), 0) as total_credit
              `).get(customerId, customerId, customerId);

              const current_due = totals.total_debit - totals.total_credit;
              db.prepare(`
                UPDATE ledger 
                SET current_due = ?,
                    updated_at = datetime('now')
                WHERE customer_id = ?
              `).run(current_due, customerId);
            } catch (ledgErr) {
              console.error('Error updating ledger balance on bill edit:', ledgErr);
            }
          }

          try {
            dataBus.broadcast('billing:invoice', 'updated', { id, customer_id: customerId, grand_total: calculatedGrandTotal });
            dataBus.broadcast('billing:ledger', 'updated', { customer_id: customerId });
          } catch (_) { }

          return res.json({
            success: true,
            message: 'Invoice updated and recalculations verified',
            id: id,
            grand_total: calculatedGrandTotal,
            subtotal: calculatedSubtotal,
            total_gst: calculatedGst,
            total_discount: calculatedDiscount,
            items: serverCalc.items
          });
        } else {
          // No products provided, update metadata only (date, due_date)
          const updateStmt = db.prepare(`
            UPDATE invoices 
            SET customer_id = COALESCE(?, customer_id),
                due_date = COALESCE(?, due_date),
                invoice_date = COALESCE(?, invoice_date),
                last_edited_by_user_id = COALESCE(?, last_edited_by_user_id),
                updated_at = datetime('now')
            WHERE id = ?
          `);

          updateStmt.run(
            customerId,
            due_date,
            invoice_date,
            editorId,
            id
          );

          try {
            dataBus.broadcast('billing:invoice', 'updated', { id, customer_id: customerId });
            dataBus.broadcast('billing:ledger', 'updated', { customer_id: customerId });
          } catch (_) { }

          return res.json({
            success: true,
            message: 'Invoice metadata updated',
            id: id
          });
        }
      } catch (error) {
        console.error('Error updating bill:', error);
        res.status(500).json({ error: error.message });
      }
    },

    // Delete invoice
    deleteBill: (req, res) => {
      try {
        const { id } = req.params;

        // Get invoice details before deleting (for confirmation info)
        const invoice = db.prepare(`
          SELECT i.id, i.customer_id, i.invoice_no, i.grand_total, c.name as customer_name
          FROM invoices i
          LEFT JOIN contacts c ON i.customer_id = c.id
          WHERE i.id = ?
        `).get(id);

        if (!invoice) {
          return res.status(404).json({ error: 'Invoice not found' });
        }

        if (invoice.customer_id && !isCustomerAccessible(req, invoice.customer_id)) {
          return res.status(403).json({ error: 'Access denied to delete this invoice' });
        }

        const customer_id = invoice.customer_id;

        // Delete invoice items
        const deleteItemsStmt = db.prepare('DELETE FROM invoice_items WHERE invoice_id = ?');
        deleteItemsStmt.run(id);

        // Delete invoice
        const deleteInvoiceStmt = db.prepare('DELETE FROM invoices WHERE id = ?');
        const result = deleteInvoiceStmt.run(id);

        // Recalculate customer's current_due
        const totals = db.prepare(`
          SELECT 
            COALESCE((SELECT SUM(grand_total) FROM invoices WHERE customer_id = ?), 0) as total_debit,
            COALESCE((SELECT SUM(amount) FROM payments WHERE customer_id = ? AND type = 'PAYMENT'), 0) +
            COALESCE((SELECT SUM(credit_amount) FROM payments WHERE customer_id = ? AND type = 'CREDIT_NOTE'), 0) as total_credit
        `).get(customer_id, customer_id, customer_id);

        const current_due = totals.total_debit - totals.total_credit;

        // Update ledger record for this customer
        const updateLedgerStmt = db.prepare(`
          UPDATE ledger 
          SET current_due = ?,
              updated_at = datetime('now')
          WHERE customer_id = ?
        `);
        updateLedgerStmt.run(current_due, customer_id);

        try {
          dataBus.broadcast('billing:invoice', 'deleted', { id: invoice.id, customer_id });
          dataBus.broadcast('billing:ledger', 'updated', { customer_id });
        } catch (_) { }

        res.json({
          success: true,
          message: 'Invoice deleted successfully',
          deleted: {
            id: invoice.id,
            invoice_no: invoice.invoice_no,
            amount: invoice.grand_total
          },
          current_due
        });
      } catch (error) {
        console.error('Error deleting bill:', error);
        res.status(500).json({ error: error.message });
      }
    },

    // Convert order to invoice server-authoritatively
    convertOrderToInvoice: (req, res) => {
      try {
        const orderId = req.params.id;
        const order = db.prepare(`
          SELECT o.*, c.name as customer_name, c.phone as customer_phone
          FROM orders o
          LEFT JOIN contacts c ON o.customer_id = c.id
          WHERE o.id = ?
        `).get(orderId);

        if (!order) {
          return res.status(404).json({ error: 'Order not found' });
        }

        if (order.customer_id && !isCustomerAccessible(req, order.customer_id)) {
          return res.status(403).json({ error: 'Access denied to this order' });
        }

        // Fetch order items with variant/batch info
        const orderItems = db.prepare(`
          SELECT oi.*, p.name as product_name, v.pack_size_value, v.pack_size_type, b.batch_no, b.exp_date, b.mrp
          FROM order_items oi
          LEFT JOIN products p ON oi.product_id = p.id
          LEFT JOIN variants v ON oi.variant_id = v.id
          LEFT JOIN batches b ON oi.batch_id = b.id
          WHERE oi.order_id = ?
        `).all(orderId);

        if (!orderItems || orderItems.length === 0) {
          return res.status(400).json({ error: 'Order has no items to convert to invoice' });
        }

        // Map order items to calculation input items
        const rawItems = orderItems.map(oi => ({
          product_id: oi.product_id,
          product_name: oi.product_name,
          variant_id: oi.variant_id,
          batch_id: oi.batch_id,
          pack_value: oi.pack_size_value || oi.pack_value,
          pack_type: oi.pack_size_type || oi.pack_type,
          batch_no: oi.batch_no,
          exp_date: oi.exp_date,
          qty: oi.quantity !== undefined ? oi.quantity : (oi.qty || 1),
          rate: oi.unit_price !== undefined ? oi.unit_price : (oi.rate || oi.price || oi.mrp || 0),
          mrp: oi.mrp || oi.rate || 0,
          disc1: oi.discount_1_percent || 0,
          disc2: oi.discount_2_percent || 0,
          gst_percent: oi.gst_percent || 0
        }));

        const serverCalc = calculator.calculateBillItemsAndSummary(db, {
          customerId: order.customer_id,
          items: rawItems,
          roundOffEnabled: true,
          user: req.user
        });

        // Generate invoice number
        const finalInvoiceNo = generateNewInvoiceNumber(db, order.customer_id, serverCalc.summary.total_gst);
        const creatorId = req.user ? (req.user.id || req.user.userId) : order.created_by_user_id;

        // Insert invoice
        const invoiceStmt = db.prepare(`
          INSERT INTO invoices 
          (customer_id, invoice_no, due_date, total_amount, total_discount, total_gst, 
           round_off, grand_total, previous_due, invoice_date, created_by_user_id, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
        `);

        const invoiceResult = invoiceStmt.run(
          order.customer_id,
          finalInvoiceNo,
          null,
          serverCalc.summary.subtotal,
          serverCalc.summary.total_discount,
          serverCalc.summary.total_gst,
          serverCalc.summary.round_off,
          serverCalc.summary.grand_total,
          serverCalc.previous_due,
          new Date().toISOString().slice(0, 10),
          creatorId
        );

        const invoiceId = invoiceResult.lastInsertRowid;

        // Insert invoice line items
        const itemStmt = db.prepare(`
          INSERT INTO invoice_items
          (invoice_id, product_id, variant_id, batch_id, pack_value, pack_type, batch_no, 
           exp_date, qty, scheme, free, mrp, rate, amount, discount_1_percent, discount_1_amount,
           discount_2_percent, discount_2_amount, gst_percent, gst_amount, sgst_amount, cgst_amount,
           final_amount, gst_reverse, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
        `);

        serverCalc.items.forEach(item => {
          itemStmt.run(
            invoiceId,
            item.product_id,
            item.variant_id,
            item.batch_id,
            item.pack_value,
            item.pack_type,
            item.batch_no,
            item.exp_date,
            item.qty,
            item.scheme,
            item.free,
            item.mrp || item.rate || 0,
            item.rate,
            item.amount,
            item.discount_1_percent,
            item.discount_1_amount,
            item.discount_2_percent,
            item.discount_2_amount,
            item.gst_percent,
            item.gst_amount,
            item.sgst_amount,
            item.cgst_amount,
            item.final_amount,
            item.gst_reverse ? 1 : 0
          );
        });

        // Update order state to Stage 3 (Fulfilled) and attach bill reference
        db.prepare(`
          UPDATE orders 
          SET current_stage = 'stage3',
              status = 'completed',
              bill_reference = ?,
              delivery_date = COALESCE(delivery_date, datetime('now')),
              last_edited_by_user_id = ?,
              updated_at = datetime('now')
          WHERE id = ?
        `).run(finalInvoiceNo, creatorId, orderId);

        dataBus.broadcast('billing:invoice', 'created', {
          id: invoiceId,
          customer_id: order.customer_id,
          grand_total: serverCalc.summary.grand_total
        });
        dataBus.broadcast('billing:ledger', 'updated', { customer_id: order.customer_id });
        dataBus.broadcast('orders:order', 'updated', { id: orderId });

        // Audit log
        activityLogger.logActivity(req, {
          module: 'billing',
          action: 'convert_order',
          resourceType: 'order',
          resourceId: orderId,
          resourceName: order.order_number,
          metadata: { invoice_id: invoiceId, invoice_no: finalInvoiceNo, grand_total: serverCalc.summary.grand_total }
        });

        res.json({
          success: true,
          message: 'Order successfully converted to invoice ' + finalInvoiceNo,
          invoice_id: invoiceId,
          invoice_no: finalInvoiceNo,
          grand_total: serverCalc.summary.grand_total,
          order_id: orderId
        });
      } catch (err) {
        console.error('Error converting order to invoice:', err);
        res.status(500).json({ error: 'Failed to convert order to invoice: ' + err.message });
      }
    },

    // Get billing summary
    getBillingSummary: (req, res) => {
      try {
        const { customer_id, start_date, end_date } = req.query;
        const workerScope = getWorkerContactScope(req, 'c');

        let sql = `
          SELECT 
            COUNT(i.id) as total_invoices,
            SUM(i.grand_total) as total_amount,
            SUM(i.total_discount) as total_discount,
            SUM(i.total_gst) as total_tax,
            AVG(i.grand_total) as average_invoice,
            MIN(i.created_at) as earliest_date,
            MAX(i.created_at) as latest_date
          FROM invoices i
          JOIN contacts c ON i.customer_id = c.id
          WHERE 1=1
        `;
        const params = [];

        if (customer_id) {
          sql += ' AND i.customer_id = ?';
          params.push(customer_id);
        } else if (workerScope) {
          const safeUserId = String(req.user.id || req.user.userId).replace(/'/g, "''");
          sql += ` AND ${workerScope} AND c.id NOT IN (SELECT contact_id FROM user_contact_access WHERE user_id = '${safeUserId}' AND exclude_from_stats = 1)`;
        } else {
          sql += ' AND c.exclude_from_stats = 0';
        }

        if (start_date) {
          sql += ' AND created_at >= ?';
          params.push(start_date);
        }

        if (end_date) {
          sql += ' AND created_at <= ?';
          params.push(end_date);
        }

        const stmt = db.prepare(sql);
        const summary = stmt.get(...params);

        res.json({
          success: true,
          data: summary || {
            total_invoices: 0,
            total_amount: 0,
            total_discount: 0,
            total_tax: 0,
            average_invoice: 0
          }
        });
      } catch (error) {
        console.error('Error getting summary:', error);
        res.status(500).json({ error: error.message });
      }
    },

    // Server-authoritative Dashboard Metrics (for Android & Web parity)
    getDashboardMetrics: (req, res) => {
      try {
        const { preset, start_date, end_date, customer_id } = req.query;
        const response = billingDepartment.getDashboardMetrics(db, req.user, {
          preset: preset || 'all',
          startDate: start_date,
          endDate: end_date,
          customerId: customer_id,
          requestId: req.requestId
        });

        if (req.headers['x-client-platform'] === 'android') {
          return res.json(response);
        }

        res.json(response);
      } catch (error) {
        console.error('Error calculating dashboard metrics:', error);
        res.status(500).json({ success: false, error: error.message });
      }
    },

    // Get all customers with their ledger balances and financial metrics
    getLedgerCustomers: (req, res) => {
      try {
        const isWorker = req.user && req.user.role === 'worker';
        const safeUserId = isWorker ? String(req.user.id || req.user.userId).replace(/'/g, "''") : null;
        const workerScope = getWorkerContactScope(req, 'c');
        const scopeClause = workerScope ? ` AND ${workerScope}` : '';

        const selectExclude = isWorker
          ? `COALESCE(uca.exclude_from_stats, 0) as exclude_from_stats`
          : `c.exclude_from_stats`;

        const joinUca = isWorker
          ? `LEFT JOIN user_contact_access uca ON uca.contact_id = c.id AND uca.user_id = '${safeUserId}'`
          : '';

        // Get all customers with ledger entries only (those with actual invoices/payments)
        const customers = db.prepare(`
          SELECT 
            c.id,
            c.name,
            c.phone,
            c.opening_balance,
            c.ledger_token,
            ${selectExclude},
            c.active,
            c.last_activity,
            COALESCE(l.current_due, 0) as current_due,
            COALESCE((SELECT SUM(grand_total) FROM invoices WHERE customer_id = c.id), 0) as total_debit,
            COALESCE((SELECT SUM(amount) FROM payments WHERE customer_id = c.id AND type = 'PAYMENT'), 0) +
            COALESCE((SELECT SUM(credit_amount) FROM payments WHERE customer_id = c.id AND type = 'CREDIT_NOTE'), 0) as total_credit,
            COALESCE(l.total_bills, 0) as total_bills,
            COALESCE(l.total_payments, 0) as total_payments,
            l.updated_at as ledger_updated_at,
            (SELECT MAX(COALESCE(order_date, created_at)) FROM orders WHERE customer_id = c.id AND (status IS NULL OR LOWER(status) != 'cancelled')) as last_order_date,
            (SELECT MAX(COALESCE(invoice_date, created_at)) FROM invoices WHERE customer_id = c.id) as last_bill_date,
            (SELECT MAX(COALESCE(payment_date, created_at)) FROM payments WHERE customer_id = c.id AND type = 'PAYMENT') as last_payment_date,
            COALESCE(u_creator.role, 'owner') as created_by_role,
            COALESCE(u_creator.full_name, u_creator.username, u_creator.google_name, 'Admin') as created_by_name,
            u_editor.role as last_edited_by_role,
            COALESCE(u_editor.full_name, u_editor.username, u_editor.google_name) as last_edited_by_name

          FROM contacts c
          ${joinUca}
          LEFT JOIN users u_creator ON c.created_by_user_id = u_creator.id
          LEFT JOIN users u_editor ON c.last_edited_by_user_id = u_editor.id
          LEFT JOIN ledger l ON c.id = l.customer_id
          WHERE (c.type IS NULL OR LOWER(c.type) = 'customer')
            AND (l.id IS NOT NULL OR COALESCE(c.opening_balance, 0) != 0)
            ${scopeClause}
          ORDER BY c.name ASC
        `).all();

        // Format response for ledger view - include opening balance in total due calculation
        const formattedCustomers = customers.map(c => {
          const openingBalance = Number(c.opening_balance) || 0;
          const currentDue = Number(c.current_due) || 0;
          const amountDueWithOpening = currentDue + openingBalance;

          // Calculate days overdue (grace period of 30 days)
          let daysOverdue = 0;
          if (amountDueWithOpening > 0 && c.last_bill_date) {
            const lastBill = new Date(c.last_bill_date);
            const daysSinceBill = Math.floor((new Date() - lastBill) / (1000 * 60 * 60 * 24));
            daysOverdue = Math.max(0, daysSinceBill - 30);
          }

          const status = daysOverdue > 0 ? 'OVERDUE' : (amountDueWithOpening > 0 ? 'DUE' : (amountDueWithOpening < 0 ? 'CREDIT' : 'CLEAR'));
          const token = c.ledger_token || getOrCreateCustomerLedgerToken(db, c.id);

          return {
            customerId: String(c.id),
            customer_id: c.id,
            customerName: c.name,
            phone: c.phone || null,
            opening_balance: openingBalance,
            exclude_from_stats: Boolean(c.exclude_from_stats),
            excludeFromStats: Boolean(c.exclude_from_stats),
            amountDue: amountDueWithOpening,
            balance: amountDueWithOpening,
            status: status,
            current_due: c.current_due,
            total_debit: c.total_debit || 0,
            total_credit: c.total_credit || 0,
            total_outstanding: amountDueWithOpening, // Total due including opening balance
            total_bills: c.total_bills,
            total_payments: c.total_payments,
            daysOverdue: daysOverdue,
            days_overdue: daysOverdue,
            lastOrderDate: c.last_order_date || null,
            last_order_date: c.last_order_date || null,
            lastBillDate: c.last_bill_date || null,
            last_bill_date: c.last_bill_date || null,
            lastPaymentDate: c.last_payment_date || null,
            last_payment_date: c.last_payment_date || null,
            active: c.active || 'ACTIVE',
            last_activity: c.last_activity,
            created_by_role: c.created_by_role,
            created_by_name: c.created_by_name,
            last_edited_by_role: c.last_edited_by_role,
            last_edited_by_name: c.last_edited_by_name,
            ledger_token: token,
            ledgerToken: token,
            token: token,
            share_url: `https://mac.faizal.uk/ledger/${token}`
          };
        });

        const isAndroidClient = req.headers['x-client-platform'] === 'android' || req.query.format === 'array';
        if (isAndroidClient && !req.query.format_object) {
          return res.json(formattedCustomers);
        }

        res.json({
          success: true,
          data: formattedCustomers,
          count: formattedCustomers.length
        });
      } catch (error) {
        console.error('Error getting ledger customers:', error);
        res.status(500).json({ error: error.message });
      }
    },

    // Get public ledger for a specific customer (backward-compatible with web customer-ledger.js)
    getPublicLedger: (req, res) => {
      try {
        const identifier = req.params.customerId || req.params.token || req.query.token || req.query.id;
        if (!identifier) {
          return res.status(400).json({ success: false, error: 'Customer identifier is required' });
        }

        // Require unguessable token for unauthenticated public requests to prevent IDOR enumeration
        const isAuth = Boolean(req.user);
        const response = billingDepartment.getCustomerStatement(db, identifier, req.user, {
          requestId: req.requestId,
          tokenOnly: !isAuth
        });

        if (!response.success) {
          return res.status(response.error?.status || 404).json(response.error || { error: 'Ledger not found or invalid link' });
        }

        if (!isAuth) {
          try {
            const rawCust = response.data?.raw?.customer || response.data?.customer;
            const customerId = rawCust?.id || rawCust?.customer_id;
            const token = rawCust?.ledger_token || rawCust?.token || identifier;
            if (customerId) {
              setImmediate(() => {
                try {
                  const { recordAccess } = require('../../../core/billing/link-telemetry');
                  recordAccess(db, { customerId, ledgerToken: token, eventType: 'VIEW', req });
                } catch (_) { }
              });
            }
          } catch (_) { }
        }

        const outData = response.data?.raw || response.data || {};
        try {
          const rawCust = outData.customer;
          const customerId = rawCust?.id || rawCust?.customer_id;
          if (customerId) {
            const customerOrders = db.prepare(`
              SELECT 
                o.id,
                o.order_number,
                o.current_stage,
                o.status,
                o.order_date,
                o.total_amount,
                o.bill_reference,
                (SELECT COUNT(*) FROM order_items oi WHERE oi.order_id = o.id) as item_count,
                (
                  SELECT json_group_array(
                    json_object(
                      'product_name', COALESCE(p.name, 'Item'),
                      'pack', COALESCE(v.pack_size_value || ' ' || v.pack_size_type, ''),
                      'batch_no', COALESCE(b.batch_no, ''),
                      'quantity', oi.quantity,
                      'unit_price', oi.unit_price,
                      'line_total', oi.line_total
                    )
                  )
                  FROM order_items oi
                  LEFT JOIN products p ON oi.product_id = p.id
                  LEFT JOIN variants v ON oi.variant_id = v.id
                  LEFT JOIN batches b ON oi.batch_id = b.id
                  WHERE oi.order_id = o.id
                ) as items_json
              FROM orders o
              WHERE o.customer_id = ?
              ORDER BY o.id DESC
              LIMIT 50
            `).all(customerId);

            outData.orders = customerOrders.map(ord => {
              let parsedItems = [];
              try { parsedItems = JSON.parse(ord.items_json || '[]'); } catch (_) { }
              const { items_json, ...rest } = ord;
              return { ...rest, items: parsedItems };
            });
          } else {
            outData.orders = [];
          }
        } catch (ordErr) {
          console.error('Failed to load customer orders for public ledger:', ordErr.message);
          outData.orders = [];
        }

        return res.json({
          success: true,
          data: outData,
          meta: response.meta
        });
      } catch (error) {
        console.error('Error getting public ledger:', error);
        res.status(500).json({ error: 'Failed to load ledger data' });
      }
    },

    exportPublicLedgerPDF: async (req, res) => {
      try {
        const identifier = req.params.customerId || req.params.token || req.query.token || req.query.id;
        if (!identifier) {
          return res.status(400).json({ error: 'Customer identifier is required' });
        }

        const isAuth = Boolean(req.user);
        const response = billingDepartment.getCustomerStatement(db, identifier, req.user, {
          requestId: req.requestId,
          tokenOnly: !isAuth
        });

        if (!response.success) {
          return res.status(response.error?.status || 404).json(response.error || { error: 'Ledger not found or invalid link' });
        }

        const outData = response.data?.raw || response.data || {};
        const customer = outData.customer;
        if (!customer) {
          return res.status(404).json({ error: 'Customer not found' });
        }

        if (!customer.ledger_token && customer.id) {
          customer.ledger_token = getOrCreateCustomerLedgerToken(db, customer.id);
        }

        const appSettings = {};
        try {
          const rows = db.prepare('SELECT setting_key, setting_value FROM app_settings').all();
          for (const r of rows) appSettings[r.setting_key] = r.setting_value;
        } catch (_) {}

        const proto = req.headers['x-forwarded-proto'] || req.protocol || 'https';
        const host = req.get('host');
        const baseUrl = host ? `${proto}://${host}` : 'https://mac.faizal.uk';

        const SuiteCoreBridge = require(path.resolve(__dirname, '../../../../../apps/web-desktop/shared/suite_core_bridge.js'));
        if (!SuiteCoreBridge || !SuiteCoreBridge.isWasmLoaded()) {
          throw new Error('[Billing] WebAssembly core (suite_core.wasm) not loaded for ledger PDF export.');
        }

        const formatLedgerDateField = (val) => {
          if (!val) return '';
          const d = new Date(val);
          return Number.isNaN(d.getTime()) ? String(val) : d.toISOString().split('T')[0];
        };

        const generatedAt = new Date().toLocaleString('en-IN', {
          day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true
        });

        const resRender = SuiteCoreBridge.renderLedgerPdf({
          scope: 'single',
          mode: 'consolidated',
          generated_at: generatedAt,
          base_url: baseUrl,
          time_filter: req.query.timeFilter || 'all',
          custom_month: req.query.customMonth || '',
          custom_year: req.query.customYear || '',
          search: req.query.search || '',
          current_date_days: Math.floor(Date.now() / (1000 * 60 * 60 * 24)),
          app_settings: appSettings,
          customers: [{
            id: String(customer.id || ''),
            name: String(customer.name || 'Customer'),
            phone: String(customer.phone || ''),
            email: String(customer.email || ''),
            address: String(customer.address || ''),
            gstin: String(customer.gstin || ''),
            ledger_token: String(customer.ledger_token || ''),
            opening_balance: Number(customer.opening_balance || 0),
            credit_limit: customer.credit_limit != null ? Number(customer.credit_limit) : null,
            bills: (outData.bills || []).map(b => ({
              id: String(b.id),
              invoice_no: String(b.invoice_no || ''),
              date: formatLedgerDateField(b.invoice_date || b.created_at),
              due_date: b.due_date ? formatLedgerDateField(b.due_date) : null,
              amount: Number(b.amount ?? b.grand_total ?? b.total_amount ?? 0)
            })),
            payments: (outData.payments || []).map(p => ({
              id: String(p.id),
              reference_no: String(p.reference_number || ''),
              date: formatLedgerDateField(p.payment_date || p.created_at),
              amount: Number(p.type === 'CREDIT_NOTE' ? (p.credit_amount ?? p.amount ?? 0) : (p.amount ?? 0)),
              is_credit_note: p.type === 'CREDIT_NOTE',
              payment_medium: p.payment_medium || null
            }))
          }]
        });

        const pdfBuffer = Buffer.from(resRender.pdf_base64, 'base64');
        const safeName = String(customer.name || 'Customer').replace(/[^a-zA-Z0-9_-]+/g, '_');
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename="Ledger_${safeName}.pdf"`);
        return res.send(pdfBuffer);
      } catch (error) {
        console.error('Error exporting public ledger PDF:', error);
        return res.status(500).json({ error: 'Failed to export ledger PDF' });
      }
    },

    getPublicLedgerInvoicePdf: async (req, res) => {
      try {
        const { token, invoiceId } = req.params;
        const { findCustomerByLedgerToken } = require('../../../core/billing/ledger-token');
        const customer = findCustomerByLedgerToken(db, token);
        if (!customer) {
          return res.status(404).json({ error: 'Invalid ledger token' });
        }

        const inv = db.prepare('SELECT id, invoice_no FROM invoices WHERE id = ? AND customer_id = ?').get(Number(invoiceId), customer.id);
        if (!inv) {
          return res.status(404).json({ error: 'Invoice not found for this customer' });
        }

        const dbPath = getDatabasePath();
        const pdfPath = await generateInvoicePDF(dbPath, inv.invoice_no, null, 'export');
        const pdfBuffer = fs.readFileSync(pdfPath);
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `inline; filename="Invoice_${inv.invoice_no}.pdf"`);
        res.send(pdfBuffer);
        setImmediate(() => {
          try { if (fs.existsSync(pdfPath)) fs.unlinkSync(pdfPath); } catch (_) {}
        });
      } catch (error) {
        console.error('Error serving public ledger invoice PDF:', error);
        res.status(500).json({ error: 'Failed to generate invoice PDF' });
      }
    },

    getPublicLedgerPaymentPdf: (req, res) => {
      try {
        const { token, paymentId } = req.params;
        const { findCustomerByLedgerToken } = require('../../../core/billing/ledger-token');
        const customer = findCustomerByLedgerToken(db, token);
        if (!customer) {
          return res.status(404).json({ error: 'Invalid ledger token' });
        }

        const pmt = db.prepare('SELECT id, reference_number FROM payments WHERE id = ? AND customer_id = ?').get(Number(paymentId), customer.id);
        if (!pmt) {
          return res.status(404).json({ error: 'Payment not found for this customer' });
        }

        const dbPath = getDatabasePath();
        const pdfPath = generatePaymentPDF(dbPath, pmt.id, { export_mode: true });
        const pdfBuffer = fs.readFileSync(pdfPath);
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `inline; filename="Receipt_${pmt.reference_number || pmt.id}.pdf"`);
        res.send(pdfBuffer);
        setImmediate(() => {
          try { if (fs.existsSync(pdfPath)) fs.unlinkSync(pdfPath); } catch (_) {}
        });
      } catch (error) {
        console.error('Error serving public ledger payment PDF:', error);
        res.status(500).json({ error: 'Failed to generate payment PDF' });
      }
    },

    exportLedgerPDF: async (req, res) => {
      try {
        const customerId = req.query.customerId || req.query.id;
        const customerName = req.query.customerName;
        const appSettings = {};
        try {
          const rows = db.prepare('SELECT setting_key, setting_value FROM app_settings').all();
          for (const r of rows) appSettings[r.setting_key] = r.setting_value;
        } catch (_) {}

        const proto = req.headers['x-forwarded-proto'] || req.protocol || 'https';
        const host = req.get('host');
        const baseUrl = host ? `${proto}://${host}` : 'https://mac.faizal.uk';
        const filter = {
          timeFilter: req.query.timeFilter || 'all',
          customMonth: req.query.customMonth || '',
          customYear: req.query.customYear || '',
          search: req.query.search || ''
        };

        const SuiteCoreBridge = require(path.resolve(__dirname, '../../../../../apps/web-desktop/shared/suite_core_bridge.js'));
        if (!SuiteCoreBridge || !SuiteCoreBridge.isWasmLoaded()) {
          throw new Error('[Billing] WebAssembly core (suite_core.wasm) not loaded for ledger PDF export.');
        }

        const formatLedgerDateField = (val) => {
          if (!val) return '';
          const d = new Date(val);
          return Number.isNaN(d.getTime()) ? String(val) : d.toISOString().split('T')[0];
        };
        const generatedAt = new Date().toLocaleString('en-IN', {
          day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true
        });
        const mapCustomerPayload = (cust, cBills, cPmts) => ({
          id: String(cust.id || cust.customer_id || ''),
          name: String(cust.name || cust.customerName || 'Customer'),
          phone: String(cust.phone || ''),
          email: String(cust.email || ''),
          address: String(cust.address || ''),
          gstin: String(cust.gstin || ''),
          ledger_token: String(cust.ledger_token || ''),
          opening_balance: Number(cust.opening_balance || 0),
          bills: (cBills || []).map(b => ({
            id: String(b.id),
            invoice_no: String(b.invoice_no || ''),
            date: formatLedgerDateField(b.invoice_date || b.created_at),
            due_date: b.due_date ? formatLedgerDateField(b.due_date) : null,
            amount: Number(b.amount ?? b.grand_total ?? b.total_amount ?? 0)
          })),
          payments: (cPmts || []).map(p => ({
            id: String(p.id),
            reference_no: String(p.reference_number || ''),
            date: formatLedgerDateField(p.payment_date || p.created_at),
            amount: Number(p.type === 'CREDIT_NOTE' ? (p.credit_amount ?? p.amount ?? 0) : (p.amount ?? 0)),
            is_credit_note: p.type === 'CREDIT_NOTE',
            payment_medium: p.payment_medium || null
          }))
        });

        // Single-customer export
        if (customerId || customerName) {
          let targetId = customerId;
          if (!targetId && customerName) {
            const cRow = db.prepare('SELECT id FROM contacts WHERE LOWER(name) = LOWER(?)').get(String(customerName).trim());
            if (cRow) targetId = String(cRow.id);
          }
          if (!targetId) {
            return res.status(404).json({ error: 'Customer not found' });
          }

          const response = billingDepartment.getCustomerStatement(db, targetId, req.user, {
            requestId: req.requestId,
            tokenOnly: false
          });
          if (!response.success) {
            return res.status(response.error?.status || 404).json(response.error || { error: 'Customer statement not found' });
          }

          const outData = response.data?.raw || response.data || {};
          const customer = outData.customer;
          if (customer && !customer.ledger_token && customer.id) {
            customer.ledger_token = getOrCreateCustomerLedgerToken(db, customer.id);
          }

          const resRender = SuiteCoreBridge.renderLedgerPdf({
            scope: 'single',
            mode: 'consolidated',
            generated_at: generatedAt,
            base_url: baseUrl,
            time_filter: filter.timeFilter,
            custom_month: filter.customMonth,
            custom_year: filter.customYear,
            search: filter.search,
            current_date_days: Math.floor(Date.now() / (1000 * 60 * 60 * 24)),
            app_settings: appSettings,
            customers: [mapCustomerPayload(customer, outData.bills || [], outData.payments || [])]
          });
          const pdfBuffer = Buffer.from(resRender.pdf_base64, 'base64');

          const safeName = String(customer.name || 'Customer').replace(/[^a-zA-Z0-9_-]+/g, '_');
          const disposition = req.query.download === '1' ? 'attachment' : 'inline';
          res.setHeader('Content-Type', 'application/pdf');
          res.setHeader('Content-Disposition', `${disposition}; filename="Ledger_${safeName}.pdf"`);
          return res.send(pdfBuffer);
        }

        // All-customers consolidated export
        const isWorker = req.user && req.user.role === 'worker';
        let contacts = [];
        if (isWorker) {
          const safeUserId = String(req.user.id || req.user.userId);
          contacts = db.prepare(`
            SELECT id, name, phone, email, address, gstin, opening_balance, exclude_from_stats, ledger_token
            FROM contacts c
            WHERE (c.type IS NULL OR LOWER(c.type) = 'customer')
              AND (
                c.id IN (SELECT contact_id FROM user_contact_access WHERE user_id = ?)
                OR c.created_by_user_id IN (SELECT id FROM users WHERE role = 'worker')
                OR c.created_by_user_id = ?
              )
            ORDER BY c.name ASC
          `).all(safeUserId, safeUserId);
        } else {
          contacts = db.prepare(`
            SELECT id, name, phone, email, address, gstin, opening_balance, exclude_from_stats, ledger_token
            FROM contacts
            WHERE (type IS NULL OR LOWER(type) = 'customer')
              AND COALESCE(exclude_from_stats, 0) = 0
            ORDER BY name ASC
          `).all();
        }

        const allBills = db.prepare(`
          SELECT id, customer_id, invoice_no, invoice_date, due_date, created_at, grand_total, total_amount
          FROM invoices
          ORDER BY COALESCE(invoice_date, created_at) ASC
        `).all();
        const allPayments = db.prepare(`
          SELECT id, customer_id, reference_number, payment_date, created_at, amount, credit_amount, type, payment_medium
          FROM payments
          ORDER BY COALESCE(payment_date, created_at) ASC
        `).all();

        const billsByCust = new Map();
        for (const b of allBills) {
          if (!billsByCust.has(b.customer_id)) billsByCust.set(b.customer_id, []);
          billsByCust.get(b.customer_id).push(b);
        }
        const pmtsByCust = new Map();
        for (const p of allPayments) {
          if (!pmtsByCust.has(p.customer_id)) pmtsByCust.set(p.customer_id, []);
          pmtsByCust.get(p.customer_id).push(p);
        }

        const enrichedCustomers = contacts.map(c => {
          const cBills = billsByCust.get(c.id) || [];
          const cPmts = pmtsByCust.get(c.id) || [];
          if (cBills.length === 0 && cPmts.length === 0 && Number(c.opening_balance || 0) === 0) {
            return null;
          }
          if (!c.ledger_token) {
            c.ledger_token = getOrCreateCustomerLedgerToken(db, c.id);
          }
          return mapCustomerPayload(c, cBills, cPmts);
        }).filter(Boolean);

        const mode = ['consolidated', 'separate', 'both'].includes(String(req.query.mode || '').toLowerCase())
          ? String(req.query.mode).toLowerCase()
          : 'consolidated';

        const resRender = SuiteCoreBridge.renderLedgerPdf({
          scope: 'all',
          mode,
          generated_at: generatedAt,
          base_url: baseUrl,
          time_filter: filter.timeFilter,
          custom_month: filter.customMonth,
          custom_year: filter.customYear,
          search: filter.search,
          current_date_days: Math.floor(Date.now() / (1000 * 60 * 60 * 24)),
          app_settings: appSettings,
          customers: enrichedCustomers
        });
        const pdfBuffer = Buffer.from(resRender.pdf_base64, 'base64');

        const modeFileSuffix = mode === 'both' ? 'Combined' : (mode === 'separate' ? 'Separate' : 'Consolidated');
        const disposition = req.query.download === '1' ? 'attachment' : 'inline';
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `${disposition}; filename="Ledger_All_Customers_${modeFileSuffix}.pdf"`);
        return res.send(pdfBuffer);
      } catch (error) {
        console.error('Error exporting consolidated ledger PDF:', error);
        return res.status(500).json({ error: 'Failed to export consolidated ledger PDF' });
      }
    },

    // Server-authoritative Customer Statement of Account endpoint
    trackPublicLedgerEvent: (req, res) => {
      try {
        const { token, event_type, dwell_seconds, scroll_depth, metadata, source, ref_number } = req.body || {};
        if (!token) return res.status(400).json({ error: 'Token is required' });

        const { findCustomerByLedgerToken } = require('../../../core/billing/ledger-token');
        const customer = findCustomerByLedgerToken(db, token);
        if (!customer) return res.status(404).json({ error: 'Invalid ledger token' });

        const { recordAccess } = require('../../../core/billing/link-telemetry');
        recordAccess(db, {
          customerId: customer.id,
          ledgerToken: token,
          eventType: event_type || 'ENGAGE',
          req,
          dwellSeconds: dwell_seconds || 0,
          scrollDepth: scroll_depth || 0,
          metadata,
          source: source || req.body?.source,
          refNumber: ref_number || req.body?.ref_number
        });

        res.json({ success: true });
      } catch (err) {
        console.error('Error tracking public ledger event:', err);
        res.status(500).json({ error: 'Failed to record tracking event' });
      }
    },

    getLedgerTracking: (req, res) => {
      try {
        const identifier = req.params.token || req.params.customerId;
        const { getTrackingSummary } = require('../../../core/billing/link-telemetry');
        const summary = getTrackingSummary(db, identifier);
        if (!summary) return res.status(404).json({ error: 'Tracking data not found for customer' });
        res.json(summary);
      } catch (err) {
        console.error('Error getting ledger tracking:', err);
        res.status(500).json({ error: 'Failed to retrieve tracking data' });
      }
    },

    getPublicCustomerItems: (req, res) => {
      try {
        const { token } = req.params;
        if (!token) return res.status(400).json({ error: 'Token is required' });

        const { findCustomerByLedgerToken } = require('../../../core/billing/ledger-token');
        const customer = findCustomerByLedgerToken(db, token);
        if (!customer) return res.status(404).json({ error: 'Invalid ledger token' });

        const items = db.prepare(`
          SELECT 
            ii.id, 
            ii.product_id, 
            COALESCE(p.name, 'Item #' || ii.product_id) as product_name, 
            ii.qty, 
            ii.rate, 
            ii.pack_value,
            i.invoice_no, 
            COALESCE(i.invoice_date, i.created_at) as invoice_date
          FROM invoice_items ii
          JOIN invoices i ON ii.invoice_id = i.id
          LEFT JOIN products p ON ii.product_id = p.id
          WHERE i.customer_id = ?
          ORDER BY i.created_at DESC
          LIMIT 150
        `).all(customer.id);

        let catalog = [];
        try {
          const rows = db.prepare(`
            SELECT 
              p.id as product_id,
              p.name as product_name,
              COALESCE(c.name, 'General') as category,
              COALESCE(p.classification, 'Non-Gold') as classification,
              v.id as variant_id,
              v.pack_size_value,
              v.pack_size_type,
              b.id as batch_id,
              b.batch_no,
              b.mrp,
              b.exp_date,
              b.units_sold
            FROM products p
            LEFT JOIN categories c ON p.category_id = c.id
            LEFT JOIN variants v ON v.product_id = p.id
            LEFT JOIN batches b ON b.id = (
              SELECT b2.id 
              FROM batches b2 
              WHERE b2.variant_id = v.id 
                AND (b2.exp_date IS NULL OR date(b2.exp_date) >= date('now'))
              ORDER BY b2.id DESC 
              LIMIT 1
            )
            ORDER BY p.name ASC, v.id ASC
          `).all();

          const productMap = new Map();
          rows.forEach(r => {
            if (!productMap.has(r.product_id)) {
              productMap.set(r.product_id, {
                id: r.product_id,
                name: r.product_name,
                category: r.category,
                classification: r.classification,
                variants: []
              });
            }
            const prod = productMap.get(r.product_id);
            if (r.variant_id) {
              const packVal = r.pack_size_value ? String(r.pack_size_value).trim() : '';
              const packType = r.pack_size_type ? String(r.pack_size_type).trim() : '';
              const unit = (packVal && packType) ? `${packVal} ${packType}` : (packVal || packType || '1 Unit');
              prod.variants.push({
                id: r.variant_id,
                pack_size_value: r.pack_size_value,
                pack_size_type: r.pack_size_type,
                unit,
                batch_id: r.batch_id || null,
                batch_no: r.batch_no || 'Standard Lot',
                mrp: Number(r.mrp) || 0,
                price: Number(r.mrp) || 0,
                exp_date: r.exp_date || null
              });
            }
          });

          catalog = Array.from(productMap.values()).map(p => {
            const defVar = p.variants[0] || {};
            return {
              ...p,
              variant_id: defVar.id || null,
              batch_id: defVar.batch_id || null,
              batch_no: defVar.batch_no || '',
              unit: defVar.unit || '1 Unit',
              mrp: defVar.mrp || 0,
              price: defVar.price || 0
            };
          });
        } catch (e) {
          console.error('Error fetching kiosk catalog:', e);
        }

        return res.json({
          success: true,
          customer: {
            id: customer.id,
            name: customer.name,
            phone: customer.phone,
            creditLimit: customer.credit_limit
          },
          items,
          catalog
        });
      } catch (err) {
        console.error('Error fetching public customer items:', err);
        return res.status(500).json({ error: 'Failed to fetch items' });
      }
    },

    submitPublicKioskOrder: async (req, res) => {
      try {
        const { token, items = [], notes = '', promoCode = '', promoDiscount = 0 } = req.body || {};
        if (!token) return res.status(400).json({ error: 'Token is required' });
        if (!Array.isArray(items) || items.length === 0) {
          return res.status(400).json({ error: 'At least one item is required in the order' });
        }

        const { findCustomerByLedgerToken } = require('../../../core/billing/ledger-token');
        const customer = findCustomerByLedgerToken(db, token);
        if (!customer) return res.status(404).json({ error: 'Invalid customer token' });

        let subtotal = 0;
        items.forEach(it => {
          subtotal += (Number(it.qty) || 1) * (Number(it.rate || it.price) || 0);
        });
        const discountAmount = Math.max(0, Number(promoDiscount) || 0);
        const totalAmount = Math.max(0, subtotal - discountAmount);

        // Canonical order number sequence ORD-YY####
        const ordersCore = require('../../../core/orders/handlers');
        const generateOrderNumber = ordersCore.generateOrderNumber || (typeof ordersCore === 'function' && ordersCore(db).generateOrderNumber);
        const orderNumber = typeof generateOrderNumber === 'function' ? generateOrderNumber(db) : `ORD-${new Date().getFullYear().toString().slice(-2)}${Math.floor(1000 + Math.random() * 9000)}`;

        const insertOrderStmt = db.prepare(`
          INSERT INTO orders (
            order_number, customer_id, current_stage, order_date, status,
            total_amount, order_notes, created_at, updated_at
          ) VALUES (
            ?, ?, 'stage1', datetime('now'), 'pending',
            ?, ?, datetime('now'), datetime('now')
          )
        `);

        const fullNotes = notes ? `[Kiosk] ${notes}${discountAmount > 0 ? ` (Rebate: -₹${discountAmount})` : ''}` : (discountAmount > 0 ? `[Kiosk] Rebate: -₹${discountAmount}` : '');
        const orderResult = insertOrderStmt.run(
          orderNumber,
          customer.id,
          totalAmount,
          fullNotes
        );
        const orderId = orderResult.lastInsertRowid;

        const insertItemStmt = db.prepare(`
          INSERT INTO order_items (
            order_id, product_id, variant_id, batch_id, quantity, unit_price, line_total
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
        `);

        items.forEach(it => {
          const qty = Math.max(1, Number(it.qty) || 1);
          const unitPrice = Number(it.rate || it.price) || 0;
          const lineTotal = qty * unitPrice;
          const pId = it.productId || it.product_id || null;
          let vId = it.variantId || it.variant_id || null;
          let bId = it.batchId || it.batch_id || null;

          if (!vId && pId) {
            const defVar = db.prepare('SELECT id FROM variants WHERE product_id = ? ORDER BY id ASC LIMIT 1').get(pId);
            if (defVar) vId = defVar.id;
          }

          if (!bId && vId) {
            const defBatch = db.prepare(`
              SELECT id FROM batches 
              WHERE variant_id = ? AND (exp_date IS NULL OR date(exp_date) >= date('now'))
              ORDER BY id DESC LIMIT 1
            `).get(vId);
            if (defBatch) bId = defBatch.id;
          }

          insertItemStmt.run(orderId, pId, vId, bId, qty, unitPrice, lineTotal);
        });

        // Send responsive email alert
        setImmediate(async () => {
          try {
            const { sendEmail } = require('../services/email-reminder-scheduler');
            if (typeof sendEmail === 'function') {
              const rowsHtml = items.map(it => `
                <tr>
                  <td style="padding: 8px 6px; border-bottom: 1px solid #e4e4e7;">
                    <div style="font-weight: 600; font-size: 13px;">${it.name || it.product_name}</div>
                    ${(it.unit || it.pack || it.batch_no) ? `<div style="font-size: 11px; color: #71717a;">${[it.unit || it.pack, it.batch_no ? `Batch: ${it.batch_no}` : ''].filter(Boolean).join(' · ')}</div>` : ''}
                  </td>
                  <td style="padding: 8px 6px; border-bottom: 1px solid #e4e4e7; text-align: center; font-size: 12px;">${it.qty}</td>
                  <td style="padding: 8px 6px; border-bottom: 1px solid #e4e4e7; text-align: right; font-size: 12px;">₹${(Number(it.rate || it.price) || 0).toLocaleString('en-IN')}</td>
                  <td style="padding: 8px 6px; border-bottom: 1px solid #e4e4e7; text-align: right; font-size: 12px; font-weight: 700;">₹${((Number(it.qty) || 1) * (Number(it.rate || it.price) || 0)).toLocaleString('en-IN')}</td>
                </tr>
              `).join('');

              const emailSubject = `Order #${orderNumber} · ${customer.name} (₹${totalAmount.toLocaleString('en-IN')})`;
              const emailHtml = `
                <!DOCTYPE html>
                <html>
                <head>
                  <meta name="viewport" content="width=device-width, initial-scale=1.0">
                  <style>
                    body { margin: 0; padding: 0; background: #f4f4f5; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; color: #18181b; }
                    .email-wrap { max-width: 580px; margin: 16px auto; background: #ffffff; border: 1.5px solid #000000; box-shadow: 3px 3px 0 #000; }
                    .email-bar { background: #000000; color: #ffffff; padding: 12px 16px; font-weight: 800; font-size: 13px; letter-spacing: 0.5px; }
                    .email-body { padding: 16px; }
                    .meta-row { font-size: 12px; line-height: 1.6; margin-bottom: 12px; border-bottom: 1px solid #e4e4e7; padding-bottom: 10px; }
                    .item-table { width: 100%; border-collapse: collapse; margin-top: 10px; font-size: 12px; }
                    .item-table th { background: #f4f4f5; text-align: left; padding: 8px 6px; font-weight: 700; border-bottom: 1.5px solid #000000; }
                    .total-box { margin-top: 14px; text-align: right; font-size: 14px; font-weight: 900; }
                    .info-box { margin-top: 16px; padding: 10px 12px; background: #f4f4f5; border: 1px solid #d4d4d8; font-size: 11px; color: #52525b; line-height: 1.4; }
                    @media only screen and (max-width: 480px) {
                      .email-wrap { margin: 8px auto; width: 94%; }
                      .email-body { padding: 12px; }
                      .item-table th, .item-table td { padding: 6px 4px; font-size: 11px; }
                    }
                  </style>
                </head>
                <body>
                  <div class="email-wrap">
                    <div class="email-bar">ORDER #${orderNumber}</div>
                    <div class="email-body">
                      <div class="meta-row">
                        <div><strong>Customer:</strong> ${customer.name} (${customer.phone || 'No phone'})</div>
                        <div><strong>Order Reference:</strong> ${orderNumber}</div>
                        <div><strong>Date:</strong> ${new Date().toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })}</div>
                        ${notes ? `<div style="margin-top: 6px; padding: 6px 8px; background: #fefce8; border-left: 3px solid #eab308;"><strong>Notes:</strong> ${notes}</div>` : ''}
                      </div>

                      <table class="item-table">
                        <thead>
                          <tr>
                            <th>ITEM</th>
                            <th style="text-align: center;">QTY</th>
                            <th style="text-align: right;">RATE</th>
                            <th style="text-align: right;">TOTAL</th>
                          </tr>
                        </thead>
                        <tbody>
                          ${rowsHtml}
                        </tbody>
                      </table>

                      <div class="total-box">
                        GRAND TOTAL: ₹${totalAmount.toLocaleString('en-IN')}
                      </div>

                      <div class="info-box">
                        Order received in pending queue. Ready for packing and invoice conversion.
                      </div>
                    </div>
                  </div>
                </body>
                </html>
              `;

              await sendEmail(db, {
                subject: emailSubject,
                html: emailHtml,
                text: `Order #${orderNumber} from ${customer.name} for ₹${totalAmount}`
              });
            }
          } catch (emailErr) {
            console.error('[KioskOrder] Failed to send email alert:', emailErr.message);
          }
        });

        return res.json({
          success: true,
          orderNumber,
          totalAmount,
          message: 'Order placed. Queued for packing & billing.'
        });
      } catch (err) {
        console.error('Error submitting kiosk order:', err);
        return res.status(500).json({ error: 'Failed to place order' });
      }
    },

    getCustomerStatement: (req, res) => {
      try {
        const customerId = req.params.id || req.params.customerId;
        const calculator = require('../../../core/billing/calculator');
        const statement = calculator.calculateCustomerStatement(db, customerId, req.user);

        if (!statement.success) {
          return res.status(statement.error === 'Customer not found' ? 404 : 403).json(buildCustomerStatementResponse(statement, req.requestId));
        }

        const response = buildCustomerStatementResponse(statement, req.requestId);
        return res.json(response);
      } catch (error) {
        console.error('Error getting customer statement:', error);
        res.status(500).json({ success: false, error: error.message });
      }
    },

    // ============= CUSTOMER PREFERENCES (Product Memory) =============

    // Get preference for a customer/product
    getPreference: (req, res) => {
      try {
        const { customerName, productName } = req.params;

        // Find customer by name
        const customer = db.prepare('SELECT id FROM contacts WHERE LOWER(name) = LOWER(?)').get(customerName.trim());
        if (!customer) {
          return res.json({
            status: 'not_found',
            data: null
          });
        }

        if (!isCustomerAccessible(req, customer.id)) {
          return res.json({
            status: 'not_found',
            data: null
          });
        }

        // Find product by name
        const product = db.prepare('SELECT id FROM products WHERE LOWER(name) = LOWER(?)').get(productName.trim());
        if (!product) {
          return res.json({
            status: 'not_found',
            data: null
          });
        }

        const stmt = db.prepare(`
          SELECT id, discount_1, discount_2, scheme, tax_percent, gst_reverse, created_at, updated_at
          FROM customer_item_memory
          WHERE customer_id = ? AND product_id = ?
        `);

        const preference = stmt.get(customer.id, product.id);

        if (preference) {
          return res.json({
            status: 'success',
            isInferred: false,
            data: {
              id: preference.id,
              disc1: preference.discount_1,
              disc2: preference.discount_2,
              scheme: preference.scheme,
              tax: preference.tax_percent,
              gst_reverse: preference.gst_reverse === 1,
              last_updated: preference.updated_at
            }
          });
        }

        // ====================================================================
        // Pattern Recognition Engine: Learn from Customer Category Profile
        // When a product has no prior customer memory, infer Disc 1, Disc 2,
        // and Scheme based on the customer's historical Gold vs Non-Gold behavior.
        // ====================================================================
        try {
          const prodCategory = db.prepare(`
            SELECT p.id, p.name, p.classification, c.name as category_name 
            FROM products p 
            LEFT JOIN categories c ON p.category_id = c.id 
            WHERE p.id = ?
          `).get(product.id);

          const isTargetGold = (prodCategory?.classification && String(prodCategory.classification).toLowerCase() === 'gold') ||
            (prodCategory?.category_name && String(prodCategory.category_name).toLowerCase().includes('gold'));

          const memProfile = db.prepare(`
            SELECT 
              ROUND(AVG(cim.discount_1), 2) as avg_disc1,
              ROUND(AVG(cim.discount_2), 2) as avg_disc2,
              COUNT(*) as total_samples
            FROM customer_item_memory cim
            JOIN products p ON cim.product_id = p.id
            LEFT JOIN categories c ON p.category_id = c.id
            WHERE cim.customer_id = ?
              AND (
                CASE 
                  WHEN LOWER(COALESCE(p.classification, '')) = 'gold' OR LOWER(COALESCE(c.name, '')) LIKE '%gold%' THEN 1 
                  ELSE 0 
                END
              ) = ?
          `).get(customer.id, isTargetGold ? 1 : 0);

          const invProfile = db.prepare(`
            SELECT 
              ROUND(SUM(ii.qty * ii.discount_1_percent) / NULLIF(SUM(ii.qty), 0), 2) as weighted_disc1,
              ROUND(AVG(ii.discount_2_percent), 2) as avg_disc2,
              COUNT(*) as total_samples
            FROM invoice_items ii
            JOIN invoices inv ON ii.invoice_id = inv.id
            JOIN products p ON ii.product_id = p.id
            LEFT JOIN categories c ON p.category_id = c.id
            WHERE inv.customer_id = ?
              AND (
                CASE 
                  WHEN LOWER(COALESCE(p.classification, '')) = 'gold' OR LOWER(COALESCE(c.name, '')) LIKE '%gold%' THEN 1 
                  ELSE 0 
                END
              ) = ?
          `).get(customer.id, isTargetGold ? 1 : 0);

          let inferredDisc1 = 0;
          let inferredDisc2 = 0;
          let sampleCount = 0;

          if (memProfile && memProfile.total_samples > 0) {
            inferredDisc1 = memProfile.avg_disc1 ?? 0;
            inferredDisc2 = memProfile.avg_disc2 ?? 0;
            sampleCount = memProfile.total_samples;
          } else if (invProfile && invProfile.total_samples > 0) {
            inferredDisc1 = invProfile.weighted_disc1 ?? 0;
            inferredDisc2 = invProfile.avg_disc2 ?? 0;
            sampleCount = invProfile.total_samples;
          } else {
            inferredDisc1 = isTargetGold ? 0 : 10;
            inferredDisc2 = isTargetGold ? 0 : 2;
            sampleCount = 0;
          }

          const schemeRow = db.prepare(`
            SELECT ii.scheme, COUNT(*) as cnt
            FROM invoice_items ii
            JOIN invoices inv ON ii.invoice_id = inv.id
            JOIN products p ON ii.product_id = p.id
            LEFT JOIN categories c ON p.category_id = c.id
            WHERE inv.customer_id = ?
              AND ii.scheme IS NOT NULL AND TRIM(ii.scheme) != ''
              AND (
                CASE 
                  WHEN LOWER(COALESCE(p.classification, '')) = 'gold' OR LOWER(COALESCE(c.name, '')) LIKE '%gold%' THEN 1 
                  ELSE 0 
                END
              ) = ?
            GROUP BY ii.scheme
            ORDER BY cnt DESC
            LIMIT 1
          `).get(customer.id, isTargetGold ? 1 : 0);

          const taxRow = db.prepare(`
            SELECT ii.gst_percent 
            FROM invoice_items ii 
            WHERE ii.product_id = ? 
            ORDER BY ii.id DESC 
            LIMIT 1
          `).get(product.id);

          const gstReverseRow = db.prepare(`
            SELECT gst_reverse FROM customer_item_memory WHERE customer_id = ? AND gst_reverse = 1 LIMIT 1
          `).get(customer.id);

          return res.json({
            status: 'success',
            isInferred: true,
            tier: isTargetGold ? 'gold' : 'standard',
            data: {
              id: null,
              disc1: inferredDisc1,
              disc2: inferredDisc2,
              scheme: schemeRow ? schemeRow.scheme : '',
              tax: taxRow ? taxRow.gst_percent : 0,
              gst_reverse: !!gstReverseRow,
              inferred: true,
              tier: isTargetGold ? 'gold' : 'standard',
              sampleCount
            }
          });
        } catch (inferErr) {
          console.error('Pattern inference error:', inferErr);
          return res.json({
            status: 'not_found',
            data: null
          });
        }
      } catch (error) {
        console.error('Error fetching preference:', error);
        res.status(500).json({
          status: 'error',
          message: error.message
        });
      }
    },

    // Get all preferences for a customer
    getCustomerPreferences: (req, res) => {
      try {
        const { customerName } = req.params;

        const customer = db.prepare('SELECT id FROM contacts WHERE LOWER(name) = LOWER(?)').get(customerName.trim());
        if (!customer || !isCustomerAccessible(req, customer.id)) {
          return res.json({
            status: 'success',
            data: []
          });
        }

        const stmt = db.prepare(`
          SELECT 
            cm.id,
            p.name as product_name,
            cm.discount_1,
            cm.discount_2,
            cm.scheme,
            cm.tax_percent,
            cm.updated_at
          FROM customer_item_memory cm
          JOIN products p ON cm.product_id = p.id
          WHERE cm.customer_id = ?
          ORDER BY p.name
        `);

        const preferences = stmt.all(customer.id);

        res.json({
          status: 'success',
          data: preferences
        });
      } catch (error) {
        console.error('Error fetching customer preferences:', error);
        res.status(500).json({
          status: 'error',
          message: error.message
        });
      }
    },

    // Get invoice items purchased by customer (for suggestions / order creation)
    getCustomerBillItems: (req, res) => {
      try {
        const { customerName } = req.params;
        const customer = db.prepare('SELECT id FROM contacts WHERE LOWER(name) = LOWER(?)').get(customerName.trim());
        if (!customer || !isCustomerAccessible(req, customer.id)) {
          return res.json({
            success: true,
            data: []
          });
        }

        const items = db.prepare(`
          SELECT ii.*, p.name as product_name, i.invoice_date, i.created_at
          FROM invoice_items ii
          JOIN invoices i ON ii.invoice_id = i.id
          LEFT JOIN products p ON ii.product_id = p.id
          WHERE i.customer_id = ?
          ORDER BY i.created_at DESC
        `).all(customer.id);

        res.json({
          success: true,
          data: items
        });
      } catch (error) {
        console.error('Error fetching customer bill items:', error);
        res.status(500).json({ error: error.message });
      }
    },

    // Save/Update preference for a customer/product
    savePreference: (req, res) => {
      try {
        const { customerName, productName, disc1, disc2, scheme, tax } = req.body;

        if (!customerName || !productName) {
          return res.status(400).json({
            status: 'error',
            message: 'customerName and productName are required'
          });
        }

        // Find customer by name
        const customer = db.prepare('SELECT id FROM contacts WHERE LOWER(name) = LOWER(?)').get(customerName.trim());
        if (!customer) {
          return res.status(404).json({
            status: 'error',
            message: `Customer '${customerName}' not found`
          });
        }

        if (!isCustomerAccessible(req, customer.id)) {
          return res.status(403).json({
            status: 'error',
            message: 'Access denied to this customer'
          });
        }

        // Find product by name
        const product = db.prepare('SELECT id FROM products WHERE LOWER(name) = LOWER(?)').get(productName.trim());
        if (!product) {
          return res.status(404).json({
            status: 'error',
            message: `Product '${productName}' not found`
          });
        }

        const stmt = db.prepare(`
          INSERT INTO customer_item_memory 
          (customer_id, product_id, discount_1, discount_2, scheme, tax_percent, gst_reverse, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
          ON CONFLICT(customer_id, product_id) 
          DO UPDATE SET 
            discount_1 = excluded.discount_1,
            discount_2 = excluded.discount_2,
            scheme = excluded.scheme,
            tax_percent = excluded.tax_percent,
            gst_reverse = excluded.gst_reverse,
            updated_at = datetime('now')
        `);

        const result = stmt.run(
          customer.id,
          product.id,
          disc1 || 0,
          disc2 || 0,
          scheme || null,
          tax || 0,
          req.body.gst_reverse ? 1 : 0
        );

        res.json({
          status: 'success',
          message: 'Preference saved',
          id: result.lastInsertRowid
        });
      } catch (error) {
        console.error('Error saving preference:', error);
        res.status(500).json({
          status: 'error',
          message: error.message
        });
      }
    },

    // Delete preference
    deletePreference: (req, res) => {
      try {
        const { customerName, productName } = req.params;

        const customer = db.prepare('SELECT id FROM contacts WHERE LOWER(name) = LOWER(?)').get(customerName.trim());
        if (!customer) {
          return res.status(404).json({
            status: 'error',
            message: `Customer '${customerName}' not found`
          });
        }

        if (!isCustomerAccessible(req, customer.id)) {
          return res.status(403).json({
            status: 'error',
            message: 'Access denied to this customer'
          });
        }

        const product = db.prepare('SELECT id FROM products WHERE LOWER(name) = LOWER(?)').get(productName.trim());
        if (!product) {
          return res.status(404).json({
            status: 'error',
            message: `Product '${productName}' not found`
          });
        }

        const stmt = db.prepare(`
          DELETE FROM customer_item_memory
          WHERE customer_id = ? AND product_id = ?
        `);

        const result = stmt.run(customer.id, product.id);

        res.json({
          status: 'success',
          message: 'Preference deleted',
          changes: result.changes
        });
      } catch (error) {
        console.error('Error deleting preference:', error);
        res.status(500).json({
          status: 'error',
          message: error.message
        });
      }
    },

    // Preview invoice as PDF (for inline display) - Returns JPG
    previewInvoicePDF: async (req, res) => {
      try {
        const { invoiceNo, invoiceId, duplex } = req.body;
        if (!invoiceNo && !invoiceId) {
          return res.status(400).json({ error: 'invoiceNo or invoiceId is required' });
        }

        // Validate invoice exists - Prefer ID if provided
        let invoice;
        if (invoiceId) {
          invoice = db.prepare('SELECT id, customer_id, invoice_no, invoice_date, created_at FROM invoices WHERE id = ?').get(invoiceId);
        } else {
          invoice = db.prepare('SELECT id, customer_id, invoice_no, invoice_date, created_at FROM invoices WHERE invoice_no = ? OR CAST(id AS TEXT) = ?').get(invoiceNo, invoiceNo);
        }
        if (!invoice) {
          return res.status(404).json({ error: `Invoice not found: ${invoiceId || invoiceNo}` });
        }

        if (invoice.customer_id && !isCustomerAccessible(req, invoice.customer_id)) {
          return res.status(403).json({ error: 'Access denied to this invoice' });
        }

        // Get database path
        const dbPath = getDatabasePath();

        // Check account/customer duplex preference for export/preview (decoupled per user and customer)
        let finalDuplex = duplex;
        if (!finalDuplex) {
          finalDuplex = getCustomerDuplexPreference(req, invoice.customer_id);
        }
        if (!finalDuplex) {
          try {
            const setting = db.prepare("SELECT value FROM Settings WHERE key = 'invoice_duplex_print'").get();
            finalDuplex = (setting && setting.value === 'false') ? 'no' : 'yes';
          } catch (_) {
            finalDuplex = 'yes';
          }
        }

        // Generate PDF using native Rust SuiteCore engine
        const pdfPath = await generateInvoicePDF(dbPath, invoice.id, finalDuplex, 'print');
        console.log('PDF generated:', pdfPath);

        const wantsPdf = req.query.format === 'pdf' || (req.get('accept') || '').includes('application/pdf');
        if (wantsPdf) {
          const pdfData = fs.readFileSync(pdfPath);
          res.setHeader('Content-Type', 'application/pdf');
          res.setHeader('Content-Disposition', `inline; filename="${invoice.invoice_no}.pdf"`);
          setImmediate(() => {
            try {
              if (fs.existsSync(pdfPath)) fs.unlinkSync(pdfPath);
            } catch (error) {
              console.warn('Could not clean up preview PDF:', error.message);
            }
          });
          return res.send(pdfData);
        }

        // Convert to JPG
        const jpgPath = convertPDFToJPG(pdfPath);
        console.log('JPG generated:', jpgPath);

        // Read JPG and send as response
        const jpgData = fs.readFileSync(jpgPath);

        res.setHeader('Content-Type', 'image/jpeg');
        res.setHeader('Content-Disposition', `inline; filename="${invoiceNo}.jpg"`);
        res.send(jpgData);

        // Clean up old temp files (keep recent ones)
        setTimeout(() => {
          try {
            const tempDir = getTempDir();
            const files = fs.readdirSync(tempDir);
            const now = Date.now();
            const maxAge = 24 * 60 * 60 * 1000; // 24 hours

            files.forEach(file => {
              const filePath = path.join(tempDir, file);
              const fileStat = fs.statSync(filePath);
              if (now - fileStat.mtimeMs > maxAge) {
                fs.unlinkSync(filePath);
              }
            });
          } catch (err) {
            console.error('Error cleaning up temp files:', err);
          }
        }, 1000);

      } catch (error) {
        console.error('Error generating preview PDF:', error.message);
        console.error('Stack:', error.stack);
        res.status(500).json({
          error: error.message,
          details: error.stack
        });
      }
    },

    // Export invoice as PDF (for download)
    exportInvoicePDF: async (req, res) => {
      try {
        const { invoiceNo, invoiceId, duplex } = req.body;

        if (!invoiceNo && !invoiceId) {
          return res.status(400).json({ error: 'invoiceNo or invoiceId is required' });
        }

        // Validate invoice exists - Prefer ID if provided
        let invoice;
        if (invoiceId) {
          invoice = db.prepare('SELECT id, customer_id, invoice_no, invoice_date, created_at FROM invoices WHERE id = ?').get(invoiceId);
        } else {
          invoice = db.prepare('SELECT id, customer_id, invoice_no, invoice_date, created_at FROM invoices WHERE invoice_no = ? OR CAST(id AS TEXT) = ?').get(invoiceNo, invoiceNo);
        }
        if (!invoice) {
          return res.status(404).json({ error: `Invoice not found: ${invoiceId || invoiceNo}` });
        }

        if (invoice.customer_id && !isCustomerAccessible(req, invoice.customer_id)) {
          return res.status(403).json({ error: 'Access denied to this invoice' });
        }

        // Get database path
        const dbPath = getDatabasePath();

        // Check account/customer duplex preference for export (decoupled per user and customer)
        let finalDuplex = duplex;
        if (!finalDuplex) {
          finalDuplex = getCustomerDuplexPreference(req, invoice.customer_id);
        }
        if (!finalDuplex) {
          try {
            const setting = db.prepare("SELECT value FROM Settings WHERE key = 'invoice_duplex_print'").get();
            finalDuplex = (setting && setting.value === 'false') ? 'no' : 'yes';
          } catch (_) {
            finalDuplex = 'yes';
          }
        }

        // Generate PDF using native Rust SuiteCore engine in export mode
        const pdfPath = await generateInvoicePDF(dbPath, invoice.id, finalDuplex, 'export');
        console.log('PDF generated (export mode):', pdfPath);

        // Read PDF and send as response
        const pdfData = fs.readFileSync(pdfPath);

        const serial = getAnnualSerialNumber(db, invoice.id);
        const dateStr = formatDateStr(invoice.invoice_date || invoice.created_at);
        const fileName = `${serial}.Invoice ${dateStr}`;

        const isAndroid = (req.get('x-client-platform') || '').toLowerCase() === 'android' ||
          req.get('x-app-type') === 'native_android' ||
          (req.get('accept') || '').includes('application/pdf');

        if (isAndroid) {
          res.setHeader('Content-Type', 'application/pdf');
          res.setHeader('Content-Disposition', `attachment; filename="${fileName}.pdf"`);
          return res.send(pdfData);
        }

        res.json({
          pdf: pdfData.toString('base64'),
          fileName: `${fileName}.pdf`
        });

      } catch (error) {
        console.error('Error generating export PDF:', error.message);
        console.error('Stack:', error.stack);
        res.status(500).json({
          error: error.message,
          details: error.stack
        });
      }
    },

    // Preview estimate as PDF / JPG (for inline display) - ephemeral, no DB write needed
    previewEstimatePDF: async (req, res) => {
      try {
        const dbPath = getDatabasePath();
        const estimateData = req.body || {};
        const duplex = req.query.duplex ?? req.body.duplex;

        // Generate PDF using native Rust SuiteCore engine
        const pdfPath = await generateEstimatePDF(dbPath, estimateData, duplex, 'print');

        const wantsPdf = req.query.format === 'pdf' || (req.get('accept') || '').includes('application/pdf');
        if (wantsPdf) {
          const pdfData = fs.readFileSync(pdfPath);
          res.setHeader('Content-Type', 'application/pdf');
          res.setHeader('Content-Disposition', 'inline; filename="estimate-preview.pdf"');
          setImmediate(() => {
            try {
              if (fs.existsSync(pdfPath)) fs.unlinkSync(pdfPath);
            } catch (error) {
              console.warn('Could not clean up preview PDF:', error.message);
            }
          });
          return res.send(pdfData);
        }

        // Convert to JPG for preview image
        const jpgPath = convertPDFToJPG(pdfPath);
        const jpgData = fs.readFileSync(jpgPath);

        res.setHeader('Content-Type', 'image/jpeg');
        res.setHeader('Content-Disposition', 'inline; filename="estimate-preview.jpg"');
        res.send(jpgData);

        // Clean up temp files after short delay
        setTimeout(() => {
          try {
            const tempDir = getTempDir();
            const files = fs.readdirSync(tempDir);
            const now = Date.now();
            const maxAge = 24 * 60 * 60 * 1000;
            files.forEach(file => {
              const filePath = path.join(tempDir, file);
              const fileStat = fs.statSync(filePath);
              if (now - fileStat.mtimeMs > maxAge) {
                fs.unlinkSync(filePath);
              }
            });
          } catch (err) {
            console.error('Error cleaning up temp files:', err);
          }
        }, 1000);
      } catch (error) {
        console.error('Error generating preview Estimate PDF:', error.message);
        res.status(500).json({
          error: error.message,
          details: error.stack
        });
      }
    },

    // Export estimate as PDF (for download)
    exportEstimatePDF: async (req, res) => {
      try {
        const dbPath = getDatabasePath();
        const estimateData = req.body || {};
        const duplex = req.query.duplex ?? req.body.duplex;

        // Generate PDF using native Rust SuiteCore engine in export mode
        const pdfPath = await generateEstimatePDF(dbPath, estimateData, duplex, 'export');
        const pdfData = fs.readFileSync(pdfPath);

        const estNo = (estimateData.estimate_no || 'Estimate').replace(/[^a-zA-Z0-9_-]/g, '_');
        const dateStr = formatDateStr(estimateData.estimate_date);
        const fileName = `${estNo}.${dateStr}`;

        const isAndroid = (req.get('x-client-platform') || '').toLowerCase() === 'android' ||
          req.get('x-app-type') === 'native_android' ||
          (req.get('accept') || '').includes('application/pdf');

        if (isAndroid) {
          res.setHeader('Content-Type', 'application/pdf');
          res.setHeader('Content-Disposition', `attachment; filename="${fileName}.pdf"`);
          return res.send(pdfData);
        }

        res.json({
          pdf: pdfData.toString('base64'),
          fileName: `${fileName}.pdf`
        });
      } catch (error) {
        console.error('Error exporting Estimate PDF:', error.message);
        res.status(500).json({
          error: error.message,
          details: error.stack
        });
      }
    },

    // Print invoice as PDF
    printInvoicePDF: async (req, res) => {
      try {
        const { invoiceNo, invoiceId, duplex } = req.query;

        if (!invoiceNo && !invoiceId) {
          return res.status(400).json({ error: 'invoiceNo or invoiceId is required' });
        }

        // Validate invoice exists - Prefer ID if provided
        let invoice;
        if (invoiceId) {
          invoice = db.prepare('SELECT id, customer_id, invoice_no, invoice_date, created_at FROM invoices WHERE id = ?').get(invoiceId);
        } else {
          invoice = db.prepare('SELECT id, customer_id, invoice_no, invoice_date, created_at FROM invoices WHERE invoice_no = ? OR CAST(id AS TEXT) = ?').get(invoiceNo, invoiceNo);
        }
        if (!invoice) {
          return res.status(404).json({ error: `Invoice not found: ${invoiceId || invoiceNo}` });
        }

        if (invoice.customer_id && !isCustomerAccessible(req, invoice.customer_id)) {
          return res.status(403).json({ error: 'Access denied to this invoice' });
        }

        // Get database path
        const dbPath = getDatabasePath();

        // Force duplex mode ON for all print operations
        const pdfPath = await generateInvoicePDF(dbPath, invoice.id, 'yes', 'print');
        console.log('PDF generated (print mode, forced duplex):', pdfPath);

        // Read PDF and convert to base64
        const pdfData = fs.readFileSync(pdfPath);
        const pdfBase64 = pdfData.toString('base64');

        // Get formatted invoice name
        const serial = getAnnualSerialNumber(db, invoice.id);
        const dateStr = formatDateStr(invoice.invoice_date || invoice.created_at);
        const fileName = `${serial}.Invoice ${dateStr}`;

        // Return HTML page that embeds PDF and triggers print dialog
        const htmlContent = `
<!DOCTYPE html>
<html>
<head>
    <meta charset="UTF-8">
    <title>${fileName}</title>
    <style>
        * {
            margin: 0;
            padding: 0;
            box-sizing: border-box;
        }
        body { 
            margin: 0; 
            padding: 0; 
            overflow: hidden; 
            background: white; 
            width: 100vw;
            height: 100vh;
        }
        #pdf-container { 
            width: 100vw; 
            height: 100vh; 
            border: none;
            display: block;
        }
        @media print {
            body {
                margin: 0;
                padding: 0;
                width: 100%;
                height: 100%;
            }
            #pdf-container {
                width: 100%;
                height: 100%;
                margin: 0;
                padding: 0;
                border: none;
            }
        }
    </style>
</head>
<body>
    <iframe id="pdf-container" src="data:application/pdf;base64,${pdfBase64}"></iframe>
</body>
</html>`;

        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('Content-Disposition', `inline; filename="${fileName}.html"`);
        res.send(htmlContent);

      } catch (error) {
        console.error('Error generating print PDF:', error.message);
        console.error('Stack:', error.stack);
        res.status(500).json({
          error: error.message,
          details: error.stack
        });
      }
    },

    // ============= PAYMENT/CREDIT NOTE PDF =============

    exportPaymentPDF: (req, res) => {
      try {
        const { paymentId } = req.body;

        if (!paymentId) {
          return res.status(400).json({ error: 'paymentId is required' });
        }

        // Fetch record type, customer_id and date
        const paymentRecord = db.prepare('SELECT type, customer_id, created_at FROM payments WHERE id = ?').get(paymentId);
        if (!paymentRecord) {
          return res.status(404).json({ error: 'Payment not found' });
        }

        if (paymentRecord.customer_id && !isCustomerAccessible(req, paymentRecord.customer_id)) {
          return res.status(403).json({ error: 'Access denied to this payment' });
        }

        const dbPath = getDatabasePath();

        const pdfPath = generatePaymentPDF(dbPath, paymentId, { export_mode: true });
        const pdfBuffer = fs.readFileSync(pdfPath);

        const isCreditNote = paymentRecord && paymentRecord.type === 'CREDIT_NOTE';
        const docPrefix = isCreditNote ? 'Credit Note' : 'Payment';
        const dateStr = paymentRecord ? paymentRecord.created_at : null;
        const fileName = `${docPrefix} ${formatDateStr(dateStr)}`;

        const isAndroid = (req.get('x-client-platform') || '').toLowerCase() === 'android' ||
          req.get('x-app-type') === 'native_android' ||
          (req.get('accept') || '').includes('application/pdf');

        if (isAndroid) {
          res.setHeader('Content-Type', 'application/pdf');
          res.setHeader('Content-Disposition', `attachment; filename="${fileName}.pdf"`);
          return res.send(pdfBuffer);
        }

        res.json({
          pdf: pdfBuffer.toString('base64'),
          fileName: `${fileName}.pdf`
        });

        // Clean up temp file asynchronously
        setImmediate(() => {
          try {
            if (fs.existsSync(pdfPath)) {
              fs.unlinkSync(pdfPath);
            }
          } catch (e) {
            console.warn('Could not clean up temp PDF:', e.message);
          }
        });

      } catch (error) {
        console.error('Payment PDF Export Error:', error.message);
        console.error('Stack:', error.stack);
        res.status(500).json({
          error: error.message,
          details: error.stack
        });
      }
    },

    previewPaymentPDF: (req, res) => {
      try {
        const { paymentId } = req.body;

        if (!paymentId) {
          return res.status(400).json({ error: 'paymentId is required' });
        }

        const paymentRecord = db.prepare('SELECT customer_id FROM payments WHERE id = ?').get(paymentId);
        if (!paymentRecord) {
          return res.status(404).json({ error: 'Payment not found' });
        }

        if (paymentRecord.customer_id && !isCustomerAccessible(req, paymentRecord.customer_id)) {
          return res.status(403).json({ error: 'Access denied to this payment' });
        }

        const dbPath = getDatabasePath();

        const pdfPath = generatePaymentPDF(dbPath, paymentId, { export_mode: true });
        const wantsPdf = req.query.format === 'pdf' || (req.get('accept') || '').includes('application/pdf');
        if (wantsPdf) {
          const pdfBuffer = fs.readFileSync(pdfPath);
          res.setHeader('Content-Type', 'application/pdf');
          res.setHeader('Content-Disposition', 'inline; filename="payment-preview.pdf"');
          setImmediate(() => {
            try {
              if (fs.existsSync(pdfPath)) fs.unlinkSync(pdfPath);
            } catch (error) {
              console.warn('Could not clean up preview PDF:', error.message);
            }
          });
          return res.send(pdfBuffer);
        }

        const jpgPath = convertPDFToJPG(pdfPath);
        const jpgBuffer = fs.readFileSync(jpgPath);

        res.setHeader('Content-Type', 'image/jpeg');
        res.send(jpgBuffer);

        // Clean up temp files asynchronously
        setImmediate(() => {
          try {
            if (fs.existsSync(pdfPath)) {
              fs.unlinkSync(pdfPath);
            }
            if (fs.existsSync(jpgPath)) {
              fs.unlinkSync(jpgPath);
            }
          } catch (e) {
            console.warn('Could not clean up temp files:', e.message);
          }
        });

      } catch (error) {
        console.error('Payment PDF Preview Error:', error.message);
        console.error('Stack:', error.stack);
        res.status(500).json({
          error: error.message,
          details: error.stack
        });
      }
    },

    previewOpeningBalancePDF: (req, res) => {
      try {
        const { customerName } = req.body;
        if (!customerName) {
          return res.status(400).json({ error: 'customerName is required' });
        }

        const contact = db.prepare('SELECT id FROM contacts WHERE LOWER(name) = LOWER(?)').get(customerName.trim());
        if (contact && !isCustomerAccessible(req, contact.id)) {
          return res.status(403).json({ error: 'Access denied to this customer' });
        }

        const dbPath = getDatabasePath();
        const pdfPath = generateOpeningBalancePDF(dbPath, customerName, { export_mode: true });
        const wantsPdf = req.query.format === 'pdf' || (req.get('accept') || '').includes('application/pdf');
        if (wantsPdf) {
          const pdfBuffer = fs.readFileSync(pdfPath);
          res.setHeader('Content-Type', 'application/pdf');
          res.setHeader('Content-Disposition', 'inline; filename="opening-balance-preview.pdf"');
          setImmediate(() => {
            try {
              if (fs.existsSync(pdfPath)) fs.unlinkSync(pdfPath);
            } catch (error) {
              console.warn('Could not clean up preview PDF:', error.message);
            }
          });
          return res.send(pdfBuffer);
        }

        const jpgPath = convertPDFToJPG(pdfPath);
        const jpgBuffer = fs.readFileSync(jpgPath);
        res.setHeader('Content-Type', 'image/jpeg');
        res.send(jpgBuffer);
        setImmediate(() => {
          try {
            if (fs.existsSync(pdfPath)) { fs.unlinkSync(pdfPath); }
            if (fs.existsSync(jpgPath)) { fs.unlinkSync(jpgPath); }
          } catch (e) { console.warn('Could not clean up temp files:', e.message); }
        });
      } catch (error) {
        console.error('Opening Balance PDF Preview Error:', error.message);
        res.status(500).json({ error: error.message, details: error.stack });
      }
    },

    printPaymentPDF: (req, res) => {
      try {
        const paymentId = req.query.paymentId;

        if (!paymentId) {
          return res.status(400).json({ error: 'paymentId query parameter is required' });
        }

        const paymentRecord = db.prepare('SELECT type, customer_id, created_at FROM payments WHERE id = ?').get(paymentId);
        if (!paymentRecord) {
          return res.status(404).json({ error: 'Payment not found' });
        }

        if (paymentRecord.customer_id && !isCustomerAccessible(req, paymentRecord.customer_id)) {
          return res.status(403).json({ error: 'Access denied to this payment' });
        }

        const dbPath = getDatabasePath();

        const pdfPath = generatePaymentPDF(dbPath, paymentId, { export_mode: false });
        const pdfBuffer = fs.readFileSync(pdfPath);
        const base64PDF = pdfBuffer.toString('base64');
        const isCreditNote = paymentRecord && paymentRecord.type === 'CREDIT_NOTE';
        const docPrefix = isCreditNote ? 'Credit Note' : 'Payment';
        const dateStr = paymentRecord ? paymentRecord.created_at : null;
        const fileName = `${docPrefix} ${formatDateStr(dateStr)}`;

        // Return HTML with embedded PDF for print
        const htmlContent = `<!DOCTYPE html>
<html>
<head>
  <title>${fileName}</title>
  <style>
    body { margin: 0; padding: 0; overflow: hidden; }
    #pdfViewer { width: 100vw; height: 100vh; }
  </style>
  <script src="https://cdnjs.cloudflare.com/ajax/libs/pdf.js/4.0.379/pdf.min.js"></script>
</head>
<body>
  <iframe id="pdfViewer" src="data:application/pdf;base64,${base64PDF}" type="application/pdf"></iframe>
</body>
</html>`;

        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('Content-Disposition', `inline; filename="${fileName}.html"`);
        res.send(htmlContent);

        // Clean up temp file asynchronously
        setImmediate(() => {
          try {
            if (fs.existsSync(pdfPath)) {
              fs.unlinkSync(pdfPath);
            }
          } catch (e) {
            console.warn('Could not clean up temp PDF:', e.message);
          }
        });

      } catch (error) {
        console.error('Payment PDF Print Error:', error.message);
        console.error('Stack:', error.stack);
        res.status(500).json({
          error: error.message,
          details: error.stack
        });
      }
    },

    exportOpeningBalancePDF: (req, res) => {
      try {
        const { customerName } = req.body;
        if (!customerName) {
          return res.status(400).json({ error: 'customerName is required' });
        }

        const contactRecord = db.prepare('SELECT id, created_at FROM contacts WHERE LOWER(name) = LOWER(?)').get(customerName.trim());
        if (contactRecord && !isCustomerAccessible(req, contactRecord.id)) {
          return res.status(403).json({ error: 'Access denied to this customer' });
        }

        const dbPath = getDatabasePath();
        const pdfPath = generateOpeningBalancePDF(dbPath, customerName, { export_mode: true });
        const pdfBuffer = fs.readFileSync(pdfPath);

        const dateStr = contactRecord ? contactRecord.created_at : null;
        const fileName = `Opening Balance ${formatDateStr(dateStr)}`;

        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename="${fileName}.pdf"`);
        res.send(pdfBuffer);
        setImmediate(() => {
          try {
            if (fs.existsSync(pdfPath)) { fs.unlinkSync(pdfPath); }
          } catch (e) {
            console.warn('Could not clean up temp PDF:', e.message);
          }
        });
      } catch (error) {
        console.error('Opening Balance PDF Export Error:', error.message);
        res.status(500).json({ error: error.message, details: error.stack });
      }
    },

    printOpeningBalancePDF: (req, res) => {
      try {
        const customerName = req.query.customerName || req.body.customerName;
        if (!customerName) {
          return res.status(400).json({ error: 'customerName is required' });
        }

        const contactRecord = db.prepare('SELECT id, created_at FROM contacts WHERE LOWER(name) = LOWER(?)').get(customerName.trim());
        if (contactRecord && !isCustomerAccessible(req, contactRecord.id)) {
          return res.status(403).json({ error: 'Access denied to this customer' });
        }

        const dbPath = getDatabasePath();
        const pdfPath = generateOpeningBalancePDF(dbPath, customerName, { export_mode: false });
        const pdfBuffer = fs.readFileSync(pdfPath);
        const base64PDF = pdfBuffer.toString('base64');

        const dateStr = contactRecord ? contactRecord.created_at : null;
        const fileName = `Opening Balance ${formatDateStr(dateStr)}`;

        const htmlContent = `<!DOCTYPE html>
<html>
<head>
  <title>${fileName}</title>
  <style>
    body { margin: 0; padding: 0; overflow: hidden; }
    #pdfViewer { width: 100vw; height: 100vh; }
  </style>
  <script src="https://cdnjs.cloudflare.com/ajax/libs/pdf.js/4.0.379/pdf.min.js"></script>
</head>
<body>
  <iframe id="pdfViewer" src="data:application/pdf;base64,${base64PDF}" type="application/pdf"></iframe>
</body>
</html>`;

        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('Content-Disposition', `inline; filename="${fileName}.html"`);
        res.send(htmlContent);

        // Clean up temp file asynchronously
        setImmediate(() => {
          try {
            if (fs.existsSync(pdfPath)) {
              fs.unlinkSync(pdfPath);
            }
          } catch (e) {
            console.warn('Could not clean up temp PDF:', e.message);
          }
        });

      } catch (error) {
        console.error('Opening Balance PDF Print Error:', error.message);
        console.error('Stack:', error.stack);
        res.status(500).json({
          error: error.message,
          details: error.stack
        });
      }
    },

    // Get bill items for a customer (for purchase history/recommendations in new orders)
    getCustomerBillItems: (req, res) => {
      try {
        const { customerName } = req.params;

        if (!customerName) {
          return res.status(400).json({ error: 'customerName is required' });
        }

        // Find customer by name
        const customer = db.prepare('SELECT id FROM contacts WHERE LOWER(name) = LOWER(?)').get(customerName);
        if (!customer) {
          return res.json({ data: [] });
        }

        // Get all invoice items for this customer
        const billItems = db.prepare(`
          SELECT 
            ii.id,
            ii.product_id,
            ii.qty,
            ii.amount,
            ii.discount_1_amount,
            ii.discount_2_amount,
            i.invoice_no,
            i.created_at as invoice_date,
            p.id as product_id_ref,
            p.name as product_name
          FROM invoice_items ii
          JOIN invoices i ON ii.invoice_id = i.id
          JOIN products p ON ii.product_id = p.id
          WHERE i.customer_id = ?
          ORDER BY i.created_at DESC
        `).all(customer.id);

        res.json({
          success: true,
          data: billItems.map(item => ({
            id: item.id,
            product_id: item.product_id,
            product_name: item.product_name,
            qty: item.qty,
            amount: item.amount,
            discount_1_amount: item.discount_1_amount,
            discount_2_amount: item.discount_2_amount,
            invoice_no: item.invoice_no,
            invoice_date: item.invoice_date,
            timestamp: new Date(item.invoice_date).getTime()
          }))
        });
      } catch (error) {
        console.error('Error getting customer bill items:', error);
        res.status(500).json({ error: error.message });
      }
    },

    getAppSettings: (req, res) => {
      try {
        db.prepare(`
          CREATE TABLE IF NOT EXISTS app_settings (
            id TEXT PRIMARY KEY,
            setting_key TEXT NOT NULL UNIQUE,
            setting_value TEXT NOT NULL,
            setting_type TEXT DEFAULT 'string',
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
          )
        `).run();

        const rows = db.prepare('SELECT setting_key, setting_value FROM app_settings').all();
        const app_settings = {};
        for (const row of rows) {
          app_settings[row.setting_key] = row.setting_value;
        }

        const defaults = {
          'invoice_duplex_print': 'true',
          'company_name': 'UTKAL CHEMICAL AUSHADHALAYA',
          'company_gstin': '21AIDPF4446J1ZL',
          'company_pan': 'AIDPF4446J',
          'company_phone': '8480476598',
          'company_address_factory': 'Binaba Marg, Aska, Ganjam, Odisha - 761110',
          'company_address_office': 'D1, Basera Complex, Dumduma, BBSR - 751019',
          'company_address_shipping': 'Beside Sai Hospital Annex, Mirkamalpatna, Mangalabagh, Cuttack - 753001',
          'company_shipping_phone': '8480476598',
          'company_shipping_default_sender': 'origin_cuttack',
          'company_shipping_origins': JSON.stringify([
            {
              id: 'origin_cuttack',
              label: 'Warehouse (Cuttack)',
              name: 'UTKAL CHEMICAL AUSHADHALAYA',
              address: 'Beside Sai Hospital Annex, Mirkamalpatna, Mangalabagh, Cuttack - 753001',
              phone: '8480476598',
              is_default: true
            },
            {
              id: 'origin_aska',
              label: 'Factory (Aska)',
              name: 'UTKAL CHEMICAL AUSHADHALAYA',
              address: 'Binaba Marg, Aska, Ganjam, Odisha - 761110',
              phone: '8480476598',
              is_default: false
            },
            {
              id: 'origin_bbsr',
              label: 'Office (Bhubaneswar)',
              name: 'UTKAL CHEMICAL AUSHADHALAYA',
              address: 'D1, Basera Complex, Dumduma, BBSR - 751019',
              phone: '8480476598',
              is_default: false
            }
          ]),
          'invoice_show_dues_widget': 'true',
          'invoice_auto_sign_disclaimer': 'true',
          'payment_qr_image': '',
          'payment_upi_id': '',
          'bank_account_holder': 'MD  FAIZAL',
          'bank_account_number': '',
          'bank_ifsc': '',
          'bank_branch': 'CUTTACK - ODISHA',
          'bank_mmid': '9240072',
          'bank_show_mmid': 'true',
          'bank_account_type': 'Savings Account',
          'portal_base_url': 'https://mac.faizal.uk',
          'email_reminders_enabled': 'true',
          'email_reminder_to': 'me@faizal.uk',
          'email_reminder_from': 'reports@faizal.uk',
          'email_smtp_host': 'mail.faizal.uk',
          'email_smtp_port': '587',
          'email_smtp_user': 'reports@faizal.uk',
          'email_smtp_pass': 'FaizalReports2026!',
          'email_smtp_secure': 'false',
          'email_daily_summary_enabled': 'true',
          'email_daily_summary_time': '08:00',
          'email_weekly_summary_enabled': 'true',
          'email_weekly_summary_day': '1',
          'email_weekly_summary_time': '09:00',
          'email_invoice_7d_enabled': 'true',
          'email_invoice_14d_enabled': 'true',
          'email_invoice_30d_enabled': 'true',
          'email_invoice_check_time': '10:00',
          'email_order_3d_enabled': 'true',
          'email_order_7d_enabled': 'true',
          'email_order_check_time': '10:30',
          'email_low_stock_enabled': 'true',
          'email_low_stock_check_time': '07:00'
        };

        for (const [k, v] of Object.entries(defaults)) {
          if (app_settings[k] === undefined || app_settings[k] === null) {
            app_settings[k] = v;
          }
        }

        res.json(app_settings);
      } catch (error) {
        console.error('[Billing] getAppSettings error:', error);
        res.status(500).json({ error: error.message });
      }
    },

    saveAppSettings: (req, res) => {
      try {
        db.prepare(`
          CREATE TABLE IF NOT EXISTS app_settings (
            id TEXT PRIMARY KEY,
            setting_key TEXT NOT NULL UNIQUE,
            setting_value TEXT NOT NULL,
            setting_type TEXT DEFAULT 'string',
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
          )
        `).run();

        const generateId = () => `set_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
        const settings = req.body.settings || req.body;
        const insertStmt = db.prepare(`
          INSERT INTO app_settings (id, setting_key, setting_value, setting_type, updated_at)
          VALUES (?, ?, ?, 'string', CURRENT_TIMESTAMP)
          ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value, updated_at = CURRENT_TIMESTAMP
        `);

        const transaction = db.transaction(() => {
          for (const [k, v] of Object.entries(settings)) {
            if (k && typeof k === 'string') {
              const strVal = v === null || v === undefined ? '' : String(v);
              insertStmt.run(generateId(), k, strVal);
            }
          }
        });
        transaction();

        res.json({ success: true });
      } catch (error) {
        console.error('[Billing] saveAppSettings error:', error);
        res.status(500).json({ error: error.message });
      }
    },

    // ============= PUBLIC PAYMENT GATEWAY =============
    getPublicPaymentLinkData: async (req, res) => {
      try {
        const { code } = req.params;
        const data = await paymentGatewayService.getPublicPaymentLinkData(db, code, req);
        if (!data) {
          return res.status(404).json({ error: 'Payment link not found or has expired.' });
        }
        res.json(data);
      } catch (err) {
        console.error('[Billing] getPublicPaymentLinkData error:', err);
        res.status(500).json({ error: err.message });
      }
    },

    confirmPublicPaymentLink: async (req, res) => {
      try {
        const { code } = req.params;
        const { utr, amount, notes, payerName, payerPhone } = req.body;
        const result = await paymentGatewayService.confirmPaymentRemittance(db, code, {
          utr,
          amount,
          notes,
          payerName,
          payerPhone,
          req
        });
        res.json(result);
      } catch (err) {
        console.error('[Billing] confirmPublicPaymentLink error:', err);
        res.status(400).json({ error: err.message });
      }
    },

    getPublicPaymentReceiptPdf: async (req, res) => {
      try {
        const { code } = req.params;
        const pdfBuffer = paymentGatewayService.generateProvisionalReceiptPdf(db, code);
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `inline; filename="Provisional-Receipt-${code}.pdf"`);
        res.setHeader('Content-Length', pdfBuffer.length);
        res.end(pdfBuffer);
      } catch (err) {
        console.error('[Billing] getPublicPaymentReceiptPdf error:', err);
        res.status(400).send(`Receipt generation failed: ${err.message}`);
      }
    },

    // ============= PAYMENT LINKS MANAGEMENT =============
    createPaymentLink: async (req, res) => {
      try {
        const { customer_id, customer_name, amount, description, invoice_ids, expires_in_days } = req.body;
        const userId = req.user ? (req.user.id || req.user.userId) : null;
        const link = paymentGatewayService.createPaymentLink(db, {
          customerId: customer_id,
          customerName: customer_name,
          amount,
          description,
          invoiceIds: invoice_ids,
          expiresInDays: expires_in_days,
          userId,
          req
        });
        res.status(201).json({ success: true, link });
      } catch (err) {
        console.error('[Billing] createPaymentLink error:', err);
        res.status(400).json({ error: err.message });
      }
    },

    getPaymentLinks: async (req, res) => {
      try {
        const { customer_id, status, limit, offset } = req.query;
        const result = paymentGatewayService.listPaymentLinks(db, {
          customerId: customer_id,
          status,
          limit,
          offset,
          req
        });
        res.json(result);
      } catch (err) {
        console.error('[Billing] getPaymentLinks error:', err);
        res.status(500).json({ error: err.message });
      }
    },

    settlePaymentLink: async (req, res) => {
      try {
        const { id } = req.params;
        const { payment_method, payment_date, amount, utr, notes } = req.body;
        const userId = req.user ? (req.user.id || req.user.userId) : null;
        const result = paymentGatewayService.settlePaymentLink(db, id, {
          paymentMethod: payment_method,
          paymentDate: payment_date,
          amount,
          utr,
          notes,
          userId
        });
        res.json(result);
      } catch (err) {
        console.error('[Billing] settlePaymentLink error:', err);
        res.status(400).json({ error: err.message });
      }
    },

    updatePaymentLink: async (req, res) => {
      try {
        const { id } = req.params;
        const { amount, claimed_amount, claimed_utr, claimed_notes, status } = req.body;
        const result = paymentGatewayService.updatePaymentLink(db, id, {
          amount,
          claimedAmount: claimed_amount,
          claimedUtr: claimed_utr,
          claimedNotes: claimed_notes,
          status
        });
        res.json(result);
      } catch (err) {
        console.error('[Billing] updatePaymentLink error:', err);
        res.status(400).json({ error: err.message });
      }
    },

    deletePaymentLink: async (req, res) => {
      try {
        const { id } = req.params;
        const result = paymentGatewayService.deletePaymentLink(db, id);
        res.json(result);
      } catch (err) {
        console.error('[Billing] deletePaymentLink error:', err);
        res.status(400).json({ error: err.message });
      }
    },

    cancelPaymentLink: async (req, res) => {
      try {
        const { id } = req.params;
        const result = paymentGatewayService.cancelPaymentLink(db, id);
        res.json(result);
      } catch (err) {
        console.error('[Billing] cancelPaymentLink error:', err);
        res.status(400).json({ error: err.message });
      }
    }
  };
};

// Helper function to determine if record A is logically strictly prior to record B for ledgers
function isStrictlyPrior(dateA, createdA, idA, dateB, createdB, idB) {
  const normalize = (d, c) => {
    let t = d ? new Date(d) : new Date(c);
    t.setHours(0, 0, 0, 0);
    return t.getTime();
  };

  const dayA = normalize(dateA, createdA);
  const dayB = normalize(dateB, createdB);

  if (dayA < dayB) return true;
  if (dayA > dayB) return false;

  const exactA = new Date(createdA).getTime();
  const exactB = new Date(createdB).getTime();
  if (exactA < exactB) return true;
  if (exactA > exactB) return false;

  if (idA !== undefined && idB !== undefined) return idA < idB;
  return false;
}

// Helper function to get calendar year
// For example: March 3, 2026 = 26, April 1, 2026 = 26
function getCalendarYear(date = new Date()) {
  const year = date.getFullYear();
  return year.toString().slice(-2);
}

// Helper function to get calendar year start date
function getCalendarYearStart(date = new Date()) {
  const year = date.getFullYear();
  return new Date(year, 0, 1); // Jan 1 of current year
}

// Helper function to get calendar year end date
function getCalendarYearEnd(date = new Date()) {
  const year = date.getFullYear();
  return new Date(year, 11, 31); // Dec 31 of current year
}

// Helper function to generate NEW invoice numbers in consolidated format
// Format: GST-YYNN#### (if total_gst > 0) or NGST-YYNN#### (if total_gst = 0)
// Where YY = fiscal year, #### = 4-digit serial per customer per fiscal year
// Helper function to extract sequence number from reference
// Extracts last 4 digits from format like GST-260001 → 1, PAY-260002 → 2
function extractSequenceFromReference(refNumber) {
  if (!refNumber) return 0;
  const match = refNumber.match(/(\d{4})$/);
  return match ? parseInt(match[1], 10) : 0;
}

function generateNewInvoiceNumber(db, customerId, totalGst, invoiceDate = null) {
  try {
    const totalGstValue = parseFloat(totalGst || 0);
    const hasGst = totalGstValue > 0;
    const prefix = hasGst ? 'GST' : 'NGST';

    // Use invoiceDate if provided, fallback to current date
    const dateObj = invoiceDate ? new Date(invoiceDate) : new Date();
    const yearStr = getCalendarYear(dateObj);

    // Use MAX approach with LIKE to find the highest sequence for this year globally
    const maxResult = db.prepare(`
      SELECT invoice_no
      FROM invoices
      WHERE invoice_no LIKE ?
    `).all(`${prefix}-${yearStr}%`);

    let maxSequence = 0;
    maxResult.forEach(row => {
      const seq = extractSequenceFromReference(row.invoice_no);
      if (seq > maxSequence) maxSequence = seq;
    });

    const nextSequence = maxSequence + 1;
    const sequenceStr = String(nextSequence).padStart(4, '0');

    return `${prefix}-${yearStr}${sequenceStr}`;
  } catch (err) {
    console.error('Error generating invoice number:', err);
    return `INV-${Date.now().toString().slice(-8)}`;
  }
}

// Helper function to generate payment reference
// Format: PAY-YY#### where YY = calendar year, #### = 4-digit serial globally per year
function generatePaymentReference(db, customerId, paymentDate = new Date()) {
  try {
    const yearStr = getCalendarYear(paymentDate);

    // Use MAX approach with LIKE to find highest global sequence
    const maxResult = db.prepare(`
      SELECT reference_number
      FROM payments
      WHERE type = 'PAYMENT'
        AND reference_number LIKE ?
    `).all(`PAY-${yearStr}%`);

    let maxSequence = 0;
    maxResult.forEach(row => {
      const seq = extractSequenceFromReference(row.reference_number);
      if (seq > maxSequence) maxSequence = seq;
    });

    const nextSequence = maxSequence + 1;
    const sequenceStr = String(nextSequence).padStart(4, '0');

    return `PAY-${yearStr}${sequenceStr}`;
  } catch (err) {
    console.error('Error generating payment reference:', err);
    return `PAY-${Date.now().toString().slice(-8)}`;
  }
}

// Format: CREDIT-YY#### where YY = calendar year, #### = 4-digit serial globally per year
function generateCreditNoteReference(db, customerId, paymentDate = new Date()) {
  try {
    const yearStr = getCalendarYear(paymentDate);

    // Use MAX approach with LIKE to find highest global sequence
    const maxResult = db.prepare(`
      SELECT reference_number
      FROM payments
      WHERE type = 'CREDIT_NOTE'
        AND reference_number LIKE ?
    `).all(`CREDIT-${yearStr}%`);

    let maxSequence = 0;
    maxResult.forEach(row => {
      const seq = extractSequenceFromReference(row.reference_number);
      if (seq > maxSequence) maxSequence = seq;
    });

    const nextSequence = maxSequence + 1;
    const sequenceStr = String(nextSequence).padStart(4, '0');

    return `CREDIT-${yearStr}${sequenceStr}`;
  } catch (err) {
    console.error('Error generating credit note reference:', err);
    return `CREDIT-${Date.now().toString().slice(-8)}`;
  }
}
