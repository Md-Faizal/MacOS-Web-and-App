use super::writer::{PdfCanvas, PdfColor, PdfFont};
use crate::analytics::aging::{calculate_customer_aging, UnpaidBillItem};
use crate::finance::ledger::entry::{BillEntry, PaymentEntry};
use crate::finance::ledger::fifo::{execute_fifo_settlement, parse_date_to_days};
use crate::types::round2;
use qrcodegen::{QrCode, QrCodeEcc};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};

const PAGE_W: f64 = 595.28;
const PAGE_H: f64 = 841.89;
const MARGIN_X: f64 = 34.0;
const CONTENT_W: f64 = PAGE_W - MARGIN_X * 2.0; // 527.28 pt
const TOP_START_Y: f64 = PAGE_H - 28.0; // 813.89 pt
const BOTTOM_LIMIT_Y: f64 = 56.0;

const MONTHS_TITLE: [&str; 12] = [
    "January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December",
];
const MONTHS_SHORT: [&str; 12] = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun",
    "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

fn default_scope() -> String {
    "single".to_string()
}
fn default_mode() -> String {
    "consolidated".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LedgerBillInput {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub invoice_no: String,
    #[serde(default)]
    pub date: String,
    #[serde(default)]
    pub due_date: Option<String>,
    #[serde(default)]
    pub amount: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LedgerPaymentInput {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub reference_no: String,
    #[serde(default)]
    pub date: String,
    #[serde(default)]
    pub amount: f64,
    #[serde(default)]
    pub is_credit_note: bool,
    #[serde(default)]
    pub payment_medium: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LedgerCustomerInput {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub phone: String,
    #[serde(default)]
    pub email: String,
    #[serde(default)]
    pub address: String,
    #[serde(default)]
    pub gstin: String,
    #[serde(default)]
    pub ledger_token: String,
    #[serde(default)]
    pub opening_balance: f64,
    #[serde(default)]
    pub bills: Vec<LedgerBillInput>,
    #[serde(default)]
    pub payments: Vec<LedgerPaymentInput>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LedgerPdfRequest {
    #[serde(default = "default_scope")]
    pub scope: String, // "single" | "all"
    #[serde(default = "default_mode")]
    pub mode: String, // "consolidated" | "separate" | "both"
    #[serde(default)]
    pub period_label: String,
    #[serde(default)]
    pub period_from: Option<String>,
    #[serde(default)]
    pub period_to: Option<String>,
    #[serde(default)]
    pub generated_at: String,
    #[serde(default)]
    pub base_url: String,
    #[serde(default)]
    pub time_filter: String,
    #[serde(default)]
    pub custom_month: String,
    #[serde(default)]
    pub custom_year: String,
    #[serde(default)]
    pub search: String,
    #[serde(default)]
    pub current_date_days: i64,
    #[serde(default)]
    pub app_settings: HashMap<String, String>,
    #[serde(default)]
    pub customers: Vec<LedgerCustomerInput>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
struct CivilYmd {
    year: i64,
    month: u32, // 1..=12
    day: u32,   // 1..=31
}

#[derive(Debug, Clone)]
enum TxKind {
    Invoice,
    Payment,
    CreditNote,
}

#[derive(Debug, Clone)]
struct ProcessedTx {
    id: String,
    customer_id: String,
    customer_name: String,
    customer_token: String,
    ymd: CivilYmd,
    date_days: i64,
    kind: TxKind,
    reference: String,
    status_text: String,
    debit: f64,
    credit: f64,
    running_balance: f64,
}

#[derive(Debug, Clone)]
struct MonthGroup {
    key: String,
    year: i64,
    month: u32,
    label: String,
    short_label: String,
    bills_count: usize,
    bills_total: f64,
    pmts_count: usize,
    pmts_total: f64,
    closing_balance: f64,
    rows: Vec<ProcessedTx>,
}

#[derive(Debug, Clone)]
struct YearGroup {
    year: i64,
    bills_count: usize,
    bills_total: f64,
    pmts_count: usize,
    pmts_total: f64,
    closing_balance: f64,
    months: Vec<MonthGroup>,
}

#[derive(Debug, Clone)]
struct ComputedCustomerData {
    input: LedgerCustomerInput,
    opening_balance: f64,
    brought_forward: f64,
    total_billed: f64,
    total_collected: f64,
    closing_balance: f64,
    period_bills_total: f64,
    period_pmts_total: f64,
    period_tx_count: usize,
    paid_percent: i64,
    aging_0_7: f64,
    aging_8_15: f64,
    aging_16_30: f64,
    aging_over_30: f64,
    visible_rows: Vec<ProcessedTx>,
    year_groups: Vec<YearGroup>,
    earliest_ymd: Option<CivilYmd>,
    latest_ymd: Option<CivilYmd>,
}

#[derive(Debug, Clone)]
struct PendingGoTo {
    src_page: usize,
    x: f64,
    y: f64,
    w: f64,
    h: f64,
    target_key: String,
}

struct RenderContext {
    canvas: PdfCanvas,
    cur_y: f64,
    page_has_content: bool,
    targets: HashMap<String, (usize, f64)>,
    pending_gotos: Vec<PendingGoTo>,
    cont_title: String,
}

impl RenderContext {
    fn new(cont_title: String) -> Self {
        Self {
            canvas: PdfCanvas::new_a4_portrait(),
            cur_y: TOP_START_Y,
            page_has_content: false,
            targets: HashMap::new(),
            pending_gotos: Vec::new(),
            cont_title,
        }
    }

    fn mark_used(&mut self) {
        self.page_has_content = true;
    }

    fn current_page(&self) -> usize {
        self.canvas.current_page_index()
    }

    fn register_target(&mut self, key: String, y: f64) {
        self.targets.insert(key, (self.current_page(), y));
    }

    fn add_pending_goto(&mut self, x: f64, y: f64, w: f64, h: f64, target_key: String) {
        self.pending_gotos.push(PendingGoTo {
            src_page: self.current_page(),
            x,
            y,
            w,
            h,
            target_key,
        });
    }

    fn start_new_page(&mut self, draw_cont_banner: bool) -> bool {
        if !self.page_has_content {
            self.cur_y = TOP_START_Y;
            return false;
        }
        self.canvas.new_page();
        self.cur_y = TOP_START_Y;
        self.page_has_content = false;

        if draw_cont_banner && !self.cont_title.is_empty() {
            self.canvas.set_fill_color(PdfColor::hex("#0f172a"));
            self.canvas.draw_string(
                PdfFont::HelveticaBold,
                8.5,
                MARGIN_X,
                self.cur_y - 2.0,
                &truncate_ascii(&self.cont_title, 78),
            );
            self.canvas.set_stroke_color(PdfColor::hex("#cbd5e1"));
            self.canvas.set_line_width(0.75);
            self.canvas.line(MARGIN_X, self.cur_y - 9.0, PAGE_W - MARGIN_X, self.cur_y - 9.0);
            self.cur_y -= 18.0;
            self.page_has_content = true;
        }
        true
    }

    fn ensure_space(&mut self, needed_h: f64, repeat_header: Option<bool>) -> bool {
        if self.cur_y - needed_h < BOTTOM_LIMIT_Y {
            self.start_new_page(true);
            if let Some(include_cust_col) = repeat_header {
                draw_table_header(self, include_cust_col);
            }
            return true;
        }
        false
    }
}

fn sanitize_ascii(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '\u{20B9}' => out.push_str("Rs. "),
            '\u{2013}' | '\u{2014}' => out.push('-'),
            '\u{2018}' | '\u{2019}' => out.push('\''),
            '\u{201C}' | '\u{201D}' => out.push('"'),
            '\u{2022}' | '\u{00B7}' => out.push_str(" | "),
            c if c.is_ascii() && (c as u32) >= 32 => out.push(c),
            c if c.is_whitespace() => out.push(' '),
            _ => {}
        }
    }
    out
}

fn truncate_ascii(s: &str, max_chars: usize) -> String {
    let clean = sanitize_ascii(s);
    if clean.chars().count() <= max_chars {
        clean
    } else {
        let mut t: String = clean.chars().take(max_chars.saturating_sub(3)).collect();
        t.push_str("...");
        t
    }
}

fn format_money_indian(value: f64) -> String {
    let abs_val = round2(value.abs());
    let formatted = format!("{:.2}", abs_val);
    let (whole, frac) = formatted.split_once('.').unwrap_or((&formatted, "00"));
    let chars: Vec<char> = whole.chars().collect();
    let len = chars.len();
    let mut grouped = String::with_capacity(len + len / 2);
    for (idx, ch) in chars.iter().enumerate() {
        let rem = len - idx;
        if idx > 0 && (rem == 3 || (rem > 3 && (rem - 3) % 2 == 0)) {
            grouped.push(',');
        }
        grouped.push(*ch);
    }
    format!(
        "{}{}.{}",
        if value < -0.004 { "-" } else { "" },
        grouped,
        frac
    )
}

fn format_rs(value: f64) -> String {
    if value < -0.004 {
        format!("-Rs. {}", format_money_indian(value.abs()))
    } else {
        format!("Rs. {}", format_money_indian(value))
    }
}

fn parse_ymd(s: &str) -> Option<CivilYmd> {
    let clean = s.trim();
    if clean.is_empty() {
        return None;
    }
    let date_part = clean.split(|c| c == 'T' || c == ' ').next().unwrap_or(clean);
    let parts: Vec<&str> = date_part.split(|c| c == '-' || c == '/').collect();
    if parts.len() < 3 {
        return None;
    }
    let (y, m, d): (i64, u32, u32) = if parts[0].len() == 4 {
        (parts[0].parse().ok()?, parts[1].parse().ok()?, parts[2].parse().ok()?)
    } else if parts[2].len() == 4 {
        (parts[2].parse().ok()?, parts[1].parse().ok()?, parts[0].parse().ok()?)
    } else {
        return None;
    };
    if !(1..=12).contains(&m) || !(1..=31).contains(&d) {
        return None;
    }
    Some(CivilYmd { year: y, month: m, day: d })
}

fn format_ymd(ymd: CivilYmd) -> String {
    let mon = MONTHS_SHORT[(ymd.month.saturating_sub(1) as usize).min(11)];
    format!("{:02} {} {}", ymd.day, mon, ymd.year)
}

fn format_date_str(raw: &str) -> String {
    if let Some(ymd) = parse_ymd(raw) {
        format_ymd(ymd)
    } else if raw.trim().is_empty() {
        "-".to_string()
    } else {
        sanitize_ascii(raw.trim())
    }
}

fn civil_from_days(z: i64) -> CivilYmd {
    let z = z + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = (z - era * 146097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if m <= 2 { 1 } else { 0 };
    CivilYmd {
        year,
        month: m as u32,
        day: d as u32,
    }
}

fn matches_time_filter(ymd: CivilYmd, req: &LedgerPdfRequest, now_ymd: CivilYmd) -> bool {
    match req.time_filter.as_str() {
        "" | "all" => true,
        "month" | "this-month" => ymd.year == now_ymd.year && ymd.month == now_ymd.month,
        "quarter" => {
            let q_now = (now_ymd.month - 1) / 3;
            let q_item = (ymd.month - 1) / 3;
            ymd.year == now_ymd.year && q_item == q_now
        }
        "last-3" => {
            let item_m = ymd.year * 12 + (ymd.month as i64 - 1);
            let now_m = now_ymd.year * 12 + (now_ymd.month as i64 - 1);
            item_m >= now_m - 2 && item_m <= now_m
        }
        "last-6" => {
            let item_m = ymd.year * 12 + (ymd.month as i64 - 1);
            let now_m = now_ymd.year * 12 + (now_ymd.month as i64 - 1);
            item_m >= now_m - 5 && item_m <= now_m
        }
        "year" => ymd.year == now_ymd.year,
        "custom" => {
            if let Some((cy, cm)) = req.custom_month.split_once('-') {
                let py: i64 = cy.parse().unwrap_or(0);
                let pm: u32 = cm.parse().unwrap_or(0);
                ymd.year == py && ymd.month == pm
            } else {
                true
            }
        }
        "customYear" => {
            let py: i64 = req.custom_year.parse().unwrap_or(0);
            if py > 0 { ymd.year == py } else { true }
        }
        _ => true,
    }
}

fn resolve_period_label(req: &LedgerPdfRequest, now_ymd: CivilYmd) -> String {
    if !req.period_label.trim().is_empty() {
        return sanitize_ascii(&req.period_label);
    }
    match req.time_filter.as_str() {
        "month" | "this-month" => format!("{} {}", MONTHS_TITLE[(now_ymd.month - 1) as usize], now_ymd.year),
        "quarter" => format!("Q{} {}", ((now_ymd.month - 1) / 3) + 1, now_ymd.year),
        "last-3" => "Last 3 Months".to_string(),
        "last-6" => "Last 6 Months".to_string(),
        "year" => format!("Year {}", now_ymd.year),
        "custom" if !req.custom_month.is_empty() => {
            if let Some((cy, cm)) = req.custom_month.split_once('-') {
                let pm: usize = cm.parse().unwrap_or(1);
                if (1..=12).contains(&pm) {
                    return format!("{} {}", MONTHS_TITLE[pm - 1], cy);
                }
            }
            req.custom_month.clone()
        }
        "customYear" if !req.custom_year.is_empty() => format!("Year {}", req.custom_year),
        _ => "All Time".to_string(),
    }
}

fn group_by_year_and_month(rows: &[ProcessedTx], starting_bal: f64) -> Vec<YearGroup> {
    let mut years: BTreeMap<i64, YearGroup> = BTreeMap::new();
    let mut prev_bal = starting_bal;

    for r in rows {
        let yg = years.entry(r.ymd.year).or_insert_with(|| YearGroup {
            year: r.ymd.year,
            bills_count: 0,
            bills_total: 0.0,
            pmts_count: 0,
            pmts_total: 0.0,
            closing_balance: prev_bal,
            months: Vec::new(),
        });

        let m_key = format!("{}-{:02}", r.ymd.year, r.ymd.month);
        if yg.months.last().map(|m| m.key.as_str()) != Some(m_key.as_str()) {
            let m_idx = (r.ymd.month.saturating_sub(1) as usize).min(11);
            yg.months.push(MonthGroup {
                key: m_key,
                year: r.ymd.year,
                month: r.ymd.month,
                label: format!("{} {}", MONTHS_TITLE[m_idx], r.ymd.year),
                short_label: MONTHS_SHORT[m_idx].to_string(),
                bills_count: 0,
                bills_total: 0.0,
                pmts_count: 0,
                pmts_total: 0.0,
                closing_balance: prev_bal,
                rows: Vec::new(),
            });
        }
        let mg = yg.months.last_mut().unwrap();
        mg.rows.push(r.clone());

        match r.kind {
            TxKind::Invoice => {
                yg.bills_count += 1;
                yg.bills_total = round2(yg.bills_total + r.debit);
                mg.bills_count += 1;
                mg.bills_total = round2(mg.bills_total + r.debit);
            }
            TxKind::Payment | TxKind::CreditNote => {
                yg.pmts_count += 1;
                yg.pmts_total = round2(yg.pmts_total + r.credit);
                mg.pmts_count += 1;
                mg.pmts_total = round2(mg.pmts_total + r.credit);
            }
        }
        yg.closing_balance = r.running_balance;
        mg.closing_balance = r.running_balance;
        prev_bal = r.running_balance;
    }

    years.into_values().collect()
}

fn compute_customer_data(cust: &LedgerCustomerInput, req: &LedgerPdfRequest, now_days: i64, now_ymd: CivilYmd) -> ComputedCustomerData {
    let rust_bills: Vec<BillEntry> = cust
        .bills
        .iter()
        .map(|b| BillEntry {
            id: b.id.clone(),
            customer_id: cust.id.clone(),
            invoice_no: b.invoice_no.clone(),
            date: b.date.clone(),
            due_date: b.due_date.clone(),
            grand_total: b.amount,
        })
        .collect();

    let rust_payments: Vec<PaymentEntry> = cust
        .payments
        .iter()
        .map(|p| PaymentEntry {
            id: p.id.clone(),
            customer_id: cust.id.clone(),
            reference_no: p.reference_no.clone(),
            date: p.date.clone(),
            amount: p.amount,
            is_credit_note: p.is_credit_note,
            payment_medium: p.payment_medium.clone(),
        })
        .collect();

    let fifo = execute_fifo_settlement(cust.opening_balance, &rust_bills, &rust_payments, now_days);

    // Aging on unpaid bills
    let unpaid: Vec<UnpaidBillItem> = rust_bills
        .iter()
        .filter_map(|b| {
            fifo.bill_settlements.get(&b.id).and_then(|s| {
                if !s.settled && s.remaining > 0.001 {
                    Some(UnpaidBillItem {
                        bill_id: b.id.clone(),
                        days_elapsed: s.days,
                        remaining_amount: s.remaining,
                    })
                } else {
                    None
                }
            })
        })
        .collect();
    let aging = calculate_customer_aging(&unpaid, cust.opening_balance);

    // Build chronological combined stream
    #[derive(Clone)]
    struct RawItem {
        id: String,
        ymd: CivilYmd,
        date_days: i64,
        kind: TxKind,
        reference: String,
        status_text: String,
        debit: f64,
        credit: f64,
    }

    let mut raw_items: Vec<RawItem> = Vec::with_capacity(cust.bills.len() + cust.payments.len());
    let mut total_billed_all = 0.0;
    let mut total_collected_all = 0.0;

    for b in &cust.bills {
        let ymd = parse_ymd(&b.date).unwrap_or(now_ymd);
        let d_days = parse_date_to_days(&b.date).unwrap_or(now_days);
        let status_text = match fifo.bill_settlements.get(&b.id) {
            Some(s) if s.settled => format!("SETTLED ({}D)", s.days),
            Some(s) => format!("{}D DUE", s.days),
            None => "BILLED".to_string(),
        };
        total_billed_all += b.amount;
        raw_items.push(RawItem {
            id: b.id.clone(),
            ymd,
            date_days: d_days,
            kind: TxKind::Invoice,
            reference: if b.invoice_no.is_empty() { format!("INV-{}", b.id) } else { b.invoice_no.clone() },
            status_text,
            debit: b.amount,
            credit: 0.0,
        });
    }

    for p in &cust.payments {
        let ymd = parse_ymd(&p.date).unwrap_or(now_ymd);
        let d_days = parse_date_to_days(&p.date).unwrap_or(now_days);
        let alloc_str = fifo
            .payment_allocations
            .get(&p.id)
            .map(|a| format!("ALLOC {}%", a.allocated_percent))
            .unwrap_or_else(|| "RECORDED".to_string());
        let mode_str = p
            .payment_medium
            .as_deref()
            .filter(|m| !m.trim().is_empty())
            .map(|m| m.trim().to_ascii_uppercase())
            .unwrap_or_default();
        let status_text = if mode_str.is_empty() {
            alloc_str
        } else {
            format!("{} | {}", mode_str, alloc_str)
        };
        total_collected_all += p.amount;
        raw_items.push(RawItem {
            id: p.id.clone(),
            ymd,
            date_days: d_days,
            kind: if p.is_credit_note { TxKind::CreditNote } else { TxKind::Payment },
            reference: if p.reference_no.is_empty() {
                if p.is_credit_note { format!("CN-{}", p.id) } else { format!("PMT-{}", p.id) }
            } else {
                p.reference_no.clone()
            },
            status_text,
            debit: 0.0,
            credit: p.amount,
        });
    }

    raw_items.sort_by_key(|item| (item.date_days, matches!(item.kind, TxKind::Payment | TxKind::CreditNote)));

    let search_q = req.search.trim().to_ascii_lowercase();
    let mut running = cust.opening_balance;
    let mut brought_forward = cust.opening_balance;
    let mut visible_rows: Vec<ProcessedTx> = Vec::new();
    let mut period_bills_total = 0.0;
    let mut period_pmts_total = 0.0;

    for item in raw_items {
        match item.kind {
            TxKind::Invoice => running = round2(running + item.debit),
            TxKind::Payment | TxKind::CreditNote => running = round2(running - item.credit),
        }

        if !matches_time_filter(item.ymd, req, now_ymd) {
            if visible_rows.is_empty() {
                brought_forward = running;
            }
            continue;
        }

        let in_search = search_q.is_empty()
            || item.reference.to_ascii_lowercase().contains(&search_q)
            || item.status_text.to_ascii_lowercase().contains(&search_q)
            || cust.name.to_ascii_lowercase().contains(&search_q);
        if !in_search {
            continue;
        }

        period_bills_total = round2(period_bills_total + item.debit);
        period_pmts_total = round2(period_pmts_total + item.credit);
        visible_rows.push(ProcessedTx {
            id: item.id,
            customer_id: cust.id.clone(),
            customer_name: cust.name.clone(),
            customer_token: cust.ledger_token.clone(),
            ymd: item.ymd,
            date_days: item.date_days,
            kind: item.kind,
            reference: item.reference,
            status_text: item.status_text,
            debit: round2(item.debit),
            credit: round2(item.credit),
            running_balance: running,
        });
    }

    let earliest_ymd = visible_rows.first().map(|r| r.ymd);
    let latest_ymd = visible_rows.last().map(|r| r.ymd);
    let year_groups = group_by_year_and_month(&visible_rows, brought_forward);

    let total_purchases_with_open = total_billed_all + if cust.opening_balance > 0.0 { cust.opening_balance } else { 0.0 };
    let closing_balance = round2(cust.opening_balance + total_billed_all - total_collected_all);
    let total_settled = (total_purchases_with_open - closing_balance).max(0.0);
    let paid_percent = if total_purchases_with_open > 0.01 {
        ((total_settled / total_purchases_with_open) * 100.0).round().clamp(0.0, 100.0) as i64
    } else {
        100
    };

    ComputedCustomerData {
        input: cust.clone(),
        opening_balance: round2(cust.opening_balance),
        brought_forward: round2(brought_forward),
        total_billed: round2(total_billed_all),
        total_collected: round2(total_collected_all),
        closing_balance,
        period_bills_total,
        period_pmts_total,
        period_tx_count: visible_rows.len(),
        paid_percent,
        aging_0_7: aging.ageing_0_to_7,
        aging_8_15: aging.ageing_8_to_15,
        aging_16_30: aging.ageing_16_to_30,
        aging_over_30: aging.ageing_over_30,
        visible_rows,
        year_groups,
        earliest_ymd,
        latest_ymd,
    }
}

fn draw_qr(canvas: &mut PdfCanvas, content: &str, x: f64, y: f64, side: f64) {
    if let Ok(code) = QrCode::encode_text(content, QrCodeEcc::Medium) {
        let size = code.size();
        let quiet = 2.0;
        let module = side / (size as f64 + quiet * 2.0);
        canvas.set_fill_color(PdfColor::BLACK);
        for row in 0..size {
            for col in 0..size {
                if code.get_module(col, row) {
                    let mx = x + (col as f64 + quiet) * module;
                    let my = y + (size as f64 - row as f64 - 1.0 + quiet) * module;
                    canvas.rect(mx, my, module + 0.02, module + 0.02, false, true);
                }
            }
        }
    }
}

fn draw_masthead(
    ctx: &mut RenderContext,
    req: &LedgerPdfRequest,
    subtitle: &str,
    from_str: &str,
    to_str: &str,
    period_filter_label: &str,
    status_badge: (&str, &str, &str), // (label, bg_hex, fg_hex)
) {
    let comp_name = req
        .app_settings
        .get("company_name")
        .map(String::as_str)
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("UTKAL CHEMICAL AUSHADHALAYA");
    let comp_addr = req
        .app_settings
        .get("company_address_factory")
        .map(String::as_str)
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("Binaba Marg, Aska, Ganjam, Odisha - 761110");
    let comp_phone = req
        .app_settings
        .get("company_phone")
        .map(String::as_str)
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("06822273304 / 943933330");
    let comp_email = req.app_settings.get("company_email").map(String::as_str).unwrap_or("");
    let comp_gstin = req
        .app_settings
        .get("company_gstin")
        .map(String::as_str)
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("21AIDPF4446J1ZL");

    // Warm Top Editorial Rules (Graphite + Burnished Bronze hairline, pure white paper)
    let top_y = ctx.cur_y;
    ctx.canvas.set_stroke_color(PdfColor::hex("#111827"));
    ctx.canvas.set_line_width(1.6);
    ctx.canvas.line(MARGIN_X, top_y, MARGIN_X + CONTENT_W, top_y);
    ctx.canvas.set_stroke_color(PdfColor::hex("#b45309"));
    ctx.canvas.set_line_width(0.6);
    ctx.canvas.line(MARGIN_X, top_y - 2.6, MARGIN_X + CONTENT_W, top_y - 2.6);

    // Kicker + Editorial Masthead Title (Left)
    ctx.canvas.set_fill_color(PdfColor::hex("#64748b"));
    ctx.canvas.draw_spaced_string(
        PdfFont::HelveticaBold,
        7.0,
        MARGIN_X,
        top_y - 16.0,
        &truncate_ascii(&subtitle.to_ascii_uppercase(), 52),
        1.1,
    );

    ctx.canvas.set_fill_color(PdfColor::hex("#0f172a"));
    ctx.canvas.draw_spaced_string(
        PdfFont::TimesBold,
        18.0,
        MARGIN_X,
        top_y - 35.0,
        &truncate_ascii(&comp_name.to_ascii_uppercase(), 34),
        0.5,
    );

    ctx.canvas.set_fill_color(PdfColor::hex("#475569"));
    ctx.canvas.draw_string(
        PdfFont::TimesRoman,
        7.8,
        MARGIN_X,
        top_y - 49.0,
        &truncate_ascii(&format!("{}  |  GSTIN: {}", comp_addr, comp_gstin), 82),
    );

    // Subtle interactive Phone + Email links
    let mut cx = MARGIN_X;
    let contact_y = top_y - 61.0;
    let ph_label = format!("Tel: {}", sanitize_ascii(comp_phone));
    ctx.canvas.set_fill_color(PdfColor::hex("#1e40af"));
    ctx.canvas.draw_string(PdfFont::Helvetica, 7.4, cx, contact_y, &ph_label);
    let ph_w = ctx.canvas.string_width(PdfFont::Helvetica, 7.4, &ph_label);
    ctx.canvas.set_stroke_color(PdfColor::hex("#93c5fd"));
    ctx.canvas.set_line_width(0.4);
    ctx.canvas.line(cx, contact_y - 1.5, cx + ph_w, contact_y - 1.5);
    let clean_tel: String = comp_phone.chars().filter(|c| c.is_ascii_digit() || *c == '+').collect();
    if !clean_tel.is_empty() {
        ctx.canvas.add_link_annotation(cx, contact_y - 2.0, ph_w, 11.0, &format!("tel:{}", clean_tel));
    }
    cx += ph_w + 14.0;
    if !comp_email.trim().is_empty() {
        let em_label = sanitize_ascii(comp_email);
        let em_w = ctx.canvas.string_width(PdfFont::Helvetica, 7.4, &em_label);
        ctx.canvas.set_fill_color(PdfColor::hex("#1e40af"));
        ctx.canvas.draw_string(PdfFont::Helvetica, 7.4, cx, contact_y, &em_label);
        ctx.canvas.set_stroke_color(PdfColor::hex("#93c5fd"));
        ctx.canvas.line(cx, contact_y - 1.5, cx + em_w, contact_y - 1.5);
        ctx.canvas.add_link_annotation(cx, contact_y - 2.0, em_w, 11.0, &format!("mailto:{}", comp_email.trim()));
    }

    // Right Editorial Period & Metadata Column (Zero heavy fill blocks!)
    let right_x = MARGIN_X + CONTENT_W;
    ctx.canvas.set_fill_color(PdfColor::hex("#64748b"));
    ctx.canvas.draw_right_spaced_string(
        PdfFont::HelveticaBold,
        6.3,
        right_x,
        top_y - 14.0,
        "STATEMENT PERIOD (FROM - TO)",
        0.7,
    );
    ctx.canvas.set_fill_color(PdfColor::hex("#0f172a"));
    ctx.canvas.draw_right_string(
        PdfFont::TimesBold,
        10.0,
        right_x,
        top_y - 26.5,
        &truncate_ascii(&format!("{} to {}", from_str, to_str), 32),
    );
    ctx.canvas.set_fill_color(PdfColor::hex("#475569"));
    ctx.canvas.draw_right_string(
        PdfFont::TimesItalic,
        7.5,
        right_x,
        top_y - 38.5,
        &truncate_ascii(&format!("Scope: {}  |  Generated: {}", period_filter_label, req.generated_at), 52),
    );

    // Hairline-outlined Status Tag with subtle color dot
    let pill_w = 114.0;
    let pill_h = 15.0;
    let pill_x = right_x - pill_w;
    let pill_y = top_y - 62.0;
    ctx.canvas.set_fill_color(PdfColor::WHITE);
    ctx.canvas.set_stroke_color(PdfColor::hex(status_badge.2));
    ctx.canvas.set_line_width(0.65);
    ctx.canvas.round_rect(pill_x, pill_y, pill_w, pill_h, 2.5, true, true);
    ctx.canvas.set_fill_color(PdfColor::hex(status_badge.2));
    ctx.canvas.circle(pill_x + 9.0, pill_y + pill_h / 2.0, 2.2, false, true);
    ctx.canvas.draw_centered_spaced_string(
        PdfFont::HelveticaBold,
        6.4,
        pill_x + 6.0 + (pill_w - 6.0) / 2.0,
        pill_y + 5.0,
        status_badge.0,
        0.5,
    );

    // Classic Double Hairline Divider below Masthead
    let rule1_y = top_y - 72.0;
    ctx.canvas.set_stroke_color(PdfColor::hex("#0f172a"));
    ctx.canvas.set_line_width(1.0);
    ctx.canvas.line(MARGIN_X, rule1_y, MARGIN_X + CONTENT_W, rule1_y);
    ctx.canvas.set_stroke_color(PdfColor::hex("#94a3b8"));
    ctx.canvas.set_line_width(0.4);
    ctx.canvas.line(MARGIN_X, rule1_y - 2.4, MARGIN_X + CONTENT_W, rule1_y - 2.4);

    ctx.cur_y = rule1_y - 12.0;
    ctx.mark_used();
}

fn draw_customer_identity_card(ctx: &mut RenderContext, c: &ComputedCustomerData, base_url: &str) {
    let portal_url = if !base_url.is_empty() && !c.input.ledger_token.is_empty() {
        Some(format!("{}/ledger/{}", base_url.trim_end_matches('/'), c.input.ledger_token))
    } else {
        None
    };
    let pay_url = portal_url.as_ref().map(|u| format!("{}#pay", u));

    let left_text_w = if portal_url.is_some() { 300.0 } else { CONTENT_W - 12.0 };
    let name_clean = sanitize_ascii(&c.input.name);
    let name_lines = ctx.canvas.wrap_text(PdfFont::TimesBold, 14.5, &name_clean, left_text_w);
    let name_block_h = (name_lines.len().max(1) as f64) * 16.5;

    let mut sub_parts = Vec::new();
    if !c.input.phone.trim().is_empty() {
        sub_parts.push(format!("Tel: {}", sanitize_ascii(&c.input.phone)));
    }
    if !c.input.gstin.trim().is_empty() {
        sub_parts.push(format!("GSTIN: {}", sanitize_ascii(&c.input.gstin)));
    }
    if !c.input.id.trim().is_empty() {
        sub_parts.push(format!("Account #{}", sanitize_ascii(&c.input.id)));
    }
    let meta_line = if sub_parts.is_empty() {
        "Registered Ledger Account".to_string()
    } else {
        sub_parts.join("   |   ")
    };
    let addr_lines = if !c.input.address.trim().is_empty() {
        ctx.canvas.wrap_text(PdfFont::TimesRoman, 8.2, &sanitize_ascii(&c.input.address), left_text_w)
    } else {
        Vec::new()
    };

    let text_total_h = 14.0 + name_block_h + 13.0 + (addr_lines.len() as f64 * 10.5) + 6.0;
    let block_h = text_total_h.max(58.0);
    ctx.ensure_space(block_h + 10.0, None);
    let block_y = ctx.cur_y - block_h;

    // Pure White Editorial Split (Slim 2pt accent rule on far left, zero gray fill box!)
    ctx.canvas.set_stroke_color(PdfColor::hex("#1e3a8a"));
    ctx.canvas.set_line_width(2.0);
    ctx.canvas.line(MARGIN_X, block_y + 4.0, MARGIN_X, block_y + block_h - 2.0);

    let mut ty = block_y + block_h - 8.0;
    ctx.canvas.set_fill_color(PdfColor::hex("#64748b"));
    ctx.canvas.draw_spaced_string(PdfFont::HelveticaBold, 6.2, MARGIN_X + 10.0, ty, "PREPARED FOR", 1.0);
    ty -= 14.5;

    ctx.canvas.set_fill_color(PdfColor::hex("#0f172a"));
    for line in &name_lines {
        ctx.canvas.draw_string(PdfFont::TimesBold, 14.5, MARGIN_X + 10.0, ty, line);
        ty -= 16.5;
    }
    ctx.canvas.set_fill_color(PdfColor::hex("#475569"));
    ctx.canvas.draw_string(PdfFont::Helvetica, 7.6, MARGIN_X + 10.0, ty + 2.0, &truncate_ascii(&meta_line, 74));
    ty -= 11.0;
    ctx.canvas.set_fill_color(PdfColor::hex("#64748b"));
    for aline in &addr_lines {
        ctx.canvas.draw_string(PdfFont::TimesItalic, 8.0, MARGIN_X + 10.0, ty, aline);
        ty -= 10.5;
    }

    // Right QR + Hairline-Outlined Editorial Action Pills (No solid colorblocks!)
    if let Some(p_url) = &portal_url {
        let qr_side = 46.0;
        let qr_x = MARGIN_X + CONTENT_W - qr_side - 2.0;
        let qr_y = block_y + (block_h - qr_side) / 2.0;
        ctx.canvas.set_fill_color(PdfColor::WHITE);
        ctx.canvas.set_stroke_color(PdfColor::hex("#cbd5e1"));
        ctx.canvas.set_line_width(0.5);
        ctx.canvas.rect(qr_x - 2.5, qr_y - 2.5, qr_side + 5.0, qr_side + 5.0, true, true);
        draw_qr(&mut ctx.canvas, p_url, qr_x, qr_y, qr_side);
        ctx.canvas.add_link_annotation(qr_x, qr_y, qr_side, qr_side, p_url);

        let mut btn_x = qr_x - 10.0;
        let btn_h = 20.0;
        let btn_y = block_y + (block_h - btn_h) / 2.0;

        if c.closing_balance > 0.01 {
            if let Some(pay_u) = &pay_url {
                let pw = 72.0;
                btn_x -= pw;
                ctx.canvas.set_fill_color(PdfColor::WHITE);
                ctx.canvas.set_stroke_color(PdfColor::hex("#047857"));
                ctx.canvas.set_line_width(0.75);
                ctx.canvas.round_rect(btn_x, btn_y, pw, btn_h, 2.5, true, true);
                ctx.canvas.set_fill_color(PdfColor::hex("#047857"));
                ctx.canvas.draw_centered_string(PdfFont::HelveticaBold, 7.2, btn_x + pw / 2.0, btn_y + 7.0, "Pay Online >");
                ctx.canvas.add_link_annotation(btn_x, btn_y, pw, btn_h, pay_u);
                btn_x -= 7.0;
            }
        }
        let lw = 76.0;
        btn_x -= lw;
        ctx.canvas.set_fill_color(PdfColor::WHITE);
        ctx.canvas.set_stroke_color(PdfColor::hex("#1e40af"));
        ctx.canvas.set_line_width(0.75);
        ctx.canvas.round_rect(btn_x, btn_y, lw, btn_h, 2.5, true, true);
        ctx.canvas.set_fill_color(PdfColor::hex("#1e40af"));
        ctx.canvas.draw_centered_string(PdfFont::HelveticaBold, 7.2, btn_x + lw / 2.0, btn_y + 7.0, "Live Portal >");
        ctx.canvas.add_link_annotation(btn_x, btn_y, lw, btn_h, p_url);
    }

    ctx.cur_y = block_y - 10.0;
    ctx.mark_used();
}

struct KpiCardItem {
    label: String,
    value: String,
    sub: String,
    accent_hex: &'static str,
    bg_hex: &'static str,
    val_hex: &'static str,
}

fn draw_kpi_cards(ctx: &mut RenderContext, cards: &[KpiCardItem]) {
    let n = cards.len() as f64;
    let col_w = CONTENT_W / n;
    let strip_h = 54.0;
    ctx.ensure_space(strip_h + 12.0, None);
    let y = ctx.cur_y - strip_h;

    // Pure White Editorial Key-Figures Band bounded by crisp hairlines (ZERO solid colorblocks!)
    ctx.canvas.set_stroke_color(PdfColor::hex("#cbd5e1"));
    ctx.canvas.set_line_width(0.65);
    ctx.canvas.line(MARGIN_X, y + strip_h, MARGIN_X + CONTENT_W, y + strip_h);
    ctx.canvas.line(MARGIN_X, y, MARGIN_X + CONTENT_W, y);

    for (i, c) in cards.iter().enumerate() {
        let x = MARGIN_X + i as f64 * col_w;
        if i > 0 {
            ctx.canvas.set_stroke_color(PdfColor::hex("#e2e8f0"));
            ctx.canvas.set_line_width(0.45);
            ctx.canvas.line(x, y + 8.0, x, y + strip_h - 8.0);
        }

        let pad_x = if i == 0 { x + 2.0 } else { x + 12.0 };
        let avail_w = col_w - 16.0;

        ctx.canvas.set_fill_color(PdfColor::hex("#64748b"));
        ctx.canvas.draw_spaced_string(PdfFont::HelveticaBold, 6.3, pad_x, y + strip_h - 13.0, &c.label, 0.7);

        // Sleek 18pt horizontal accent rule beneath label (tasteful whisper of color!)
        ctx.canvas.set_stroke_color(PdfColor::hex(c.accent_hex));
        ctx.canvas.set_line_width(1.3);
        ctx.canvas.line(pad_x, y + strip_h - 17.5, pad_x + 18.0, y + strip_h - 17.5);

        let mut val_sz = 12.5;
        while ctx.canvas.string_width(PdfFont::TimesBold, val_sz, &c.value) > avail_w && val_sz > 8.5 {
            val_sz -= 0.5;
        }
        ctx.canvas.set_fill_color(PdfColor::hex(c.val_hex));
        ctx.canvas.draw_string(PdfFont::TimesBold, val_sz, pad_x, y + 19.0, &c.value);

        ctx.canvas.set_fill_color(PdfColor::hex("#64748b"));
        ctx.canvas.draw_string(PdfFont::TimesItalic, 7.4, pad_x, y + 7.5, &truncate_ascii(&c.sub, 26));
    }

    ctx.cur_y = y - 12.0;
    ctx.mark_used();
}

struct MonthlyBarPoint {
    label: String,
    sales: f64,
    collections: f64,
}

fn collect_monthly_series<'a, I>(txs: I) -> Vec<MonthlyBarPoint>
where
    I: Iterator<Item = &'a ProcessedTx>,
{
    let mut map: BTreeMap<(i64, u32), (f64, f64)> = BTreeMap::new();
    for t in txs {
        let entry = map.entry((t.ymd.year, t.ymd.month)).or_insert((0.0, 0.0));
        match t.kind {
            TxKind::Invoice => entry.0 += t.debit,
            TxKind::Payment | TxKind::CreditNote => entry.1 += t.credit,
        }
    }
    let mut list: Vec<MonthlyBarPoint> = map
        .into_iter()
        .map(|((yr, mo), (s, c))| MonthlyBarPoint {
            label: format!("{} {}", MONTHS_SHORT[(mo.saturating_sub(1) as usize).min(11)], (yr % 100).abs()),
            sales: round2(s),
            collections: round2(c),
        })
        .collect();
    if list.len() > 8 {
        list = list.split_off(list.len() - 8);
    }
    list
}

fn draw_monthly_grouped_bar_chart(
    canvas: &mut PdfCanvas,
    x: f64,
    y: f64,
    w: f64,
    h: f64,
    title: &str,
    series: &[MonthlyBarPoint],
) {
    // Pure white editorial chart panel with fine hairline frame (no filled header bar!)
    canvas.set_fill_color(PdfColor::WHITE);
    canvas.set_stroke_color(PdfColor::hex("#cbd5e1"));
    canvas.set_line_width(0.55);
    canvas.round_rect(x, y, w, h, 3.0, true, true);
    canvas.line(x + 10.0, y + h - 22.0, x + w - 10.0, y + h - 22.0);

    canvas.set_fill_color(PdfColor::hex("#0f172a"));
    canvas.draw_spaced_string(PdfFont::HelveticaBold, 6.6, x + 10.0, y + h - 14.5, title, 0.7);

    // Subtle circle legend dots (Sales vs Paid)
    let leg_x = x + w - 84.0;
    let leg_y = y + h - 12.5;
    canvas.set_fill_color(PdfColor::hex("#1e3a8a"));
    canvas.circle(leg_x, leg_y, 2.4, false, true);
    canvas.set_fill_color(PdfColor::hex("#475569"));
    canvas.draw_string(PdfFont::Helvetica, 6.2, leg_x + 5.0, leg_y - 2.0, "Sales");

    canvas.set_fill_color(PdfColor::hex("#047857"));
    canvas.circle(leg_x + 36.0, leg_y, 2.4, false, true);
    canvas.set_fill_color(PdfColor::hex("#475569"));
    canvas.draw_string(PdfFont::Helvetica, 6.2, leg_x + 41.0, leg_y - 2.0, "Paid");

    if series.is_empty() {
        canvas.set_fill_color(PdfColor::hex("#64748b"));
        canvas.draw_centered_string(PdfFont::TimesItalic, 8.0, x + w / 2.0, y + (h - 22.0) / 2.0, "No monthly activity in period");
        return;
    }

    let plot_x = x + 12.0;
    let plot_w = w - 24.0;
    let plot_bottom = y + 19.0;
    let plot_top = y + h - 34.0;
    let plot_h = (plot_top - plot_bottom).max(20.0);

    let max_val = series
        .iter()
        .fold(0.0_f64, |acc, p| acc.max(p.sales).max(p.collections))
        .max(1.0);

    // Horizontal dotted reference gridlines
    canvas.save_state();
    canvas.set_stroke_color(PdfColor::hex("#e2e8f0"));
    canvas.set_line_width(0.45);
    canvas.set_dash(1.5, 2.5);
    canvas.line(plot_x, plot_bottom + plot_h * 0.5, plot_x + plot_w, plot_bottom + plot_h * 0.5);
    canvas.line(plot_x, plot_top, plot_x + plot_w, plot_top);
    canvas.restore_state();

    canvas.set_stroke_color(PdfColor::hex("#94a3b8"));
    canvas.set_line_width(0.6);
    canvas.line(plot_x, plot_bottom, plot_x + plot_w, plot_bottom);

    canvas.set_fill_color(PdfColor::hex("#64748b"));
    canvas.draw_string(PdfFont::TimesItalic, 6.5, plot_x + 1.0, plot_top + 2.5, &format!("Peak: {}", format_rs(max_val)));

    let slot_w = plot_w / (series.len() as f64);
    let pair_w = (slot_w * 0.52).min(18.0);
    let bar_w = ((pair_w - 2.0) / 2.0).max(3.5);

    for (idx, pt) in series.iter().enumerate() {
        let cx = plot_x + (idx as f64 + 0.5) * slot_w;
        let sales_h = if pt.sales > 0.0 { ((pt.sales / max_val) * plot_h).max(2.0) } else { 0.0 };
        let coll_h = if pt.collections > 0.0 { ((pt.collections / max_val) * plot_h).max(2.0) } else { 0.0 };

        if sales_h > 0.0 {
            canvas.set_fill_color(PdfColor::hex("#1e3a8a"));
            canvas.rect(cx - bar_w - 1.0, plot_bottom, bar_w, sales_h, false, true);
        }
        if coll_h > 0.0 {
            canvas.set_fill_color(PdfColor::hex("#047857"));
            canvas.rect(cx + 1.0, plot_bottom, bar_w, coll_h, false, true);
        }

        canvas.set_fill_color(PdfColor::hex("#475569"));
        canvas.draw_centered_string(PdfFont::Helvetica, 5.9, cx, y + 7.5, &pt.label);
    }
}

fn draw_single_customer_visual_strip(ctx: &mut RenderContext, c: &ComputedCustomerData) {
    let strip_h = 118.0;
    ctx.ensure_space(strip_h + 10.0, None);
    let y = ctx.cur_y - strip_h;
    let gap = 12.0;
    let left_w = (CONTENT_W - gap) * 0.47;
    let right_w = CONTENT_W - gap - left_w;

    // LEFT CARD: Pure white hairline infographic (zero filled header block!)
    ctx.canvas.set_fill_color(PdfColor::WHITE);
    ctx.canvas.set_stroke_color(PdfColor::hex("#cbd5e1"));
    ctx.canvas.set_line_width(0.55);
    ctx.canvas.round_rect(MARGIN_X, y, left_w, strip_h, 3.0, true, true);
    ctx.canvas.line(MARGIN_X + 10.0, y + strip_h - 22.0, MARGIN_X + left_w - 10.0, y + strip_h - 22.0);

    ctx.canvas.set_fill_color(PdfColor::hex("#0f172a"));
    ctx.canvas.draw_spaced_string(PdfFont::HelveticaBold, 6.6, MARGIN_X + 10.0, y + strip_h - 14.5, "SETTLEMENT & DUE AGING", 0.7);

    // Fine-line Settlement Gauge
    let g_x = MARGIN_X + 10.0;
    let g_w = left_w - 20.0;
    let g_y = y + strip_h - 41.0;
    ctx.canvas.set_fill_color(PdfColor::hex("#334155"));
    ctx.canvas.draw_string(PdfFont::TimesItalic, 7.4, g_x, g_y + 8.5, &format!("{}% of total billed settled", c.paid_percent));
    ctx.canvas.set_fill_color(PdfColor::hex("#047857"));
    ctx.canvas.draw_right_string(PdfFont::HelveticaBold, 6.8, g_x + g_w, g_y + 8.5, &format_rs(c.total_collected));

    ctx.canvas.set_fill_color(PdfColor::hex("#e2e8f0"));
    ctx.canvas.round_rect(g_x, g_y, g_w, 4.0, 1.8, false, true);
    let fill_ratio = (c.paid_percent as f64 / 100.0).clamp(0.0, 1.0);
    if fill_ratio > 0.005 {
        ctx.canvas.set_fill_color(PdfColor::hex("#047857"));
        ctx.canvas.round_rect(g_x, g_y, (g_w * fill_ratio).max(4.0), 4.0, 1.8, false, true);
    }

    // 4-Bucket Aging Horizontal Hair-Bars
    let buckets = [
        ("0-7d Current", c.aging_0_7, "#1e40af"),
        ("8-15d Overdue", c.aging_8_15, "#b45309"),
        ("16-30d Critical", c.aging_16_30, "#c2410c"),
        ("30+d Action", c.aging_over_30, "#991b1b"),
    ];
    let max_b = buckets.iter().fold(0.0_f64, |m, b| m.max(b.1)).max(1.0);
    let bar_track_x = g_x + 70.0;
    let bar_track_w = (g_w - 134.0).max(30.0);
    let mut by = g_y - 17.0;

    for (lbl, amt, hex_col) in buckets {
        ctx.canvas.set_fill_color(PdfColor::hex(hex_col));
        ctx.canvas.circle(g_x + 2.5, by + 2.5, 1.8, false, true);
        ctx.canvas.set_fill_color(PdfColor::hex("#475569"));
        ctx.canvas.draw_string(PdfFont::Helvetica, 6.5, g_x + 8.0, by + 0.5, lbl);
        ctx.canvas.set_fill_color(PdfColor::hex("#f1f5f9"));
        ctx.canvas.round_rect(bar_track_x, by + 0.5, bar_track_w, 3.5, 1.5, false, true);
        if amt > 0.01 {
            let bw = ((amt / max_b) * bar_track_w).max(3.5);
            ctx.canvas.set_fill_color(PdfColor::hex(hex_col));
            ctx.canvas.round_rect(bar_track_x, by + 0.5, bw, 3.5, 1.5, false, true);
        }
        ctx.canvas.set_fill_color(PdfColor::hex(if amt > 0.01 { "#0f172a" } else { "#94a3b8" }));
        ctx.canvas.draw_right_string(PdfFont::HelveticaBold, 6.6, g_x + g_w, by + 0.5, &format_money_indian(amt));
        by -= 15.0;
    }

    // RIGHT CARD: Monthly Purchases vs. Collections Bar Chart
    let series = collect_monthly_series(c.visible_rows.iter());
    draw_monthly_grouped_bar_chart(
        &mut ctx.canvas,
        MARGIN_X + left_w + gap,
        y,
        right_w,
        strip_h,
        "MONTHLY PURCHASES VS COLLECTIONS",
        &series,
    );

    ctx.cur_y = y - 10.0;
    ctx.mark_used();
}

fn draw_all_customers_visual_strip(
    ctx: &mut RenderContext,
    computed_customers: &[ComputedCustomerData],
    all_txs: &[ProcessedTx],
) {
    let strip_h = 128.0;
    ctx.ensure_space(strip_h + 10.0, None);
    let y = ctx.cur_y - strip_h;
    let gap = 12.0;
    let left_w = (CONTENT_W - gap) * 0.48;
    let right_w = CONTENT_W - gap - left_w;

    // LEFT CARD: Top Outstanding Accounts (Clean hairline infographic)
    ctx.canvas.set_fill_color(PdfColor::WHITE);
    ctx.canvas.set_stroke_color(PdfColor::hex("#cbd5e1"));
    ctx.canvas.set_line_width(0.55);
    ctx.canvas.round_rect(MARGIN_X, y, left_w, strip_h, 3.0, true, true);
    ctx.canvas.line(MARGIN_X + 10.0, y + strip_h - 22.0, MARGIN_X + left_w - 10.0, y + strip_h - 22.0);

    ctx.canvas.set_fill_color(PdfColor::hex("#0f172a"));
    ctx.canvas.draw_spaced_string(PdfFont::HelveticaBold, 6.6, MARGIN_X + 10.0, y + strip_h - 14.5, "TOP OUTSTANDING ACCOUNTS", 0.7);

    let mut ranked: Vec<&ComputedCustomerData> = computed_customers
        .iter()
        .filter(|c| c.closing_balance > 0.01)
        .collect();
    ranked.sort_by(|a, b| b.closing_balance.partial_cmp(&a.closing_balance).unwrap_or(std::cmp::Ordering::Equal));
    ranked.truncate(5);

    if ranked.is_empty() {
        ctx.canvas.set_fill_color(PdfColor::hex("#047857"));
        ctx.canvas.draw_centered_string(PdfFont::TimesItalic, 8.5, MARGIN_X + left_w / 2.0, y + (strip_h - 22.0) / 2.0, "All accounts settled.");
    } else {
        let max_due = ranked.first().map(|c| c.closing_balance).unwrap_or(1.0).max(1.0);
        let pad_x = MARGIN_X + 10.0;
        let inner_w = left_w - 20.0;
        let track_x = pad_x + 92.0;
        let track_w = (inner_w - 154.0).max(30.0);
        let mut ry = y + strip_h - 38.0;

        for (idx, cust) in ranked.iter().enumerate() {
            let color = match idx {
                0 => "#991b1b",
                1 => "#b45309",
                2 => "#1e3a8a",
                _ => "#475569",
            };
            ctx.canvas.set_fill_color(PdfColor::hex("#0f172a"));
            ctx.canvas.draw_string(PdfFont::HelveticaBold, 6.5, pad_x, ry + 0.5, &truncate_ascii(&cust.input.name, 19));

            ctx.canvas.set_fill_color(PdfColor::hex("#f1f5f9"));
            ctx.canvas.round_rect(track_x, ry + 0.5, track_w, 4.0, 1.5, false, true);

            let bw = ((cust.closing_balance / max_due) * track_w).max(3.5);
            ctx.canvas.set_fill_color(PdfColor::hex(color));
            ctx.canvas.round_rect(track_x, ry + 0.5, bw, 4.0, 1.5, false, true);

            ctx.canvas.set_fill_color(PdfColor::hex("#0f172a"));
            ctx.canvas.draw_right_string(PdfFont::HelveticaBold, 6.6, pad_x + inner_w, ry + 0.5, &format_money_indian(cust.closing_balance));
            ry -= 18.0;
        }
    }

    // RIGHT CARD: Monthly Firm-Wide Sales vs. Collections Bar Chart
    let series = collect_monthly_series(all_txs.iter());
    draw_monthly_grouped_bar_chart(
        &mut ctx.canvas,
        MARGIN_X + left_w + gap,
        y,
        right_w,
        strip_h,
        "FIRM-WIDE SALES VS COLLECTIONS",
        &series,
    );

    ctx.cur_y = y - 10.0;
    ctx.mark_used();
}

fn draw_quick_jump_index(ctx: &mut RenderContext, year_groups: &[YearGroup], dest_prefix: &str) {
    if year_groups.is_empty() {
        return;
    }
    ctx.ensure_space(28.0, None);
    let mut cur_x = MARGIN_X;
    let right_edge = PAGE_W - MARGIN_X;
    let prefix = "Jump to: ";
    ctx.canvas.set_fill_color(PdfColor::hex("#475569"));
    ctx.canvas.draw_string(PdfFont::HelveticaBold, 7.2, cur_x, ctx.cur_y, prefix);
    cur_x += ctx.canvas.string_width(PdfFont::HelveticaBold, 7.2, prefix) + 4.0;

    for (yi, yg) in year_groups.iter().enumerate() {
        let y_str = format!("{}", yg.year);
        let y_w = ctx.canvas.string_width(PdfFont::HelveticaBold, 7.2, &y_str);
        let first_m_w = yg
            .months
            .first()
            .map(|m| ctx.canvas.string_width(PdfFont::Helvetica, 6.8, &m.short_label))
            .unwrap_or(18.0);
        if cur_x + y_w + 18.0 + first_m_w > right_edge {
            cur_x = MARGIN_X + 38.0;
            ctx.cur_y -= 13.0;
            ctx.ensure_space(16.0, None);
        }

        ctx.canvas.set_fill_color(PdfColor::hex("#0f172a"));
        ctx.canvas.draw_string(PdfFont::HelveticaBold, 7.2, cur_x, ctx.cur_y, &y_str);
        ctx.add_pending_goto(cur_x - 1.0, ctx.cur_y - 2.0, y_w + 2.0, 11.0, format!("{}year-{}", dest_prefix, yg.year));
        cur_x += y_w + 3.0;

        ctx.canvas.set_fill_color(PdfColor::hex("#64748b"));
        ctx.canvas.draw_string(PdfFont::Helvetica, 6.8, cur_x, ctx.cur_y, "(");
        cur_x += 4.5;

        for (mi, mg) in yg.months.iter().enumerate() {
            let ml = &mg.short_label;
            let mw = ctx.canvas.string_width(PdfFont::Helvetica, 6.8, ml);
            if cur_x + mw + 10.0 > right_edge {
                cur_x = MARGIN_X + 38.0;
                ctx.cur_y -= 13.0;
                ctx.ensure_space(16.0, None);
            }
            ctx.canvas.set_fill_color(PdfColor::hex("#1d4ed8"));
            ctx.canvas.draw_string(PdfFont::Helvetica, 6.8, cur_x, ctx.cur_y, ml);
            ctx.canvas.set_stroke_color(PdfColor::hex("#1d4ed8"));
            ctx.canvas.set_line_width(0.4);
            ctx.canvas.line(cur_x, ctx.cur_y - 1.5, cur_x + mw, ctx.cur_y - 1.5);
            ctx.add_pending_goto(cur_x - 1.0, ctx.cur_y - 2.0, mw + 2.0, 11.0, format!("{}month-{}", dest_prefix, mg.key));
            cur_x += mw;

            if mi + 1 < yg.months.len() {
                ctx.canvas.set_fill_color(PdfColor::hex("#94a3b8"));
                ctx.canvas.draw_string(PdfFont::Helvetica, 6.8, cur_x, ctx.cur_y, " | ");
                cur_x += 9.0;
            }
        }
        let close_str = if yi + 1 < year_groups.len() { ")   " } else { ")" };
        ctx.canvas.set_fill_color(PdfColor::hex("#64748b"));
        ctx.canvas.draw_string(PdfFont::Helvetica, 6.8, cur_x, ctx.cur_y, close_str);
        cur_x += ctx.canvas.string_width(PdfFont::Helvetica, 6.8, close_str) + 2.0;
    }

    ctx.cur_y -= 14.0;
    ctx.mark_used();
}

// Column layout definitions (sum strictly <= CONTENT_W = 527.28)
struct ColLayout {
    x_date: f64,
    w_date: f64,
    x_col2: f64, // TYPE (single) or CUSTOMER (consolidated)
    w_col2: f64,
    x_col3: f64, // REF (single) or TYPE (consolidated)
    w_col3: f64,
    x_col4: f64, // SETTLEMENT/AGE (single) or REF (consolidated)
    w_col4: f64,
    x_debit: f64,
    w_debit: f64,
    x_credit: f64,
    w_credit: f64,
    x_bal: f64,
    w_bal: f64,
}

fn table_cols(include_customer_col: bool) -> ColLayout {
    if include_customer_col {
        // Total = 56 + 132 + 52 + 88 + 64 + 64 + 71.28 = 527.28
        ColLayout {
            x_date: MARGIN_X,
            w_date: 56.0,
            x_col2: MARGIN_X + 56.0,
            w_col2: 132.0,
            x_col3: MARGIN_X + 188.0,
            w_col3: 52.0,
            x_col4: MARGIN_X + 240.0,
            w_col4: 88.0,
            x_debit: MARGIN_X + 328.0,
            w_debit: 64.0,
            x_credit: MARGIN_X + 392.0,
            w_credit: 64.0,
            x_bal: MARGIN_X + 456.0,
            w_bal: CONTENT_W - 456.0,
        }
    } else {
        // Total = 58 + 66 + 114 + 86 + 66 + 66 + 71.28 = 527.28
        ColLayout {
            x_date: MARGIN_X,
            w_date: 58.0,
            x_col2: MARGIN_X + 58.0,
            w_col2: 66.0,
            x_col3: MARGIN_X + 124.0,
            w_col3: 114.0,
            x_col4: MARGIN_X + 238.0,
            w_col4: 86.0,
            x_debit: MARGIN_X + 324.0,
            w_debit: 66.0,
            x_credit: MARGIN_X + 390.0,
            w_credit: 66.0,
            x_bal: MARGIN_X + 456.0,
            w_bal: CONTENT_W - 456.0,
        }
    }
}

fn draw_table_header(ctx: &mut RenderContext, include_customer_col: bool) {
    let hdr_h = 21.0;
    let y = ctx.cur_y - hdr_h;
    let cols = table_cols(include_customer_col);

    // Classic #f3f4f6 editorial whisper-grey header bar bordered by crisp rules
    ctx.canvas.set_fill_color(PdfColor::hex("#f3f4f6"));
    ctx.canvas.rect(MARGIN_X, y, CONTENT_W, hdr_h, false, true);
    ctx.canvas.set_stroke_color(PdfColor::hex("#111827"));
    ctx.canvas.set_line_width(1.0);
    ctx.canvas.line(MARGIN_X, y + hdr_h, MARGIN_X + CONTENT_W, y + hdr_h);
    ctx.canvas.set_line_width(0.75);
    ctx.canvas.line(MARGIN_X, y, MARGIN_X + CONTENT_W, y);

    let ty = y + 7.5;
    ctx.canvas.set_fill_color(PdfColor::hex("#374151"));
    ctx.canvas.draw_spaced_string(PdfFont::HelveticaBold, 6.3, cols.x_date + 4.0, ty, "DATE", 0.5);
    if include_customer_col {
        ctx.canvas.draw_spaced_string(PdfFont::HelveticaBold, 6.3, cols.x_col2 + 4.0, ty, "CUSTOMER", 0.5);
        ctx.canvas.draw_spaced_string(PdfFont::HelveticaBold, 6.3, cols.x_col3 + 4.0, ty, "TYPE", 0.5);
        ctx.canvas.draw_spaced_string(PdfFont::HelveticaBold, 6.3, cols.x_col4 + 4.0, ty, "REFERENCE / INV NO", 0.5);
    } else {
        ctx.canvas.draw_spaced_string(PdfFont::HelveticaBold, 6.3, cols.x_col2 + 4.0, ty, "TRANSACTION", 0.5);
        ctx.canvas.draw_spaced_string(PdfFont::HelveticaBold, 6.3, cols.x_col3 + 4.0, ty, "REFERENCE / INV NO", 0.5);
        ctx.canvas.draw_spaced_string(PdfFont::HelveticaBold, 6.3, cols.x_col4 + 4.0, ty, "SETTLEMENT / AGE", 0.5);
    }
    ctx.canvas.draw_right_spaced_string(PdfFont::HelveticaBold, 6.3, cols.x_debit + cols.w_debit - 4.0, ty, "DEBIT (SALE)", 0.5);
    ctx.canvas.draw_right_spaced_string(PdfFont::HelveticaBold, 6.3, cols.x_credit + cols.w_credit - 4.0, ty, "CREDIT (PMT)", 0.5);
    ctx.canvas.draw_right_spaced_string(PdfFont::HelveticaBold, 6.3, cols.x_bal + cols.w_bal - 4.0, ty, "BALANCE", 0.5);

    ctx.cur_y = y;
    ctx.mark_used();
}

fn draw_statement_rows_and_totals(
    ctx: &mut RenderContext,
    year_groups: &[YearGroup],
    brought_forward: f64,
    opening_label: &str,
    period_debit: f64,
    period_credit: f64,
    closing_balance: f64,
    total_tx_count: usize,
    base_url: &str,
    parent_outline: Option<usize>,
    dest_prefix: &str,
    include_customer_col: bool,
    fallback_token: &str,
) {
    ctx.ensure_space(46.0, None);
    draw_table_header(ctx, include_customer_col);
    let cols = table_cols(include_customer_col);

    // Opening / Brought Forward Row (Pure White Editorial Row)
    ctx.ensure_space(21.0, Some(include_customer_col));
    let op_h = 20.0;
    let op_y = ctx.cur_y - op_h;
    ctx.canvas.set_stroke_color(PdfColor::hex("#e2e8f0"));
    ctx.canvas.set_line_width(0.45);
    ctx.canvas.line(MARGIN_X, op_y, MARGIN_X + CONTENT_W, op_y);

    ctx.canvas.set_fill_color(PdfColor::hex("#64748b"));
    ctx.canvas.draw_string(PdfFont::Helvetica, 7.5, cols.x_date + 4.0, op_y + 6.5, "-");
    ctx.canvas.set_fill_color(PdfColor::hex("#0f172a"));
    ctx.canvas.draw_string(PdfFont::TimesItalic, 8.2, cols.x_col2 + 4.0, op_y + 6.5, opening_label);
    ctx.canvas.draw_right_string(PdfFont::HelveticaBold, 8.0, cols.x_bal + cols.w_bal - 4.0, op_y + 6.5, &format_money_indian(brought_forward));
    ctx.cur_y = op_y;
    ctx.mark_used();

    if year_groups.is_empty() {
        ctx.ensure_space(28.0, Some(include_customer_col));
        let empty_y = ctx.cur_y - 24.0;
        ctx.canvas.set_fill_color(PdfColor::hex("#64748b"));
        ctx.canvas.draw_centered_string(
            PdfFont::Helvetica,
            8.5,
            MARGIN_X + CONTENT_W / 2.0,
            empty_y + 8.0,
            "No transactions recorded for the selected period.",
        );
        ctx.cur_y = empty_y;
        ctx.mark_used();
    }

    for yg in year_groups {
        // Chic Editorial Year Breakpoint: White Paper + 1pt Top Rule + Slim Bronze Tick + Serif Year + Mini Hair-Bar (NO Colorblock!)
        ctx.ensure_space(56.0, Some(include_customer_col));
        ctx.cur_y -= 9.0;
        let yb_h = 20.0;
        let yb_y = ctx.cur_y - yb_h;

        let year_key = format!("{}year-{}", dest_prefix, yg.year);
        ctx.register_target(year_key, yb_y + yb_h + 6.0);
        let y_outline = Some(ctx.canvas.add_outline(&format!("Year {}", yg.year), ctx.current_page(), yb_y + yb_h + 6.0, parent_outline));

        ctx.canvas.set_stroke_color(PdfColor::hex("#111827"));
        ctx.canvas.set_line_width(0.95);
        ctx.canvas.line(MARGIN_X, yb_y + yb_h, MARGIN_X + CONTENT_W, yb_y + yb_h);

        // Slim 2pt warm bronze editorial accent tick on left
        ctx.canvas.set_stroke_color(PdfColor::hex("#b45309"));
        ctx.canvas.set_line_width(2.0);
        ctx.canvas.line(MARGIN_X + 1.0, yb_y + 4.0, MARGIN_X + 1.0, yb_y + yb_h - 4.0);

        ctx.canvas.set_fill_color(PdfColor::hex("#0f172a"));
        ctx.canvas.draw_string(PdfFont::TimesBold, 11.5, MARGIN_X + 8.0, yb_y + 6.0, &format!("{}", yg.year));

        // Slender inline Debit vs Credit hair-bar
        let tot_vol = yg.bills_total + yg.pmts_total;
        let mini_x = MARGIN_X + 44.0;
        let mini_w = 46.0;
        let mini_y = yb_y + 8.5;
        if tot_vol > 0.01 {
            let debit_w = ((yg.bills_total / tot_vol) * mini_w).clamp(3.0, mini_w - 3.0);
            ctx.canvas.set_fill_color(PdfColor::hex("#1e3a8a"));
            ctx.canvas.rect(mini_x, mini_y, debit_w, 2.8, false, true);
            ctx.canvas.set_fill_color(PdfColor::hex("#047857"));
            ctx.canvas.rect(mini_x + debit_w, mini_y, mini_w - debit_w, 2.8, false, true);
        }

        let b_lbl = if yg.bills_count == 1 { "Bill" } else { "Bills" };
        let p_lbl = if yg.pmts_count == 1 { "Pmt" } else { "Pmts" };
        let y_summary = format!(
            "{} {} {}   |   {} {} {}   |   Year-End: {}",
            yg.bills_count,
            b_lbl,
            format_rs(yg.bills_total),
            yg.pmts_count,
            p_lbl,
            format_rs(yg.pmts_total),
            format_rs(yg.closing_balance)
        );
        ctx.canvas.set_fill_color(PdfColor::hex("#475569"));
        ctx.canvas.draw_right_string(PdfFont::TimesItalic, 7.6, MARGIN_X + CONTENT_W - 4.0, yb_y + 7.0, &y_summary);
        ctx.cur_y = yb_y;
        ctx.mark_used();

        for mg in &yg.months {
            // Quiet Editorial Month Subhead: Pure white + Accent Dot + Serif Label + Hairline Rule (NO Fill Strip!)
            ctx.ensure_space(40.0, Some(include_customer_col));
            ctx.cur_y -= 4.0;
            let mb_h = 16.0;
            let mb_y = ctx.cur_y - mb_h;

            let month_key = format!("{}month-{}", dest_prefix, mg.key);
            ctx.register_target(month_key, mb_y + mb_h + 3.0);
            ctx.canvas.add_outline(&mg.label, ctx.current_page(), mb_y + mb_h + 3.0, y_outline);

            ctx.canvas.set_fill_color(PdfColor::hex("#1e3a8a"));
            ctx.canvas.circle(MARGIN_X + 3.0, mb_y + 7.5, 1.8, false, true);

            ctx.canvas.set_fill_color(PdfColor::hex("#0f172a"));
            ctx.canvas.draw_string(PdfFont::TimesBold, 8.8, MARGIN_X + 9.0, mb_y + 4.5, &mg.label);

            let mb_lbl = if mg.bills_count == 1 { "Bill" } else { "Bills" };
            let mp_lbl = if mg.pmts_count == 1 { "Pmt" } else { "Pmts" };
            let m_summary = format!(
                "{} {} ({})   |   {} {} ({})   |   Bal: {}",
                mg.bills_count,
                mb_lbl,
                format_money_indian(mg.bills_total),
                mg.pmts_count,
                mp_lbl,
                format_money_indian(mg.pmts_total),
                format_rs(mg.closing_balance)
            );
            ctx.canvas.set_fill_color(PdfColor::hex("#64748b"));
            ctx.canvas.draw_right_string(PdfFont::Helvetica, 6.8, MARGIN_X + CONTENT_W - 4.0, mb_y + 5.0, &m_summary);

            ctx.canvas.set_stroke_color(PdfColor::hex("#cbd5e1"));
            ctx.canvas.set_line_width(0.45);
            ctx.canvas.line(MARGIN_X, mb_y, MARGIN_X + CONTENT_W, mb_y);

            ctx.cur_y = mb_y;
            ctx.mark_used();

            for (_r_idx, row) in mg.rows.iter().enumerate() {
                // Pre-measure wrapped lines so customer names & references NEVER overlap!
                let font_sz = 7.4;
                let line_h = 9.5;
                let col2_lines = if include_customer_col {
                    ctx.canvas.wrap_text(PdfFont::HelveticaBold, font_sz, &sanitize_ascii(&row.customer_name), cols.w_col2 - 8.0)
                } else {
                    vec![match row.kind {
                        TxKind::Invoice => "INVOICE".to_string(),
                        TxKind::Payment => "PAYMENT".to_string(),
                        TxKind::CreditNote => "CREDIT NOTE".to_string(),
                    }]
                };
                let ref_text = sanitize_ascii(&row.reference);
                let ref_max_w = if include_customer_col { cols.w_col4 - 8.0 } else { cols.w_col3 - 8.0 };
                let ref_lines = ctx.canvas.wrap_text(PdfFont::HelveticaBold, font_sz, &ref_text, ref_max_w);
                let col4_lines = if include_customer_col {
                    vec![]
                } else {
                    ctx.canvas.wrap_text(PdfFont::Helvetica, 6.6, &sanitize_ascii(&row.status_text), cols.w_col4 - 8.0)
                };

                let max_lines = col2_lines.len().max(ref_lines.len()).max(col4_lines.len()).max(1);
                let row_h = (max_lines as f64 * line_h + 9.0).max(19.5);

                ctx.ensure_space(row_h + 2.0, Some(include_customer_col));
                let ry = ctx.cur_y - row_h;

                // Pure white paper separated by ultra-clean hairline rule
                ctx.canvas.set_stroke_color(PdfColor::hex("#e2e8f0"));
                ctx.canvas.set_line_width(0.35);
                ctx.canvas.line(MARGIN_X, ry, MARGIN_X + CONTENT_W, ry);

                let first_line_y = ry + row_h - 12.0;

                // Date
                ctx.canvas.set_fill_color(PdfColor::hex("#475569"));
                ctx.canvas.draw_string(PdfFont::Helvetica, 7.4, cols.x_date + 4.0, first_line_y, &format_ymd(row.ymd));

                let type_color = match row.kind {
                    TxKind::Invoice => PdfColor::hex("#1e3a8a"),
                    TxKind::Payment => PdfColor::hex("#047857"),
                    TxKind::CreditNote => PdfColor::hex("#b45309"),
                };
                let type_label = match row.kind {
                    TxKind::Invoice => "INVOICE",
                    TxKind::Payment => "PAYMENT",
                    TxKind::CreditNote => "CREDIT NOTE",
                };

                // Clickable PDF Link URL for Invoice / Payment
                let tok = if !row.customer_token.is_empty() {
                    row.customer_token.as_str()
                } else {
                    fallback_token
                };
                let doc_url = if !base_url.is_empty() && !tok.is_empty() && !row.id.is_empty() {
                    let base_clean = base_url.trim_end_matches('/');
                    Some(match row.kind {
                        TxKind::Invoice => format!("{}/api/billing/public/ledger/{}/invoice/{}.pdf", base_clean, tok, row.id),
                        TxKind::Payment | TxKind::CreditNote => format!("{}/api/billing/public/ledger/{}/payment/{}.pdf", base_clean, tok, row.id),
                    })
                } else {
                    None
                };

                if include_customer_col {
                    // Col 2: Wrapped Customer Name
                    ctx.canvas.set_fill_color(PdfColor::hex("#0f172a"));
                    for (li, line) in col2_lines.iter().enumerate() {
                        ctx.canvas.draw_string(PdfFont::HelveticaBold, font_sz, cols.x_col2 + 4.0, first_line_y - (li as f64 * line_h), line);
                    }
                    // Col 3: Type
                    ctx.canvas.set_fill_color(type_color);
                    ctx.canvas.draw_string(PdfFont::HelveticaBold, 6.8, cols.x_col3 + 4.0, first_line_y, type_label);
                    // Col 4: Clickable Reference
                    ctx.canvas.set_fill_color(PdfColor::hex(if doc_url.is_some() { "#1d4ed8" } else { "#0f172a" }));
                    for (li, line) in ref_lines.iter().enumerate() {
                        let ly = first_line_y - (li as f64 * line_h);
                        ctx.canvas.draw_string(PdfFont::HelveticaBold, font_sz, cols.x_col4 + 4.0, ly, line);
                        if doc_url.is_some() {
                            let lw = ctx.canvas.string_width(PdfFont::HelveticaBold, font_sz, line);
                            ctx.canvas.set_stroke_color(PdfColor::hex("#1d4ed8"));
                            ctx.canvas.set_line_width(0.4);
                            ctx.canvas.line(cols.x_col4 + 4.0, ly - 1.5, cols.x_col4 + 4.0 + lw, ly - 1.5);
                        }
                    }
                    if let Some(u) = &doc_url {
                        ctx.canvas.add_link_annotation(cols.x_col4 + 2.0, ry + 2.0, cols.w_col4 - 4.0, row_h - 4.0, u);
                    }
                } else {
                    // Col 2: Type
                    ctx.canvas.set_fill_color(type_color);
                    ctx.canvas.draw_string(PdfFont::HelveticaBold, 7.0, cols.x_col2 + 4.0, first_line_y, type_label);
                    // Col 3: Clickable Reference
                    ctx.canvas.set_fill_color(PdfColor::hex(if doc_url.is_some() { "#1d4ed8" } else { "#0f172a" }));
                    for (li, line) in ref_lines.iter().enumerate() {
                        let ly = first_line_y - (li as f64 * line_h);
                        ctx.canvas.draw_string(PdfFont::HelveticaBold, font_sz, cols.x_col3 + 4.0, ly, line);
                        if doc_url.is_some() {
                            let lw = ctx.canvas.string_width(PdfFont::HelveticaBold, font_sz, line);
                            ctx.canvas.set_stroke_color(PdfColor::hex("#1d4ed8"));
                            ctx.canvas.set_line_width(0.4);
                            ctx.canvas.line(cols.x_col3 + 4.0, ly - 1.5, cols.x_col3 + 4.0 + lw, ly - 1.5);
                        }
                    }
                    if let Some(u) = &doc_url {
                        ctx.canvas.add_link_annotation(cols.x_col3 + 2.0, ry + 2.0, cols.w_col3 - 4.0, row_h - 4.0, u);
                    }
                    // Col 4: Settlement / Age
                    ctx.canvas.set_fill_color(PdfColor::hex("#475569"));
                    for (li, line) in col4_lines.iter().enumerate() {
                        ctx.canvas.draw_string(PdfFont::Helvetica, 6.6, cols.x_col4 + 4.0, first_line_y - (li as f64 * line_h), line);
                    }
                }

                // Debit / Credit / Running Balance
                if row.debit > 0.004 {
                    ctx.canvas.set_fill_color(PdfColor::hex("#0f172a"));
                    ctx.canvas.draw_right_string(PdfFont::Helvetica, 7.8, cols.x_debit + cols.w_debit - 4.0, first_line_y, &format_money_indian(row.debit));
                } else {
                    ctx.canvas.set_fill_color(PdfColor::hex("#94a3b8"));
                    ctx.canvas.draw_right_string(PdfFont::Helvetica, 7.8, cols.x_debit + cols.w_debit - 4.0, first_line_y, "-");
                }

                if row.credit > 0.004 {
                    ctx.canvas.set_fill_color(PdfColor::hex("#047857"));
                    ctx.canvas.draw_right_string(PdfFont::HelveticaBold, 7.8, cols.x_credit + cols.w_credit - 4.0, first_line_y, &format_money_indian(row.credit));
                } else {
                    ctx.canvas.set_fill_color(PdfColor::hex("#94a3b8"));
                    ctx.canvas.draw_right_string(PdfFont::Helvetica, 7.8, cols.x_credit + cols.w_credit - 4.0, first_line_y, "-");
                }

                ctx.canvas.set_fill_color(PdfColor::hex("#0f172a"));
                ctx.canvas.draw_right_string(PdfFont::HelveticaBold, 7.8, cols.x_bal + cols.w_bal - 4.0, first_line_y, &format_money_indian(row.running_balance));

                ctx.cur_y = ry;
                ctx.mark_used();
            }
        }
    }

    // GRAND TOTALS FOOTER ROW AT END OF TABLE (Classic subtle #f3f4f6 tint + crisp double bottom rule)
    ctx.ensure_space(68.0, Some(include_customer_col));
    let tot_h = 24.0;
    let tot_y = ctx.cur_y - tot_h;

    ctx.canvas.set_fill_color(PdfColor::hex("#f3f4f6"));
    ctx.canvas.rect(MARGIN_X, tot_y, CONTENT_W, tot_h, false, true);
    ctx.canvas.set_stroke_color(PdfColor::hex("#111827"));
    ctx.canvas.set_line_width(1.0);
    ctx.canvas.line(MARGIN_X, tot_y + tot_h, MARGIN_X + CONTENT_W, tot_y + tot_h);
    // Double bottom rule
    ctx.canvas.set_line_width(1.1);
    ctx.canvas.line(MARGIN_X, tot_y, MARGIN_X + CONTENT_W, tot_y);
    ctx.canvas.set_line_width(0.5);
    ctx.canvas.line(MARGIN_X, tot_y - 2.4, MARGIN_X + CONTENT_W, tot_y - 2.4);

    let ty = tot_y + 8.5;
    ctx.canvas.set_fill_color(PdfColor::hex("#0f172a"));
    ctx.canvas.draw_spaced_string(
        PdfFont::HelveticaBold,
        7.0,
        MARGIN_X + 6.0,
        ty,
        &format!("GRAND TOTALS ({} TRANSACTIONS)", total_tx_count),
        0.5,
    );
    ctx.canvas.draw_right_string(PdfFont::HelveticaBold, 8.0, cols.x_debit + cols.w_debit - 4.0, ty, &format_money_indian(period_debit));
    ctx.canvas.set_fill_color(PdfColor::hex("#047857"));
    ctx.canvas.draw_right_string(PdfFont::HelveticaBold, 8.0, cols.x_credit + cols.w_credit - 4.0, ty, &format_money_indian(period_credit));
    ctx.canvas.set_fill_color(PdfColor::hex(if closing_balance > 0.01 { "#991b1b" } else { "#047857" }));
    ctx.canvas.draw_right_string(PdfFont::TimesBold, 9.2, cols.x_bal + cols.w_bal - 4.0, ty, &format_money_indian(closing_balance));

    // Hairline Editorial Reconciliation Strip directly below Grand Totals (white paper, no fill!)
    let rec_h = 24.0;
    let rec_y = tot_y - 9.0 - rec_h;
    ctx.canvas.set_fill_color(PdfColor::WHITE);
    ctx.canvas.set_stroke_color(PdfColor::hex("#cbd5e1"));
    ctx.canvas.set_line_width(0.55);
    ctx.canvas.round_rect(MARGIN_X, rec_y, CONTENT_W, rec_h, 2.5, true, true);
    ctx.canvas.set_fill_color(PdfColor::hex("#475569"));
    ctx.canvas.draw_spaced_string(PdfFont::HelveticaBold, 6.2, MARGIN_X + 10.0, rec_y + 9.0, "RECONCILIATION:", 0.6);
    ctx.canvas.set_fill_color(PdfColor::hex("#0f172a"));
    ctx.canvas.draw_string(
        PdfFont::TimesRoman,
        8.2,
        MARGIN_X + 86.0,
        rec_y + 8.5,
        &format!(
            "Opening/B.F. {}   +   Sales {}   -   Payments {}   =   Closing {}",
            format_rs(brought_forward),
            format_rs(period_debit),
            format_rs(period_credit),
            format_rs(closing_balance)
        ),
    );

    ctx.cur_y = rec_y - 10.0;
    ctx.mark_used();
}

fn draw_directory_table(ctx: &mut RenderContext, customers: &[ComputedCustomerData], base_url: &str) {
    let draw_dir_hdr = |c: &mut RenderContext| {
        let h = 21.0;
        let y = c.cur_y - h;
        c.canvas.set_fill_color(PdfColor::hex("#f3f4f6"));
        c.canvas.rect(MARGIN_X, y, CONTENT_W, h, false, true);
        c.canvas.set_stroke_color(PdfColor::hex("#111827"));
        c.canvas.set_line_width(1.0);
        c.canvas.line(MARGIN_X, y + h, MARGIN_X + CONTENT_W, y + h);
        c.canvas.set_line_width(0.75);
        c.canvas.line(MARGIN_X, y, MARGIN_X + CONTENT_W, y);

        let ty = y + 7.5;
        c.canvas.set_fill_color(PdfColor::hex("#374151"));
        c.canvas.draw_spaced_string(PdfFont::HelveticaBold, 6.3, MARGIN_X + 4.0, ty, "CUSTOMER (CLICK TO JUMP)", 0.5);
        c.canvas.draw_right_spaced_string(PdfFont::HelveticaBold, 6.3, MARGIN_X + 245.0, ty, "OPENING", 0.5);
        c.canvas.draw_right_spaced_string(PdfFont::HelveticaBold, 6.3, MARGIN_X + 318.0, ty, "BILLED", 0.5);
        c.canvas.draw_right_spaced_string(PdfFont::HelveticaBold, 6.3, MARGIN_X + 391.0, ty, "COLLECTED", 0.5);
        c.canvas.draw_right_spaced_string(PdfFont::HelveticaBold, 6.3, MARGIN_X + 472.0, ty, "BALANCE DUE", 0.5);
        c.canvas.draw_right_spaced_string(PdfFont::HelveticaBold, 6.3, MARGIN_X + CONTENT_W - 4.0, ty, "PORTAL", 0.5);
        c.cur_y = y;
        c.mark_used();
    };

    ctx.ensure_space(48.0, None);
    ctx.canvas.set_fill_color(PdfColor::hex("#0f172a"));
    ctx.canvas.draw_spaced_string(PdfFont::HelveticaBold, 7.2, MARGIN_X, ctx.cur_y - 4.0, "CUSTOMER DIRECTORY & QUICK NAVIGATION", 0.8);
    ctx.cur_y -= 14.0;
    draw_dir_hdr(ctx);

    let mut tot_open = 0.0;
    let mut tot_bill = 0.0;
    let mut tot_coll = 0.0;
    let mut tot_due = 0.0;

    for (_idx, cust) in customers.iter().enumerate() {
        tot_open += cust.opening_balance;
        tot_bill += cust.total_billed;
        tot_coll += cust.total_collected;
        tot_due += cust.closing_balance;

        let name_clean = sanitize_ascii(&cust.input.name);
        let name_lines = ctx.canvas.wrap_text(PdfFont::HelveticaBold, 7.6, &name_clean, 174.0);
        let row_h = (name_lines.len().max(1) as f64 * 9.5 + 9.0).max(20.0);

        if ctx.cur_y - row_h < BOTTOM_LIMIT_Y {
            ctx.start_new_page(true);
            draw_dir_hdr(ctx);
        }
        let ry = ctx.cur_y - row_h;

        ctx.canvas.set_stroke_color(PdfColor::hex("#e2e8f0"));
        ctx.canvas.set_line_width(0.35);
        ctx.canvas.line(MARGIN_X, ry, MARGIN_X + CONTENT_W, ry);

        let first_y = ry + row_h - 12.0;
        ctx.canvas.set_fill_color(PdfColor::hex("#1d4ed8"));
        for (li, line) in name_lines.iter().enumerate() {
            let ly = first_y - (li as f64 * 9.5);
            ctx.canvas.draw_string(PdfFont::HelveticaBold, 7.6, MARGIN_X + 4.0, ly, line);
            let lw = ctx.canvas.string_width(PdfFont::HelveticaBold, 7.6, line);
            ctx.canvas.set_stroke_color(PdfColor::hex("#1d4ed8"));
            ctx.canvas.set_line_width(0.4);
            ctx.canvas.line(MARGIN_X + 4.0, ly - 1.5, MARGIN_X + 4.0 + lw, ly - 1.5);
        }
        ctx.add_pending_goto(MARGIN_X + 2.0, ry + 2.0, 178.0, row_h - 4.0, format!("cust-{}", cust.input.id));

        ctx.canvas.set_fill_color(PdfColor::hex("#475569"));
        ctx.canvas.draw_right_string(PdfFont::Helvetica, 7.6, MARGIN_X + 245.0, first_y, &format_money_indian(cust.opening_balance));
        ctx.canvas.set_fill_color(PdfColor::hex("#0f172a"));
        ctx.canvas.draw_right_string(PdfFont::Helvetica, 7.6, MARGIN_X + 318.0, first_y, &format_money_indian(cust.total_billed));
        ctx.canvas.set_fill_color(PdfColor::hex("#047857"));
        ctx.canvas.draw_right_string(PdfFont::Helvetica, 7.6, MARGIN_X + 391.0, first_y, &format_money_indian(cust.total_collected));
        ctx.canvas.set_fill_color(PdfColor::hex(if cust.closing_balance > 0.01 { "#b91c1c" } else { "#047857" }));
        ctx.canvas.draw_right_string(PdfFont::HelveticaBold, 7.8, MARGIN_X + 472.0, first_y, &format_money_indian(cust.closing_balance));

        if !base_url.is_empty() && !cust.input.ledger_token.is_empty() {
            let url = format!("{}/ledger/{}", base_url.trim_end_matches('/'), cust.input.ledger_token);
            ctx.canvas.set_fill_color(PdfColor::hex("#1d4ed8"));
            ctx.canvas.draw_right_string(PdfFont::HelveticaBold, 7.2, MARGIN_X + CONTENT_W - 4.0, first_y, "OPEN >");
            ctx.canvas.add_link_annotation(MARGIN_X + 478.0, ry + 2.0, CONTENT_W - 480.0, row_h - 4.0, &url);
        } else {
            ctx.canvas.set_fill_color(PdfColor::hex("#94a3b8"));
            ctx.canvas.draw_right_string(PdfFont::Helvetica, 7.2, MARGIN_X + CONTENT_W - 4.0, first_y, "-");
        }

        ctx.cur_y = ry;
        ctx.mark_used();
    }

    // Directory Grand Totals Row (Subtle #f3f4f6 tint + double bottom rule)
    ctx.ensure_space(28.0, None);
    let tot_h = 22.0;
    let tot_y = ctx.cur_y - tot_h;
    ctx.canvas.set_fill_color(PdfColor::hex("#f3f4f6"));
    ctx.canvas.rect(MARGIN_X, tot_y, CONTENT_W, tot_h, false, true);
    ctx.canvas.set_stroke_color(PdfColor::hex("#111827"));
    ctx.canvas.set_line_width(1.0);
    ctx.canvas.line(MARGIN_X, tot_y + tot_h, MARGIN_X + CONTENT_W, tot_y + tot_h);
    ctx.canvas.line(MARGIN_X, tot_y, MARGIN_X + CONTENT_W, tot_y);
    ctx.canvas.set_line_width(0.5);
    ctx.canvas.line(MARGIN_X, tot_y - 2.4, MARGIN_X + CONTENT_W, tot_y - 2.4);

    let ty = tot_y + 7.5;
    ctx.canvas.set_fill_color(PdfColor::hex("#0f172a"));
    ctx.canvas.draw_spaced_string(PdfFont::HelveticaBold, 6.8, MARGIN_X + 4.0, ty, &format!("TOTAL ({} ACCOUNTS)", customers.len()), 0.5);
    ctx.canvas.draw_right_string(PdfFont::HelveticaBold, 7.6, MARGIN_X + 245.0, ty, &format_money_indian(tot_open));
    ctx.canvas.draw_right_string(PdfFont::HelveticaBold, 7.6, MARGIN_X + 318.0, ty, &format_money_indian(tot_bill));
    ctx.canvas.set_fill_color(PdfColor::hex("#047857"));
    ctx.canvas.draw_right_string(PdfFont::HelveticaBold, 7.6, MARGIN_X + 391.0, ty, &format_money_indian(tot_coll));
    ctx.canvas.set_fill_color(PdfColor::hex(if tot_due > 0.01 { "#991b1b" } else { "#047857" }));
    ctx.canvas.draw_right_string(PdfFont::TimesBold, 8.8, MARGIN_X + 472.0, ty, &format_money_indian(tot_due));

    ctx.cur_y = tot_y - 12.0;
    ctx.mark_used();
}

fn render_separate_customer_sections(
    ctx: &mut RenderContext,
    customers: &[ComputedCustomerData],
    req: &LedgerPdfRequest,
    parent_outline: Option<usize>,
) {
    let base_url = req.base_url.as_str();
    let period_filter = resolve_period_label(req, civil_from_days(req.current_date_days));

    for cust in customers {
        // Guarded new page: never produces blank pages!
        ctx.start_new_page(false);
        let cust_key = format!("cust-{}", cust.input.id);
        ctx.register_target(cust_key, ctx.cur_y);
        let cust_outline = Some(ctx.canvas.add_outline(&truncate_ascii(&cust.input.name, 42), ctx.current_page(), ctx.cur_y, parent_outline));

        draw_customer_identity_card(ctx, cust, base_url);

        draw_kpi_cards(
            ctx,
            &[
                KpiCardItem {
                    label: "OPENING BALANCE".to_string(),
                    value: format_rs(cust.opening_balance),
                    sub: "Initial Balance".to_string(),
                    accent_hex: "#475569",
                    bg_hex: "#ffffff",
                    val_hex: "#0f172a",
                },
                KpiCardItem {
                    label: "TOTAL BILLED".to_string(),
                    value: format_rs(cust.total_billed),
                    sub: format!("{} Invoices", cust.input.bills.len()),
                    accent_hex: "#1d4ed8",
                    bg_hex: "#ffffff",
                    val_hex: "#0f172a",
                },
                KpiCardItem {
                    label: "PAYMENTS & CREDITS".to_string(),
                    value: format_rs(cust.total_collected),
                    sub: format!("{} Receipts ({}%)", cust.input.payments.len(), cust.paid_percent),
                    accent_hex: "#059669",
                    bg_hex: "#ffffff",
                    val_hex: "#047857",
                },
                KpiCardItem {
                    label: "CLOSING BALANCE DUE".to_string(),
                    value: format_rs(cust.closing_balance.abs()) + if cust.closing_balance < -0.004 { " CR" } else { "" },
                    sub: if cust.closing_balance > 0.01 { "Payable" } else { "Settled" }.to_string(),
                    accent_hex: if cust.closing_balance > 0.01 { "#dc2626" } else { "#059669" },
                    bg_hex: if cust.closing_balance > 0.01 { "#fef2f2" } else { "#ecfdf5" },
                    val_hex: if cust.closing_balance > 0.01 { "#b91c1c" } else { "#047857" },
                },
            ],
        );

        draw_single_customer_visual_strip(ctx, cust);

        let dest_prefix = format!("c{}-", cust.input.id);
        draw_quick_jump_index(ctx, &cust.year_groups, &dest_prefix);

        let open_lbl = if period_filter == "All Time" { "Opening Balance" } else { "Balance Brought Forward" };
        draw_statement_rows_and_totals(
            ctx,
            &cust.year_groups,
            cust.brought_forward,
            open_lbl,
            cust.period_bills_total,
            cust.period_pmts_total,
            cust.closing_balance,
            cust.period_tx_count,
            base_url,
            cust_outline,
            &dest_prefix,
            false,
            &cust.input.ledger_token,
        );
    }
}

pub fn render_ledger_pdf(req: &LedgerPdfRequest) -> Result<Vec<u8>, String> {
    let now_days = if req.current_date_days > 0 {
        req.current_date_days
    } else {
        20800 // ~2026-12-13 fallback
    };
    let now_ymd = civil_from_days(now_days);
    let period_filter_label = resolve_period_label(req, now_ymd);
    let company_name = req
        .app_settings
        .get("company_name")
        .map(String::as_str)
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("UTKAL CHEMICAL AUSHADHALAYA");

    let computed: Vec<ComputedCustomerData> = req
        .customers
        .iter()
        .map(|c| compute_customer_data(c, req, now_days, now_ymd))
        .collect();

    let is_single = req.scope.eq_ignore_ascii_case("single") || computed.len() == 1 && !req.scope.eq_ignore_ascii_case("all");
    let all_mode = match req.mode.to_ascii_lowercase().as_str() {
        "separate" => "separate",
        "both" => "both",
        _ => "consolidated",
    };

    let cont_title = if is_single {
        let cname = computed.first().map(|c| c.input.name.as_str()).unwrap_or("Customer");
        format!("{} - Statement of Account ({})", company_name, cname)
    } else {
        format!("{} - All Customers Ledger ({})", company_name, all_mode.to_ascii_uppercase())
    };

    let mut ctx = RenderContext::new(cont_title);
    ctx.register_target("doc-top".to_string(), TOP_START_Y);

    let single_portal_url: Option<String> = if is_single {
        computed.first().and_then(|c| {
            if !req.base_url.is_empty() && !c.input.ledger_token.is_empty() {
                Some(format!("{}/ledger/{}", req.base_url.trim_end_matches('/'), c.input.ledger_token))
            } else {
                None
            }
        })
    } else {
        None
    };

    if is_single {
        let cust = computed.first().ok_or_else(|| "Customer data is required".to_string())?;
        let from_str = req
            .period_from
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .map(format_date_str)
            .unwrap_or_else(|| cust.earliest_ymd.map(format_ymd).unwrap_or_else(|| "Account Opening".to_string()));
        let to_str = req
            .period_to
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .map(format_date_str)
            .unwrap_or_else(|| cust.latest_ymd.map(format_ymd).unwrap_or_else(|| format_ymd(now_ymd)));

        let badge = if cust.closing_balance > 0.01 {
            ("BALANCE DUE", "#fee2e2", "#991b1b")
        } else if cust.closing_balance < -0.01 {
            ("ADVANCE CREDIT", "#dbeafe", "#1e40af")
        } else {
            ("ACCOUNT SETTLED", "#d1fae5", "#065f46")
        };

        ctx.canvas.add_outline("Account Summary & Analytics", 0, TOP_START_Y, None);
        draw_masthead(&mut ctx, req, "Customer Statement of Account", &from_str, &to_str, &period_filter_label, badge);
        draw_customer_identity_card(&mut ctx, cust, &req.base_url);

        draw_kpi_cards(
            &mut ctx,
            &[
                KpiCardItem {
                    label: "OPENING BALANCE".to_string(),
                    value: format_rs(cust.opening_balance),
                    sub: "Brought Forward".to_string(),
                    accent_hex: "#475569",
                    bg_hex: "#ffffff",
                    val_hex: "#0f172a",
                },
                KpiCardItem {
                    label: "TOTAL BILLED".to_string(),
                    value: format_rs(cust.total_billed),
                    sub: format!("{} Invoices", cust.input.bills.len()),
                    accent_hex: "#1d4ed8",
                    bg_hex: "#ffffff",
                    val_hex: "#0f172a",
                },
                KpiCardItem {
                    label: "PAYMENTS & CREDITS".to_string(),
                    value: format_rs(cust.total_collected),
                    sub: format!("{} Receipts ({}%)", cust.input.payments.len(), cust.paid_percent),
                    accent_hex: "#059669",
                    bg_hex: "#ffffff",
                    val_hex: "#047857",
                },
                KpiCardItem {
                    label: "NET BALANCE DUE".to_string(),
                    value: format_rs(cust.closing_balance.abs()) + if cust.closing_balance < -0.004 { " CR" } else { "" },
                    sub: if cust.closing_balance > 0.01 { "Outstanding" } else { "Clear" }.to_string(),
                    accent_hex: if cust.closing_balance > 0.01 { "#dc2626" } else { "#059669" },
                    bg_hex: if cust.closing_balance > 0.01 { "#fef2f2" } else { "#ecfdf5" },
                    val_hex: if cust.closing_balance > 0.01 { "#b91c1c" } else { "#047857" },
                },
            ],
        );

        draw_single_customer_visual_strip(&mut ctx, cust);
        draw_quick_jump_index(&mut ctx, &cust.year_groups, "");

        let stmt_outline = Some(ctx.canvas.add_outline("Statement Timeline", ctx.current_page(), ctx.cur_y, None));
        let open_lbl = if period_filter_label == "All Time" { "Opening Balance" } else { "Balance Brought Forward" };
        draw_statement_rows_and_totals(
            &mut ctx,
            &cust.year_groups,
            cust.brought_forward,
            open_lbl,
            cust.period_bills_total,
            cust.period_pmts_total,
            cust.closing_balance,
            cust.period_tx_count,
            &req.base_url,
            stmt_outline,
            "",
            false,
            &cust.input.ledger_token,
        );
    } else {
        // ALL CUSTOMERS MODE (consolidated | separate | both)
        let mut all_txs: Vec<ProcessedTx> = Vec::new();
        let mut total_opening = 0.0;
        let mut total_billed_all = 0.0;
        let mut total_collected_all = 0.0;
        let mut total_closing = 0.0;

        for c in &computed {
            total_opening += c.opening_balance;
            total_billed_all += c.total_billed;
            total_collected_all += c.total_collected;
            total_closing += c.closing_balance;
            all_txs.extend(c.visible_rows.iter().cloned());
        }
        all_txs.sort_by_key(|t| (t.date_days, matches!(t.kind, TxKind::Payment | TxKind::CreditNote)));

        // Recompute combined running balance across all customers for consolidated chronological list
        let mut comb_running = total_opening;
        let mut period_debit_all = 0.0;
        let mut period_credit_all = 0.0;
        for t in &mut all_txs {
            match t.kind {
                TxKind::Invoice => {
                    comb_running = round2(comb_running + t.debit);
                    period_debit_all = round2(period_debit_all + t.debit);
                }
                TxKind::Payment | TxKind::CreditNote => {
                    comb_running = round2(comb_running - t.credit);
                    period_credit_all = round2(period_credit_all + t.credit);
                }
            }
            t.running_balance = comb_running;
        }
        let earliest_all = all_txs.first().map(|r| r.ymd);
        let latest_all = all_txs.last().map(|r| r.ymd);

        let from_str = req
            .period_from
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .map(format_date_str)
            .unwrap_or_else(|| earliest_all.map(format_ymd).unwrap_or_else(|| "Inception".to_string()));
        let to_str = req
            .period_to
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .map(format_date_str)
            .unwrap_or_else(|| latest_all.map(format_ymd).unwrap_or_else(|| format_ymd(now_ymd)));

        let subtitle = match all_mode {
            "separate" => "All Customers - Customer-Wise Statements",
            "both" => "All Customers - Consolidated & Individual Edition",
            _ => "All Customers - Consolidated Master Ledger",
        };
        let badge_lbl = format!("{} ACTIVE ACCOUNTS", computed.len());
        let badge = (badge_lbl.as_str(), "#e0f2fe", "#075985");

        ctx.canvas.add_outline("Executive Summary & Charts", 0, TOP_START_Y, None);
        draw_masthead(&mut ctx, req, subtitle, &from_str, &to_str, &period_filter_label, badge);

        let total_with_open = total_billed_all + total_opening.max(0.0);
        let firm_coll_pct = if total_with_open > 0.01 {
            (((total_with_open - total_closing).max(0.0) / total_with_open) * 100.0).round().clamp(0.0, 100.0) as i64
        } else {
            100
        };

        draw_kpi_cards(
            &mut ctx,
            &[
                KpiCardItem {
                    label: "ACTIVE CUSTOMERS".to_string(),
                    value: format!("{}", computed.len()),
                    sub: format!("Opening: {}", format_rs(total_opening)),
                    accent_hex: "#475569",
                    bg_hex: "#ffffff",
                    val_hex: "#0f172a",
                },
                KpiCardItem {
                    label: "TOTAL BILLED".to_string(),
                    value: format_rs(total_billed_all),
                    sub: "Gross Sales".to_string(),
                    accent_hex: "#1d4ed8",
                    bg_hex: "#ffffff",
                    val_hex: "#0f172a",
                },
                KpiCardItem {
                    label: "TOTAL COLLECTED".to_string(),
                    value: format_rs(total_collected_all),
                    sub: format!("Collection Rate: {}%", firm_coll_pct),
                    accent_hex: "#059669",
                    bg_hex: "#ffffff",
                    val_hex: "#047857",
                },
                KpiCardItem {
                    label: "NET OUTSTANDING".to_string(),
                    value: format_rs(total_closing),
                    sub: "Across All Accounts".to_string(),
                    accent_hex: if total_closing > 0.01 { "#dc2626" } else { "#059669" },
                    bg_hex: if total_closing > 0.01 { "#fef2f2" } else { "#ecfdf5" },
                    val_hex: if total_closing > 0.01 { "#b91c1c" } else { "#047857" },
                },
            ],
        );

        draw_all_customers_visual_strip(&mut ctx, &computed, &all_txs);

        if all_mode == "consolidated" || all_mode == "both" {
            let master_outline = Some(ctx.canvas.add_outline(
                if all_mode == "both" { "Part 1: Consolidated Master List" } else { "Consolidated Master Ledger" },
                ctx.current_page(),
                ctx.cur_y,
                None,
            ));
            if all_mode == "both" {
                ctx.ensure_space(24.0, None);
                ctx.canvas.set_fill_color(PdfColor::hex("#0f172a"));
                ctx.canvas.draw_string(PdfFont::HelveticaBold, 9.0, MARGIN_X, ctx.cur_y - 4.0, "PART 1 - CONSOLIDATED CHRONOLOGICAL LEDGER");
                ctx.cur_y -= 16.0;
                ctx.mark_used();
            }

            let all_years = group_by_year_and_month(&all_txs, total_opening);
            draw_quick_jump_index(&mut ctx, &all_years, "all-");
            let open_lbl = if period_filter_label == "All Time" { "Combined Opening Balance" } else { "Combined Brought Forward" };
            draw_statement_rows_and_totals(
                &mut ctx,
                &all_years,
                total_opening,
                open_lbl,
                period_debit_all,
                period_credit_all,
                comb_running,
                all_txs.len(),
                &req.base_url,
                master_outline,
                "all-",
                true,
                "",
            );
        }

        if all_mode == "separate" || all_mode == "both" {
            if all_mode == "both" {
                ctx.start_new_page(false);
                ctx.canvas.set_fill_color(PdfColor::hex("#0f172a"));
                ctx.canvas.draw_string(PdfFont::HelveticaBold, 9.5, MARGIN_X, ctx.cur_y - 4.0, "PART 2 - CUSTOMER DIRECTORY & INDIVIDUAL STATEMENTS");
                ctx.cur_y -= 18.0;
                ctx.mark_used();
            }

            ctx.canvas.add_outline(
                if all_mode == "both" { "Part 2: Customer Directory" } else { "Customer Directory" },
                ctx.current_page(),
                ctx.cur_y,
                None,
            );
            draw_directory_table(&mut ctx, &computed, &req.base_url);

            let sep_outline = Some(ctx.canvas.add_outline(
                if all_mode == "both" { "Part 2: Customer-Wise Statements" } else { "Customer-Wise Statements" },
                ctx.current_page(),
                ctx.cur_y,
                None,
            ));
            render_separate_customer_sections(&mut ctx, &computed, req, sep_outline);
        }
    }

    // Resolve all deferred internal /GoTo links to exact target coordinates!
    for pg in ctx.pending_gotos {
        if let Some(&(target_page, target_y)) = ctx.targets.get(&pg.target_key) {
            ctx.canvas.add_goto_on_page(pg.src_page, pg.x, pg.y, pg.w, pg.h, target_page, target_y);
        }
    }

    // Stamp uniform Page X of Y + Portal + Top footers across every page
    let portal_footer_url = single_portal_url.clone();
    let comp_footer_name = company_name.to_string();
    ctx.canvas.stamp_pages(|canvas, page_idx, total_pages| {
        canvas.set_stroke_color(PdfColor::hex("#cbd5e1"));
        canvas.set_line_width(0.6);
        canvas.line(MARGIN_X, 38.0, PAGE_W - MARGIN_X, 38.0);

        canvas.set_fill_color(PdfColor::hex("#64748b"));
        canvas.draw_string(
            PdfFont::Helvetica,
            7.0,
            MARGIN_X,
            24.0,
            &truncate_ascii(&format!("{} | Interactive Statement of Account", comp_footer_name), 64),
        );

        if let Some(p_url) = &portal_footer_url {
            let p_lbl = "Open Live Portal >";
            let pw = canvas.string_width(PdfFont::HelveticaBold, 7.2, p_lbl);
            let px = (PAGE_W - pw) / 2.0 + 18.0;
            canvas.set_fill_color(PdfColor::hex("#1d4ed8"));
            canvas.draw_string(PdfFont::HelveticaBold, 7.2, px, 24.0, p_lbl);
            canvas.set_stroke_color(PdfColor::hex("#1d4ed8"));
            canvas.set_line_width(0.4);
            canvas.line(px, 22.5, px + pw, 22.5);
            canvas.add_link_annotation(px - 2.0, 20.0, pw + 4.0, 12.0, p_url);
        }

        let top_lbl = "Top";
        let top_w = canvas.string_width(PdfFont::HelveticaBold, 7.2, top_lbl);
        let pg_str = format!("Page {} of {}  |  ", page_idx + 1, total_pages);
        let pg_w = canvas.string_width(PdfFont::Helvetica, 7.2, &pg_str);
        let right_edge = PAGE_W - MARGIN_X;
        let top_x = right_edge - top_w;
        let pg_x = top_x - pg_w;

        canvas.set_fill_color(PdfColor::hex("#64748b"));
        canvas.draw_string(PdfFont::Helvetica, 7.2, pg_x, 24.0, &pg_str);
        canvas.set_fill_color(PdfColor::hex("#1d4ed8"));
        canvas.draw_string(PdfFont::HelveticaBold, 7.2, top_x, 24.0, top_lbl);
        canvas.set_stroke_color(PdfColor::hex("#1d4ed8"));
        canvas.set_line_width(0.4);
        canvas.line(top_x, 22.5, top_x + top_w, 22.5);
        canvas.add_goto_annotation(top_x - 2.0, 20.0, top_w + 4.0, 12.0, 0, TOP_START_Y);
    });

    Ok(ctx.canvas.build_pdf())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_customer(id: &str, name: &str, count: usize, start_year: i64) -> LedgerCustomerInput {
        let mut bills = Vec::new();
        let mut payments = Vec::new();
        for i in 0..count {
            let yr = start_year + (i as i64 / 6);
            let mo = (i % 12) + 1;
            let amt = 1500.0 + (i as f64) * 320.0;
            bills.push(LedgerBillInput {
                id: format!("b{}_{}", id, i + 1),
                invoice_no: format!("INV-{}-{:03}", yr, i + 1),
                date: format!("{}-{:02}-10", yr, mo),
                due_date: None,
                amount: amt,
            });
            if i % 2 == 0 {
                payments.push(LedgerPaymentInput {
                    id: format!("p{}_{}", id, i + 1),
                    reference_no: format!("PMT-{}-{:03}", yr, i + 1),
                    date: format!("{}-{:02}-15", yr, mo),
                    amount: amt - 150.0,
                    is_credit_note: false,
                    payment_medium: Some("UPI".to_string()),
                });
            }
        }
        LedgerCustomerInput {
            id: id.to_string(),
            name: name.to_string(),
            phone: "9876543210".to_string(),
            email: "test@example.com".to_string(),
            address: "Station Road, Cuttack, Odisha".to_string(),
            gstin: "21ABCDE1234F1Z5".to_string(),
            ledger_token: format!("tok_{}", id),
            opening_balance: 2500.0,
            bills,
            payments,
        }
    }

    #[test]
    fn renders_single_and_all_customer_modes_without_blank_pages() {
        let mut settings = HashMap::new();
        settings.insert("company_name".to_string(), "UTKAL CHEMICAL AUSHADHALAYA".to_string());

        let customers = vec![
            sample_customer("1", "Shri Jagannath Ayurvedic & Wholesale Medical Distributors Pvt Ltd (Main Branch)", 26, 2024),
            sample_customer("2", "Balaji Medical Store", 12, 2025),
            sample_customer("3", "Zero Bills Opening Carryover Account", 0, 2026),
            sample_customer("4", "Delta Surgical & Chemists", 18, 2025),
        ];

        // 1. Single Customer
        let req_single = LedgerPdfRequest {
            scope: "single".to_string(),
            mode: "consolidated".to_string(),
            period_label: "All Time".to_string(),
            period_from: None,
            period_to: None,
            generated_at: "13 Dec 2026".to_string(),
            base_url: "https://mac.faizal.uk".to_string(),
            time_filter: "all".to_string(),
            custom_month: String::new(),
            custom_year: String::new(),
            search: String::new(),
            current_date_days: 20800,
            app_settings: settings.clone(),
            customers: vec![customers[0].clone()],
        };
        let pdf_single = render_ledger_pdf(&req_single).expect("single pdf");
        let s_txt = String::from_utf8_lossy(&pdf_single);
        assert!(s_txt.starts_with("%PDF-1.4"));
        assert!(s_txt.contains("GRAND TOTALS \\(39 TRANSACTIONS\\)"));
        assert!(s_txt.contains("STATEMENT PERIOD \\(FROM - TO\\)"));
        assert!(s_txt.contains("/Subtype /Link"));
        assert!(s_txt.contains("/Dest ["));
        assert!(s_txt.contains("/Type /Outlines"));

        // 2. All Customers (consolidated, separate, both)
        for m in ["consolidated", "separate", "both"] {
            let req_all = LedgerPdfRequest {
                scope: "all".to_string(),
                mode: m.to_string(),
                period_label: "All Time".to_string(),
                period_from: None,
                period_to: None,
                generated_at: "13 Dec 2026".to_string(),
                base_url: "https://mac.faizal.uk".to_string(),
                time_filter: "all".to_string(),
                custom_month: String::new(),
                custom_year: String::new(),
                search: String::new(),
                current_date_days: 20800,
                app_settings: settings.clone(),
                customers: customers.clone(),
            };
            let bytes = render_ledger_pdf(&req_all).expect("all pdf");
            let txt = String::from_utf8_lossy(&bytes);
            assert!(txt.starts_with("%PDF-1.4"));
            assert!(txt.contains("GRAND TOTALS"));
            // Verify every page has stream content (no empty page streams)
            assert!(!txt.contains("<< /Length 0 >>"));
        }
    }
}
