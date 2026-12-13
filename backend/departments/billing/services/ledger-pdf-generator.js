// @ts-nocheck
const PDFDocument = require('pdfkit');

const MONTHS_TITLE = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'
];
const MONTHS_SHORT = [
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'
];

// Ink-Safe Swiss Editorial Palette
const PALETTE = {
  ink: '#111827',
  inkSecondary: '#4b5563',
  inkMuted: '#6b7280',
  inkFaint: '#9ca3af',
  ruleStrong: '#111827',
  ruleMedium: '#d1d5db',
  ruleLight: '#e5e7eb',
  tintSubtle: '#f9fafb',
  link: '#1d4ed8',
  credit: '#047857',
  due: '#b91c1c',
  white: '#ffffff'
};

const PAGE = {
  marginX: 42,
  marginTop: 40,
  bottomLimit: 786, // A4 height 841.89 - ~56pt footer buffer
  footerRuleY: 800,
  footerTextY: 808
};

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

function formatCompactRs(amount) {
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
  return (num < 0 ? '-' : '') + formatted + '.' + decPart;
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
  if (mode === 'month' || mode === 'this-month') return `${MONTHS_TITLE[now.getMonth()]} ${now.getFullYear()}`;
  if (mode === 'quarter') return `Q${Math.floor(now.getMonth() / 3) + 1} ${now.getFullYear()}`;
  if (mode === 'last-3') return 'Last 3 Months';
  if (mode === 'last-6') return 'Last 6 Months';
  if (mode === 'year') return `Year ${now.getFullYear()}`;
  if (mode === 'custom' && filter.customMonth) {
    const [cy, cm] = String(filter.customMonth).split('-').map(Number);
    if (cy && cm) return `${MONTHS_TITLE[cm - 1] || cm} ${cy}`;
  }
  if (mode === 'customYear' && filter.customYear) return `Year ${filter.customYear}`;
  return 'All Time';
}

function createPageController(doc) {
  const state = { hasContent: false };
  return {
    markUsed() {
      state.hasContent = true;
    },
    isUsed() {
      return state.hasContent;
    },
    newPage() {
      if (!state.hasContent) {
        doc.y = PAGE.marginTop;
        return false;
      }
      doc.addPage();
      doc.y = PAGE.marginTop;
      state.hasContent = false;
      return true;
    },
    ensureSpace(neededHeight, onNewPage) {
      if (doc.y + neededHeight > PAGE.bottomLimit) {
        this.newPage();
        if (typeof onNewPage === 'function') {
          onNewPage();
        }
        return true;
      }
      return false;
    }
  };
}

function drawHorizontalRule(doc, y, width, color = PALETTE.ruleMedium, lineWidth = 0.5) {
  doc.save();
  doc.strokeColor(color).lineWidth(lineWidth)
    .moveTo(PAGE.marginX, y)
    .lineTo(PAGE.marginX + width, y)
    .stroke();
  doc.restore();
}

function drawUnderlineLink(doc, text, x, y, width, urlOrDest, options = {}) {
  const { isInternal = false, align = 'left', fontSize = 8, font = 'Helvetica', color = PALETTE.link } = options;
  doc.save();
  doc.font(font).fontSize(fontSize).fillColor(color);
  const textW = Math.min(width, doc.widthOfString(text));
  let startX = x;
  if (align === 'right') startX = x + width - textW;
  else if (align === 'center') startX = x + (width - textW) / 2;

  doc.text(text, x, y, { width, align, lineBreak: false, ellipsis: true });
  doc.strokeColor(color).lineWidth(0.45)
    .moveTo(startX, y + fontSize + 1.5)
    .lineTo(startX + textW, y + fontSize + 1.5)
    .stroke();

  if (isInternal) {
    doc.goTo(startX - 2, y - 2, textW + 4, fontSize + 6, urlOrDest);
  } else {
    doc.link(startX - 2, y - 2, textW + 4, fontSize + 6, urlOrDest);
  }
  doc.restore();
}

function applyAllPageFooters(doc, { companyName, portalUrl = null, topDest = 'doc-top' }) {
  const range = doc.bufferedPageRange();
  const totalPages = range.count;
  const pageW = doc.page.width;
  const contentW = pageW - PAGE.marginX * 2;

  for (let i = 0; i < totalPages; i++) {
    doc.switchToPage(range.start + i);
    doc.save();
    drawHorizontalRule(doc, PAGE.footerRuleY, contentW, PALETTE.ruleMedium, 0.5);

    doc.font('Helvetica').fontSize(7.5).fillColor(PALETTE.inkMuted);
    doc.text(`${companyName}  ·  Statement of Account`, PAGE.marginX, PAGE.footerTextY, {
      width: 220,
      lineBreak: false,
      ellipsis: true
    });

    if (portalUrl) {
      drawUnderlineLink(doc, 'Open Live Portal', PAGE.marginX + 215, PAGE.footerTextY, 95, portalUrl, {
        align: 'center',
        fontSize: 7.5,
        color: PALETTE.link
      });
    }

    const pageStr = `Page ${i + 1} of ${totalPages}`;
    const topLabel = 'Top';
    const topW = doc.widthOfString(topLabel);
    const sep = '  ·  ';
    const sepW = doc.widthOfString(sep);
    const pageStrW = doc.widthOfString(pageStr);
    const rightEdge = pageW - PAGE.marginX;

    const topX = rightEdge - topW;
    const sepX = topX - sepW;
    const pageX = sepX - pageStrW;

    doc.font('Helvetica').fontSize(7.5).fillColor(PALETTE.inkMuted)
      .text(pageStr + sep, pageX, PAGE.footerTextY, { width: pageStrW + sepW + 2, lineBreak: false });
    drawUnderlineLink(doc, topLabel, topX, PAGE.footerTextY, topW + 2, topDest, {
      isInternal: true,
      fontSize: 7.5,
      color: PALETTE.link
    });
    doc.restore();
  }
}

function drawMasthead(doc, pageCtrl, { companyName, companyPhone, companyEmail, subtitle, periodLabel, statusLabel = null, statusColor = PALETTE.ink }) {
  const pageW = doc.page.width;
  const contentW = pageW - PAGE.marginX * 2;
  const topY = doc.y;

  doc.save();
  doc.font('Helvetica-Bold').fontSize(15).fillColor(PALETTE.ink)
    .text(companyName.toUpperCase(), PAGE.marginX, topY, { width: 320, lineBreak: false, ellipsis: true });

  doc.font('Helvetica-Bold').fontSize(7.5).fillColor(PALETTE.inkMuted)
    .text(subtitle.toUpperCase(), PAGE.marginX, topY + 20, { width: 320, lineBreak: false, ellipsis: true });

  // Right metadata block
  doc.font('Helvetica').fontSize(7.5).fillColor(PALETTE.inkMuted)
    .text('PERIOD', pageW - PAGE.marginX - 180, topY, { width: 180, align: 'right', lineBreak: false });
  doc.font('Helvetica-Bold').fontSize(8.5).fillColor(PALETTE.ink)
    .text(periodLabel, pageW - PAGE.marginX - 180, topY + 10, { width: 180, align: 'right', lineBreak: false });
  doc.font('Helvetica').fontSize(7.5).fillColor(PALETTE.inkMuted)
    .text(`Generated ${formatDateDisplay(new Date())}`, pageW - PAGE.marginX - 180, topY + 22, { width: 180, align: 'right', lineBreak: false });

  // Optional subtle contact links under subtitle
  let contactY = topY + 33;
  let cx = PAGE.marginX;
  if (companyPhone) {
    const phText = companyPhone;
    const phW = doc.widthOfString(phText);
    drawUnderlineLink(doc, phText, cx, contactY, phW + 4, `tel:${companyPhone.replace(/\s+/g, '')}`, {
      fontSize: 7.5,
      color: PALETTE.inkSecondary
    });
    cx += phW + 14;
  }
  if (companyEmail) {
    const emW = doc.widthOfString(companyEmail);
    drawUnderlineLink(doc, companyEmail, cx, contactY, emW + 4, `mailto:${companyEmail}`, {
      fontSize: 7.5,
      color: PALETTE.inkSecondary
    });
  }

  if (statusLabel) {
    doc.font('Helvetica-Bold').fontSize(7.5).fillColor(statusColor)
      .text(statusLabel.toUpperCase(), pageW - PAGE.marginX - 180, contactY, { width: 180, align: 'right', lineBreak: false });
  }

  const ruleY = contactY + 14;
  drawHorizontalRule(doc, ruleY, contentW, PALETTE.ruleStrong, 1.1);
  doc.restore();
  doc.y = ruleY + 12;
  pageCtrl.markUsed();
}

function drawKeyFiguresStrip(doc, pageCtrl, items) {
  const contentW = doc.page.width - PAGE.marginX * 2;
  const colW = contentW / items.length;
  const y = doc.y;

  doc.save();
  doc.rect(PAGE.marginX, y, contentW, 44).fill(PALETTE.tintSubtle);
  drawHorizontalRule(doc, y, contentW, PALETTE.ruleMedium, 0.5);
  drawHorizontalRule(doc, y + 44, contentW, PALETTE.ruleMedium, 0.5);

  items.forEach((item, idx) => {
    const x = PAGE.marginX + idx * colW;
    if (idx > 0) {
      doc.strokeColor(PALETTE.ruleLight).lineWidth(0.6)
        .moveTo(x, y + 7).lineTo(x, y + 37).stroke();
    }
    doc.font('Helvetica-Bold').fontSize(6.8).fillColor(PALETTE.inkMuted)
      .text(item.label.toUpperCase(), x + 10, y + 8, { width: colW - 18, lineBreak: false, ellipsis: true });
    doc.font('Helvetica-Bold').fontSize(11).fillColor(item.color || PALETTE.ink)
      .text(item.value, x + 10, y + 20, { width: colW - 18, lineBreak: false, ellipsis: true });
    if (item.sub) {
      doc.font('Helvetica').fontSize(6.8).fillColor(PALETTE.inkMuted)
        .text(item.sub, x + 10, y + 33, { width: colW - 18, lineBreak: false, ellipsis: true });
    }
  });

  doc.restore();
  doc.y = y + 54;
  pageCtrl.markUsed();
}

function drawJumpIndexLine(doc, pageCtrl, yearGroups, destPrefix = '') {
  if (!yearGroups || yearGroups.length === 0) return;
  const contentW = doc.page.width - PAGE.marginX * 2;
  const rightEdge = PAGE.marginX + contentW;

  pageCtrl.ensureSpace(24);
  doc.save();
  let curX = PAGE.marginX;
  let curY = doc.y;

  doc.font('Helvetica-Bold').fontSize(7.5).fillColor(PALETTE.inkMuted);
  const prefixLabel = 'Jump to: ';
  doc.text(prefixLabel, curX, curY, { width: 45, lineBreak: false });
  curX += doc.widthOfString(prefixLabel) + 2;

  yearGroups.forEach((yg, yIdx) => {
    const yStr = String(yg.year);
    const yW = doc.widthOfString(yStr);
    const firstMonthW = yg.months.length > 0 ? doc.widthOfString(MONTHS_SHORT[yg.months[0].month]) : 18;
    const estimatedBlockW = yW + 18 + firstMonthW;
    if (curX + estimatedBlockW > rightEdge) {
      curX = PAGE.marginX + 40;
      curY += 13;
    }

    drawUnderlineLink(doc, yStr, curX, curY, yW + 2, `${destPrefix}year-${yg.year}`, {
      isInternal: true,
      font: 'Helvetica-Bold',
      fontSize: 7.5,
      color: PALETTE.ink
    });
    curX += yW + 4;

    doc.font('Helvetica').fontSize(7).fillColor(PALETTE.inkMuted)
      .text('(', curX, curY + 0.3, { width: 6, lineBreak: false });
    curX += 5;

    const monthsPreview = yg.months.map(m => MONTHS_SHORT[m.month]);
    yg.months.forEach((mg, mIdx) => {
      const mLabel = monthsPreview[mIdx];
      const mW = doc.widthOfString(mLabel);
      if (curX + mW + 10 > rightEdge) {
        curX = PAGE.marginX + 40;
        curY += 13;
      }
      drawUnderlineLink(doc, mLabel, curX, curY + 0.3, mW + 2, `${destPrefix}month-${mg.key}`, {
        isInternal: true,
        font: 'Helvetica',
        fontSize: 7,
        color: PALETTE.link
      });
      curX += mW;
      if (mIdx < yg.months.length - 1) {
        doc.font('Helvetica').fontSize(7).fillColor(PALETTE.inkFaint)
          .text(' · ', curX, curY + 0.3, { width: 10, lineBreak: false });
        curX += 8;
      }
    });

    doc.font('Helvetica').fontSize(7).fillColor(PALETTE.inkMuted)
      .text(yIdx < yearGroups.length - 1 ? ')   ' : ')', curX, curY + 0.3, { width: 12, lineBreak: false });
    curX += (yIdx < yearGroups.length - 1 ? 11 : 6);
  });

  doc.restore();
  doc.y = curY + 18;
  pageCtrl.markUsed();
}

function buildChronologicalRows(customer, bills, payments, filter = {}) {
  const combined = [];
  (bills || []).forEach(b => {
    const dt = parseDateSafe(b.invoice_date || b.created_at);
    combined.push({
      id: b.id,
      customerId: customer.customer_id || customer.id,
      customerName: customer.name || customer.customerName || 'Customer',
      customerToken: customer.ledger_token || customer.token || null,
      date: dt,
      type: 'Invoice',
      kind: 'BILL',
      ref: b.invoice_no || `INV-${b.id}`,
      debit: Number(b.amount !== undefined ? b.amount : (b.grand_total !== undefined ? b.grand_total : (b.total_amount || 0))),
      credit: 0,
      status: b.settled ? `Settled (${b.settlement_days ?? 0}d)` : (b.age_days !== undefined ? `${b.age_days}d due` : 'Billed')
    });
  });

  (payments || []).forEach(p => {
    const isCredit = p.type === 'CREDIT_NOTE';
    const amt = Number(isCredit ? (p.credit_amount !== undefined ? p.credit_amount : p.amount) : (p.amount || 0));
    const dt = parseDateSafe(p.payment_date || p.created_at);
    combined.push({
      id: p.id,
      customerId: customer.customer_id || customer.id,
      customerName: customer.name || customer.customerName || 'Customer',
      customerToken: customer.ledger_token || customer.token || null,
      date: dt,
      type: isCredit ? 'Credit Note' : 'Payment',
      kind: isCredit ? 'CREDIT_NOTE' : 'PAYMENT',
      ref: p.reference_number || (isCredit ? `CN-${p.id}` : `PMT-${p.id}`),
      debit: 0,
      credit: amt,
      status: p.payment_medium ? String(p.payment_medium).toUpperCase() : 'Recorded'
    });
  });

  combined.sort((a, b) => a.date - b.date);

  const searchQ = String(filter.search || '').trim().toLowerCase();
  let runningBalance = Number(customer.opening_balance || 0);
  let broughtForward = runningBalance;
  const visibleRows = [];

  for (const item of combined) {
    if (item.kind === 'BILL') runningBalance += item.debit;
    else runningBalance -= item.credit;

    const inPeriod = matchesTimeFilter(item.date, filter);
    const inSearch = !searchQ ||
      item.ref.toLowerCase().includes(searchQ) ||
      item.type.toLowerCase().includes(searchQ) ||
      String(item.status || '').toLowerCase().includes(searchQ);

    if (!inPeriod) {
      if (visibleRows.length === 0) broughtForward = runningBalance;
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
        label: `${MONTHS_TITLE[r.month]} ${y}`,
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

    if (r.kind === 'BILL') {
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

function drawStatementTableHeader(doc, pageCtrl, { includeCustomerCol = false } = {}) {
  const contentW = doc.page.width - PAGE.marginX * 2;
  const y = doc.y;
  doc.save();
  drawHorizontalRule(doc, y, contentW, PALETTE.ruleStrong, 0.9);
  drawHorizontalRule(doc, y + 20, contentW, PALETTE.ruleMedium, 0.6);

  doc.font('Helvetica-Bold').fontSize(7).fillColor(PALETTE.inkSecondary);
  if (includeCustomerCol) {
    doc.text('DATE', PAGE.marginX, y + 6, { width: 58, lineBreak: false });
    doc.text('CUSTOMER', PAGE.marginX + 60, y + 6, { width: 118, lineBreak: false });
    doc.text('TYPE', PAGE.marginX + 180, y + 6, { width: 48, lineBreak: false });
    doc.text('REFERENCE', PAGE.marginX + 230, y + 6, { width: 92, lineBreak: false });
    doc.text('DEBIT (RS.)', PAGE.marginX + 324, y + 6, { width: 60, align: 'right', lineBreak: false });
    doc.text('CREDIT (RS.)', PAGE.marginX + 386, y + 6, { width: 60, align: 'right', lineBreak: false });
    doc.text('BALANCE (RS.)', PAGE.marginX + 448, y + 6, { width: 63, align: 'right', lineBreak: false });
  } else {
    doc.text('DATE', PAGE.marginX, y + 6, { width: 62, lineBreak: false });
    doc.text('TYPE', PAGE.marginX + 64, y + 6, { width: 62, lineBreak: false });
    doc.text('REFERENCE', PAGE.marginX + 128, y + 6, { width: 122, lineBreak: false });
    doc.text('STATUS', PAGE.marginX + 252, y + 6, { width: 70, lineBreak: false });
    doc.text('DEBIT (RS.)', PAGE.marginX + 324, y + 6, { width: 60, align: 'right', lineBreak: false });
    doc.text('CREDIT (RS.)', PAGE.marginX + 386, y + 6, { width: 60, align: 'right', lineBreak: false });
    doc.text('BALANCE (RS.)', PAGE.marginX + 448, y + 6, { width: 63, align: 'right', lineBreak: false });
  }
  doc.restore();
  doc.y = y + 22;
  pageCtrl.markUsed();
}

function renderYearAndMonthGroupedRows(doc, pageCtrl, {
  yearGroups,
  broughtForward,
  openingLabel = 'Opening Balance',
  baseUrl,
  parentOutline = null,
  destPrefix = '',
  includeCustomerCol = false,
  fallbackToken = null
}) {
  const contentW = doc.page.width - PAGE.marginX * 2;
  const repeatHdr = () => drawStatementTableHeader(doc, pageCtrl, { includeCustomerCol });

  pageCtrl.ensureSpace(46);
  repeatHdr();

  // Subtle Opening / Brought Forward Row
  pageCtrl.ensureSpace(22, repeatHdr);
  const opY = doc.y;
  doc.save();
  doc.font('Helvetica-Bold').fontSize(8).fillColor(PALETTE.inkSecondary);
  doc.text('—', PAGE.marginX, opY + 6, { width: 58, lineBreak: false });
  doc.text(openingLabel, PAGE.marginX + (includeCustomerCol ? 60 : 64), opY + 6, { width: 200, lineBreak: false });
  doc.font('Helvetica-Bold').fontSize(8.5).fillColor(PALETTE.ink)
    .text(formatCompactRs(broughtForward), PAGE.marginX + 448, opY + 6, { width: 63, align: 'right', lineBreak: false });
  drawHorizontalRule(doc, opY + 20, contentW, PALETTE.ruleLight, 0.5);
  doc.restore();
  doc.y = opY + 21;
  pageCtrl.markUsed();

  if (!yearGroups || yearGroups.length === 0) {
    pageCtrl.ensureSpace(32);
    doc.font('Helvetica-Oblique').fontSize(8.5).fillColor(PALETTE.inkMuted)
      .text('No transactions recorded for the selected period.', PAGE.marginX, doc.y + 10, {
        width: contentW,
        align: 'center',
        lineBreak: false
      });
    doc.y += 28;
    return;
  }

  for (const yg of yearGroups) {
    // Editorial Year Breakpoint: clean breathing space + crisp hairline + bold year + quiet rollup
    pageCtrl.ensureSpace(64, repeatHdr);
    const yTopGap = doc.y + 10;
    const yearDest = `${destPrefix}year-${yg.year}`;
    doc.addNamedDestination(yearDest);
    const yOutline = parentOutline ? parentOutline.addItem(`Year ${yg.year}`) : null;

    doc.save();
    drawHorizontalRule(doc, yTopGap, contentW, PALETTE.ruleStrong, 0.9);
    const yTextY = yTopGap + 6;
    doc.font('Helvetica-Bold').fontSize(9.5).fillColor(PALETTE.ink)
      .text(`${yg.year}`, PAGE.marginX, yTextY, { width: 60, lineBreak: false });

    const yBillsLbl = yg.billsCount === 1 ? 'Bill' : 'Bills';
    const yPmtsLbl = yg.paymentsCount === 1 ? 'Pmt' : 'Pmts';
    const yRollup = `${yg.billsCount} ${yBillsLbl}  ${formatRs(yg.billsTotal)}   ·   ${yg.paymentsCount} ${yPmtsLbl}  ${formatRs(yg.paymentsTotal)}   ·   Closing  ${formatRs(yg.closingBalance)}`;
    doc.font('Helvetica').fontSize(7.5).fillColor(PALETTE.inkSecondary)
      .text(yRollup, PAGE.marginX + 64, yTextY + 1.5, { width: contentW - 64, align: 'right', lineBreak: false, ellipsis: true });
    doc.restore();
    doc.y = yTextY + 18;
    pageCtrl.markUsed();

    for (const mg of yg.months) {
      // Quiet Month Breakpoint: understated month heading + thin rule
      pageCtrl.ensureSpace(44, repeatHdr);
      const mY = doc.y + 5;
      const monthDest = `${destPrefix}month-${mg.key}`;
      doc.addNamedDestination(monthDest);
      if (yOutline) yOutline.addItem(mg.label);

      doc.save();
      doc.font('Helvetica-Bold').fontSize(8).fillColor(PALETTE.inkSecondary)
        .text(mg.label, PAGE.marginX, mY, { width: 130, lineBreak: false });
      const mBillsLbl = mg.billsCount === 1 ? 'Bill' : 'Bills';
      const mPmtsLbl = mg.paymentsCount === 1 ? 'Pmt' : 'Pmts';
      const mRollup = `${mg.billsCount} ${mBillsLbl} ${formatCompactRs(mg.billsTotal)}   ·   ${mg.paymentsCount} ${mPmtsLbl} ${formatCompactRs(mg.paymentsTotal)}   ·   Bal ${formatCompactRs(mg.closingBalance)}`;
      doc.font('Helvetica').fontSize(7).fillColor(PALETTE.inkMuted)
        .text(mRollup, PAGE.marginX + 135, mY + 0.5, { width: contentW - 135, align: 'right', lineBreak: false, ellipsis: true });
      drawHorizontalRule(doc, mY + 13, contentW, PALETTE.ruleMedium, 0.5);
      doc.restore();
      doc.y = mY + 16;
      pageCtrl.markUsed();

      for (const row of mg.rows) {
        pageCtrl.ensureSpace(22, repeatHdr);
        const rY = doc.y;
        const rowToken = row.customerToken || fallbackToken;
        let docUrl = null;
        if (baseUrl && rowToken && row.id) {
          docUrl = row.kind === 'BILL'
            ? `${baseUrl}/api/billing/public/ledger/${encodeURIComponent(rowToken)}/invoice/${encodeURIComponent(row.id)}.pdf`
            : `${baseUrl}/api/billing/public/ledger/${encodeURIComponent(rowToken)}/payment/${encodeURIComponent(row.id)}.pdf`;
        }

        doc.save();
        const typeColor = row.kind === 'BILL' ? PALETTE.ink : (row.kind === 'CREDIT_NOTE' ? '#92400e' : PALETTE.credit);

        if (includeCustomerCol) {
          doc.font('Helvetica').fontSize(8).fillColor(PALETTE.inkSecondary)
            .text(formatDateDisplay(row.date), PAGE.marginX, rY + 6, { width: 58, lineBreak: false });
          doc.font('Helvetica-Bold').fontSize(8).fillColor(PALETTE.ink)
            .text(String(row.customerName || '').slice(0, 26), PAGE.marginX + 60, rY + 6, { width: 118, lineBreak: false, ellipsis: true });
          doc.font('Helvetica').fontSize(7.8).fillColor(typeColor)
            .text(row.type, PAGE.marginX + 180, rY + 6, { width: 48, lineBreak: false });

          if (docUrl) {
            drawUnderlineLink(doc, String(row.ref).slice(0, 18), PAGE.marginX + 230, rY + 6, 92, docUrl, {
              font: 'Helvetica-Bold',
              fontSize: 8,
              color: PALETTE.link
            });
          } else {
            doc.font('Helvetica').fontSize(8).fillColor(PALETTE.ink)
              .text(String(row.ref).slice(0, 18), PAGE.marginX + 230, rY + 6, { width: 92, lineBreak: false, ellipsis: true });
          }
        } else {
          doc.font('Helvetica').fontSize(8).fillColor(PALETTE.inkSecondary)
            .text(formatDateDisplay(row.date), PAGE.marginX, rY + 6, { width: 62, lineBreak: false });
          doc.font('Helvetica-Bold').fontSize(8).fillColor(typeColor)
            .text(row.type, PAGE.marginX + 64, rY + 6, { width: 62, lineBreak: false });

          if (docUrl) {
            drawUnderlineLink(doc, String(row.ref).slice(0, 24), PAGE.marginX + 128, rY + 6, 122, docUrl, {
              font: 'Helvetica-Bold',
              fontSize: 8,
              color: PALETTE.link
            });
          } else {
            doc.font('Helvetica').fontSize(8).fillColor(PALETTE.ink)
              .text(String(row.ref).slice(0, 24), PAGE.marginX + 128, rY + 6, { width: 122, lineBreak: false, ellipsis: true });
          }

          doc.font('Helvetica').fontSize(7.2).fillColor(PALETTE.inkMuted)
            .text(String(row.status || '—').slice(0, 18), PAGE.marginX + 252, rY + 6.5, { width: 70, lineBreak: false, ellipsis: true });
        }

        doc.font('Helvetica').fontSize(8.2).fillColor(row.debit > 0 ? PALETTE.ink : PALETTE.inkFaint)
          .text(row.debit > 0 ? formatCompactRs(row.debit) : '—', PAGE.marginX + 324, rY + 6, { width: 60, align: 'right', lineBreak: false });
        doc.font('Helvetica').fontSize(8.2).fillColor(row.credit > 0 ? PALETTE.credit : PALETTE.inkFaint)
          .text(row.credit > 0 ? formatCompactRs(row.credit) : '—', PAGE.marginX + 386, rY + 6, { width: 60, align: 'right', lineBreak: false });
        doc.font('Helvetica-Bold').fontSize(8.2).fillColor(PALETTE.ink)
          .text(formatCompactRs(row.runningBalance), PAGE.marginX + 448, rY + 6, { width: 63, align: 'right', lineBreak: false });

        drawHorizontalRule(doc, rY + 20, contentW, PALETTE.ruleLight, 0.4);
        doc.restore();
        doc.y = rY + 21;
        pageCtrl.markUsed();
      }
    }
  }
}

function generateCustomerLedgerPdfBuffer({ customer, bills, payments, appSettings = {}, baseUrl = '', filter = {} }) {
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({
        size: 'A4',
        bufferPages: true,
        margins: { top: PAGE.marginTop, bottom: 12, left: PAGE.marginX, right: PAGE.marginX },
        info: {
          Title: `Ledger Statement - ${customer.name || customer.customerName || 'Customer'}`,
          Author: appSettings.company_name || 'UTKAL CHEMICAL AUSHADHALAYA',
          Subject: 'Customer Statement of Account'
        }
      });

      const chunks = [];
      doc.on('data', chunk => chunks.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      const pageCtrl = createPageController(doc);
      const companyName = appSettings.company_name || 'UTKAL CHEMICAL AUSHADHALAYA';
      const companyPhone = appSettings.company_phone || '';
      const companyEmail = appSettings.company_email || '';
      const token = customer.ledger_token || customer.token || customer.customer_id || customer.id;
      const portalUrl = baseUrl && token ? `${baseUrl}/ledger/${encodeURIComponent(token)}` : null;
      const payUrl = portalUrl ? `${portalUrl}#pay` : null;

      doc.addNamedDestination('doc-top');
      doc.outline.addItem('Account Summary');
      const stmtOutline = doc.outline.addItem('Statement Timeline');

      const currentDue = Number(customer.current_due !== undefined ? customer.current_due : (customer.amountDue || 0));
      const statusLabel = currentDue > 0 ? 'Balance Due' : (currentDue < 0 ? 'Credit Balance' : 'Settled');
      const statusColor = currentDue > 0 ? PALETTE.due : PALETTE.credit;

      drawMasthead(doc, pageCtrl, {
        companyName,
        companyPhone,
        companyEmail,
        subtitle: 'Customer Statement of Account',
        periodLabel: getTimeFilterLabel(filter),
        statusLabel,
        statusColor
      });

      // Customer Identity + Clean Outlined Interactive Links
      const custName = customer.name || customer.customerName || 'Customer';
      const custY = doc.y;
      const pageW = doc.page.width;
      const contentW = pageW - PAGE.marginX * 2;
      doc.save();
      doc.font('Helvetica-Bold').fontSize(13).fillColor(PALETTE.ink)
        .text(custName, PAGE.marginX, custY, { width: 290, lineBreak: false, ellipsis: true });
      const metaDetails = [
        customer.phone ? `Tel: ${customer.phone}` : null,
        customer.gstin ? `GSTIN: ${customer.gstin}` : null
      ].filter(Boolean).join('   ·   ') || 'Account Ledger';
      doc.font('Helvetica').fontSize(8).fillColor(PALETTE.inkMuted)
        .text(metaDetails, PAGE.marginX, custY + 17, { width: 290, lineBreak: false, ellipsis: true });

      // Subtle outlined action pills (ink-safe!)
      let actionX = pageW - PAGE.marginX;
      if (payUrl && currentDue > 0) {
        const payW = 86;
        actionX -= payW;
        doc.roundedRect(actionX, custY + 2, payW, 20, 3).lineWidth(0.9).strokeColor(PALETTE.credit).stroke();
        doc.font('Helvetica-Bold').fontSize(7.5).fillColor(PALETTE.credit)
          .text('Pay Online >', actionX, custY + 8, { width: payW, align: 'center', lineBreak: false });
        doc.link(actionX, custY + 2, payW, 20, payUrl);
        actionX -= 8;
      }
      if (portalUrl) {
        const portW = 94;
        actionX -= portW;
        doc.roundedRect(actionX, custY + 2, portW, 20, 3).lineWidth(0.9).strokeColor(PALETTE.link).stroke();
        doc.font('Helvetica-Bold').fontSize(7.5).fillColor(PALETTE.link)
          .text('Live Portal >', actionX, custY + 8, { width: portW, align: 'center', lineBreak: false });
        doc.link(actionX, custY + 2, portW, 20, portalUrl);
      }
      doc.restore();
      doc.y = custY + 34;

      const openingBal = Number(customer.opening_balance || 0);
      const totalDebit = (bills || []).reduce((s, b) => s + Number(b.amount ?? b.grand_total ?? b.total_amount ?? 0), 0);
      const totalCredit = (payments || []).reduce((s, p) => s + Number(p.type === 'CREDIT_NOTE' ? (p.credit_amount ?? p.amount ?? 0) : (p.amount ?? 0)), 0);

      drawKeyFiguresStrip(doc, pageCtrl, [
        { label: 'Opening Balance', value: formatRs(openingBal), sub: 'Initial Balance' },
        { label: 'Total Billed', value: formatRs(totalDebit), sub: `${(bills || []).length} Invoices` },
        { label: 'Payments & Credits', value: formatRs(totalCredit), sub: `${(payments || []).length} Receipts`, color: PALETTE.credit },
        {
          label: 'Balance Due',
          value: formatRs(Math.abs(currentDue)) + (currentDue < 0 ? ' CR' : ''),
          sub: currentDue > 0 ? 'Payable' : 'Account Clear',
          color: currentDue > 0 ? PALETTE.due : PALETTE.credit
        }
      ]);

      const { visibleRows, broughtForward } = buildChronologicalRows(customer, bills, payments, filter);
      const yearGroups = groupRowsByYearAndMonth(visibleRows, broughtForward);

      drawJumpIndexLine(doc, pageCtrl, yearGroups, '');

      doc.font('Helvetica-Oblique').fontSize(7).fillColor(PALETTE.inkMuted)
        .text('Tip: Click any blue reference number below to open its Invoice or Receipt PDF.', PAGE.marginX, doc.y, {
          width: contentW,
          lineBreak: false
        });
      doc.y += 12;

      renderYearAndMonthGroupedRows(doc, pageCtrl, {
        yearGroups,
        broughtForward,
        openingLabel: filter.timeFilter && filter.timeFilter !== 'all' ? 'Balance Brought Forward' : 'Opening Balance',
        baseUrl,
        parentOutline: stmtOutline,
        destPrefix: '',
        includeCustomerCol: false,
        fallbackToken: token
      });

      applyAllPageFooters(doc, { companyName, portalUrl, topDest: 'doc-top' });
      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

function buildAllCustomersConsolidatedRows(customers = [], filter = {}) {
  const combined = [];
  let totalOpening = 0;

  customers.forEach(c => {
    totalOpening += Number(c.opening_balance || 0);
    const custName = c.customerName || c.name || 'Customer';
    const token = c.ledger_token || c.token || null;
    const custId = c.customer_id || c.id;

    (c.bills || []).forEach(b => {
      combined.push({
        id: b.id,
        customerId: custId,
        customerName: custName,
        customerToken: token,
        date: parseDateSafe(b.invoice_date || b.created_at),
        type: 'Invoice',
        kind: 'BILL',
        ref: b.invoice_no || `INV-${b.id}`,
        debit: Number(b.amount ?? b.grand_total ?? b.total_amount ?? 0),
        credit: 0
      });
    });

    (c.payments || []).forEach(p => {
      const isCredit = p.type === 'CREDIT_NOTE';
      const amt = Number(isCredit ? (p.credit_amount ?? p.amount ?? 0) : (p.amount ?? 0));
      combined.push({
        id: p.id,
        customerId: custId,
        customerName: custName,
        customerToken: token,
        date: parseDateSafe(p.payment_date || p.created_at),
        type: isCredit ? 'Credit Note' : 'Payment',
        kind: isCredit ? 'CREDIT_NOTE' : 'PAYMENT',
        ref: p.reference_number || (isCredit ? `CN-${p.id}` : `PMT-${p.id}`),
        debit: 0,
        credit: amt
      });
    });
  });

  combined.sort((a, b) => a.date - b.date);

  const searchQ = String(filter.search || '').trim().toLowerCase();
  let runningBalance = totalOpening;
  let broughtForward = totalOpening;
  const visibleRows = [];

  for (const item of combined) {
    if (item.kind === 'BILL') runningBalance += item.debit;
    else runningBalance -= item.credit;

    const inPeriod = matchesTimeFilter(item.date, filter);
    const inSearch = !searchQ ||
      item.ref.toLowerCase().includes(searchQ) ||
      item.customerName.toLowerCase().includes(searchQ) ||
      item.type.toLowerCase().includes(searchQ);

    if (!inPeriod) {
      if (visibleRows.length === 0) broughtForward = runningBalance;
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

  return { visibleRows, broughtForward, totalOpening };
}

function drawDirectoryTable(doc, pageCtrl, customers, baseUrl) {
  const contentW = doc.page.width - PAGE.marginX * 2;

  const drawDirHeader = () => {
    const y = doc.y;
    doc.save();
    drawHorizontalRule(doc, y, contentW, PALETTE.ruleStrong, 0.9);
    drawHorizontalRule(doc, y + 20, contentW, PALETTE.ruleMedium, 0.6);
    doc.font('Helvetica-Bold').fontSize(7).fillColor(PALETTE.inkSecondary);
    doc.text('CUSTOMER (CLICK TO JUMP)', PAGE.marginX, y + 6, { width: 172, lineBreak: false });
    doc.text('OPENING', PAGE.marginX + 174, y + 6, { width: 64, align: 'right', lineBreak: false });
    doc.text('BILLED', PAGE.marginX + 240, y + 6, { width: 68, align: 'right', lineBreak: false });
    doc.text('COLLECTED', PAGE.marginX + 310, y + 6, { width: 68, align: 'right', lineBreak: false });
    doc.text('BALANCE DUE', PAGE.marginX + 380, y + 6, { width: 74, align: 'right', lineBreak: false });
    doc.text('PORTAL', PAGE.marginX + 458, y + 6, { width: 53, align: 'right', lineBreak: false });
    doc.restore();
    doc.y = y + 22;
    pageCtrl.markUsed();
  };

  pageCtrl.ensureSpace(44);
  doc.font('Helvetica-Bold').fontSize(8.5).fillColor(PALETTE.ink)
    .text('CUSTOMER DIRECTORY', PAGE.marginX, doc.y, { width: contentW, lineBreak: false });
  doc.y += 14;
  drawDirHeader();

  customers.forEach(c => {
    pageCtrl.ensureSpace(22, drawDirHeader);
    const rY = doc.y;
    const custId = c.customer_id || c.id;
    const name = c.customerName || c.name || 'Customer';
    const due = Number(c.amountDue ?? c.current_due ?? 0);
    const token = c.ledger_token || c.token;
    const portalUrl = baseUrl && token ? `${baseUrl}/ledger/${encodeURIComponent(token)}` : null;

    doc.save();
    drawUnderlineLink(doc, name.slice(0, 34), PAGE.marginX, rY + 6, 172, `cust-${custId}`, {
      isInternal: true,
      font: 'Helvetica-Bold',
      fontSize: 8,
      color: PALETTE.link
    });

    doc.font('Helvetica').fontSize(8).fillColor(PALETTE.inkSecondary)
      .text(formatCompactRs(c.opening_balance || 0), PAGE.marginX + 174, rY + 6, { width: 64, align: 'right', lineBreak: false });
    doc.font('Helvetica').fontSize(8).fillColor(PALETTE.ink)
      .text(formatCompactRs(c.total_debit || 0), PAGE.marginX + 240, rY + 6, { width: 68, align: 'right', lineBreak: false });
    doc.font('Helvetica').fontSize(8).fillColor(PALETTE.credit)
      .text(formatCompactRs(c.total_credit || 0), PAGE.marginX + 310, rY + 6, { width: 68, align: 'right', lineBreak: false });
    doc.font('Helvetica-Bold').fontSize(8).fillColor(due > 0 ? PALETTE.due : PALETTE.credit)
      .text(formatCompactRs(due), PAGE.marginX + 380, rY + 6, { width: 74, align: 'right', lineBreak: false });

    if (portalUrl) {
      drawUnderlineLink(doc, 'Open', PAGE.marginX + 458, rY + 6, 53, portalUrl, {
        align: 'right',
        font: 'Helvetica-Bold',
        fontSize: 7.5,
        color: PALETTE.link
      });
    } else {
      doc.font('Helvetica').fontSize(7.5).fillColor(PALETTE.inkFaint)
        .text('—', PAGE.marginX + 458, rY + 6, { width: 53, align: 'right', lineBreak: false });
    }

    drawHorizontalRule(doc, rY + 20, contentW, PALETTE.ruleLight, 0.4);
    doc.restore();
    doc.y = rY + 21;
    pageCtrl.markUsed();
  });
}

function renderSeparateCustomerSections(doc, pageCtrl, { customers, baseUrl, filter, parentOutline }) {
  const pageW = doc.page.width;
  const contentW = pageW - PAGE.marginX * 2;

  for (const c of customers) {
    pageCtrl.newPage();

    const custId = c.customer_id || c.id;
    const name = c.customerName || c.name || 'Customer';
    const token = c.ledger_token || c.token;
    const portalUrl = baseUrl && token ? `${baseUrl}/ledger/${encodeURIComponent(token)}` : null;
    const due = Number(c.amountDue ?? c.current_due ?? 0);

    doc.addNamedDestination(`cust-${custId}`);
    const custOutline = parentOutline ? parentOutline.addItem(name) : null;

    // Clean editorial customer section header (ink-safe!)
    const hY = doc.y;
    doc.save();
    doc.font('Helvetica-Bold').fontSize(12.5).fillColor(PALETTE.ink)
      .text(name, PAGE.marginX, hY, { width: 320, lineBreak: false, ellipsis: true });
    doc.font('Helvetica').fontSize(8).fillColor(PALETTE.inkSecondary)
      .text(
        `Opening: ${formatRs(c.opening_balance || 0)}   ·   Billed: ${formatRs(c.total_debit || 0)}   ·   Collected: ${formatRs(c.total_credit || 0)}   ·   Due: ${formatRs(due)}`,
        PAGE.marginX, hY + 17, { width: 390, lineBreak: false, ellipsis: true }
      );

    if (portalUrl) {
      const portW = 86;
      const px = pageW - PAGE.marginX - portW;
      doc.roundedRect(px, hY + 2, portW, 18, 3).lineWidth(0.8).strokeColor(PALETTE.link).stroke();
      doc.font('Helvetica-Bold').fontSize(7.5).fillColor(PALETTE.link)
        .text('Live Portal >', px, hY + 7.5, { width: portW, align: 'center', lineBreak: false });
      doc.link(px, hY + 2, portW, 18, portalUrl);
    }

    drawHorizontalRule(doc, hY + 32, contentW, PALETTE.ruleStrong, 0.9);
    doc.restore();
    doc.y = hY + 40;
    pageCtrl.markUsed();

    const { visibleRows, broughtForward } = buildChronologicalRows(c, c.bills || [], c.payments || [], filter);
    const yearGroups = groupRowsByYearAndMonth(visibleRows, broughtForward);

    drawJumpIndexLine(doc, pageCtrl, yearGroups, `c${custId}-`);

    renderYearAndMonthGroupedRows(doc, pageCtrl, {
      yearGroups,
      broughtForward,
      openingLabel: filter.timeFilter && filter.timeFilter !== 'all' ? 'Balance Brought Forward' : 'Opening Balance',
      baseUrl,
      parentOutline: custOutline,
      destPrefix: `c${custId}-`,
      includeCustomerCol: false,
      fallbackToken: token
    });
  }
}

function generateAllCustomersLedgerPdfBuffer({ customers = [], appSettings = {}, baseUrl = '', filter = {}, mode = 'consolidated' }) {
  return new Promise((resolve, reject) => {
    try {
      const normalizedMode = ['consolidated', 'separate', 'both'].includes(String(mode || '').toLowerCase())
        ? String(mode).toLowerCase()
        : 'consolidated';

      const modeTitleMap = {
        consolidated: 'All Customers — Consolidated Chronological Ledger',
        separate: 'All Customers — Customer-Wise Statements',
        both: 'All Customers — Consolidated & Customer-Wise Ledger'
      };

      const doc = new PDFDocument({
        size: 'A4',
        bufferPages: true,
        margins: { top: PAGE.marginTop, bottom: 12, left: PAGE.marginX, right: PAGE.marginX },
        info: {
          Title: modeTitleMap[normalizedMode],
          Author: appSettings.company_name || 'UTKAL CHEMICAL AUSHADHALAYA',
          Subject: 'All Customers Ledger Statement'
        }
      });

      const chunks = [];
      doc.on('data', chunk => chunks.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      const pageCtrl = createPageController(doc);
      const companyName = appSettings.company_name || 'UTKAL CHEMICAL AUSHADHALAYA';
      const companyPhone = appSettings.company_phone || '';
      const companyEmail = appSettings.company_email || '';

      doc.addNamedDestination('doc-top');

      const totalDue = customers.reduce((s, c) => s + Number(c.amountDue ?? c.current_due ?? 0), 0);
      const totalDebit = customers.reduce((s, c) => s + Number(c.total_debit ?? 0), 0);
      const totalCredit = customers.reduce((s, c) => s + Number(c.total_credit ?? 0), 0);

      drawMasthead(doc, pageCtrl, {
        companyName,
        companyPhone,
        companyEmail,
        subtitle: modeTitleMap[normalizedMode],
        periodLabel: getTimeFilterLabel(filter),
        statusLabel: `${customers.length} Customers`,
        statusColor: PALETTE.inkSecondary
      });

      drawKeyFiguresStrip(doc, pageCtrl, [
        { label: 'Active Customers', value: String(customers.length), sub: 'In Scope' },
        { label: 'Total Billed', value: formatRs(totalDebit), sub: 'Sales Volume' },
        { label: 'Total Collected', value: formatRs(totalCredit), sub: 'Payments & Credits', color: PALETTE.credit },
        { label: 'Net Outstanding', value: formatRs(totalDue), sub: 'Across All Accounts', color: totalDue > 0 ? PALETTE.due : PALETTE.credit }
      ]);

      if (normalizedMode === 'consolidated' || normalizedMode === 'both') {
        const masterOutline = doc.outline.addItem(
          normalizedMode === 'both' ? 'Part 1: Consolidated Master List' : 'Consolidated Master Ledger'
        );

        const { visibleRows, broughtForward } = buildAllCustomersConsolidatedRows(customers, filter);
        const yearGroups = groupRowsByYearAndMonth(visibleRows, broughtForward);

        if (normalizedMode === 'both') {
          doc.font('Helvetica-Bold').fontSize(9).fillColor(PALETTE.ink)
            .text('PART 1 — CONSOLIDATED CHRONOLOGICAL LIST (ALL CUSTOMERS)', PAGE.marginX, doc.y, {
              width: doc.page.width - PAGE.marginX * 2,
              lineBreak: false
            });
          doc.y += 14;
        }

        drawJumpIndexLine(doc, pageCtrl, yearGroups, 'all-');

        renderYearAndMonthGroupedRows(doc, pageCtrl, {
          yearGroups,
          broughtForward,
          openingLabel: filter.timeFilter && filter.timeFilter !== 'all' ? 'Combined Brought Forward' : 'Combined Opening Balance',
          baseUrl,
          parentOutline: masterOutline,
          destPrefix: 'all-',
          includeCustomerCol: true
        });
      }

      if (normalizedMode === 'separate' || normalizedMode === 'both') {
        if (normalizedMode === 'both') {
          pageCtrl.newPage();
          doc.font('Helvetica-Bold').fontSize(9).fillColor(PALETTE.ink)
            .text('PART 2 — CUSTOMER DIRECTORY & INDIVIDUAL STATEMENTS', PAGE.marginX, doc.y, {
              width: doc.page.width - PAGE.marginX * 2,
              lineBreak: false
            });
          doc.y += 16;
          pageCtrl.markUsed();
        }

        doc.outline.addItem(normalizedMode === 'both' ? 'Part 2: Customer Directory' : 'Customer Directory');
        const custsOutline = doc.outline.addItem(
          normalizedMode === 'both' ? 'Part 2: Individual Statements' : 'Customer-Wise Statements'
        );

        drawDirectoryTable(doc, pageCtrl, customers, baseUrl);
        renderSeparateCustomerSections(doc, pageCtrl, {
          customers,
          baseUrl,
          filter,
          parentOutline: custsOutline
        });
      }

      applyAllPageFooters(doc, { companyName, portalUrl: null, topDest: 'doc-top' });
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
