// @ts-nocheck
const PDFDocument = require('pdfkit');

const MONTHS_FULL = [
  'JANUARY', 'FEBRUARY', 'MARCH', 'APRIL', 'MAY', 'JUNE',
  'JULY', 'AUGUST', 'SEPTEMBER', 'OCTOBER', 'NOVEMBER', 'DECEMBER'
];
const MONTHS_SHORT = [
  'JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN',
  'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'
];

function formatRs(amount) {
  const num = Number(amount || 0);
  const abs = Math.abs(num);
  const [intPart, decPart] = abs.toFixed(2).split('.');
  let formatted = '';
  let count = 0;
  for (let i = intPart.length - 1; i >= 0; i--) {
    if (count === 3 || (count > 3 && (count - 3) % 2 === 0)) {
      formatted = ',' + formatted;
    }
    formatted = intPart[i] + formatted;
    count++;
  }
  return (num < 0 ? '-Rs. ' : 'Rs. ') + formatted + '.' + decPart;
}

function formatDateDisplay(dateInput) {
  if (!dateInput) return 'N/A';
  const d = new Date(dateInput);
  if (Number.isNaN(d.getTime())) return 'N/A';
  const day = String(d.getDate()).padStart(2, '0');
  const mon = MONTHS_SHORT[d.getMonth()];
  const yr = d.getFullYear();
  return `${day} ${mon} ${yr}`;
}

function parseDateSafe(val) {
  if (!val) return new Date(0);
  const d = new Date(val);
  return Number.isNaN(d.getTime()) ? new Date(0) : d;
}

function matchesTimeFilter(dateObj, filter = {}) {
  const mode = String(filter.timeFilter || 'all');
  if (mode === 'all') return true;
  const now = new Date();
  const y = dateObj.getFullYear();
  const m = dateObj.getMonth();

  if (mode === 'month' || mode === 'this-month') {
    return y === now.getFullYear() && m === now.getMonth();
  }
  if (mode === 'quarter') {
    const qNow = Math.floor(now.getMonth() / 3);
    const qItem = Math.floor(m / 3);
    return y === now.getFullYear() && qItem === qNow;
  }
  if (mode === 'last-3') {
    const cutoff = new Date(now.getFullYear(), now.getMonth() - 2, 1);
    return dateObj >= cutoff;
  }
  if (mode === 'last-6') {
    const cutoff = new Date(now.getFullYear(), now.getMonth() - 5, 1);
    return dateObj >= cutoff;
  }
  if (mode === 'year') {
    return y === now.getFullYear();
  }
  if (mode === 'custom' && filter.customMonth) {
    const [cy, cm] = String(filter.customMonth).split('-').map(Number);
    return y === cy && (m + 1) === cm;
  }
  if (mode === 'customYear' && filter.customYear) {
    return y === Number(filter.customYear);
  }
  return true;
}

function getTimeFilterLabel(filter = {}) {
  const mode = String(filter.timeFilter || 'all');
  const now = new Date();
  if (mode === 'month' || mode === 'this-month') return `${MONTHS_FULL[now.getMonth()]} ${now.getFullYear()}`;
  if (mode === 'quarter') return `Q${Math.floor(now.getMonth() / 3) + 1} ${now.getFullYear()}`;
  if (mode === 'last-3') return 'LAST 3 MONTHS';
  if (mode === 'last-6') return 'LAST 6 MONTHS';
  if (mode === 'year') return `YEAR ${now.getFullYear()}`;
  if (mode === 'custom' && filter.customMonth) {
    const [cy, cm] = String(filter.customMonth).split('-').map(Number);
    if (cy && cm) return `${MONTHS_FULL[cm - 1] || cm} ${cy}`;
  }
  if (mode === 'customYear' && filter.customYear) return `YEAR ${filter.customYear}`;
  return 'ALL TIME';
}

function buildChronologicalRows(customer, bills, payments, filter = {}) {
  const combined = [];
  (bills || []).forEach(b => {
    const dt = parseDateSafe(b.invoice_date || b.created_at);
    combined.push({
      id: b.id,
      date: dt,
      type: 'BILL',
      ref: b.invoice_no || `INV-${b.id}`,
      debit: Number(b.amount !== undefined ? b.amount : (b.grand_total !== undefined ? b.grand_total : (b.total_amount || 0))),
      credit: 0,
      status: b.settled ? `SETTLED (${b.settlement_days ?? 0}D)` : (b.age_days !== undefined ? `${b.age_days}D DUE` : 'OPEN'),
      raw: b
    });
  });

  (payments || []).forEach(p => {
    const isCredit = p.type === 'CREDIT_NOTE';
    const amt = Number(isCredit ? (p.credit_amount !== undefined ? p.credit_amount : p.amount) : (p.amount || 0));
    const dt = parseDateSafe(p.payment_date || p.created_at);
    combined.push({
      id: p.id,
      date: dt,
      type: isCredit ? 'CREDIT NOTE' : 'PAYMENT',
      ref: p.reference_number || (isCredit ? `CN-${p.id}` : `PMT-${p.id}`),
      debit: 0,
      credit: amt,
      status: p.payment_medium ? String(p.payment_medium).toUpperCase() : 'RECORDED',
      raw: p
    });
  });

  combined.sort((a, b) => a.date - b.date);

  const searchQ = String(filter.search || '').trim().toLowerCase();
  let runningBalance = Number(customer.opening_balance || 0);
  let broughtForward = runningBalance;
  const visibleRows = [];

  for (const item of combined) {
    if (item.type === 'BILL') runningBalance += item.debit;
    else runningBalance -= item.credit;

    const inPeriod = matchesTimeFilter(item.date, filter);
    const inSearch = !searchQ ||
      item.ref.toLowerCase().includes(searchQ) ||
      item.type.toLowerCase().includes(searchQ) ||
      String(item.status || '').toLowerCase().includes(searchQ);

    if (!inPeriod) {
      // Only update broughtForward for items chronologically before the filtered window
      if (visibleRows.length === 0) {
        broughtForward = runningBalance;
      }
      continue;
    }

    if (inSearch) {
      visibleRows.push({
        ...item,
        runningBalance,
        year: item.date.getFullYear(),
        month: item.date.getMonth()
      });
    }
  }

  return { visibleRows, broughtForward, finalBalance: runningBalance };
}

function groupRowsByYearAndMonth(rows, startingBalance) {
  const yearsMap = new Map();
  let prevBal = startingBalance;

  for (const r of rows) {
    const y = r.year;
    const mKey = `${y}-${String(r.month + 1).padStart(2, '0')}`;
    if (!yearsMap.has(y)) {
      yearsMap.set(y, {
        year: y,
        billsCount: 0,
        billsTotal: 0,
        paymentsCount: 0,
        paymentsTotal: 0,
        closingBalance: prevBal,
        months: new Map()
      });
    }
    const yGroup = yearsMap.get(y);
    if (!yGroup.months.has(mKey)) {
      yGroup.months.set(mKey, {
        key: mKey,
        year: y,
        month: r.month,
        label: `${MONTHS_FULL[r.month]} ${y}`,
        shortLabel: `${MONTHS_SHORT[r.month]} ${String(y).slice(-2)}`,
        billsCount: 0,
        billsTotal: 0,
        paymentsCount: 0,
        paymentsTotal: 0,
        closingBalance: prevBal,
        rows: []
      });
    }
    const mGroup = yGroup.months.get(mKey);
    mGroup.rows.push(r);

    if (r.type === 'BILL') {
      yGroup.billsCount++;
      yGroup.billsTotal += r.debit;
      mGroup.billsCount++;
      mGroup.billsTotal += r.debit;
    } else {
      yGroup.paymentsCount++;
      yGroup.paymentsTotal += r.credit;
      mGroup.paymentsCount++;
      mGroup.paymentsTotal += r.credit;
    }
    yGroup.closingBalance = r.runningBalance;
    mGroup.closingBalance = r.runningBalance;
    prevBal = r.runningBalance;
  }

  return Array.from(yearsMap.values()).map(yg => ({
    ...yg,
    months: Array.from(yg.months.values())
  }));
}

function drawFooter(doc, { pageNum, companyName, portalUrl, topDest = 'doc-top' }) {
  const pageH = doc.page.height;
  const pageW = doc.page.width;
  const y = pageH - 28;
  doc.save();
  doc.strokeColor('#cbd5e1').lineWidth(0.5).moveTo(36, y - 6).lineTo(pageW - 36, y - 6).stroke();
  doc.font('Helvetica').fontSize(7.5).fillColor('#64748b');
  doc.text(`${companyName}  |  Interactive Ledger Statement`, 36, y, { width: 220, lineBreak: false });

  if (portalUrl) {
    const linkText = 'Open Live Portal';
    const linkW = doc.widthOfString(linkText);
    const linkX = (pageW - linkW) / 2;
    doc.fillColor('#1d4ed8').text(linkText, linkX, y, { width: linkW + 4, lineBreak: false });
    doc.strokeColor('#1d4ed8').lineWidth(0.5).moveTo(linkX, y + 9).lineTo(linkX + linkW, y + 9).stroke();
    doc.link(linkX - 2, y - 2, linkW + 4, 12, portalUrl);
  }

  const topText = 'Top';
  const topW = doc.widthOfString(topText);
  const pageText = `Page ${pageNum}  |  `;
  const pageWText = doc.widthOfString(pageText);
  const rightX = pageW - 36 - pageWText - topW;
  doc.fillColor('#64748b').text(pageText, rightX, y, { width: pageWText + 4, lineBreak: false });
  doc.fillColor('#1d4ed8').text(topText, rightX + pageWText, y, { width: topW + 4, lineBreak: false });
  doc.strokeColor('#1d4ed8').lineWidth(0.5).moveTo(rightX + pageWText, y + 9).lineTo(rightX + pageWText + topW, y + 9).stroke();
  doc.goTo(rightX + pageWText - 2, y - 2, topW + 4, 12, topDest);
  doc.restore();
}

function drawTableHeader(doc, y) {
  const pageW = doc.page.width;
  const w = pageW - 72;
  doc.save();
  doc.rect(36, y, w, 20).fill('#0f172a');
  doc.font('Helvetica-Bold').fontSize(7.5).fillColor('#ffffff');
  doc.text('DATE', 42, y + 6, { width: 58, lineBreak: false });
  doc.text('TYPE', 102, y + 6, { width: 58, lineBreak: false });
  doc.text('REFERENCE (CLICKABLE)', 162, y + 6, { width: 120, lineBreak: false });
  doc.text('STATUS / MODE', 284, y + 6, { width: 78, lineBreak: false });
  doc.text('DEBIT', 364, y + 6, { width: 62, align: 'right', lineBreak: false });
  doc.text('CREDIT', 428, y + 6, { width: 62, align: 'right', lineBreak: false });
  doc.text('BALANCE', 492, y + 6, { width: 62, align: 'right', lineBreak: false });
  doc.restore();
  return y + 20;
}

function renderCustomerStatementSection(doc, {
  customer,
  bills,
  payments,
  baseUrl,
  filter = {},
  companyName,
  parentOutline = null,
  destPrefix = '',
  topDest = 'doc-top',
  pageTracker
}) {
  const pageW = doc.page.width;
  const contentW = pageW - 72;
  const bottomLimit = doc.page.height - 46;
  const token = customer.ledger_token || customer.token || customer.customer_id || customer.id;
  const portalUrl = baseUrl && token ? `${baseUrl}/ledger/${encodeURIComponent(token)}` : null;

  const { visibleRows, broughtForward } = buildChronologicalRows(customer, bills, payments, filter);
  const yearGroups = groupRowsByYearAndMonth(visibleRows, broughtForward);

  const ensureSpace = (neededH, repeatHeader = true) => {
    if (doc.y + neededH > bottomLimit) {
      doc.addPage();
      pageTracker.count++;
      drawFooter(doc, { pageNum: pageTracker.count, companyName, portalUrl, topDest });
      doc.y = 36;
      if (repeatHeader) {
        doc.y = drawTableHeader(doc, doc.y);
      }
    }
  };

  // Interactive Quick-Jump Index (Years & Months)
  if (yearGroups.length > 0) {
    ensureSpace(44, false);
    const boxY = doc.y;
    doc.font('Helvetica-Bold').fontSize(8).fillColor('#0f172a').text('INTERACTIVE PERIOD JUMP INDEX (CLICK TO JUMP TO YEAR / MONTH):', 36, boxY);
    let curX = 36;
    let curY = boxY + 13;

    for (const yg of yearGroups) {
      const yLabel = `${yg.year}`;
      const yW = doc.widthOfString(yLabel) + 14;
      if (curX + yW > pageW - 36) {
        curX = 36;
        curY += 18;
      }
      doc.save();
      doc.roundedRect(curX, curY, yW, 14, 2).fill('#0f172a');
      doc.font('Helvetica-Bold').fontSize(7.5).fillColor('#ffffff').text(yLabel, curX + 7, curY + 3.5, { lineBreak: false });
      doc.goTo(curX, curY, yW, 14, `${destPrefix}year-${yg.year}`);
      doc.restore();
      curX += yW + 4;

      for (const mg of yg.months) {
        const mLabel = mg.shortLabel;
        const mW = doc.widthOfString(mLabel) + 12;
        if (curX + mW > pageW - 36) {
          curX = 36;
          curY += 18;
        }
        doc.save();
        doc.roundedRect(curX, curY, mW, 14, 2).fillAndStroke('#f1f5f9', '#94a3b8');
        doc.font('Helvetica-Bold').fontSize(7).fillColor('#1e293b').text(mLabel, curX + 6, curY + 3.5, { lineBreak: false });
        doc.goTo(curX, curY, mW, 14, `${destPrefix}month-${mg.key}`);
        doc.restore();
        curX += mW + 4;
      }
      curX += 6;
    }
    doc.y = curY + 22;
  }

  ensureSpace(44, false);
  doc.y = drawTableHeader(doc, doc.y);

  // Opening / Brought Forward Row
  ensureSpace(20, true);
  const opY = doc.y;
  doc.save();
  doc.rect(36, opY, contentW, 18).fill('#f8fafc');
  doc.strokeColor('#cbd5e1').lineWidth(0.5).moveTo(36, opY + 18).lineTo(pageW - 36, opY + 18).stroke();
  doc.font('Helvetica-Bold').fontSize(8).fillColor('#334155');
  doc.text('-', 42, opY + 5, { width: 58, lineBreak: false });
  doc.text(filter.timeFilter && filter.timeFilter !== 'all' ? 'BROUGHT FWD' : 'OPENING BAL', 102, opY + 5, { width: 180, lineBreak: false });
  doc.text(formatRs(broughtForward), 492, opY + 5, { width: 62, align: 'right', lineBreak: false });
  doc.restore();
  doc.y = opY + 18;

  if (yearGroups.length === 0) {
    ensureSpace(28, false);
    doc.font('Helvetica-Oblique').fontSize(9).fillColor('#64748b')
      .text('No transactions found for the selected period/filter.', 36, doc.y + 10, { width: contentW, align: 'center' });
    doc.y += 32;
    return;
  }

  for (const yg of yearGroups) {
    // Year Visual Breakpoint Banner
    ensureSpace(50, true);
    const yBannerY = doc.y + 4;
    const yearDest = `${destPrefix}year-${yg.year}`;
    doc.addNamedDestination(yearDest);
    const yOutline = parentOutline ? parentOutline.addItem(`Year ${yg.year}`) : null;

    doc.save();
    doc.rect(36, yBannerY, contentW, 22).fill('#1e293b');
    doc.rect(36, yBannerY, 4, 22).fill('#3b82f6');
    doc.font('Helvetica-Bold').fontSize(9.5).fillColor('#ffffff')
      .text(`YEAR ${yg.year}`, 46, yBannerY + 6, { lineBreak: false });

    const yNet = yg.billsTotal - yg.paymentsTotal;
    const ySummary = `Bills: ${formatRs(yg.billsTotal)} (${yg.billsCount})   |   Pmts: ${formatRs(yg.paymentsTotal)} (${yg.paymentsCount})   |   Net: ${formatRs(yNet)}   |   Year-End: ${formatRs(yg.closingBalance)}`;
    doc.font('Helvetica').fontSize(7.5).fillColor('#e2e8f0')
      .text(ySummary, 130, yBannerY + 7, { width: contentW - 102, align: 'right', lineBreak: false });
    doc.restore();
    doc.y = yBannerY + 23;

    for (const mg of yg.months) {
      // Month Visual Breakpoint Sub-Banner
      ensureSpace(38, true);
      const mBannerY = doc.y + 2;
      const monthDest = `${destPrefix}month-${mg.key}`;
      doc.addNamedDestination(monthDest);
      if (yOutline) yOutline.addItem(mg.label);

      doc.save();
      doc.rect(36, mBannerY, contentW, 18).fill('#e2e8f0');
      doc.rect(36, mBannerY, 3, 18).fill('#0f172a');
      doc.font('Helvetica-Bold').fontSize(8).fillColor('#0f172a')
        .text(mg.label, 45, mBannerY + 5, { lineBreak: false });

      const mSummary = `${mg.billsCount} Bills (${formatRs(mg.billsTotal)})  •  ${mg.paymentsCount} Pmts (${formatRs(mg.paymentsTotal)})  •  Closing: ${formatRs(mg.closingBalance)}`;
      doc.font('Helvetica-Bold').fontSize(7).fillColor('#334155')
        .text(mSummary, 165, mBannerY + 5.5, { width: contentW - 135, align: 'right', lineBreak: false });
      doc.restore();
      doc.y = mBannerY + 19;

      // Rows inside this month
      for (let i = 0; i < mg.rows.length; i++) {
        const row = mg.rows[i];
        ensureSpace(19, true);
        const rY = doc.y;
        const rowBg = i % 2 === 0 ? '#ffffff' : '#f8fafc';

        doc.save();
        doc.rect(36, rY, contentW, 17).fill(rowBg);
        doc.strokeColor('#e2e8f0').lineWidth(0.5).moveTo(36, rY + 17).lineTo(pageW - 36, rY + 17).stroke();

        doc.font('Helvetica').fontSize(7.5).fillColor('#1e293b')
          .text(formatDateDisplay(row.date), 42, rY + 5, { width: 58, lineBreak: false });

        const typeColor = row.type === 'BILL' ? '#0f172a' : (row.type === 'CREDIT NOTE' ? '#b45309' : '#047857');
        doc.font('Helvetica-Bold').fontSize(7.5).fillColor(typeColor)
          .text(row.type, 102, rY + 5, { width: 58, lineBreak: false });

        // Clickable reference link to individual Invoice/Payment PDF
        let docUrl = null;
        if (baseUrl && token && row.id) {
          docUrl = row.type === 'BILL'
            ? `${baseUrl}/api/billing/public/ledger/${encodeURIComponent(token)}/invoice/${encodeURIComponent(row.id)}.pdf`
            : `${baseUrl}/api/billing/public/ledger/${encodeURIComponent(token)}/payment/${encodeURIComponent(row.id)}.pdf`;
        }

        if (docUrl) {
          const refText = String(row.ref).slice(0, 22);
          const refW = Math.min(95, doc.widthOfString(refText));
          doc.font('Helvetica-Bold').fontSize(7.5).fillColor('#1d4ed8')
            .text(refText, 162, rY + 5, { width: 96, underline: true, lineBreak: false });
          doc.link(160, rY + 2, refW + 24, 13, docUrl);
          doc.font('Helvetica-Bold').fontSize(6.5).fillColor('#2563eb')
            .text('[PDF]', 162 + refW + 4, rY + 5.5, { lineBreak: false });
        } else {
          doc.font('Helvetica').fontSize(7.5).fillColor('#0f172a')
            .text(String(row.ref).slice(0, 24), 162, rY + 5, { width: 120, lineBreak: false });
        }

        doc.font('Helvetica').fontSize(6.8).fillColor('#475569')
          .text(String(row.status || '-').slice(0, 18), 284, rY + 5.5, { width: 78, lineBreak: false });

        doc.font('Helvetica').fontSize(7.5).fillColor('#0f172a')
          .text(row.debit > 0 ? formatRs(row.debit) : '-', 364, rY + 5, { width: 62, align: 'right', lineBreak: false });
        doc.font('Helvetica').fontSize(7.5).fillColor('#047857')
          .text(row.credit > 0 ? formatRs(row.credit) : '-', 428, rY + 5, { width: 62, align: 'right', lineBreak: false });
        doc.font('Helvetica-Bold').fontSize(7.5).fillColor('#0f172a')
          .text(formatRs(row.runningBalance), 492, rY + 5, { width: 62, align: 'right', lineBreak: false });

        doc.restore();
        doc.y = rY + 17;
      }
    }
  }
}

function generateCustomerLedgerPdfBuffer({ customer, bills, payments, appSettings = {}, baseUrl = '', filter = {} }) {
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({
        size: 'A4',
        margins: { top: 36, bottom: 16, left: 36, right: 36 },
        bufferPages: false,
        info: {
          Title: `Ledger Statement - ${customer.name || customer.customerName || 'Customer'}`,
          Author: appSettings.company_name || 'UTKAL CHEMICAL AUSHADHALAYA',
          Subject: 'Interactive Customer Statement of Account'
        }
      });

      const chunks = [];
      doc.on('data', chunk => chunks.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      const pageW = doc.page.width;
      const contentW = pageW - 72;
      const companyName = appSettings.company_name || 'UTKAL CHEMICAL AUSHADHALAYA';
      const companyPhone = appSettings.company_phone || '';
      const companyEmail = appSettings.company_email || '';
      const token = customer.ledger_token || customer.token || customer.customer_id || customer.id;
      const portalUrl = baseUrl && token ? `${baseUrl}/ledger/${encodeURIComponent(token)}` : null;
      const payUrl = portalUrl ? `${portalUrl}#pay` : null;

      const pageTracker = { count: 1 };
      doc.addNamedDestination('doc-top');
      drawFooter(doc, { pageNum: 1, companyName, portalUrl, topDest: 'doc-top' });

      const rootSummaryOutline = doc.outline.addItem('Summary & Quick Links');
      const stmtOutline = doc.outline.addItem('Chronological Statement');
      void rootSummaryOutline;

      // Top Header Banner
      doc.save();
      doc.rect(36, 36, contentW, 64).fill('#0f172a');
      doc.font('Helvetica-Bold').fontSize(16).fillColor('#ffffff').text(companyName.toUpperCase(), 48, 46);
      doc.font('Helvetica-Bold').fontSize(8.5).fillColor('#94a3b8').text('INTERACTIVE CUSTOMER STATEMENT OF ACCOUNT', 48, 66);

      let contactLineY = 80;
      if (companyPhone) {
        const phText = `Tel: ${companyPhone}`;
        const phW = doc.widthOfString(phText);
        doc.font('Helvetica').fontSize(7.5).fillColor('#93c5fd').text(phText, 48, contactLineY, { underline: true, lineBreak: false });
        doc.link(48, contactLineY - 2, phW, 11, `tel:${companyPhone.replace(/\s+/g, '')}`);
      }
      if (companyEmail) {
        const emX = companyPhone ? 170 : 48;
        const emText = `Email: ${companyEmail}`;
        const emW = doc.widthOfString(emText);
        doc.font('Helvetica').fontSize(7.5).fillColor('#93c5fd').text(emText, emX, contactLineY, { underline: true, lineBreak: false });
        doc.link(emX, contactLineY - 2, emW, 11, `mailto:${companyEmail}`);
      }

      // Period & Generated badge on right
      const periodLabel = getTimeFilterLabel(filter);
      doc.font('Helvetica-Bold').fontSize(8).fillColor('#ffffff')
        .text(`PERIOD: ${periodLabel}`, 340, 48, { width: contentW - 316, align: 'right', lineBreak: false });
      doc.font('Helvetica').fontSize(7.5).fillColor('#cbd5e1')
        .text(`GENERATED: ${formatDateDisplay(new Date())}`, 340, 62, { width: contentW - 316, align: 'right', lineBreak: false });
      doc.restore();

      // Customer Info + Action Links Bar
      const infoY = 108;
      const custName = customer.name || customer.customerName || 'Customer';
      const currentDue = Number(customer.current_due !== undefined ? customer.current_due : (customer.amountDue || 0));
      const openingBal = Number(customer.opening_balance || 0);
      const totalDebit = (bills || []).reduce((s, b) => s + Number(b.amount ?? b.grand_total ?? b.total_amount ?? 0), 0);
      const totalCredit = (payments || []).reduce((s, p) => s + Number(p.type === 'CREDIT_NOTE' ? (p.credit_amount ?? p.amount ?? 0) : (p.amount ?? 0)), 0);

      doc.save();
      doc.rect(36, infoY, contentW, 44).fillAndStroke('#f8fafc', '#cbd5e1');
      doc.font('Helvetica-Bold').fontSize(12).fillColor('#0f172a').text(custName, 46, infoY + 8, { width: 270, lineBreak: false });
      doc.font('Helvetica').fontSize(8).fillColor('#475569').text(
        [customer.phone ? `Ph: ${customer.phone}` : null, customer.gstin ? `GSTIN: ${customer.gstin}` : null].filter(Boolean).join('  |  ') || 'Customer Account',
        46, infoY + 25, { width: 270, lineBreak: false }
      );

      // Interactive Action Buttons inside PDF
      let btnX = pageW - 46;
      if (payUrl && currentDue > 0) {
        const payLabel = 'PAY NOW ONLINE >';
        const payW = 104;
        btnX -= payW;
        doc.roundedRect(btnX, infoY + 11, payW, 22, 3).fill('#059669');
        doc.font('Helvetica-Bold').fontSize(7.5).fillColor('#ffffff').text(payLabel, btnX, infoY + 18, { width: payW, align: 'center', lineBreak: false });
        doc.link(btnX, infoY + 11, payW, 22, payUrl);
        btnX -= 8;
      }
      if (portalUrl) {
        const portLabel = 'OPEN LIVE PORTAL >';
        const portW = 112;
        btnX -= portW;
        doc.roundedRect(btnX, infoY + 11, portW, 22, 3).fill('#1d4ed8');
        doc.font('Helvetica-Bold').fontSize(7.5).fillColor('#ffffff').text(portLabel, btnX, infoY + 18, { width: portW, align: 'center', lineBreak: false });
        doc.link(btnX, infoY + 11, portW, 22, portalUrl);
      }
      doc.restore();

      // 4 Summary Cards
      const cardY = 160;
      const cardGap = 8;
      const cardW = (contentW - cardGap * 3) / 4;
      const cards = [
        { label: 'TOTAL PURCHASES', val: formatRs(totalDebit), sub: `${(bills || []).length} Bills`, bg: '#ffffff', fg: '#0f172a' },
        { label: 'TOTAL PAYMENTS', val: formatRs(totalCredit), sub: `${(payments || []).length} Receipts`, bg: '#ffffff', fg: '#047857' },
        { label: 'OPENING BALANCE', val: formatRs(openingBal), sub: 'Brought Forward', bg: '#ffffff', fg: '#334155' },
        { label: 'CURRENT OUTSTANDING', val: formatRs(Math.abs(currentDue)) + (currentDue < 0 ? ' CR' : ''), sub: currentDue > 0 ? 'Payment Due' : 'Settled', bg: currentDue > 0 ? '#fef2f2' : '#ecfdf5', fg: currentDue > 0 ? '#b91c1c' : '#047857' }
      ];

      cards.forEach((c, idx) => {
        const cx = 36 + idx * (cardW + cardGap);
        doc.save();
        doc.rect(cx, cardY, cardW, 46).fillAndStroke(c.bg, '#cbd5e1');
        doc.font('Helvetica-Bold').fontSize(6.8).fillColor('#64748b').text(c.label, cx + 8, cardY + 7, { width: cardW - 16, lineBreak: false });
        doc.font('Helvetica-Bold').fontSize(10.5).fillColor(c.fg).text(c.val, cx + 8, cardY + 19, { width: cardW - 16, lineBreak: false });
        doc.font('Helvetica').fontSize(7).fillColor('#64748b').text(c.sub, cx + 8, cardY + 34, { width: cardW - 16, lineBreak: false });
        doc.restore();
      });

      doc.y = cardY + 58;

      renderCustomerStatementSection(doc, {
        customer,
        bills,
        payments,
        baseUrl,
        filter,
        companyName,
        parentOutline: stmtOutline,
        destPrefix: '',
        topDest: 'doc-top',
        pageTracker
      });

      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

function generateAllCustomersLedgerPdfBuffer({ customers = [], appSettings = {}, baseUrl = '', filter = {} }) {
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({
        size: 'A4',
        margins: { top: 36, bottom: 16, left: 36, right: 36 },
        bufferPages: false,
        info: {
          Title: 'Consolidated All-Customers Ledger Statement',
          Author: appSettings.company_name || 'UTKAL CHEMICAL AUSHADHALAYA',
          Subject: 'Consolidated Interactive Ledger Report'
        }
      });

      const chunks = [];
      doc.on('data', chunk => chunks.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      const pageW = doc.page.width;
      const contentW = pageW - 72;
      const bottomLimit = doc.page.height - 46;
      const companyName = appSettings.company_name || 'UTKAL CHEMICAL AUSHADHALAYA';
      const pageTracker = { count: 1 };

      doc.addNamedDestination('doc-top');
      drawFooter(doc, { pageNum: 1, companyName, portalUrl: null, topDest: 'doc-top' });

      const dirOutline = doc.outline.addItem('Global Summary & Directory');
      const custsOutline = doc.outline.addItem('Customer Statements');
      void dirOutline;

      // Top Header
      doc.save();
      doc.rect(36, 36, contentW, 56).fill('#0f172a');
      doc.font('Helvetica-Bold').fontSize(15).fillColor('#ffffff').text(companyName.toUpperCase(), 48, 46);
      doc.font('Helvetica-Bold').fontSize(8.5).fillColor('#94a3b8').text('CONSOLIDATED ALL-CUSTOMERS INTERACTIVE LEDGER', 48, 66);
      doc.font('Helvetica-Bold').fontSize(8).fillColor('#ffffff')
        .text(`PERIOD: ${getTimeFilterLabel(filter)}`, 340, 48, { width: contentW - 316, align: 'right', lineBreak: false });
      doc.font('Helvetica').fontSize(7.5).fillColor('#cbd5e1')
        .text(`GENERATED: ${formatDateDisplay(new Date())}`, 340, 62, { width: contentW - 316, align: 'right', lineBreak: false });
      doc.restore();

      const totalDue = customers.reduce((s, c) => s + Number(c.amountDue ?? c.current_due ?? 0), 0);
      const totalDebit = customers.reduce((s, c) => s + Number(c.total_debit ?? 0), 0);
      const totalCredit = customers.reduce((s, c) => s + Number(c.total_credit ?? 0), 0);

      const cardY = 100;
      const cardGap = 8;
      const cardW = (contentW - cardGap * 3) / 4;
      const cards = [
        { label: 'CUSTOMERS', val: String(customers.length), fg: '#0f172a', bg: '#ffffff' },
        { label: 'TOTAL BILLED', val: formatRs(totalDebit), fg: '#0f172a', bg: '#ffffff' },
        { label: 'TOTAL COLLECTED', val: formatRs(totalCredit), fg: '#047857', bg: '#ffffff' },
        { label: 'TOTAL OUTSTANDING', val: formatRs(totalDue), fg: totalDue > 0 ? '#b91c1c' : '#047857', bg: totalDue > 0 ? '#fef2f2' : '#ecfdf5' }
      ];

      cards.forEach((c, idx) => {
        const cx = 36 + idx * (cardW + cardGap);
        doc.save();
        doc.rect(cx, cardY, cardW, 42).fillAndStroke(c.bg, '#cbd5e1');
        doc.font('Helvetica-Bold').fontSize(6.8).fillColor('#64748b').text(c.label, cx + 8, cardY + 7, { width: cardW - 16, lineBreak: false });
        doc.font('Helvetica-Bold').fontSize(10.5).fillColor(c.fg).text(c.val, cx + 8, cardY + 20, { width: cardW - 16, lineBreak: false });
        doc.restore();
      });

      // Directory Table Header
      let dirY = cardY + 54;
      doc.font('Helvetica-Bold').fontSize(8.5).fillColor('#0f172a').text('CUSTOMER DIRECTORY (CLICK CUSTOMER NAME TO JUMP TO STATEMENT):', 36, dirY);
      dirY += 14;

      const drawDirHeader = (y) => {
        doc.save();
        doc.rect(36, y, contentW, 18).fill('#1e293b');
        doc.font('Helvetica-Bold').fontSize(7.5).fillColor('#ffffff');
        doc.text('CUSTOMER NAME', 42, y + 5, { width: 170, lineBreak: false });
        doc.text('BILLED', 214, y + 5, { width: 70, align: 'right', lineBreak: false });
        doc.text('COLLECTED', 288, y + 5, { width: 70, align: 'right', lineBreak: false });
        doc.text('BALANCE DUE', 362, y + 5, { width: 76, align: 'right', lineBreak: false });
        doc.text('STATUS', 444, y + 5, { width: 52, lineBreak: false });
        doc.text('PORTAL', 500, y + 5, { width: 52, align: 'right', lineBreak: false });
        doc.restore();
        return y + 18;
      };

      dirY = drawDirHeader(dirY);
      doc.y = dirY;

      customers.forEach((c, idx) => {
        if (doc.y + 18 > bottomLimit) {
          doc.addPage();
          pageTracker.count++;
          drawFooter(doc, { pageNum: pageTracker.count, companyName, portalUrl: null, topDest: 'doc-top' });
          doc.y = drawDirHeader(36);
        }
        const ry = doc.y;
        const custId = c.customer_id || c.id;
        const name = c.customerName || c.name || 'Customer';
        const due = Number(c.amountDue ?? c.current_due ?? 0);
        const token = c.ledger_token || c.token;
        const portalUrl = baseUrl && token ? `${baseUrl}/ledger/${encodeURIComponent(token)}` : null;
        const custDest = `cust-${custId}`;

        doc.save();
        doc.rect(36, ry, contentW, 17).fill(idx % 2 === 0 ? '#ffffff' : '#f8fafc');
        doc.strokeColor('#e2e8f0').lineWidth(0.5).moveTo(36, ry + 17).lineTo(pageW - 36, ry + 17).stroke();

        doc.font('Helvetica-Bold').fontSize(7.5).fillColor('#1d4ed8')
          .text(name.slice(0, 34), 42, ry + 5, { width: 170, underline: true, lineBreak: false });
        doc.goTo(40, ry + 2, 172, 13, custDest);

        doc.font('Helvetica').fontSize(7.5).fillColor('#0f172a')
          .text(formatRs(c.total_debit || 0), 214, ry + 5, { width: 70, align: 'right', lineBreak: false });
        doc.font('Helvetica').fontSize(7.5).fillColor('#047857')
          .text(formatRs(c.total_credit || 0), 288, ry + 5, { width: 70, align: 'right', lineBreak: false });
        doc.font('Helvetica-Bold').fontSize(7.5).fillColor(due > 0 ? '#b91c1c' : '#047857')
          .text(formatRs(due), 362, ry + 5, { width: 76, align: 'right', lineBreak: false });

        doc.font('Helvetica-Bold').fontSize(7).fillColor('#475569')
          .text(String(c.status || (due > 0 ? 'DUE' : 'CLEAR')), 444, ry + 5, { width: 52, lineBreak: false });

        if (portalUrl) {
          doc.font('Helvetica-Bold').fontSize(7).fillColor('#1d4ed8')
            .text('OPEN >', 500, ry + 5, { width: 52, align: 'right', underline: true, lineBreak: false });
          doc.link(510, ry + 2, 46, 13, portalUrl);
        }
        doc.restore();
        doc.y = ry + 17;
      });

      // Individual Customer Statements
      for (const c of customers) {
        doc.addPage();
        pageTracker.count++;
        const custId = c.customer_id || c.id;
        const name = c.customerName || c.name || 'Customer';
        const token = c.ledger_token || c.token;
        const portalUrl = baseUrl && token ? `${baseUrl}/ledger/${encodeURIComponent(token)}` : null;
        const custDest = `cust-${custId}`;

        drawFooter(doc, { pageNum: pageTracker.count, companyName, portalUrl, topDest: 'doc-top' });
        doc.addNamedDestination(custDest);
        const custOutline = custsOutline.addItem(name);

        // Customer Section Header
        doc.save();
        doc.rect(36, 36, contentW, 38).fill('#0f172a');
        doc.font('Helvetica-Bold').fontSize(12).fillColor('#ffffff').text(name, 46, 44, { width: 320, lineBreak: false });
        doc.font('Helvetica').fontSize(8).fillColor('#cbd5e1')
          .text(`Due: ${formatRs(c.amountDue ?? c.current_due ?? 0)}  |  Opening: ${formatRs(c.opening_balance || 0)}  |  Bills: ${(c.bills || []).length}  |  Pmts: ${(c.payments || []).length}`, 46, 60, { width: 350, lineBreak: false });

        if (portalUrl) {
          doc.roundedRect(pageW - 142, 44, 96, 20, 3).fill('#1d4ed8');
          doc.font('Helvetica-Bold').fontSize(7.5).fillColor('#ffffff').text('LIVE PORTAL >', pageW - 142, 50.5, { width: 96, align: 'center', lineBreak: false });
          doc.link(pageW - 142, 44, 96, 20, portalUrl);
        }
        doc.restore();
        doc.y = 84;

        renderCustomerStatementSection(doc, {
          customer: c,
          bills: c.bills || [],
          payments: c.payments || [],
          baseUrl,
          filter,
          companyName,
          parentOutline: custOutline,
          destPrefix: `c${custId}-`,
          topDest: 'doc-top',
          pageTracker
        });
      }

      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

module.exports = {
  generateCustomerLedgerPdfBuffer,
  generateAllCustomersLedgerPdfBuffer
};
