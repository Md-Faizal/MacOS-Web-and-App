// @ts-nocheck
const log = (typeof window !== 'undefined' && window.MacOSLogger) ? window.MacOSLogger.createScope('Billing:Ledger') : { debug: () => {}, info: () => {}, warn: console.warn.bind(console), error: console.error.bind(console) };

/**
 * LedgerView - Manages billing ledger functionality
 * Handles customer records, bills, payments, and financial tracking
 */

class LedgerView {
  static previewEstimate(billingApp, estimateData) {
    const previewView = Object.create(LedgerView.prototype);
    previewView.billingApp = billingApp;
    return previewView.viewDocument('estimate', estimateData);
  }

  showNotification(message, type = 'info', options = {}) {
    const isError = type === 'error' || type === 'critical';
    const opts = typeof options === 'object' && options !== null ? options : {};
    const duration = opts.duration || (isError ? 8000 : 3500);

    if (this.billingApp?.showNotification) {
      return this.billingApp.showNotification(message, type, duration);
    }
    if (typeof window !== 'undefined' && window.MacOSNotificationManager) {
      return window.MacOSNotificationManager.notify({
        app: 'Billing',
        title: opts.title || 'Ledger',
        message: message,
        type: type,
        duration: duration,
        ...opts
      });
    }
    if (typeof window !== 'undefined' && window.showNotification) {
      return window.showNotification(message, type, { app: 'Billing', title: opts.title || 'Ledger', duration: duration, ...opts });
    }
  }

  constructor(billingApp) {
    this.billingApp = billingApp;
    this.viewContainer = billingApp.viewContainer;
    window.currentLedgerView = this;
    
    // Don't cache billingData - always reference it from billingApp
    
    this.pollingInterval = null;
    this.updatedCustomerIds = new Set();
    this.oldLedgerSnapshot = null;

    if (typeof window !== 'undefined' && window.CoreDataBus && !this._dataBusUnsub) {
      this._dataBusUnsub = window.CoreDataBus.subscribeDomain('billing:', (data) => {
        log.debug('Reactive trigger received from CoreDataBus in Ledger:', data?.domain, data?.action);
        if (data?.action === 'deleted' && (data?.domain === 'billing:payment' || data?.domain === 'billing:creditnote')) {
          this.removePaymentOptimistically(data?.payload?.id);
        } else if (data?.action === 'created' && (data?.domain === 'billing:payment' || data?.domain === 'billing:creditnote')) {
          this.injectPaymentOptimistically(data?.payload);
        }
        this.syncWithServer(true);
      });
    }
  }

  isWorkerUser() {
    return (window.currentUserData?.role || sessionStorage.getItem('macos_user_role') || localStorage.getItem('macos_user_role')) === 'worker';
  }

  isExcluded(contact) {
    if (!contact) return false;
    return contact.exclude_from_stats === 1 || contact.exclude_from_stats === '1' || contact.exclude_from_stats === true;
  }

  startPolling(interval = 60000) {
    if (this.pollingInterval) {
      clearInterval(this.pollingInterval);
    }
    this.pollingInterval = setInterval(() => this.syncWithServer(), interval);
  }

  stopPolling() {
    if (this.pollingInterval) {
      clearInterval(this.pollingInterval);
      this.pollingInterval = null;
    }
    // Retain real-time CoreDataBus listener permanently so background mutations are captured!
  }

  
  /**
   * ⚡ 0ms Instantaneous Optimistic Payment Card Removal
   */
  removePaymentOptimistically(paymentId) {
    if (!paymentId) return;
    if (this.billingApp?.billingData?.payments) {
      this.billingApp.billingData.payments = this.billingApp.billingData.payments.filter(
        p => String(p.id) !== String(paymentId)
      );
    }
    const elements = document.querySelectorAll(`[data-payment-id="${paymentId}"]`);
    elements.forEach(el => {
      const container = el.closest('.timeline-record') || el.closest('.ledger-table-row') || el;
      container.style.transition = 'all 0.2s ease';
      container.style.opacity = '0';
      container.style.transform = 'scale(0.96)';
      setTimeout(() => container.remove(), 200);
    });
  }

  /**
   * ⚡ 0ms Instantaneous Optimistic Payment Card Injection
   * Renders the new payment card instantly into the active Ledger view without waiting
   * for multi-endpoint network round-trips!
   */
  injectPaymentOptimistically(payment) {
    if (!payment) return;
    log.debug('⚡ Optimistically injecting payment into Ledger in 0ms:', payment);

    // 1. Ensure memory store contains payment
    if (this.billingApp?.billingData) {
      if (!this.billingApp.billingData.payments) this.billingApp.billingData.payments = [];
      const exists = this.billingApp.billingData.payments.some(p => String(p.id) === String(payment.id));
      if (!exists) {
        this.billingApp.billingData.payments.unshift(payment);
      }
    }

    const selectedCustomer = window.currentSelectedCustomer || null;
    const paymentCust = payment.customer_name || payment.customer || '';

    // If viewing all customers OR viewing this specific customer:
    if (!selectedCustomer || selectedCustomer === paymentCust) {
      // Find payments container
      const container = document.getElementById('ledgerPaymentsContainer');
      if (container) {
        // If empty placeholder is shown, clear it
        if (container.innerHTML.includes('NO PAYMENTS') || container.innerHTML.includes('NO TRANSACTIONS')) {
          container.innerHTML = '';
        }

        // Generate card HTML
        const cardHtml = this.renderPaymentRecord(payment);
        
        // Find existing month group or create one at the very top
        const rawDate = new Date(payment.payment_date || payment.date || payment.created_at || Date.now());
        const monthYear = rawDate.toLocaleDateString('en-US', { year: 'numeric', month: 'long' });
        
        // Check if there is already a section with this month
        const monthHeaders = Array.from(container.querySelectorAll('div')).filter(d => d.textContent.includes(monthYear.toUpperCase()));
        if (monthHeaders.length > 0) {
          const targetHeader = monthHeaders[0];
          const wrapper = document.createElement('div');
          wrapper.innerHTML = cardHtml;
          const cardEl = wrapper.firstElementChild;
          if (cardEl) {
            cardEl.style.animation = 'slideIn 0.3s cubic-bezier(0.16, 1, 0.3, 1)';
            targetHeader.insertAdjacentElement('afterend', cardEl);
          }
        } else {
          // Prepend new month group with card
          const groupDiv = document.createElement('div');
          groupDiv.style.marginBottom = '12px';
          groupDiv.innerHTML = `
            <div style="padding: 8px 12px; background: #000000; font-weight: 700; font-size: 11px; color: #ffffff; border-radius: 2px; margin-bottom: 8px; font-family: 'Courier New', monospace; letter-spacing: 0.3px; text-transform: uppercase;">█ ${monthYear}</div>
            ${cardHtml}
          `;
          groupDiv.style.animation = 'slideIn 0.3s cubic-bezier(0.16, 1, 0.3, 1)';
          container.prepend(groupDiv);
        }

        this.attachPaymentRecordListeners(container);
      }

      // Also prepend to unified timeline container if active
      const unifiedContainer = document.getElementById('ledgerUnifiedContainer');
      if (unifiedContainer) {
        if (unifiedContainer.innerHTML.includes('NO TRANSACTIONS')) {
          unifiedContainer.innerHTML = '';
        }
        const unifiedCardHtml = this.renderPaymentRecord(payment, 'unified-payment-');
        const wrapper = document.createElement('div');
        wrapper.innerHTML = unifiedCardHtml;
        const unifiedCardEl = wrapper.firstElementChild;
        if (unifiedCardEl) {
          unifiedCardEl.style.animation = 'slideIn 0.3s cubic-bezier(0.16, 1, 0.3, 1)';
          unifiedContainer.prepend(unifiedCardEl);
          this.attachPaymentRecordListeners(unifiedContainer);
        }
      }
    }
  }

  async syncWithServer(isManual = false) {
    try {
      if (isManual && this.billingApp?.api) {
        this.billingApp.api.invalidateCache('/billing');
      }

      // 1. Refresh global billing data in memory even if ledger tab is currently hidden
      if (this.billingApp?.loadBillingDataFromAPI) {
        await this.billingApp.loadBillingDataFromAPI({ forceRefresh: isManual });
      }

      // Guard: Ensure ledger container exists in DOM before updating DOM elements
      if (!this.viewContainer || !document.getElementById('ledgerTotalDue')) {
        return;
      }
      
      // 2. Aggregate fresh data for Ledger
      const ledgerData = await this.getLedgerData();
      
      // 3. Sync to UI
      this.syncLedger(ledgerData, isManual);
    } catch (e) {
      log.warn('Ledger sync failed:', e);
    }
  }


  /**
   * Standardized Civil Date Parser
   * Parses ISO, SQLite, DD-MM-YYYY, or Date objects into local civil calendar date
   * without UTC timezone skew or drift.
   */
  static parseCivilDate(dateInput) {
    if (!dateInput || dateInput === 'N/A' || dateInput === 'None' || dateInput === '—') return null;
    if (dateInput instanceof Date) {
      return isNaN(dateInput.getTime()) ? null : {
        year: dateInput.getFullYear(),
        month: dateInput.getMonth() + 1,
        day: dateInput.getDate(),
        dateObj: new Date(dateInput.getFullYear(), dateInput.getMonth(), dateInput.getDate()),
        isoDate: `${dateInput.getFullYear()}-${String(dateInput.getMonth() + 1).padStart(2, '0')}-${String(dateInput.getDate()).padStart(2, '0')}`
      };
    }
    const s = String(dateInput).trim();
    if (!s) return null;

    // Numeric timestamp
    if (/^\d{10,13}$/.test(s)) {
      const d = new Date(Number(s));
      return isNaN(d.getTime()) ? null : {
        year: d.getFullYear(),
        month: d.getMonth() + 1,
        day: d.getDate(),
        dateObj: new Date(d.getFullYear(), d.getMonth(), d.getDate()),
        isoDate: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
      };
    }

    const parts = s.split(/[-/T ]/);
    if (parts.length >= 3) {
      let year, month, day;
      if (parts[0].length === 4) {
        year = parseInt(parts[0], 10);
        month = parseInt(parts[1], 10);
        day = parseInt(parts[2], 10);
      } else if (parts[2].length === 4) {
        year = parseInt(parts[2], 10);
        month = parseInt(parts[1], 10);
        day = parseInt(parts[0], 10);
      }
      if (year && month >= 1 && month <= 12 && day >= 1 && day <= 31) {
        return {
          year,
          month,
          day,
          dateObj: new Date(year, month - 1, day),
          isoDate: `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
        };
      }
    }

    const fallbackDate = new Date(s);
    if (!isNaN(fallbackDate.getTime())) {
      return {
        year: fallbackDate.getFullYear(),
        month: fallbackDate.getMonth() + 1,
        day: fallbackDate.getDate(),
        dateObj: new Date(fallbackDate.getFullYear(), fallbackDate.getMonth(), fallbackDate.getDate()),
        isoDate: `${fallbackDate.getFullYear()}-${String(fallbackDate.getMonth() + 1).padStart(2, '0')}-${String(fallbackDate.getDate()).padStart(2, '0')}`
      };
    }
    return null;
  }

  /**
   * Standardized Civil Days Difference
   * Calculates the exact integer day difference between two dates (defaulting to today)
   */
  static getCivilDaysDiff(fromDateInput, toDateInput = new Date()) {
    const from = LedgerView.parseCivilDate(fromDateInput);
    if (!from) return null;
    const to = LedgerView.parseCivilDate(toDateInput);
    if (!to) return null;
    const diffTime = to.dateObj.getTime() - from.dateObj.getTime();
    return Math.max(0, Math.round(diffTime / (1000 * 60 * 60 * 24)));
  }

  /**
   * Standardized Age Formatter (e.g., '0D', '1D', '4D')
   */
  getDaysAgo(dateStr) {
    const diff = LedgerView.getCivilDaysDiff(dateStr);
    if (diff === null) return null;
    return `${diff}D`;
  }

  /**
   * Standardized Date Display Formatter (DD-MM-YYYY)
   */
  formatCivilDisplayDate(dateInput) {
    const civil = LedgerView.parseCivilDate(dateInput);
    if (!civil) return 'N/A';
    return `${String(civil.day).padStart(2, '0')}-${String(civil.month).padStart(2, '0')}-${civil.year}`;
  }

  /**
   * FIFO Settlement Logic - Powered 100% by Rust SuiteCore WebAssembly
   * Reconciles payments and opening balance against bills with sub-microsecond performance.
   */
  calculateSettlementMap(bills, payments, openingBalance = 0) {
    const settlementMap = {};
    if (!bills || bills.length === 0) return settlementMap;

    if (typeof window !== 'undefined' && window.SuiteCoreBridge && window.SuiteCoreBridge.isWasmLoaded() && typeof window.SuiteCoreBridge.calculateStatement === 'function') {
      const rustBills = bills.map(b => ({
        id: String(b.id),
        customer_id: String(b.customer_id || ''),
        invoice_no: b.invoice_no || '',
        date: LedgerView.parseCivilDate(b.invoice_date || b.bill_date || b.created_at)?.isoDate || b.invoice_date || b.bill_date || b.created_at || '',
        due_date: b.due_date || null,
        grand_total: parseFloat(b.grand_total || b.total || b.amount || 0)
      }));

      const rustPayments = (payments || []).map(p => ({
        id: String(p.id),
        customer_id: String(p.customer_id || ''),
        reference_no: p.reference_number || 'PMT',
        date: LedgerView.parseCivilDate(p.payment_date || p.date || p.created_at)?.isoDate || p.payment_date || p.date || p.created_at || '',
        amount: parseFloat(p.amount || p.credit_amount || 0),
        is_credit_note: p.type === 'CREDIT_NOTE' || Boolean(p.is_credit_note),
        payment_medium: p.payment_medium || null
      }));

      const nowDays = Math.floor(Date.now() / (1000 * 60 * 60 * 24));
      const stmt = window.SuiteCoreBridge.calculateStatement(parseFloat(openingBalance || 0), rustBills, rustPayments, nowDays);
      if (stmt && stmt.fifo_result && stmt.fifo_result.bill_settlements) {
        return stmt.fifo_result.bill_settlements;
      }
      throw new Error('[LedgerView] SuiteCore WebAssembly calculation returned invalid result');
    }

    throw new Error('[LedgerView] SuiteCore WebAssembly engine is required for calculateSettlementMap');
  }

  syncLedger(newData, isImmediate = false) {
    // Guard: Ensure we have DOM elements to update
    if (!document.getElementById('ledgerTotalDue')) return;
    
    // Identify granular changes for robust animations
    const newBillIds = new Set();
    const updatedBillIds = new Set();
    const newPaymentIds = new Set();
    const updatedPaymentIds = new Set();
    const deletedPaymentIds = new Set();
    const deletedBillIds = new Set();
    this.updatedCustomerIds = new Set();

    if (this.oldLedgerSnapshot) {
      newData.forEach(newCust => {
        const oldCust = this.oldLedgerSnapshot.find(c => c.customerName === newCust.customerName);
        
        // Track customer-level changes for sidebar pulses
        if (!oldCust || oldCust.amountDue !== newCust.amountDue || oldCust.total_bills !== newCust.total_bills || oldCust.total_payments !== newCust.total_payments) {
          this.updatedCustomerIds.add(newCust.customerName);
        }

        // Track bill-level changes
        (newCust.bills || []).forEach(newBill => {
          const oldBill = oldCust ? (oldCust.bills || []).find(b => String(b.id) === String(newBill.id)) : null;
          if (!oldBill) {
            newBillIds.add(newBill.id);
          } else if (JSON.stringify(oldBill) !== JSON.stringify(newBill)) {
            updatedBillIds.add(newBill.id);
          }
        });

        // Track payment/credit note level changes
        (newCust.payments || []).forEach(newPmt => {
          const oldPmt = oldCust ? (oldCust.payments || []).find(p => String(p.id) === String(newPmt.id)) : null;
          if (!oldPmt) {
            newPaymentIds.add(newPmt.id);
          } else if (JSON.stringify(oldPmt) !== JSON.stringify(newPmt)) {
            updatedPaymentIds.add(newPmt.id);
          }
        });

        // Track deletions for 0ms reactive sync
        if (oldCust) {
          (oldCust.payments || []).forEach(oldPmt => {
            const exists = (newCust.payments || []).some(p => String(p.id) === String(oldPmt.id));
            if (!exists) {
              deletedPaymentIds.add(oldPmt.id);
              this.updatedCustomerIds.add(newCust.customerName);
            }
          });
          (oldCust.bills || []).forEach(oldBill => {
            const exists = (newCust.bills || []).some(b => String(b.id) === String(oldBill.id));
            if (!exists) {
              deletedBillIds.add(oldBill.id);
              this.updatedCustomerIds.add(newCust.customerName);
            }
          });
        }
      });
    } else {
      // First sync after load - map initial customers for future diffing
      this.oldLedgerSnapshot = newData;
      window.currentLedgerData = newData;
      this.renderLedgerSidebar(newData);
      this.renderLedgerBillsAndPayments(newData, window.currentSelectedCustomer);
      return;
    }

    // Quick diff to check if anything changed at all (original optimization)
    const oldSnapshotSummary = JSON.stringify(this.oldLedgerSnapshot.map(c => ({ n: c.customerName, d: c.amountDue, b: c.total_bills, p: c.total_payments })));
    const newSnapshotSummary = JSON.stringify(newData.map(c => ({ n: c.customerName, d: c.amountDue, b: c.total_bills, p: c.total_payments })));
    
    if (oldSnapshotSummary === newSnapshotSummary && !isImmediate && 
        newBillIds.size === 0 && updatedBillIds.size === 0 && 
        newPaymentIds.size === 0 && updatedPaymentIds.size === 0 && deletedPaymentIds.size === 0 && deletedBillIds.size === 0) {
      return;
    }

    this.oldLedgerSnapshot = newData;
    window.currentLedgerData = newData;
    
    // Update stats and sidebar
    this.renderLedgerSidebar(newData);
    
    // Refresh main workspace:
    const selectedCustomer = window.currentSelectedCustomer;
    if (window.currentViewMode !== 'timeline') {
      this.renderLedgerBillsAndPayments(newData, selectedCustomer);
      
      if ((selectedCustomer && this.updatedCustomerIds.has(selectedCustomer)) || (!selectedCustomer && this.updatedCustomerIds.size > 0)) {
        this.applyUpdatePulse();
      }
    } else {
      this.showTimelineView(newData);
    }
    
    // Pulse the stats and records with robust animations
    // Added 50ms delay to ensure elements are fully painted before querying
    setTimeout(() => {
      if (newBillIds.size > 0 || updatedBillIds.size > 0 || newPaymentIds.size > 0 || updatedPaymentIds.size > 0) {
        log.debug(`[Ledger Sync] Animating: Bills(New:${newBillIds.size}, Upd:${updatedBillIds.size}), Pmts(New:${newPaymentIds.size}, Upd:${updatedPaymentIds.size})`);
      }
      this.applyLedgerSyncAnimations({
        newBillIds, updatedBillIds, newPaymentIds, updatedPaymentIds
      });
    }, 50);
  }

  applyLedgerSyncAnimations(idSets = {}) {
    const { newBillIds, updatedBillIds, newPaymentIds, updatedPaymentIds } = idSets;

    // Pulse header stats
    ['ledgerTotalDue', 'ledgerTotalBills', 'ledgerTotalPayments', 'ledgerTotalCustomers'].forEach(id => {
      const el = document.getElementById(id);
      if (el) {
        el.classList.remove('animate-stat-change');
        void el.offsetWidth;
        el.classList.add('animate-stat-change');
      }
    });

    // Pulse updated sidebar items
    this.updatedCustomerIds.forEach(custName => {
      const el = document.querySelector(`.ledger-sidebar-item[data-customer="${custName}"]`);
      if (el) {
        el.classList.remove('animate-pulse-gold');
        void el.offsetWidth;
        el.classList.add('animate-pulse-gold');
        setTimeout(() => el.classList.remove('animate-pulse-gold'), 2000);
      }
    });

    // Apply robust record-level highlight animations
    const applyRecordAnim = (id, type, animClass) => {
      const selector = `[data-${type}-id="${id}"]`;
      const elements = document.querySelectorAll(selector);
      
      elements.forEach(el => {
        // Reset animation state
        el.classList.remove('highlight-new', 'highlight-updated', 'animate-fade-in');
        void el.offsetWidth; // Force reflow
        
        el.classList.add('animate-fade-in', animClass);
        // Remove highlight but keep fade-in or normal state after animation
        setTimeout(() => el.classList.remove(animClass), 3000);
      });
    };

    if (newBillIds) newBillIds.forEach(id => applyRecordAnim(id, 'bill', 'highlight-new'));
    if (updatedBillIds) updatedBillIds.forEach(id => applyRecordAnim(id, 'bill', 'highlight-updated'));
    if (newPaymentIds) newPaymentIds.forEach(id => applyRecordAnim(id, 'payment', 'highlight-new'));
    if (updatedPaymentIds) updatedPaymentIds.forEach(id => applyRecordAnim(id, 'payment', 'highlight-updated'));
  }

  async render() {
    // Make this instance available globally for toolbar buttons
    window.currentLedgerView = this;
    
    // Initialize view state
    window.currentViewMode = 'list';
    
    this.viewContainer.innerHTML = `
      <div style="display: flex; flex-direction: column; height: 100%; background: #ffffff; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Courier New', monospace;">
        <!-- Combined Top Header with Stats (spans full width) -->
        <div style="padding: 24px 20px; border-bottom: 2px solid #1a1a1a; background: #0a0a0a; flex-shrink: 0; display: flex; justify-content: space-between; align-items: center; gap: 16px;">
          <div style="font-size: 13px; font-weight: 700; color: #ffffff; text-transform: uppercase; letter-spacing: 1.2px;">
            ◆ LEDGER <span style="color: #666666; font-size: 11px;">|</span> <span style="font-size: 10px; color: #888888; text-transform: uppercase; font-weight: 500; letter-spacing: 0.8px;">FINANCIAL RECORDS</span>
          </div>
          
          <!-- Stats -->
          <div style="display: flex; gap: 12px; font-size: 10px; color: #aaaaaa;">
            <div style="padding: 8px 12px; border: 1px solid #333333; text-align: center;"><div style="font-size: 10px; margin-bottom: 4px;">TOTAL DUE</div><span id="ledgerTotalDue" style="color: #ffffff; font-weight: 700; font-size: 12px;">₹0</span></div>
            <div style="padding: 8px 12px; border: 1px solid #333333; text-align: center;"><div style="font-size: 10px; margin-bottom: 4px;">TOTAL BILLS</div><span id="ledgerTotalBills" style="color: #ffffff; font-weight: 700; font-size: 12px;">0</span></div>
            <div style="padding: 8px 12px; border: 1px solid #333333; text-align: center;"><div style="font-size: 10px; margin-bottom: 4px;">TOTAL PAYMENTS</div><span id="ledgerTotalPayments" style="color: #ffffff; font-weight: 700; font-size: 12px;">0</span></div>
            <div style="padding: 8px 12px; border: 1px solid #333333; text-align: center;"><div style="font-size: 10px; margin-bottom: 4px;">CUSTOMERS</div><span id="ledgerTotalCustomers" style="color: #ffffff; font-weight: 700; font-size: 12px;">0</span></div>
          </div>
          
          <!-- Controls -->
          <div style="display: flex; gap: 8px; align-items: center;">
            <button id="ledgerListBtn" style="padding: 8px 12px; font-size: 11px; font-weight: 700; border: 1px solid #555555; background: transparent; color: #ffffff; cursor: pointer; border-radius: 2px; transition: all 0.2s; white-space: nowrap; display: flex; align-items: center; gap: 6px;">☰ LIST</button>
            <select id="ledgerDateFilter" style="padding: 6px 10px; font-size: 11px; border: 1px solid #555555; background: #1a1a1a; color: #aaaaaa; cursor: pointer; border-radius: 2px; font-family: 'Courier New', monospace; font-weight: 600;">
              <option value="all">All Dates</option>
              <option value="this-month">This Month</option>
              <option value="last-3">Last 3 Months</option>
              <option value="last-6">Last 6 Months</option>
              <option value="year">This Year</option>
            </select>
          </div>
        </div>

        <!-- Flex container for sidebar and main -->
        <div style="display: flex; flex: 1; overflow: hidden;">
          <!-- SIDEBAR: Customer Navigation -->
          <div id="ledgerSidebar" style="width: 340px; background: #000000; display: flex; flex-direction: column; overflow: hidden; border-right: 2px solid #1a1a1a; transition: width 0.3s ease, opacity 0.3s ease;">

          <!-- Search & Controls -->
          <div id="ledgerSidebarControls" style="padding: 16px; border-bottom: 2px solid #1a1a1a; background: #0a0a0a;">
            <input type="text" id="ledgerSidebarSearch" placeholder="Search..." style="width: 100%; padding: 10px 12px; font-size: 12px; border: 1px solid #333333; border-radius: 3px; background: #1a1a1a; color: #ffffff; margin-bottom: 10px; font-family: 'Courier New', monospace;">
            <select id="ledgerSidebarSort" style="width: 100%; padding: 10px 12px; font-size: 11px; border: 1px solid #333333; border-radius: 3px; background: #1a1a1a; color: #aaaaaa; font-family: 'Courier New', monospace;">
              <option value="name-asc">━ Name (A-Z)</option>
              <option value="name-desc">━ Name (Z-A)</option>
              <option value="due-desc">━ Amount Due</option>
              <option value="overdue-desc">━ Days Overdue</option>
              <option value="recent">━ Most Recent</option>
            </select>
          </div>

          <!-- Customer List -->
          <div id="ledgerSidebarList" style="flex: 1; overflow-y: auto; padding: 4px; background: #000000;">
            <div class="macos-loader-container compact" style="padding: 40px 10px;">
              <div class="macos-circular-loader sm"></div>
              <p class="macos-loader-title" style="color: #ffffff; font-size: 12px;">Loading Customers...</p>
              <p class="macos-loader-subtitle" style="color: #888888; font-size: 11px;">Syncing ledger</p>
            </div>
          </div>
        </div>

        <!-- MAIN WORKSPACE: Bills & Payments -->
        <div style="flex: 1; display: flex; flex-direction: column; overflow: hidden; background: #ffffff;">
          <!-- Selected Customer Header -->
          <div style="padding: 24px 32px; background: #ffffff; border-bottom: 2px solid #000000; flex-shrink: 0;">
            <h1 id="ledgerSelectedCustomer" style="margin: 0 0 4px 0; font-size: 28px; font-weight: 900; color: #000000; letter-spacing: -0.5px;">All Customers</h1>
            <p id="ledgerCustomerMetrics" style="margin: 0; font-size: 12px; color: #666666; font-weight: 500;">Select a customer to view financial records</p>
          </div>

          <!-- Filter & View Controls -->
          <div class="ledger-filter-controls" style="padding: 6px 16px; background: #f5f5f5; border-bottom: 1px solid #e0e0e0; display: flex; gap: 8px; align-items: center; flex-shrink: 0;">
            <button id="ledgerViewBills" style="padding: 6px 10px; font-size: 11px; font-weight: 700; border: 2px solid #000000; background: #ffffff; color: #000000; cursor: pointer; border-radius: 2px; transition: all 0.2s;">BILLS</button>
            <button id="ledgerViewPayments" style="padding: 6px 10px; font-size: 11px; font-weight: 700; border: 2px solid #000000; background: #ffffff; color: #000000; cursor: pointer; border-radius: 2px; transition: all 0.2s;">PAYMENTS</button>
            <button id="ledgerViewAll" style="padding: 6px 10px; font-size: 11px; font-weight: 700; border: 2px solid #000000; background: #000000; color: #ffffff; cursor: pointer; border-radius: 2px; transition: all 0.2s;">BOTH</button>
            <div id="ledgerAllCustomersActions" style="display: flex; gap: 6px; align-items: center; margin-left: 8px; padding-left: 8px; border-left: 1px solid #cbd5e1; flex-wrap: wrap;">
              <button id="ledgerAllViewBtn" title="View Consolidated All-Customers Ledger" style="padding: 6px 10px; font-size: 11px; font-weight: 700; border: 2px solid #0f172a; background: #ffffff; color: #0f172a; cursor: pointer; border-radius: 2px; white-space: nowrap;">📋 ALL LEDGER VIEW</button>
              <button id="ledgerAllExportPdfBtn" title="Export Interactive All-Customers Ledger PDF" style="padding: 6px 10px; font-size: 11px; font-weight: 700; border: 2px solid #1d4ed8; background: #1d4ed8; color: #ffffff; cursor: pointer; border-radius: 2px; white-space: nowrap;">📄 EXPORT ALL PDF</button>
              <button id="ledgerAllPrintBtn" title="Print Consolidated All-Customers Ledger" style="padding: 6px 10px; font-size: 11px; font-weight: 700; border: 2px solid #0f172a; background: #ffffff; color: #0f172a; cursor: pointer; border-radius: 2px; white-space: nowrap;">🖨️ PRINT ALL</button>
            </div>
            <div id="ledgerSelectedCustomerActions" style="display: none; gap: 6px; align-items: center; margin-left: 8px; padding-left: 8px; border-left: 1px solid #cbd5e1; flex-wrap: wrap;">
              <button id="ledgerCustViewBtn" title="View Selected Customer Statement" style="padding: 6px 10px; font-size: 11px; font-weight: 700; border: 2px solid #0f172a; background: #ffffff; color: #0f172a; cursor: pointer; border-radius: 2px; white-space: nowrap;">📋 STATEMENT VIEW</button>
              <button id="ledgerCustExportPdfBtn" title="Export Selected Customer Interactive PDF" style="padding: 6px 10px; font-size: 11px; font-weight: 700; border: 2px solid #1d4ed8; background: #1d4ed8; color: #ffffff; cursor: pointer; border-radius: 2px; white-space: nowrap;">📄 EXPORT PDF</button>
              <button id="ledgerCustPrintBtn" title="Print Selected Customer Statement" style="padding: 6px 10px; font-size: 11px; font-weight: 700; border: 2px solid #0f172a; background: #ffffff; color: #0f172a; cursor: pointer; border-radius: 2px; white-space: nowrap;">🖨️ PRINT</button>
            </div>
            <div style="flex: 1;"></div>
            <button id="ledgerListViewBtn" style="padding: 6px 10px; font-size: 11px; font-weight: 700; border: 2px solid #000000; background: #000000; color: #ffffff; cursor: pointer; border-radius: 2px; transition: all 0.2s;">☰ LIST</button>
            <button id="ledgerTimeViewBtn" style="padding: 6px 10px; font-size: 11px; font-weight: 700; border: 2px solid #000000; background: #ffffff; color: #000000; cursor: pointer; border-radius: 2px; transition: all 0.2s;">▬ TIME</button>
          </div>

          <!-- Two-Column / Unified Workspace -->
          <div class="ledger-columns-container" style="flex: 1; display: flex; gap: 20px; overflow: hidden; padding: 20px 32px;">
            <!-- Bills Column -->
            <div class="ledger-bills-column" style="flex: 1; display: flex; flex-direction: column; overflow: hidden;">
              <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 12px; padding-bottom: 8px; border-bottom: 2px solid #000000;">
                <h3 style="margin: 0; font-size: 13px; font-weight: 900; color: #000000; text-transform: uppercase; letter-spacing: 0.8px;">BILLS</h3>
                <span id="ledgerBillsCount" style="font-size: 11px; font-weight: 700; color: #666666;">(0)</span>
              </div>
              <div id="ledgerBillsContainer" style="flex: 1; display: flex; flex-direction: column; overflow-y: auto; padding: 0;">
                <div style="padding: 40px 20px; text-align: center; color: #999999; font-size: 12px;">No bills to display</div>
              </div>
            </div>

            <!-- Payments Column -->
            <div class="ledger-payments-column" style="flex: 1; display: flex; flex-direction: column; overflow: hidden;">
              <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 12px; padding-bottom: 8px; border-bottom: 2px solid #000000;">
                <h3 style="margin: 0; font-size: 13px; font-weight: 900; color: #000000; text-transform: uppercase; letter-spacing: 0.8px;">PAYMENTS</h3>
                <span id="ledgerPaymentsCount" style="font-size: 11px; font-weight: 700; color: #666666;">(0)</span>
              </div>
              <div id="ledgerPaymentsContainer" style="flex: 1; display: flex; flex-direction: column; overflow-y: auto; padding: 0;">
                <div style="padding: 40px 20px; text-align: center; color: #999999; font-size: 12px;">No payments to display</div>
              </div>
            </div>

            <!-- Unified Column (Mobile BOTH / Stream View) -->
            <div class="ledger-unified-column" style="display: none; flex: 1; flex-direction: column; overflow: hidden;">
              <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 12px; padding-bottom: 8px; border-bottom: 2px solid #000000;">
                <h3 style="margin: 0; font-size: 13px; font-weight: 900; color: #000000; text-transform: uppercase; letter-spacing: 0.8px;">ALL TRANSACTIONS</h3>
                <span id="ledgerUnifiedCount" style="font-size: 11px; font-weight: 700; color: #666666;">(0)</span>
              </div>
              <div id="ledgerUnifiedContainer" style="flex: 1; display: flex; flex-direction: column; overflow-y: auto; padding: 0;">
                <div style="padding: 40px 20px; text-align: center; color: #999999; font-size: 12px;">No transactions to display</div>
              </div>
            </div>
          </div>
        </div>
      </div>
    `;

    // Inject ledger styles
    this.injectLedgerStyles();
    this.bindLedgerConsolidatedActions();

    // Setup LIST button toggle
    this.setupListButtonToggle();

    // Load data
    await this.loadDualLedgerView();

    // Check for deep link parameters
    if (this.params && (this.params.customerId || this.params.customerName)) {
      log.debug(`🔗 LedgerView: Handling deep link for ${this.params.customerName || this.params.customerId}`);
      
      setTimeout(() => {
        // Find customer in ledgerData
        const customer = window.currentLedgerData?.find(c => 
          (this.params.customerName && c.customerName === this.params.customerName) || 
          (this.params.customerId && String(c.customerId) === String(this.params.customerId))
        );
        
        if (customer) {
          // Trigger selection using the existing click logic or direct call
          this.renderLedgerBillsAndPayments(window.currentLedgerData, customer.customerName);
          
          // Also highlight/activate in sidebar
          setTimeout(() => {
            const sidebarItem = document.querySelector(`.ledger-sidebar-item[data-customer="${customer.customerName}"]`);
            if (sidebarItem) {
              sidebarItem.click();
              sidebarItem.scrollIntoView({ block: 'center' });
            }
          }, 300);
        }
        this.params = null; // Clear after use
      }, 500);
    }
  }

  setupListButtonToggle() {
    const listBtn = document.getElementById('ledgerListBtn');
    const sidebar = document.getElementById('ledgerSidebar');
    const sidebarControls = document.getElementById('ledgerSidebarControls');
    const sidebarList = document.getElementById('ledgerSidebarList');
    const flexContainer = sidebar?.parentElement; // Parent flex container
    const mainWorkspace = flexContainer?.querySelector('div[style*="flex: 1"]'); // Main workspace div

    if (!listBtn || !sidebar || !sidebarControls || !sidebarList) return;

    // Check if mobile view (less than 768px)
    const isMobile = window.innerWidth < 768;
    let isVisible = !isMobile; // Start closed on mobile, open on desktop

    // Apply initial state
    if (!isVisible) {
      sidebar.style.width = '0';
      sidebar.style.opacity = '0';
      sidebarControls.style.display = 'none';
      sidebarList.style.display = 'none';
      listBtn.style.opacity = '0.6';
    }

    listBtn.addEventListener('click', () => {
      isVisible = !isVisible;
      if (isVisible) {
        // Open sidebar
        if (window.innerWidth < 768) {
          // On mobile, fill entire container
          sidebar.style.width = '100%';
          if (mainWorkspace) mainWorkspace.style.display = 'none';
        } else {
          // On desktop, 340px width
          sidebar.style.width = '340px';
          if (mainWorkspace) mainWorkspace.style.display = 'flex';
        }
        sidebar.style.opacity = '1';
        sidebarControls.style.display = 'block';
        sidebarList.style.display = 'block';
      } else {
        // Close sidebar
        sidebar.style.width = '0';
        sidebar.style.opacity = '0';
        sidebarControls.style.display = 'none';
        sidebarList.style.display = 'none';
        if (mainWorkspace) mainWorkspace.style.display = 'flex';
      }
      listBtn.style.opacity = isVisible ? '1' : '0.6';
    });

    // Handle window resize to adjust sidebar width when open
    window.addEventListener('resize', () => {
      const nowMobile = window.innerWidth < 768;
      if (isVisible) {
        // Only adjust width/display if sidebar is already open
        if (nowMobile) {
          // If now mobile, make it full width
          sidebar.style.width = '100%';
          if (mainWorkspace) mainWorkspace.style.display = 'none';
        } else {
          // If now desktop, set to 340px
          sidebar.style.width = '340px';
          if (mainWorkspace) mainWorkspace.style.display = 'flex';
        }
      }
    });
  }

  async loadDualLedgerView() {
    try {
      // 1. Fire-and-forget management tasks (Recalculate & Activity status)
      // These are important but shouldn't block the initial render - the polling will pick up the changes
      fetch('/api/billing/invoices/ledger/recalculate', { method: 'POST' })
        .catch(e => log.warn('Background recalculate failed:', e));
        
      fetch('/api/contacts/activity/update-all', { method: 'POST' })
        .catch(e => log.warn('Background activity update failed:', e));

      // 2. Immediate Data Load
      const ledgerData = await this.getLedgerData();
      window.currentBillingApp = this.billingApp;
      window.currentLedgerView = this;
      window.currentLedgerData = ledgerData;
      
      // Diagnostic logging (gated for performance)
      if (window.MacOSLogger && window.MacOSLogger.isDebugEnabled('Ledger')) {
        log.debug('Ledger Data loaded:', ledgerData);
        if (ledgerData.length > 0) {
          log.debug('First customer:', ledgerData[0], 'total_bills:', ledgerData[0].total_bills, 'total_payments:', ledgerData[0].total_payments);
        }
      }
      
      // Update header stats with totals - FILTER OUT EXCLUDED CUSTOMERS (except for workers)
      const statsCustomers = ledgerData.filter(c => !this.isExcluded(c));
      
      const totalBills = statsCustomers.reduce((sum, c) => sum + (c.total_bills || 0), 0);
      const totalPayments = statsCustomers.reduce((sum, c) => sum + (c.total_payments || 0), 0);
      const totalDue = statsCustomers.reduce((sum, c) => sum + (c.amountDue || 0), 0);
      
      if (window.MacOSLogger && window.MacOSLogger.isDebugEnabled('Ledger')) {
        log.debug('[Ledger Header] Calculated totals - Bills:', totalBills, 'Payments:', totalPayments, 'Due:', totalDue, 'Stats Customers:', statsCustomers.length);
      }
      
      const totalBillsSpan = document.getElementById('ledgerTotalBills');
      const totalPaymentsSpan = document.getElementById('ledgerTotalPayments');
      
      if (totalBillsSpan) totalBillsSpan.textContent = totalBills;
      if (totalPaymentsSpan) totalPaymentsSpan.textContent = totalPayments;
      
      const totalDueSpan = document.getElementById('ledgerTotalDue');
      if (totalDueSpan) totalDueSpan.textContent = '₹' + totalDue.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      
      const totalCustomersSpan = document.getElementById('ledgerTotalCustomers');
      if (totalCustomersSpan) totalCustomersSpan.textContent = statsCustomers.length;
      
      const sidebarList = document.getElementById('ledgerSidebarList');
      if (sidebarList) {
        this.renderLedgerSidebar(ledgerData);
        this.renderLedgerBillsAndPayments(ledgerData, null);
        this.setupViewToggleButtons(ledgerData);
      }
    } catch (e) {
      log.error('Error loading ledger:', e);
      document.getElementById('ledgerSidebarList').innerHTML = `<div style="padding: 16px; color: #ef4444;">Error: ${e.message}</div>`;
    }
  }
  setupViewToggleButtons(ledgerData) {
    // Remove old listeners by cloning and replacing
    const listBtn = document.getElementById('ledgerListViewBtn');
    const timeBtn = document.getElementById('ledgerTimeViewBtn');

    if (!listBtn || !timeBtn) return;

    const newListBtn = listBtn.cloneNode(true);
    const newTimeBtn = timeBtn.cloneNode(true);
    
    listBtn.parentNode.replaceChild(newListBtn, listBtn);
    timeBtn.parentNode.replaceChild(newTimeBtn, timeBtn);

    newListBtn.addEventListener('click', () => {
      newListBtn.style.background = '#000000';
      newListBtn.style.color = '#ffffff';
      newTimeBtn.style.background = '#ffffff';
      newTimeBtn.style.color = '#000000';
      this.showListView(ledgerData);
    });

    newTimeBtn.addEventListener('click', () => {
      newTimeBtn.style.background = '#000000';
      newTimeBtn.style.color = '#ffffff';
      newListBtn.style.background = '#ffffff';
      newListBtn.style.color = '#000000';
      this.showTimelineView(ledgerData);
    });
  }

  showListView(ledgerData) {
    // Store current mode
    window.currentViewMode = 'list';
    
    // Find the main workspace container - it has id ledgerSelectedCustomer inside it
    const customerHeader = document.getElementById('ledgerSelectedCustomer');
    if (!customerHeader) return;
    
    let mainWorkspace = customerHeader.closest('[style*="flex: 1; display: flex; flex-direction: column"]');
    if (!mainWorkspace) {
      mainWorkspace = customerHeader.parentElement.parentElement;
    }
    if (!mainWorkspace) return;

    // Clear the workspace
    mainWorkspace.innerHTML = `
      <div style="padding: 24px 32px; background: #ffffff; border-bottom: 2px solid #000000; flex-shrink: 0;">
        <h1 id="ledgerSelectedCustomer" style="margin: 0 0 4px 0; font-size: 28px; font-weight: 900; color: #000000; letter-spacing: -0.5px;">All Customers</h1>
        <p id="ledgerCustomerMetrics" style="margin: 0; font-size: 12px; color: #666666; font-weight: 500;">Select a customer to view financial records</p>
      </div>
      <div class="ledger-filter-controls" style="padding: 6px 16px; background: #f5f5f5; border-bottom: 1px solid #e0e0e0; display: flex; gap: 8px; align-items: center; flex-shrink: 0;">
        <button id="ledgerViewBills" style="padding: 6px 10px; font-size: 11px; font-weight: 700; border: 2px solid #000000; background: #ffffff; color: #000000; cursor: pointer; border-radius: 2px; transition: all 0.2s;">BILLS</button>
        <button id="ledgerViewPayments" style="padding: 6px 10px; font-size: 11px; font-weight: 700; border: 2px solid #000000; background: #ffffff; color: #000000; cursor: pointer; border-radius: 2px; transition: all 0.2s;">PAYMENTS</button>
        <button id="ledgerViewAll" style="padding: 6px 10px; font-size: 11px; font-weight: 700; border: 2px solid #000000; background: #000000; color: #ffffff; cursor: pointer; border-radius: 2px; transition: all 0.2s;">BOTH</button>
        <div style="flex: 1;"></div>
        <button id="ledgerListViewBtn" style="padding: 6px 10px; font-size: 11px; font-weight: 700; border: 2px solid #000000; background: #000000; color: #ffffff; cursor: pointer; border-radius: 2px; transition: all 0.2s;">☰ LIST</button>
        <button id="ledgerTimeViewBtn" style="padding: 6px 10px; font-size: 11px; font-weight: 700; border: 2px solid #000000; background: #ffffff; color: #000000; cursor: pointer; border-radius: 2px; transition: all 0.2s;">▬ TIME</button>
      </div>
      <div class="ledger-columns-container" style="flex: 1; display: flex; gap: 20px; overflow: hidden; padding: 20px 32px;">
        <div class="ledger-bills-column" style="flex: 1; display: flex; flex-direction: column; overflow: hidden;">
          <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 12px; padding-bottom: 8px; border-bottom: 2px solid #000000;">
            <h3 style="margin: 0; font-size: 13px; font-weight: 900; color: #000000; text-transform: uppercase; letter-spacing: 0.8px;">BILLS</h3>
            <span id="ledgerBillsCount" style="font-size: 11px; font-weight: 700; color: #666666;">(0)</span>
          </div>
          <div id="ledgerBillsContainer" style="flex: 1; display: flex; flex-direction: column; overflow-y: auto; padding: 0;">
            <div style="padding: 40px 20px; text-align: center; color: #999999; font-size: 12px;">No bills to display</div>
          </div>
        </div>
        <div class="ledger-payments-column" style="flex: 1; display: flex; flex-direction: column; overflow: hidden;">
          <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 12px; padding-bottom: 8px; border-bottom: 2px solid #000000;">
            <h3 style="margin: 0; font-size: 13px; font-weight: 900; color: #000000; text-transform: uppercase; letter-spacing: 0.8px;">PAYMENTS</h3>
            <span id="ledgerPaymentsCount" style="font-size: 11px; font-weight: 700; color: #666666;">(0)</span>
          </div>
          <div id="ledgerPaymentsContainer" style="flex: 1; display: flex; flex-direction: column; overflow-y: auto; padding: 0;">
            <div style="padding: 40px 20px; text-align: center; color: #999999; font-size: 12px;">No payments to display</div>
          </div>
        </div>
        <div class="ledger-unified-column" style="display: none; flex: 1; flex-direction: column; overflow: hidden;">
          <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 12px; padding-bottom: 8px; border-bottom: 2px solid #000000;">
            <h3 style="margin: 0; font-size: 13px; font-weight: 900; color: #000000; text-transform: uppercase; letter-spacing: 0.8px;">ALL TRANSACTIONS</h3>
            <span id="ledgerUnifiedCount" style="font-size: 11px; font-weight: 700; color: #666666;">(0)</span>
          </div>
          <div id="ledgerUnifiedContainer" style="flex: 1; display: flex; flex-direction: column; overflow-y: auto; padding: 0;">
            <div style="padding: 40px 20px; text-align: center; color: #999999; font-size: 12px;">No transactions to display</div>
          </div>
        </div>
      </div>
    `;

    // Render the data, preserving any currently selected customer
    const selected = window.currentSelectedCustomer || null;
    this.renderLedgerBillsAndPayments(ledgerData, selected);

    // Ensure sidebar reflects the current selection
    try {
      const sidebarItems = document.querySelectorAll('#ledgerSidebarList .ledger-sidebar-item');
      sidebarItems.forEach(i => {
        if (selected && i.dataset && i.dataset.customer === selected) {
          i.classList.add('active');
          i.style.background = '#2a2a2a';
          i.style.borderColor = '#ffffff';
          i.style.borderLeftColor = '#ffffff';
          i.style.boxShadow = 'inset 0 0 0 1px #ffffff';
          // bring into view
          i.scrollIntoView({ block: 'nearest' });
        } else {
          i.classList.remove('active');
          i.style.background = '#1a1a1a';
          i.style.borderColor = '#333333';
          i.style.borderLeftColor = '#333333';
          i.style.boxShadow = 'none';
        }
      });
    } catch (e) {
      // ignore if sidebar isn't present
    }
    
    // Re-attach button listeners
    setTimeout(() => this.setupViewToggleButtons(ledgerData), 0);
  }

  restoreListView(ledgerData) {
    this.showListView(ledgerData);
  }

  renderLedgerSidebar(ledgerData) {
    const sidebar = document.getElementById('ledgerSidebarList');
    const searchInput = document.getElementById('ledgerSidebarSearch');
    const sortSelect = document.getElementById('ledgerSidebarSort');
    const totalCustomersSpan = document.getElementById('ledgerTotalCustomers');
    const totalDueSpan = document.getElementById('ledgerTotalDue');

    const renderSidebarList = () => {
      let filtered = [...ledgerData];
      
      if (searchInput.value) {
        const q = searchInput.value.toLowerCase();
        filtered = filtered.filter(c => c.customerName.toLowerCase().includes(q));
      }

      switch(sortSelect.value) {
        case 'name-desc':
          filtered.sort((a, b) => b.customerName.localeCompare(a.customerName));
          break;
        case 'due-desc':
          filtered.sort((a, b) => b.amountDue - a.amountDue);
          break;
        case 'overdue-desc':
          filtered.sort((a, b) => b.daysOverdue - a.daysOverdue);
          break;
        case 'recent': {
          const latestActivityTs = (cust) => Math.max(
            LedgerView.parseCivilDate(cust.lastOrderDate)?.dateObj?.getTime() || 0,
            LedgerView.parseCivilDate(cust.lastBillDate)?.dateObj?.getTime() || 0,
            LedgerView.parseCivilDate(cust.lastPaymentDate)?.dateObj?.getTime() || 0
          );
          filtered.sort((a, b) => latestActivityTs(b) - latestActivityTs(a));
          break;
        }
        default:
          filtered.sort((a, b) => a.customerName.localeCompare(b.customerName));
      }

      if (filtered.length === 0) {
        sidebar.innerHTML = '<div style="padding: 24px 16px; text-align: center; color: #555555; font-size: 12px;">No customers found</div>';
        return;
      }

      const statsFiltered = filtered.filter(c => !this.isExcluded(c));
      totalCustomersSpan.textContent = statsFiltered.length;
      const totalDue = statsFiltered.reduce((sum, c) => sum + (c.amountDue || 0), 0);
      // Show positive value if there's overall credit (negative balance)
      const displayTotalDue = Math.abs(totalDue);
      const totalDueColor = totalDue < 0 ? '#10b981' : '#ffffff';
      totalDueSpan.textContent = '₹' + displayTotalDue.toLocaleString('en-IN', { maximumFractionDigits: 0 });
      totalDueSpan.style.color = totalDueColor;
      
      // Update total bills and payments in header
      const totalBills = statsFiltered.reduce((sum, c) => sum + (c.total_bills || 0), 0);
      const totalPayments = statsFiltered.reduce((sum, c) => sum + (c.total_payments || 0), 0);
      const totalBillsSpan = document.getElementById('ledgerTotalBills');
      const totalPaymentsSpan = document.getElementById('ledgerTotalPayments');
      if (totalBillsSpan) totalBillsSpan.textContent = totalBills;
      if (totalPaymentsSpan) totalPaymentsSpan.textContent = totalPayments;

      sidebar.innerHTML = filtered.map((c, idx) => {
        // Determine status based on amountDue
        let statusText, statusBg, statusBorder, statusColor, displayAmount;
        
        if (c.amountDue < 0) {
          // Negative = Credit balance
          statusText = '✓ CREDIT';
          statusBg = '#d1fae5';
          statusBorder = '#059669';
          statusColor = '#059669';
          displayAmount = Math.abs(c.amountDue); // Show as positive
        } else if (c.amountDue === 0) {
          // Zero = Settled
          statusText = '✓ SETTLED';
          statusBg = '#1a1a1a';
          statusBorder = '#333333';
          statusColor = '#ffffff';
          displayAmount = 0;
        } else if (c.daysOverdue > 0) {
          // Positive with overdue = Overdue
          statusText = '⚠ OVERDUE';
          statusBg = '#1a1a1a';
          statusBorder = '#666666';
          statusColor = '#ffffff';
          displayAmount = c.amountDue;
        } else {
          // Positive without overdue = Pending
          statusText = '⏳ PENDING';
          statusBg = '#333333';
          statusBorder = '#555555';
          statusColor = '#000000';
          displayAmount = c.amountDue;
        }
        
        const isActive = window.currentSelectedCustomer === c.customerName;
        
        // Activity counters & traffic-light day zones (chronological order: ORD -> INV -> PMT)
        const getZoneColor = (days, greenMax, normalMax) => {
          if (days === null || days === undefined) return '#666666'; // N/A
          if (days <= greenMax) return '#10b981'; // Green Zone
          if (days <= normalMax) return '#ffffff'; // Normal White
          return '#ef4444'; // Red Zone
        };

        const ordDiff = LedgerView.getCivilDaysDiff(c.lastOrderDate);
        const invDiff = LedgerView.getCivilDaysDiff(c.lastBillDate);
        const pmtDiff = LedgerView.getCivilDaysDiff(c.lastPaymentDate);

        const lastOrderDays = ordDiff !== null ? `${ordDiff}D` : 'N/A';
        const lastInvDays = invDiff !== null ? `${invDiff}D` : 'N/A';
        const lastPmtDays = pmtDiff !== null ? `${pmtDiff}D` : 'N/A';

        // ORD & INV: Green <= 7D, Normal 8-30D (monthly billing/activity cycle), Red > 30D
        // PMT: Turnaround window Green <= 7D (min), Normal 8-21D (max), Red > 21D (when dues > 0; settled stays white)
        const ordColor = getZoneColor(ordDiff, 7, 30);
        const invColor = getZoneColor(invDiff, 7, 30);
        const pmtColor = (pmtDiff !== null && pmtDiff > 21 && c.amountDue <= 0)
          ? '#ffffff'
          : getZoneColor(pmtDiff, 7, 21);
        
        const workerBadgeHtml = (!this.isWorkerUser() && window.renderWorkerBadge)
          ? window.renderWorkerBadge(c, { compact: true })
          : '';

        const auditInfo = JSON.stringify({
          type: 'Ledger Customer',
          id: c.customer_id,
          name: c.customerName,
          created_by_role: c.created_by_role,
          created_by_name: c.created_by_name,
          last_edited_by_role: c.last_edited_by_role,
          last_edited_by_name: c.last_edited_by_name,
          last_activity: c.last_activity
        });

        return `
          <div class="ledger-sidebar-item ${isActive ? 'active' : ''}" data-customer="${c.customerName}" data-worker-audit='${auditInfo.replace(/'/g, "&#39;")}'>
            <div style="display: flex; justify-content: space-between; align-items: start; margin-bottom: 8px; gap: 8px;">
              <div style="font-weight: 700; color: #ffffff; font-size: 13px; flex: 1; font-family: 'Courier New', monospace; letter-spacing: 0.3px; display: flex; align-items: center; gap: 6px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;"><span style="overflow: hidden; text-overflow: ellipsis;">${c.customerName}</span>${c.exclude_from_stats ? ' <span title="Excluded from Global Stats">🚫</span>' : ''} ${workerBadgeHtml}</div>
              <div style="font-size: 9px; font-weight: 800; color: ${statusColor}; background: ${statusBg}; border: 1px solid ${statusBorder}; padding: 4px 6px; border-radius: 2px; white-space: nowrap; margin-left: 4px; text-transform: uppercase; letter-spacing: 0.5px;">${statusText}</div>
            </div>
            <div style="display: flex; justify-content: space-between; font-size: 11px; color: #aaaaaa; margin-bottom: 8px; font-family: 'Courier New', monospace;">
              <span style="font-weight: 600; color: ${c.amountDue < 0 ? '#10b981' : '#ffffff'};">₹${displayAmount.toFixed(0)}</span>
              <span style="padding: 2px 6px; border-radius: 2px; font-size: 8px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.4px; ${c.active === 'ACTIVE' ? 'background: #d1fae5; color: #4ADE80; border: 1px solid #4ADE80;' : 'background: #fee2e2; color: #dc2626; border: 1px solid #dc2626;'}">${c.active === 'ACTIVE' ? '◆ ACTIVE' : '◇ INACTIVE'}</span>
            </div>
            <div style="display: flex; align-items: center; gap: 12px; font-size: 9px; font-family: 'Courier New', monospace; color: #888888; border-top: 1px solid #222222; padding-top: 8px; margin-top: 4px;">
              <div style="display: flex; align-items: center; gap: 4px;" title="Last Order (${ordDiff !== null ? `${ordDiff} days ago` : 'None'}) · Green ≤7D · Normal 8–30D · Red >30D">
                <span style="color: #666666;">ORD:</span>
                <span style="color: ${ordColor}; font-weight: 700;">${lastOrderDays}</span>
              </div>
              <div style="display: flex; align-items: center; gap: 4px;" title="Last Invoice (${invDiff !== null ? `${invDiff} days ago` : 'None'}) · Green ≤7D · Normal 8–30D · Red >30D">
                <span style="color: #666666;">INV:</span>
                <span style="color: ${invColor}; font-weight: 700;">${lastInvDays}</span>
              </div>
              <div style="display: flex; align-items: center; gap: 4px;" title="Last Payment (${pmtDiff !== null ? `${pmtDiff} days ago` : 'None'}) · Green ≤7D · Normal 8–21D · Red >21D (with due)">
                <span style="color: #666666;">PMT:</span>
                <span style="color: ${pmtColor}; font-weight: 700;">${lastPmtDays}</span>
              </div>
            </div>
          </div>
        `;
      }).join('');

      sidebar.querySelectorAll('.ledger-sidebar-item').forEach(item => {
        item.addEventListener('click', () => {
          sidebar.querySelectorAll('.ledger-sidebar-item').forEach(i => {
            i.classList.remove('active');
          });
          item.classList.add('active');
          // If timeline is active, update timeline instead of forcing list view
          if (window.currentViewMode === 'timeline') {
            window.currentSelectedCustomer = item.dataset.customer;
            this.showTimelineView(ledgerData);
          } else {
            this.renderLedgerBillsAndPayments(ledgerData, item.dataset.customer);
          }
          if (window.innerWidth < 768) {
            const sidebarElem = document.getElementById('ledgerSidebar');
            const sidebarControlsElem = document.getElementById('ledgerSidebarControls');
            const sidebarListElem = document.getElementById('ledgerSidebarList');
            const listBtnElem = document.getElementById('ledgerListBtn');
            const flexContainer = sidebarElem?.parentElement;
            const mainWorkspace = flexContainer?.querySelector('div[style*="flex: 1"]');
            if (sidebarElem && sidebarControlsElem && sidebarListElem && mainWorkspace) {
              sidebarElem.style.width = '0';
              sidebarElem.style.opacity = '0';
              sidebarControlsElem.style.display = 'none';
              sidebarListElem.style.display = 'none';
              mainWorkspace.style.display = 'flex';
              if (listBtnElem) listBtnElem.style.opacity = '0.6';
            }
          }
        });
      });
    };

    renderSidebarList();
    searchInput.onkeyup = renderSidebarList;
    sortSelect.onchange = renderSidebarList;

    // Double-click on empty space to deselect customer and show all
    sidebar.addEventListener('dblclick', (e) => {
      if (e.target === sidebar || (e.target.parentElement === sidebar)) {
        sidebar.querySelectorAll('.ledger-sidebar-item').forEach(item => {
          item.classList.remove('active');
        });
        document.getElementById('ledgerSelectedCustomer').textContent = 'All Customers';
        document.getElementById('ledgerCustomerMetrics').textContent = 'Select a customer to view financial records';
        // If timeline is active, refresh timeline; otherwise refresh list
        if (window.currentViewMode === 'timeline') {
          window.currentSelectedCustomer = null;
          this.showTimelineView(ledgerData);
        } else {
          this.renderLedgerBillsAndPayments(ledgerData, null);
        }
        if (window.innerWidth < 768) {
          const sidebarElem = document.getElementById('ledgerSidebar');
          const sidebarControlsElem = document.getElementById('ledgerSidebarControls');
          const sidebarListElem = document.getElementById('ledgerSidebarList');
          const listBtnElem = document.getElementById('ledgerListBtn');
          const flexContainer = sidebarElem?.parentElement;
          const mainWorkspace = flexContainer?.querySelector('div[style*="flex: 1"]');
          if (sidebarElem && sidebarControlsElem && sidebarListElem && mainWorkspace) {
            sidebarElem.style.width = '0';
            sidebarElem.style.opacity = '0';
            sidebarControlsElem.style.display = 'none';
            sidebarListElem.style.display = 'none';
            mainWorkspace.style.display = 'flex';
            if (listBtnElem) listBtnElem.style.opacity = '0.6';
          }
        }
      }
    });
  }

  renderLedgerBillsAndPayments(ledgerData, selectedCustomer) {
    // Store the selected customer globally
    window.currentSelectedCustomer = selectedCustomer || null;
    this.updateLedgerActionButtonsVisibility(window.currentSelectedCustomer);
    
    let billsToShow = [];
    let paymentsToShow = [];

    if (selectedCustomer) {
      const customer = ledgerData.find(c => c.customerName === selectedCustomer);
      if (customer) {
        billsToShow = customer.bills || [];
        paymentsToShow = customer.payments || [];
        
        const customerHeader = document.getElementById('ledgerSelectedCustomer');
        customerHeader.textContent = selectedCustomer;
        
        const headerContainer = customerHeader.parentElement;
        if (headerContainer && !headerContainer.querySelector('#setLedgerFolderBtn')) {
          const folderBtn = document.createElement('button');
          folderBtn.id = 'setLedgerFolderBtn';
          folderBtn.innerHTML = '📁 FOLDER';
          folderBtn.style.cssText = 'font-size: 10px; padding: 4px 8px; background: #ffffff; color: #000000; border: 1px solid #000000; border-radius: 2px; cursor: pointer; margin-left: 12px; font-weight: 700; font-family: "Courier New", monospace; vertical-align: middle;';
          folderBtn.onclick = () => this.setExportFolder(selectedCustomer);
          customerHeader.appendChild(folderBtn);
          // Async: highlight button if a folder is already saved for this customer
          if (window.LedgerFileUtils) {
            window.LedgerFileUtils.getHandle(selectedCustomer).then(handle => {
              if (handle && document.getElementById('setLedgerFolderBtn') === folderBtn) {
                folderBtn.innerHTML = `✅ ${handle.name}`;
                folderBtn.style.background = '#e8f5e9';
                folderBtn.style.borderColor = '#4CAF50';
                folderBtn.style.color = '#2e7d32';
              }
            }).catch(() => {});
          }
        }
        
        if (headerContainer && !headerContainer.querySelector('#shareLedgerBtn')) {
          const shareBtn = document.createElement('button');
          shareBtn.id = 'shareLedgerBtn';
          shareBtn.innerHTML = '🔗 SHARE LEDGER';
          shareBtn.style.cssText = 'font-size: 10px; padding: 4px 8px; background: #ffffff; color: #000000; border: 1px solid #000000; border-radius: 2px; cursor: pointer; margin-left: 12px; font-weight: 700; font-family: "Courier New", monospace; vertical-align: middle;';
          shareBtn.onclick = () => {
             const customerObj = ledgerData.find(c => c.customerName === selectedCustomer);
             if (customerObj && (customerObj.customer_id || customerObj.customerId)) {
               const customerId = customerObj.customer_id || customerObj.customerId;
               let token = customerObj.ledger_token || customerObj.ledgerToken || customerObj.token;
               
               const renderShareMenu = (ledgerUrl) => {
                  const oldPopup = document.getElementById('shareLedgerBillingPopup');
                  if (oldPopup && document.body.contains(oldPopup)) {
                    document.body.removeChild(oldPopup);
                  }

                  const shareOptions = document.createElement('div');
                  shareOptions.id = 'shareLedgerBillingPopup';
                  shareOptions.style.cssText = 'position: fixed; background: #ffffff; border: 1px solid #111827; border-radius: 6px; padding: 10px; box-shadow: 0 10px 25px -5px rgba(0, 0, 0, 0.3), 0 8px 10px -6px rgba(0, 0, 0, 0.2); z-index: 2147483646 !important; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; width: 190px;';
                  shareOptions.innerHTML = `
                    <div style="margin-bottom: 8px; font-size: 11px; font-weight: 700; color: #374151; letter-spacing: 0.5px; text-transform: uppercase;">Share Ledger Link</div>
                    <button id="copyLinkBtn" style="display: flex; align-items: center; justify-content: center; gap: 6px; width: 100%; margin-bottom: 6px; padding: 7px 10px; font-size: 12px; font-weight: 500; cursor: pointer; background: #f9fafb; color: #111827; border: 1px solid #d1d5db; border-radius: 4px; transition: background 0.15s;">📋 Copy Link</button>
                    <button id="waLinkBtn" style="display: flex; align-items: center; justify-content: center; gap: 6px; width: 100%; margin-bottom: 6px; padding: 7px 10px; font-size: 12px; font-weight: 500; cursor: pointer; background: #25D366; color: white; border: none; border-radius: 4px; transition: opacity 0.15s;">💬 WhatsApp</button>
                    <button id="viewTrackingShortcutBtn" style="display: flex; align-items: center; justify-content: center; gap: 6px; width: 100%; padding: 7px 10px; font-size: 12px; font-weight: 500; cursor: pointer; background: #111827; color: white; border: none; border-radius: 4px; transition: opacity 0.15s;">📡 View Activity</button>
                  `;
                  
                  const rect = shareBtn.getBoundingClientRect();
                  let topPos = rect.bottom + 6;
                  let leftPos = rect.left;
                  if (topPos + 160 > window.innerHeight) {
                    topPos = Math.max(10, rect.top - 165);
                  }
                  if (leftPos + 200 > window.innerWidth) {
                    leftPos = Math.max(10, window.innerWidth - 210);
                  }
                  shareOptions.style.top = topPos + 'px';
                  shareOptions.style.left = leftPos + 'px';
                  
                  document.body.appendChild(shareOptions);
                  
                  const copyUrl = ledgerUrl + (ledgerUrl.includes("?") ? "&" : "?") + "src=manual_share";
                  const waUrl = ledgerUrl + (ledgerUrl.includes("?") ? "&" : "?") + "src=whatsapp";
                  
                  const copyBtn = document.getElementById('copyLinkBtn');
                  if (copyBtn) {
                    copyBtn.onclick = async (ev) => {
                      ev.stopPropagation();
                      try {
                        if (navigator.clipboard && navigator.clipboard.writeText) {
                          await navigator.clipboard.writeText(copyUrl);
                        } else {
                          const ta = document.createElement('textarea');
                          ta.value = copyUrl;
                          ta.style.position = 'fixed';
                          ta.style.opacity = '0';
                          document.body.appendChild(ta);
                          ta.focus();
                          ta.select();
                          document.execCommand('copy');
                          document.body.removeChild(ta);
                        }
                        this.showNotification('Ledger link copied to clipboard!', 'success');
                      } catch (_) {
                        this.showNotification('Failed to copy link', 'error');
                      }
                      if (document.body.contains(shareOptions)) document.body.removeChild(shareOptions);
                    };
                  }
                  
                  const waBtn = document.getElementById('waLinkBtn');
                  if (waBtn) {
                    waBtn.onclick = (ev) => {
                      ev.stopPropagation();
                      const msg = encodeURIComponent('Hello! You can view your bills, payments, and ledger balance here: ' + waUrl);
                      window.open('https://wa.me/?text=' + msg, '_blank');
                      if (document.body.contains(shareOptions)) document.body.removeChild(shareOptions);
                    };
                  }
                  
                  const trackShortcut = document.getElementById('viewTrackingShortcutBtn');
                  if (trackShortcut) {
                    trackShortcut.onclick = () => {
                      if (document.body.contains(shareOptions)) document.body.removeChild(shareOptions);
                      const targetId = token || customerId;
                      if (typeof window.openLedgerTrackingModal === 'function') {
                        window.openLedgerTrackingModal(targetId, customerObj.customerName || selectedCustomer);
                      } else {
                        const script = document.createElement('script');
                        script.src = '/shared/ledger-tracking-modal.js';
                        script.onload = () => {
                          if (typeof window.openLedgerTrackingModal === 'function') {
                            window.openLedgerTrackingModal(targetId, customerObj.customerName || selectedCustomer);
                          }
                        };
                        document.body.appendChild(script);
                      }
                    };
                  }
                 
                 setTimeout(() => {
                   const closeFn = (e) => {
                     if (!shareOptions.contains(e.target)) {
                       if (document.body.contains(shareOptions)) document.body.removeChild(shareOptions);
                       document.removeEventListener('click', closeFn);
                     }
                   };
                   document.addEventListener('click', closeFn);
                 }, 100);
               };

               if (token) {
                 renderShareMenu(`${window.location.origin}/ledger/${token}`);
               } else {
                 fetch(`/api/contacts/${customerId}`, { credentials: 'same-origin' })
                   .then(res => res.json())
                   .then(data => {
                     const contact = data.data || data;
                     token = contact.ledger_token || contact.ledgerToken || contact.token;
                     if (token) {
                       customerObj.ledger_token = token;
                       customerObj.ledgerToken = token;
                       customerObj.token = token;
                     }
                     const url = token ? `${window.location.origin}/ledger/${token}` : `${window.location.origin}/customer-ledger.html?id=${customerId}`;
                     renderShareMenu(url);
                   })
                   .catch(() => {
                     const url = `${window.location.origin}/customer-ledger.html?id=${customerId}`;
                     renderShareMenu(url);
                   });
               }
             } else {
               this.showNotification('Customer ID not found. Please wait for sync.', 'warning');
             }
          };
          customerHeader.appendChild(shareBtn);

          const trackHeaderBtn = document.createElement('button');
          trackHeaderBtn.id = 'trackingLedgerBtn';
          trackHeaderBtn.innerHTML = '📡 TRACKING';
          trackHeaderBtn.title = 'View Customer Ledger Link Telemetry & Read Receipts';
          trackHeaderBtn.style.cssText = 'font-size: 10px; padding: 4px 8px; background: #f3f4f6; color: #000000; border: 1px solid #000000; border-radius: 2px; cursor: pointer; margin-left: 6px; font-weight: 700; font-family: "Courier New", monospace; vertical-align: middle;';
          trackHeaderBtn.onclick = () => {
            const customerObj = ledgerData.find(c => c.customerName === selectedCustomer);
            const targetId = customerObj?.ledger_token || customerObj?.customer_id || customerObj?.customerId;
            if (targetId) {
              if (typeof window.openLedgerTrackingModal === 'function') {
                window.openLedgerTrackingModal(targetId, selectedCustomer);
              } else {
                const script = document.createElement('script');
                script.src = '/shared/ledger-tracking-modal.js';
                script.onload = () => {
                  if (typeof window.openLedgerTrackingModal === 'function') {
                    window.openLedgerTrackingModal(targetId, selectedCustomer);
                  }
                };
                document.body.appendChild(script);
              }
            } else {
              this.showNotification('Please select a customer to view tracking', 'info');
            }
          };
          customerHeader.appendChild(trackHeaderBtn);
        }

        const due = customer.amountDue || 0;
        const openingBalance = customer.opening_balance || 0;
        const daysOverdue = customer.daysOverdue || 0;
        
        // Format the display with opening balance breakdown
        let displayDue = '';
        let openingInfo = '';
        
        if (openingBalance !== 0) {
          const total_debit = customer.total_debit || 0;
          const total_credit = customer.total_credit || 0;
          
          // FIFO Logic: Apply total credit (payments + credit notes) to opening balance first
          const remainingOpening = Math.max(0, openingBalance - total_credit);
          const remainingInvoices = total_debit - Math.max(0, total_credit - openingBalance);
          
          openingInfo = ` | Opening: ₹${remainingOpening.toFixed(2)}`;
          displayDue = `Amount Due: ₹${due.toFixed(2)} (Invoices: ₹${remainingInvoices.toFixed(2)}${openingInfo})`;
        } else {
          displayDue = due < 0 ? `Credit: ₹${Math.abs(due).toFixed(2)}` : `Amount Due: ₹${due.toFixed(2)}`;
        }
        
        const total_credit = customer.total_credit || 0;
        const lastBillDays = this.getDaysAgo(customer.lastBillDate);
        const lastPmtDays = this.getDaysAgo(customer.lastPaymentDate);
        const lastBillDisplay = customer.lastBillDate && customer.lastBillDate !== 'N/A' ? this.formatCivilDisplayDate(customer.lastBillDate) : null;
        const lastPmtDisplay = customer.lastPaymentDate && customer.lastPaymentDate !== 'N/A' ? this.formatCivilDisplayDate(customer.lastPaymentDate) : null;
        const lastBillStr = lastBillDays && lastBillDisplay ? `${lastBillDays} (${lastBillDisplay})` : 'None';
        const lastPmtStr = lastPmtDays && lastPmtDisplay ? `${lastPmtDays} (${lastPmtDisplay})` : 'None';
        
        const metrics = `${displayDue} | Total Payments: ₹${total_credit.toFixed(2)} | Days Overdue: ${daysOverdue > 0 ? daysOverdue : 'None'} | Last Bill: ${lastBillStr} | Last Payment: ${lastPmtStr}`;
        document.getElementById('ledgerCustomerMetrics').textContent = metrics;
      }
    } else {
      // Filter out excluded customers for "All Customers" view (except for workers)
      const statsLedgerData = ledgerData.filter(c => !this.isExcluded(c));
      
      billsToShow = statsLedgerData.flatMap(c => c.bills || []);
      paymentsToShow = statsLedgerData.flatMap(c => c.payments || []);
      document.getElementById('ledgerSelectedCustomer').textContent = 'All Customers';
      const totalDue = statsLedgerData.reduce((sum, c) => sum + (c.amountDue || 0), 0);
      const totalOpening = statsLedgerData.reduce((sum, c) => sum + (c.opening_balance || 0), 0);
      const totalDebit = statsLedgerData.reduce((sum, c) => sum + (c.total_debit || 0), 0);
      const totalCredit = statsLedgerData.reduce((sum, c) => sum + (c.total_credit || 0), 0);
      
      // Calculate sum of individual FIFO results for accurate summary breakdown
      let totalRemainingOpening = 0;
      let totalRemainingInvoices = 0;
      statsLedgerData.forEach(c => {
        const ob = c.opening_balance || 0;
        const dr = c.total_debit || 0;
        const cr = c.total_credit || 0;
        totalRemainingOpening += Math.max(0, ob - cr);
        totalRemainingInvoices += dr - Math.max(0, cr - ob);
      });
      
      // Show positive value for credit (negative balance)
      let displayTotalDue = '';
      if (totalOpening !== 0) {
        displayTotalDue = `Total Amount Due: ₹${totalDue.toFixed(2)} (Invoices: ₹${totalRemainingInvoices.toFixed(2)}, Opening: ₹${totalRemainingOpening.toFixed(2)})`;
      } else {
        displayTotalDue = totalDue < 0 ? `Total Credit: ₹${Math.abs(totalDue).toFixed(2)}` : `Total Amount Due: ₹${totalDue.toFixed(2)}`;
      }
      
      document.getElementById('ledgerCustomerMetrics').textContent = `${displayTotalDue} | Total Collected: ₹${totalCredit.toFixed(2)} | Customers: ${statsLedgerData.length}`;
    }

    document.getElementById('ledgerBillsCount').textContent = `(${billsToShow.length})`;
    document.getElementById('ledgerPaymentsCount').textContent = `(${paymentsToShow.length})`;

    const viewBillsBtn = document.getElementById('ledgerViewBills');
    const viewPaymentsBtn = document.getElementById('ledgerViewPayments');
    const viewAllBtn = document.getElementById('ledgerViewAll');
    const billsContainer = document.getElementById('ledgerBillsContainer');
    const paymentsContainer = document.getElementById('ledgerPaymentsContainer');
    const unifiedContainer = document.getElementById('ledgerUnifiedContainer');
    const billsColumn = billsContainer?.closest('.ledger-bills-column') || billsContainer?.parentElement;
    const paymentsColumn = paymentsContainer?.closest('.ledger-payments-column') || paymentsContainer?.parentElement;
    const unifiedColumn = unifiedContainer?.closest('.ledger-unified-column') || unifiedContainer?.parentElement;
    const columnsWrapper = billsContainer?.closest('.ledger-columns-container');

    const updateColumnVisibility = (mode) => {
      window.currentLedgerFilter = mode;
      const isMobile = window.innerWidth < 768;
      if (columnsWrapper) {
        columnsWrapper.setAttribute('data-mode', mode.toLowerCase());
      }
      
      if (mode === 'BILLS') {
        if (billsColumn) { billsColumn.style.display = 'flex'; billsColumn.style.flex = '1'; billsColumn.classList.add('active-column'); }
        if (billsContainer) { billsContainer.style.display = 'flex'; billsContainer.style.flex = '1'; }
        if (paymentsColumn) { paymentsColumn.style.display = 'none'; paymentsColumn.style.flex = '0'; paymentsColumn.classList.remove('active-column'); }
        if (paymentsContainer) { paymentsContainer.style.display = 'none'; paymentsContainer.style.flex = '0'; }
        if (unifiedColumn) { unifiedColumn.style.display = 'none'; unifiedColumn.style.flex = '0'; unifiedColumn.classList.remove('active-column'); }
        if (unifiedContainer) { unifiedContainer.style.display = 'none'; unifiedContainer.style.flex = '0'; }
        viewBillsBtn.style.background = '#000000'; viewBillsBtn.style.color = '#ffffff';
        viewPaymentsBtn.style.background = '#ffffff'; viewPaymentsBtn.style.color = '#000000';
        viewAllBtn.style.background = '#ffffff'; viewAllBtn.style.color = '#000000';
      } else if (mode === 'PAYMENTS') {
        if (billsColumn) { billsColumn.style.display = 'none'; billsColumn.style.flex = '0'; billsColumn.classList.remove('active-column'); }
        if (billsContainer) { billsContainer.style.display = 'none'; billsContainer.style.flex = '0'; }
        if (paymentsColumn) { paymentsColumn.style.display = 'flex'; paymentsColumn.style.flex = '1'; paymentsColumn.classList.add('active-column'); }
        if (paymentsContainer) { paymentsContainer.style.display = 'flex'; paymentsContainer.style.flex = '1'; }
        if (unifiedColumn) { unifiedColumn.style.display = 'none'; unifiedColumn.style.flex = '0'; unifiedColumn.classList.remove('active-column'); }
        if (unifiedContainer) { unifiedContainer.style.display = 'none'; unifiedContainer.style.flex = '0'; }
        viewPaymentsBtn.style.background = '#000000'; viewPaymentsBtn.style.color = '#ffffff';
        viewBillsBtn.style.background = '#ffffff'; viewBillsBtn.style.color = '#000000';
        viewAllBtn.style.background = '#ffffff'; viewAllBtn.style.color = '#000000';
      } else {
        // BOTH / ALL
        if (isMobile) {
          // On mobile, BOTH shows the Unified Chronological Feed Column exclusively, replacing top-and-bottom split!
          if (billsColumn) { billsColumn.style.display = 'none'; billsColumn.style.flex = '0'; billsColumn.classList.remove('active-column'); }
          if (billsContainer) { billsContainer.style.display = 'none'; billsContainer.style.flex = '0'; }
          if (paymentsColumn) { paymentsColumn.style.display = 'none'; paymentsColumn.style.flex = '0'; paymentsColumn.classList.remove('active-column'); }
          if (paymentsContainer) { paymentsContainer.style.display = 'none'; paymentsContainer.style.flex = '0'; }
          if (unifiedColumn) { unifiedColumn.style.display = 'flex'; unifiedColumn.style.flex = '1'; unifiedColumn.classList.add('active-column'); }
          if (unifiedContainer) { unifiedContainer.style.display = 'flex'; unifiedContainer.style.flex = '1'; }
        } else {
          // On desktop, BOTH shows Bills and Payments side by side
          if (billsColumn) { billsColumn.style.display = 'flex'; billsColumn.style.flex = '1'; billsColumn.classList.add('active-column'); }
          if (billsContainer) { billsContainer.style.display = 'flex'; billsContainer.style.flex = '1'; }
          if (paymentsColumn) { paymentsColumn.style.display = 'flex'; paymentsColumn.style.flex = '1'; paymentsColumn.classList.add('active-column'); }
          if (paymentsContainer) { paymentsContainer.style.display = 'flex'; paymentsContainer.style.flex = '1'; }
          if (unifiedColumn) { unifiedColumn.style.display = 'none'; unifiedColumn.style.flex = '0'; unifiedColumn.classList.remove('active-column'); }
          if (unifiedContainer) { unifiedContainer.style.display = 'none'; unifiedContainer.style.flex = '0'; }
        }
        viewAllBtn.style.background = '#000000'; viewAllBtn.style.color = '#ffffff';
        viewBillsBtn.style.background = '#ffffff'; viewBillsBtn.style.color = '#000000';
        viewPaymentsBtn.style.background = '#ffffff'; viewPaymentsBtn.style.color = '#000000';
      }
    };

    viewBillsBtn.onclick = () => updateColumnVisibility('BILLS');
    viewPaymentsBtn.onclick = () => updateColumnVisibility('PAYMENTS');
    viewAllBtn.onclick = () => updateColumnVisibility('BOTH');

    // Attach resize listener so resizing between desktop and mobile updates layout dynamically
    if (columnsWrapper && !columnsWrapper._hasResizeHandler) {
      columnsWrapper._hasResizeHandler = true;
      window.addEventListener('resize', () => {
        if (window.currentViewMode !== 'timeline' && window.currentLedgerFilter === 'BOTH') {
          updateColumnVisibility('BOTH');
        }
      });
    }

    // Restore previously selected filter
    const prevFilter = window.currentLedgerFilter || 'BOTH';
    updateColumnVisibility(prevFilter);

    // Calculate Settlement Map (FIFO Reconciliation)
    let settlementMap = {};
    if (selectedCustomer) {
      const customer = ledgerData.find(c => c.customerName === selectedCustomer);
      if (customer) {
        settlementMap = this.calculateSettlementMap(billsToShow, paymentsToShow, customer.opening_balance || 0);
      }
    } else {
      // Global View: Calculate per-customer maps and merge
      ledgerData.forEach(c => {
        const customerMap = this.calculateSettlementMap(c.bills || [], c.payments || [], c.opening_balance || 0);
        Object.assign(settlementMap, customerMap);
      });
    }

    this.renderBillsGroupedByMonth(billsToShow, settlementMap);
    this.renderPaymentsGroupedByMonth(paymentsToShow, selectedCustomer);
    this.renderUnifiedGroupedByMonth(billsToShow, paymentsToShow, settlementMap, selectedCustomer);
  }

  renderBillsGroupedByMonth(bills, settlementMap = {}) {
    const container = document.getElementById('ledgerBillsContainer');
    
    if (bills.length === 0) {
      container.innerHTML = '<div style="padding: 32px 16px; text-align: center; color: #999999; font-size: 12px; font-family: \'Courier New\', monospace;">━━━ NO BILLS ━━━</div>';
      return;
    }

    const grouped = {};
    bills.forEach(b => {
      const date = new Date(b.invoice_date || b.bill_date || b.created_at);

      const key = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
      const monthYear = date.toLocaleDateString('en-US', { year: 'numeric', month: 'long' });
      if (!grouped[key]) grouped[key] = { monthYear, bills: [] };
      grouped[key].bills.push(b);
    });

    const sortedKeys = Object.keys(grouped).sort().reverse();

    container.innerHTML = sortedKeys.map(key => {
      const group = grouped[key];
      return `
        <div style="margin-bottom: 24px;">
          <div style="padding: 8px 12px; background: #000000; font-weight: 700; font-size: 11px; color: #ffffff; border-radius: 2px; margin-bottom: 12px; font-family: 'Courier New', monospace; letter-spacing: 0.3px; text-transform: uppercase;">█ ${group.monthYear}</div>
          ${group.bills.map(b => this.renderBillRecord(b, settlementMap[b.id])).join('')}
        </div>
      `;
    }).join('');
    this.attachBillRecordListeners(container);
  }

  renderPaymentsGroupedByMonth(payments, selectedCustomer) {
    const container = document.getElementById('ledgerPaymentsContainer');
    
    const sortedKeys = [];
    const grouped = {};
    
    if (payments.length > 0) {
      payments.forEach(p => {
        const date = new Date(p.payment_date || p.date || p.created_at);

        const key = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
        const monthYear = date.toLocaleDateString('en-US', { year: 'numeric', month: 'long' });
        if (!grouped[key]) grouped[key] = { monthYear, payments: [] };
        grouped[key].payments.push(p);
      });
      sortedKeys.push(...Object.keys(grouped).sort().reverse());
    }

    let html = '';
    
    // Add opening balance card at the top (only if opening_balance > 0)
    if (selectedCustomer) {
      html += `
        <div id="opening-balance-container" style="display: none;">
          <div class="ledger-payment-record opening-balance-record" data-opening-balance="true" style="padding: 12px; background: #ffffff; border: 2px solid #1e40af; border-radius: 2px; margin-bottom: 8px; cursor: pointer; transition: all 0.15s; font-family: 'Courier New', monospace;">
            <div style="display: flex; justify-content: space-between; align-items: start; margin-bottom: 6px;">
              <div style="font-weight: 700; color: #1e40af; font-size: 12px; letter-spacing: 0.3px;">📊 OPENING BALANCE</div>
              <div style="font-size: 10px; font-weight: 800; color: #ffffff; background: #1e40af; padding: 2px 4px; border: 1px solid #1e40af; border-radius: 2px; text-transform: uppercase; letter-spacing: 0.4px;">◆ START</div>
            </div>
            <div style="display: flex; justify-content: space-between; font-size: 11px; color: #333333; margin-bottom: 4px;">
              <span>█ From Old ERP</span>
              <span id="openingBalanceAmount" style="font-weight: 700; color: #1e40af;">Loading...</span>
            </div>
            <div style="font-size: 10px; color: #1e40af; letter-spacing: 0.2px;">◆ ${selectedCustomer} | Carryover Balance</div>
            <div id="details-opening-balance" style="display: none; margin-top: 10px; padding-top: 10px; border-top: 1px solid #cccccc;"></div>
          </div>
        </div>
      `;
    }
    
    if (payments.length === 0) {
      container.innerHTML = html + '<div style="padding: 32px 16px; text-align: center; color: #999999; font-size: 12px; font-family: \'Courier New\', monospace;">━━━ NO PAYMENTS ━━━</div>';
      
      // Attach listeners for opening balance card
      this.attachPaymentRecordListeners(container);
      
      // Fetch and display opening balance
      if (selectedCustomer) {
        this.fetchAndDisplayOpeningBalance(selectedCustomer, container);
      }
      return;
    }

    html += sortedKeys.map(key => {
      const group = grouped[key];
      return `
        <div style="margin-bottom: 12px;">
          <div style="padding: 8px 12px; background: #000000; font-weight: 700; font-size: 11px; color: #ffffff; border-radius: 2px; margin-bottom: 8px; font-family: 'Courier New', monospace; letter-spacing: 0.3px; text-transform: uppercase;">█ ${group.monthYear}</div>
          ${group.payments.map(p => this.renderPaymentRecord(p)).join('')}
        </div>
      `;
    }).join('');

    container.innerHTML = html;
    this.attachPaymentRecordListeners(container);
    
    // Fetch and display opening balance
    if (selectedCustomer) {
      this.fetchAndDisplayOpeningBalance(selectedCustomer, container);
    }
  }

  renderUnifiedGroupedByMonth(bills, payments, settlementMap = {}, selectedCustomer) {
    const container = document.getElementById('ledgerUnifiedContainer');
    if (!container) return;

    const allRecords = [];
    bills.forEach(b => {
      allRecords.push({
        type: 'BILL',
        date: b.invoice_date || b.bill_date || b.created_at || '2026-01-01',
        item: b
      });
    });
    payments.forEach(p => {
      allRecords.push({
        type: 'PAYMENT',
        date: p.payment_date || p.date || p.created_at || '2026-01-01',
        item: p
      });
    });

    allRecords.sort((a, b) => new Date(b.date) - new Date(a.date));

    const countSpan = document.getElementById('ledgerUnifiedCount');
    if (countSpan) countSpan.textContent = `(${allRecords.length})`;

    let html = '';

    if (selectedCustomer) {
      html += `
        <div id="unified-opening-balance-container" style="display: none;">
          <div class="ledger-payment-record opening-balance-record" data-opening-balance="true" style="padding: 12px; background: #f0f8ff; border: 2px solid #1e40af; border-radius: 2px; margin-bottom: 8px; cursor: pointer; transition: all 0.15s; font-family: 'Courier New', monospace;">
            <div style="display: flex; justify-content: space-between; align-items: start; margin-bottom: 6px;">
              <div style="font-weight: 700; color: #1e40af; font-size: 12px; letter-spacing: 0.3px;">📊 OPENING BALANCE</div>
              <div style="font-size: 10px; font-weight: 800; color: #ffffff; background: #1e40af; padding: 2px 4px; border: 1px solid #1e40af; border-radius: 2px; text-transform: uppercase; letter-spacing: 0.4px;">◆ START</div>
            </div>
            <div style="display: flex; justify-content: space-between; font-size: 11px; color: #333333; margin-bottom: 4px;">
              <span>█ From Old ERP</span>
              <span id="unifiedOpeningBalanceAmount" style="font-weight: 700; color: #1e40af;">Loading...</span>
            </div>
            <div style="font-size: 10px; color: #1e40af; letter-spacing: 0.2px;">◆ ${selectedCustomer} | Carryover Balance</div>
            <div id="details-unified-opening-balance" style="display: none; margin-top: 10px; padding-top: 10px; border-top: 1px solid #cccccc;"></div>
          </div>
        </div>
      `;
    }

    if (allRecords.length === 0) {
      container.innerHTML = html + '<div style="padding: 32px 16px; text-align: center; color: #999999; font-size: 12px; font-family: \'Courier New\', monospace;">━━━ NO TRANSACTIONS ━━━</div>';
      if (selectedCustomer) {
        this.fetchAndDisplayOpeningBalanceUnified(selectedCustomer, container);
      }
      return;
    }

    const grouped = {};
    allRecords.forEach(rec => {
      const date = new Date(rec.date);
      const key = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
      const monthYear = date.toLocaleDateString('en-US', { year: 'numeric', month: 'long' });
      if (!grouped[key]) grouped[key] = { monthYear, records: [] };
      grouped[key].records.push(rec);
    });

    const sortedKeys = Object.keys(grouped).sort().reverse();

    html += sortedKeys.map(key => {
      const group = grouped[key];
      return `
        <div style="margin-bottom: 16px;">
          <div style="padding: 8px 12px; background: #000000; font-weight: 700; font-size: 11px; color: #ffffff; border-radius: 2px; margin-bottom: 8px; font-family: 'Courier New', monospace; letter-spacing: 0.3px; text-transform: uppercase;">█ ${group.monthYear}</div>
          ${group.records.map(rec => {
            if (rec.type === 'BILL') {
              return this.renderBillRecord(rec.item, settlementMap[rec.item.id], 'unified-bill-');
            } else {
              return this.renderPaymentRecord(rec.item, 'unified-payment-');
            }
          }).join('')}
        </div>
      `;
    }).join('');

    container.innerHTML = html;
    this.attachBillRecordListeners(container);
    this.attachPaymentRecordListeners(container);

    if (selectedCustomer) {
      this.fetchAndDisplayOpeningBalanceUnified(selectedCustomer, container);
    }
  }

  async fetchAndDisplayOpeningBalanceUnified(customerName, container) {
    try {
      const response = await fetch(`/api/contacts?search=${encodeURIComponent(customerName)}`);
      if (response.ok) {
        const result = await response.json();
        const contacts = result.data || result;
        if (Array.isArray(contacts) && contacts.length > 0) {
          const customer = contacts.find(c => c.name && c.name.toLowerCase() === customerName.toLowerCase());
          if (customer) {
            const openingBalance = customer.opening_balance || 0;
            const containerDiv = container.querySelector('#unified-opening-balance-container');
            if (containerDiv) {
              if (openingBalance > 0) {
                containerDiv.style.display = 'block';
                const amountSpan = container.querySelector('#unifiedOpeningBalanceAmount');
                if (amountSpan) {
                  const absAmount = Math.abs(openingBalance).toFixed(2);
                  let balanceDisplay = `₹${absAmount}`;
                  let colorStyle = openingBalance < 0 ? 'color: #16a34a;' : 'color: #dc2626;';
                  if (openingBalance === 0) {
                    balanceDisplay = '₹0.00';
                    colorStyle = 'color: #666666;';
                  }
                  amountSpan.innerHTML = `<span style="${colorStyle} font-weight: 700;">${balanceDisplay}</span>`;
                }
              } else {
                containerDiv.style.display = 'none';
              }
            }
          }
        }
      }
    } catch (error) {
      log.error('Error fetching unified opening balance:', error);
    }
  }

  async fetchAndDisplayOpeningBalance(customerName, container) {
    try {
      // Fetch customer opening balance from contacts API
      const response = await fetch(`/api/contacts?search=${encodeURIComponent(customerName)}`);
      if (response.ok) {
        const result = await response.json();
        const contacts = result.data || result;
        
        if (Array.isArray(contacts) && contacts.length > 0) {
          const customer = contacts.find(c => c.name && c.name.toLowerCase() === customerName.toLowerCase());
          if (customer) {
            const openingBalance = customer.opening_balance || 0;
            
            // Only show opening balance card if opening_balance > 0
            const containerDiv = container.querySelector('#opening-balance-container');
            if (containerDiv) {
              if (openingBalance > 0) {
                containerDiv.style.display = 'block';
                const amountSpan = container.querySelector('#openingBalanceAmount');
                if (amountSpan) {
                  const absAmount = Math.abs(openingBalance).toFixed(2);
                  let balanceDisplay = `₹${absAmount}`;
                  let colorStyle = openingBalance < 0 ? 'color: #16a34a;' : 'color: #dc2626;';
                  
                  if (openingBalance === 0) {
                    balanceDisplay = '₹0.00';
                    colorStyle = 'color: #666666;';
                  }
                  
                  amountSpan.innerHTML = `<span style="${colorStyle} font-weight: 700;">${balanceDisplay}</span>`;
                }
              } else {
                // Hide if opening_balance is 0 or less
                containerDiv.style.display = 'none';
              }
            }
          }
        }
      }
    } catch (error) {
      log.error('Error fetching opening balance:', error);
    }
  }

  escapeHtml(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  getLinkedOrdersForBill(bill) {
    if (!bill) return [];
    const scoped = typeof this.getScopedBillingData === 'function' ? this.getScopedBillingData() : null;
    const orders = scoped?.orders || this.billingApp?.billingData?.orders || [];
    if (!Array.isArray(orders) || orders.length === 0) return [];

    const billRefs = [bill.invoice_no, bill.reference_no, bill.id]
      .map(v => String(v || '').trim().toLowerCase())
      .filter(Boolean);
    if (billRefs.length === 0) return [];

    const billCustomerId = bill.customer_id !== undefined && bill.customer_id !== null ? String(bill.customer_id) : '';

    return orders.filter(order => {
      if (!order) return false;
      const orderRef = String(order.bill_reference || '').trim().toLowerCase();
      if (!orderRef || !billRefs.includes(orderRef)) return false;
      if (billCustomerId && order.customer_id !== undefined && order.customer_id !== null) {
        return String(order.customer_id) === billCustomerId;
      }
      return true;
    });
  }

  formatOrderStageLabel(order) {
    const stage = String(order?.current_stage || order?.status || '').trim().toLowerCase();
    if (stage === 'stage3' || stage === 'complete' || stage === 'completed' || stage === 'delivered') return 'DISPATCHED';
    if (stage === 'stage2' || stage === 'qc' || stage === 'packing') return 'QC / PACKING';
    if (stage === 'stage1' || stage === 'pending' || stage === 'ordered') return 'ORDERED';
    return stage ? stage.toUpperCase() : 'ORDER';
  }

  getOrderTimingMetrics(order, bill, settlementInfo) {
    const billRawDate = bill?.invoice_date || bill?.bill_date || bill?.created_at;
    const processDays = (order?.order_date && billRawDate)
      ? LedgerView.getCivilDaysDiff(order.order_date, billRawDate)
      : null;

    const deliveryAnchor = order?.delivery_date || billRawDate;
    let deliveryToSettleDays = null;
    let isSettled = false;

    if (settlementInfo?.settled && deliveryAnchor) {
      isSettled = true;
      const baseSettleDays = Number(settlementInfo.days ?? 0);
      if (order?.delivery_date && billRawDate) {
        const delParsed = LedgerView.parseCivilDate(order.delivery_date);
        const billParsed = LedgerView.parseCivilDate(billRawDate);
        const offsetDays = (delParsed && billParsed)
          ? Math.round((billParsed.dateObj.getTime() - delParsed.dateObj.getTime()) / (1000 * 60 * 60 * 24))
          : 0;
        deliveryToSettleDays = Math.max(0, baseSettleDays + offsetDays);
      } else {
        deliveryToSettleDays = Math.max(0, baseSettleDays);
      }
    } else if (deliveryAnchor) {
      deliveryToSettleDays = LedgerView.getCivilDaysDiff(deliveryAnchor);
    }

    return { processDays, totalDays: deliveryToSettleDays, isSettled };
  }

  renderOrderTimingBadges(order, bill, settlementInfo) {
    const { processDays, totalDays, isSettled } = this.getOrderTimingMetrics(order, bill, settlementInfo);
    const badges = [];

    if (processDays !== null) {
      let procColor = '#16a34a';
      if (processDays > 7) procColor = '#dc2626';
      else if (processDays > 3) procColor = '#eab308';
      else if (processDays > 1) procColor = '#2563eb';
      badges.push(
        `<span style="font-size: 8px; font-weight: 900; color: #ffffff; background: ${procColor}; padding: 2px 5px; border-radius: 2px; white-space: nowrap; text-transform: uppercase; letter-spacing: 0.5px; border: 1px solid rgba(0,0,0,0.12);">⚡ ${processDays}D PROCESS</span>`
      );
    }

    if (totalDays !== null) {
      let totalColor = '#6b7280';
      let totalLabel = `⌛ ${totalDays}D DEL AGE`;
      if (isSettled) {
        if (totalDays <= 5) totalColor = '#16a34a';
        else if (totalDays <= 10) totalColor = '#84cc16';
        else if (totalDays <= 20) totalColor = '#eab308';
        else if (totalDays <= 35) totalColor = '#f97316';
        else totalColor = '#dc2626';
        totalLabel = `✓ ${totalDays}D DEL→SETTLED`;
      } else {
        if (totalDays <= 7) totalColor = '#6b7280';
        else if (totalDays <= 15) totalColor = '#eab308';
        else if (totalDays <= 30) totalColor = '#f97316';
        else totalColor = '#dc2626';
      }
      badges.push(
        `<span style="font-size: 8px; font-weight: 900; color: #ffffff; background: ${totalColor}; padding: 2px 5px; border-radius: 2px; white-space: nowrap; text-transform: uppercase; letter-spacing: 0.5px; border: 1px solid rgba(0,0,0,0.12);">${totalLabel}</span>`
      );
    }

    return badges.join(' ');
  }

  renderOrderSummaryStrip(linkedOrders, bill = null, settlementInfo = null) {
    if (!Array.isArray(linkedOrders) || linkedOrders.length === 0) return '';

    return `
      <div class="ledger-bill-order-strip" style="margin-top: 6px; padding-top: 6px; border-top: 1px dashed #cccccc; display: flex; flex-direction: column; gap: 4px;">
        ${linkedOrders.map(order => {
          const orderNo = this.escapeHtml(order.order_number || `ORD-${order.id}`);
          const stageRaw = String(order?.current_stage || order?.status || '').trim().toLowerCase();
          const isDispatched = stageRaw === 'stage3' || stageRaw === 'complete' || stageRaw === 'completed' || stageRaw === 'delivered';
          const stageBadge = !isDispatched
            ? `<span style="font-size: 8px; font-weight: 800; padding: 2px 5px; border: 1px solid #374151; border-radius: 2px; background: #ffffff; color: #111827; letter-spacing: 0.4px;">${this.escapeHtml(this.formatOrderStageLabel(order))}</span>`
            : '';
          const timingBadgesHtml = this.renderOrderTimingBadges(order, bill, settlementInfo);
          const orderDate = order.order_date ? this.formatCivilDisplayDate(order.order_date) : '';
          const deliveryDate = order.delivery_date ? this.formatCivilDisplayDate(order.delivery_date) : '';
          const items = Array.isArray(order.items) ? order.items : [];
          const totalUnits = items.reduce((sum, it) => sum + Number(it.received_quantity > 0 ? it.received_quantity : (it.quantity ?? it.qty ?? 0)), 0);
          const metaParts = [];
          if (orderDate) metaParts.push(`Ord: ${orderDate}`);
          if (deliveryDate) metaParts.push(`Del: ${deliveryDate}`);
          if (items.length > 0) metaParts.push(`${items.length} item${items.length === 1 ? '' : 's'}${totalUnits > 0 ? ` (${totalUnits} qty)` : ''}`);
          if (Number(order.cases) > 0) metaParts.push(`${Number(order.cases)} case${Number(order.cases) === 1 ? '' : 's'}`);
          if (order.transport) metaParts.push(this.escapeHtml(order.transport));
          if (order.lr_no) metaParts.push(`LR: ${this.escapeHtml(order.lr_no)}`);

          return `
            <div style="font-size: 10px; color: #222222; background: #f3f4f6; border: 1px solid #d1d5db; border-radius: 2px; padding: 5px 6px;">
              <div style="display: flex; justify-content: space-between; align-items: center; gap: 6px; flex-wrap: wrap;">
                <span style="font-weight: 700; color: #000000;">📦 ${orderNo}</span>
                <div style="display: flex; align-items: center; gap: 4px; flex-wrap: wrap;">
                  ${timingBadgesHtml}
                  ${stageBadge}
                </div>
              </div>
              ${metaParts.length > 0 ? `<div style="font-size: 9px; color: #4b5563; margin-top: 3px; line-height: 1.3;">${metaParts.join(' · ')}</div>` : ''}
            </div>
          `;
        }).join('')}
      </div>
    `;
  }

  renderExpandedOrderDetails(billId, settlementInfo = null) {
    const scoped = typeof this.getScopedBillingData === 'function' ? this.getScopedBillingData() : null;
    const bills = scoped?.bills || this.billingApp?.billingData?.bills || [];
    const bill = bills.find(b => String(b.id) === String(billId));
    const linkedOrders = this.getLinkedOrdersForBill(bill);
    if (!linkedOrders.length) return '';

    return `
      <div style="margin-bottom: 10px; padding: 8px; background: #ffffff; border: 1px solid #999999; border-radius: 2px;">
        <div style="font-size: 10px; font-weight: 800; color: #000000; text-transform: uppercase; letter-spacing: 0.5px; margin-bottom: 6px;">📦 Linked Order Details</div>
        ${linkedOrders.map((order, idx) => {
          const orderNo = this.escapeHtml(order.order_number || `ORD-${order.id}`);
          const timingBadgesHtml = this.renderOrderTimingBadges(order, bill, settlementInfo);
          const orderDate = order.order_date ? this.formatCivilDisplayDate(order.order_date) : '—';
          const deliveryDate = order.delivery_date ? this.formatCivilDisplayDate(order.delivery_date) : '';
          const lrDate = order.lr_date ? this.formatCivilDisplayDate(order.lr_date) : '';
          const items = Array.isArray(order.items) ? order.items : [];
          const notesText = order.delivery_notes || order.order_notes || order.notes || '';

          const dispatchParts = [];
          if (Number(order.cases) > 0) dispatchParts.push(`Cases: ${Number(order.cases)}`);
          if (order.transport) dispatchParts.push(`Transport: ${this.escapeHtml(order.transport)}`);
          if (order.lr_no) dispatchParts.push(`LR: ${this.escapeHtml(order.lr_no)}${lrDate ? ` (${lrDate})` : ''}`);

          return `
            <div style="${idx > 0 ? 'margin-top: 8px; padding-top: 8px; border-top: 1px dashed #cccccc;' : ''}">
              <div style="display: flex; justify-content: space-between; align-items: center; gap: 6px; flex-wrap: wrap; margin-bottom: 4px;">
                <span style="font-size: 11px; font-weight: 700; color: #000000; display: inline-flex; align-items: center; gap: 6px; flex-wrap: wrap;">${orderNo} ${timingBadgesHtml}</span>
                <button type="button" onclick="event.stopPropagation(); window.currentLedgerView.openLinkedOrder('${order.id}')" style="font-size: 9px; padding: 2px 6px; background: #ffffff; color: #000000; border: 1px solid #000000; border-radius: 2px; cursor: pointer; font-weight: 700; font-family: 'Courier New', monospace;">OPEN ORDER ↗</button>
              </div>
              <div style="font-size: 10px; color: #333333; margin-bottom: 4px;">
                Ordered: ${orderDate}${deliveryDate ? ` · Delivered: ${deliveryDate}` : ''}
              </div>
              ${dispatchParts.length > 0 ? `<div style="font-size: 10px; color: #333333; margin-bottom: 4px;">${dispatchParts.join(' · ')}</div>` : ''}
              ${items.length > 0 ? `
                <div style="margin-top: 4px; border-top: 1px dotted #cccccc; padding-top: 4px; display: flex; flex-direction: column; gap: 2px;">
                  ${items.map(it => {
                    const name = this.escapeHtml(it.product_name || 'Item');
                    const packText = it.pack || (it.pack_size_value ? `${it.pack_size_value}${it.pack_size_type || ''}` : '');
                    const extra = [packText ? this.escapeHtml(packText) : '', it.batch_no ? `Batch: ${this.escapeHtml(it.batch_no)}` : ''].filter(Boolean).join(' · ');
                    const orderedQty = Number(it.quantity ?? it.qty ?? 0);
                    const receivedQty = Number(it.received_quantity ?? it.received_qty ?? 0);
                    const qtyLabel = receivedQty > 0 && receivedQty !== orderedQty
                      ? `${receivedQty}/${orderedQty}`
                      : `${orderedQty || receivedQty}`;
                    const lineTotal = Number(it.line_total ?? ((receivedQty > 0 ? receivedQty : orderedQty) * Number(it.unit_price ?? it.price ?? 0)));
                    return `
                      <div style="display: flex; justify-content: space-between; gap: 8px; font-size: 10px; color: #111111;">
                        <span>• <strong>${name}</strong>${extra ? ` <span style="color: #555555;">(${extra})</span>` : ''} × ${qtyLabel}</span>
                        <span style="font-weight: 700; white-space: nowrap;">₹${lineTotal.toFixed(2)}</span>
                      </div>
                    `;
                  }).join('')}
                </div>
              ` : ''}
              ${notesText ? `<div style="font-size: 9px; color: #555555; margin-top: 4px; font-style: italic;">Note: ${this.escapeHtml(notesText)}</div>` : ''}
            </div>
          `;
        }).join('')}
      </div>
    `;
  }

  openLinkedOrder(orderId) {
    const app = window.currentBillingApp || this.billingApp;
    if (!app) return;
    const scoped = typeof this.getScopedBillingData === 'function' ? this.getScopedBillingData() : null;
    const orders = scoped?.orders || app.billingData?.orders || [];
    const order = orders.find(o => String(o.id) === String(orderId));
    app.switchView('orders');
    if (order && typeof app.navigateToItem === 'function') {
      setTimeout(() => {
        app.navigateToItem({ data: order }, 'order');
      }, 600);
    }
  }

  renderBillAmountWithDue(bill, settlementInfo) {
    const amount = Number(bill?.total || 0).toFixed(2);
    if (!settlementInfo) {
      return `<span style="font-weight: 700; color: #000000;">₹${amount}</span>`;
    }

    const remaining = settlementInfo.settled ? 0 : Math.max(0, Number(settlementInfo.remaining ?? 0));
    const paid = Number(settlementInfo.paid ?? 0);

    let dueBg = '#dcfce7';
    let dueBorder = '#22c55e';
    let dueColor = '#15803d';
    if (remaining > 0.01) {
      if (paid > 0.01) {
        dueBg = '#fef3c7';
        dueBorder = '#f59e0b';
        dueColor = '#b45309';
      } else {
        dueBg = '#fee2e2';
        dueBorder = '#ef4444';
        dueColor = '#b91c1c';
      }
    }

    return `
      <span style="display: inline-flex; align-items: center; gap: 6px; flex-wrap: wrap; justify-content: flex-end;">
        <span class="invoice-due-badge" style="font-size: 9px; font-weight: 800; color: ${dueColor}; background: ${dueBg}; border: 1px solid ${dueBorder}; padding: 1px 5px; border-radius: 2px; white-space: nowrap; letter-spacing: 0.3px;">DUE ₹${remaining.toFixed(2)}</span>
        <span style="font-weight: 700; color: #000000;">₹${amount}</span>
      </span>
    `;
  }

  renderBillRecord(bill, settlementInfo, prefix = '') {
    const billId = bill.id; // Use the numeric database ID
    const invoiceNo = bill.invoice_no || billId; // Use invoice_no for API, fallback to ID
    const displayId = bill.reference_no || `BILL-${Date.now()}`; // Use reference_no for display
    const billRawDate = bill.invoice_date || bill.bill_date || bill.created_at;
    const date = this.formatCivilDisplayDate(billRawDate);


    const amount = (bill.total || 0).toFixed(2);
    const status = bill.status || 'Pending';
    const statusSym = status === 'Paid' ? '✓' : (status === 'Overdue' ? '✕' : '○');
    const statusBorder = status === 'Paid' ? '#000000' : (status === 'Overdue' ? '#000000' : '#666666');
    const statusBg = status === 'Paid' ? '#ffffff' : (status === 'Overdue' ? '#f5f5f5' : '#fafafa');

    // Settlement Counter Badge Logic 
    let settlementHtml = '';
    if (settlementInfo) {
      const days = settlementInfo.days || 1;
      const settled = settlementInfo.settled;
      
      let badgeColor = '#6b7280'; // Default Grey
      let label = settled ? `SETTLED IN ${days}D` : `${days}D OUTSTANDING`;
      
      if (settled) {
        if (days <= 3) badgeColor = '#16a34a'; // Green
        else if (days <= 7) badgeColor = '#84cc16'; // Lime
        else if (days <= 14) badgeColor = '#eab308'; // Yellow
        else if (days <= 30) badgeColor = '#f97316'; // Orange
        else badgeColor = '#dc2626'; // Red
        label = `✓ SETTLED ${days}D`;
      } else {
        if (days <= 7) badgeColor = '#6b7280'; // Grey
        else if (days <= 15) badgeColor = '#eab308'; // Yellow
        else if (days <= 30) badgeColor = '#f97316'; // Orange
        else badgeColor = '#dc2626'; // Red
        label = `⌛ ${days}D AGE`;
      }

      settlementHtml = `
        <div class="settlement-badge" style="font-size: 8px; font-weight: 900; color: #ffffff; background: ${badgeColor}; padding: 3px 6px; border-radius: 2px; white-space: nowrap; text-transform: uppercase; letter-spacing: 0.6px; margin-top: 4px; border: 1px solid rgba(0,0,0,0.1); box-shadow: 0 1px 2px rgba(0,0,0,0.1); display: inline-block;">
          ${label}
        </div>`;
    }

    const workerBadgeHtml = (!this.isWorkerUser() && window.renderWorkerBadge)
      ? window.renderWorkerBadge(bill, { compact: true })
      : '';

    const billAuditInfo = JSON.stringify({
      type: 'Invoice',
      id: bill.id,
      name: `Invoice ${displayId} (${bill.customer_name || 'Customer'})`,
      created_by_role: bill.created_by_role,
      created_by_name: bill.created_by_name,
      last_edited_by_role: bill.last_edited_by_role,
      last_edited_by_name: bill.last_edited_by_name,
      date: bill.invoice_date || bill.bill_date || bill.created_at,
      created_at: bill.created_at
    });

    return `
      <div class="ledger-bill-record" data-bill-id="${billId}" data-invoice-no="${invoiceNo}" data-settled="${settlementInfo?.settled ? '1' : '0'}" data-settlement-days="${settlementInfo?.days ?? ''}" data-worker-audit='${billAuditInfo.replace(/'/g, "&#39;")}' style="padding: 12px; background: ${statusBg}; border: 1px solid ${statusBorder}; border-radius: 2px; margin-bottom: 8px; cursor: pointer; transition: all 0.15s; font-family: 'Courier New', monospace;">
        <div style="display: flex; justify-content: space-between; align-items: start; margin-bottom: 6px;">
          <div style="font-weight: 700; color: #000000; font-size: 12px; letter-spacing: 0.3px; display: flex; align-items: center; gap: 6px; flex-wrap: wrap;"><span>${displayId}</span> ${workerBadgeHtml}</div>
          <div style="display: flex; flex-direction: column; align-items: flex-end;">
            <div style="font-size: 10px; font-weight: 800; color: #000000; background: transparent; padding: 2px 4px; border: 1px solid #000000; border-radius: 2px; text-transform: uppercase; letter-spacing: 0.4px;">${statusSym} ${status}</div>
            ${settlementHtml}
          </div>
        </div>
        <div style="display: flex; justify-content: space-between; align-items: center; font-size: 11px; color: #333333; margin-bottom: 4px; gap: 8px;">
          <span>█ <span class="editable-date">${date}</span></span>
          ${this.renderBillAmountWithDue(bill, settlementInfo)}
        </div>
        <div style="font-size: 10px; color: #666666; letter-spacing: 0.2px;">◆ ${bill.customer_name || 'Unknown'}</div>
        ${this.renderOrderSummaryStrip(this.getLinkedOrdersForBill(bill), bill, settlementInfo)}
        <div id="details-${prefix}${billId}" style="display: none; margin-top: 10px; padding-top: 10px; border-top: 1px solid #cccccc;"></div>
      </div>
    `;
  }

  renderPaymentRecord(payment, prefix = '') {
    const paymentId = payment.id; // Use the numeric database ID
    const paymentRawDate = payment.payment_date || payment.date || payment.created_at;
    const date = this.formatCivilDisplayDate(paymentRawDate);


    const amount = (payment.amount || 0).toFixed(2);
    const creditAmount = (payment.credit_amount || payment.amount || 0).toFixed(2);
    const method = payment.payment_medium || payment.method || 'Cash';
    const reason = payment.reason || 'N/A';
    const isCredit = payment.type === 'CREDIT_NOTE';
    const displayRef = payment.reference_number || (isCredit ? '📋 CREDIT NOTE' : '✓ PAYMENT');
    const workerBadgeHtml = (!this.isWorkerUser() && window.renderWorkerBadge)
      ? window.renderWorkerBadge(payment, { compact: true })
      : '';

    const paymentAuditInfo = JSON.stringify({
      type: isCredit ? 'Credit Note' : 'Payment',
      id: payment.id,
      name: `${isCredit ? 'Credit Note' : 'Payment'} (${payment.customer_name || 'Customer'})`,
      created_by_role: payment.created_by_role,
      created_by_name: payment.created_by_name,
      last_edited_by_role: payment.last_edited_by_role,
      last_edited_by_name: payment.last_edited_by_name,
      date: payment.payment_date || payment.created_at,
      created_at: payment.created_at
    });

    return `
      <div class="ledger-payment-record${isCredit ? ' credit-note-card' : ''}" data-payment-id="${paymentId}" data-worker-audit='${paymentAuditInfo.replace(/'/g, "&#39;")}' style="padding: 12px; background: #ffffff; border: 2px solid #000000; border-radius: 2px; margin-bottom: 8px; cursor: pointer; transition: all 0.15s; font-family: 'Courier New', monospace;">
        <div style="display: flex; justify-content: space-between; align-items: start; margin-bottom: 6px;">
          <div class="payment-ref-number" style="font-weight: 700; color: #000000; font-size: 12px; letter-spacing: 0.3px; display: flex; align-items: center; gap: 6px; flex-wrap: wrap;"><span>${displayRef}</span> ${workerBadgeHtml} ${payment.attachment_data ? '<span style="font-size: 11px; margin-left: 4px;" title="Image Attached">📎</span>' : ''}</div>
          <div style="font-size: 10px; font-weight: 800; color: #ffffff; background: ${isCredit ? '#f59e0b' : '#000000'}; padding: 2px 4px; border: 1px solid #000000; border-radius: 2px; text-transform: uppercase; letter-spacing: 0.4px;">${isCredit ? '+ CR' : '✓ DONE'}</div>
        </div>
        <div style="display: flex; justify-content: space-between; font-size: 11px; color: #333333; margin-bottom: 4px;">
          <span>█ <span class="editable-date">${date}</span></span>
          <span style="font-weight: 700; color: ${isCredit ? '#f59e0b' : '#000000'};">+₹${isCredit ? creditAmount : amount}</span>
        </div>
        <div style="font-size: 10px; color: #666666; letter-spacing: 0.2px;">◆ ${payment.customer_name || 'Unknown'} | ${isCredit ? reason : method}</div>
        <div id="details-${prefix}${paymentId}" style="display: none; margin-top: 10px; padding-top: 10px; border-top: 1px solid #cccccc;"></div>
      </div>
    `;
  }

  attachBillRecordListeners(container = document) {
    container.querySelectorAll('.ledger-bill-record').forEach(record => {
      record.addEventListener('click', (e) => {
        e.stopPropagation();
        const billId = record.dataset.billId;
        const invoiceNo = record.dataset.invoiceNo;
        const detailsDiv = record.querySelector('div[id^="details-"]');
        if (!detailsDiv) return;
        const isExpanded = detailsDiv.style.display !== 'none';

        document.querySelectorAll('.ledger-bill-record').forEach(r => {
          if (r !== record) {
            const rDetails = r.querySelector('div[id^="details-"]');
            if (rDetails) rDetails.style.display = 'none';
            r.style.background = '#fafafa';
            r.style.borderColor = '#666666';
            r.style.boxShadow = 'none';
          }
        });

        if (isExpanded) {
          detailsDiv.style.display = 'none';
          record.style.background = '#fafafa';
          record.style.borderColor = '#666666';
          record.style.boxShadow = 'none';
        } else {
          const settlementInfo = record.dataset.settlementDays !== ''
            ? { settled: record.dataset.settled === '1', days: Number(record.dataset.settlementDays) }
            : null;
          detailsDiv.innerHTML = `
            ${this.renderExpandedOrderDetails(billId, settlementInfo)}
            <div style="display: flex; gap: 4px; flex-wrap: wrap;">
              <button onclick="window.currentLedgerView.viewDocument('invoice', '${billId}')" style="font-size: 10px; padding: 6px 10px; background: #000000; color: #ffffff; border: 1px solid #000000; border-radius: 2px; cursor: pointer; transition: all 0.15s; font-weight: 600; font-family: 'Courier New', monospace; letter-spacing: 0.3px;">◆ VIEW</button>
              <button onclick="window.currentBillingApp.exportBill('${billId}')" style="font-size: 10px; padding: 6px 10px; background: #ffffff; color: #000000; border: 1px solid #000000; border-radius: 2px; cursor: pointer; transition: all 0.15s; font-weight: 600; font-family: 'Courier New', monospace; letter-spacing: 0.3px;">█ EXPORT</button>
              <button onclick="window.currentBillingApp.printDocument('invoice', '${billId}')" style="font-size: 10px; padding: 6px 10px; background: #ffffff; color: #000000; border: 1px solid #000000; border-radius: 2px; cursor: pointer; transition: all 0.15s; font-weight: 600; font-family: 'Courier New', monospace; letter-spacing: 0.3px;">▲ PRINT</button>
              <button onclick="window.currentBillingApp.editBill('${billId}')" style="font-size: 10px; padding: 6px 10px; background: #ffffff; color: #000000; border: 1px solid #000000; border-radius: 2px; cursor: pointer; transition: all 0.15s; font-weight: 600; font-family: 'Courier New', monospace; letter-spacing: 0.3px;">✎ EDIT</button>
              <button onclick="window.currentBillingApp.deleteBill('${billId}')" style="font-size: 10px; padding: 6px 10px; background: #000000; color: #ffffff; border: 1px solid #000000; border-radius: 2px; cursor: pointer; transition: all 0.15s; font-weight: 600; font-family: 'Courier New', monospace; letter-spacing: 0.3px;">✕ DELETE</button>
            </div>
          `;
          detailsDiv.style.display = 'block';
          record.style.background = '#e8e8e8';
          record.style.borderColor = '#000000';
          record.style.boxShadow = 'inset 0 0 0 1px #000000';
        }
      });
    });
  }

  attachPaymentRecordListeners(container = document) {
    container.querySelectorAll('.ledger-payment-record').forEach(record => {
      record.addEventListener('click', (e) => {
        e.stopPropagation();
        const isOpeningBalance = record.dataset.openingBalance === 'true';
        const paymentId = isOpeningBalance ? 'opening-balance' : record.dataset.paymentId;
        const detailsDiv = record.querySelector('div[id^="details-"]');
        if (!detailsDiv) return;
        const isExpanded = detailsDiv.style.display !== 'none';

        document.querySelectorAll('.ledger-payment-record').forEach(r => {
          const rDetails = r.querySelector('div[id^="details-"]');
          if (rDetails) rDetails.style.display = 'none';
          r.style.background = '#ffffff';
          r.style.borderColor = r.dataset.openingBalance === 'true' ? '#1e40af' : '#000000';
          r.style.boxShadow = 'none';
        });

        if (isExpanded) {
          detailsDiv.style.display = 'none';
          record.style.background = '#ffffff';
          record.style.borderColor = isOpeningBalance ? '#1e40af' : '#000000';
          record.style.boxShadow = 'none';
        } else {
          if (isOpeningBalance) {
            // Opening balance card details with action buttons
            const selectedCustomerName = document.getElementById('ledgerSelectedCustomer')?.textContent || '';
            detailsDiv.innerHTML = `
              <div style="display: flex; gap: 4px; flex-wrap: wrap;">
                <button onclick="window.currentLedgerView.viewDocument('opening-balance', '${selectedCustomerName}')" style="font-size: 10px; padding: 6px 10px; background: #000000; color: #ffffff; border: 1px solid #1e40af; border-radius: 2px; cursor: pointer; transition: all 0.15s; font-weight: 600; font-family: 'Courier New', monospace; letter-spacing: 0.3px;">◆ VIEW</button>
                <button onclick="window.currentLedgerView.exportOpeningBalance('${selectedCustomerName}')" style="font-size: 10px; padding: 6px 10px; background: #ffffff; color: #1e40af; border: 1px solid #1e40af; border-radius: 2px; cursor: pointer; transition: all 0.15s; font-weight: 600; font-family: 'Courier New', monospace; letter-spacing: 0.3px;">█ EXPORT</button>
                <button onclick="window.currentBillingApp.printDocument('opening-balance', '${selectedCustomerName}')" style="font-size: 10px; padding: 6px 10px; background: #ffffff; color: #1e40af; border: 1px solid #1e40af; border-radius: 2px; cursor: pointer; transition: all 0.15s; font-weight: 600; font-family: 'Courier New', monospace; letter-spacing: 0.3px;">▲ PRINT</button>
                <button onclick="window.currentLedgerView.editOpeningBalance('${selectedCustomerName}')" style="font-size: 10px; padding: 6px 10px; background: #ffffff; color: #1e40af; border: 1px solid #1e40af; border-radius: 2px; cursor: pointer; transition: all 0.15s; font-weight: 600; font-family: 'Courier New', monospace; letter-spacing: 0.3px;">✎ EDIT</button>
              </div>
            `;
            record.style.background = '#f0f8ff';
            record.style.borderColor = '#1e40af';
            record.style.boxShadow = 'inset 0 0 0 2px #1e40af';
          } else {
            // Payment record details
            const paymentObj = window.currentBillingApp.billingData.payments.find(p => p.id == paymentId);
            const attachmentData = paymentObj?.attachment_data || '';
            const isCredit = paymentObj?.type === 'CREDIT_NOTE';
            const attachmentHtml = (attachmentData && !isCredit) ? `<button onclick="window.currentLedgerView.showAttachmentViewer('${paymentId}')" style="font-size: 10px; padding: 6px 10px; background: #000000; color: #ffffff; border: 1px solid #000000; border-radius: 2px; cursor: pointer; transition: all 0.15s; font-weight: 600; font-family: 'Courier New', monospace; letter-spacing: 0.3px;">🖼️ ATTACHMENT</button>` : '';
            detailsDiv.innerHTML = `
              <div style="display: flex; gap: 4px; flex-wrap: wrap;">
                <button onclick="window.currentLedgerView.viewDocument('payment', '${paymentId}')" style="font-size: 10px; padding: 6px 10px; background: #000000; color: #ffffff; border: 1px solid #000000; border-radius: 2px; cursor: pointer; transition: all 0.15s; font-weight: 600; font-family: 'Courier New', monospace; letter-spacing: 0.3px;">◆ VIEW</button>
                ${attachmentHtml}
                <button onclick="window.currentBillingApp.exportPayment('${paymentId}')" style="font-size: 10px; padding: 6px 10px; background: #ffffff; color: #000000; border: 1px solid #000000; border-radius: 2px; cursor: pointer; transition: all 0.15s; font-weight: 600; font-family: 'Courier New', monospace; letter-spacing: 0.3px;">█ EXPORT</button>
                <button onclick="window.currentBillingApp.printDocument('payment', '${paymentId}')" style="font-size: 10px; padding: 6px 10px; background: #ffffff; color: #000000; border: 1px solid #000000; border-radius: 2px; cursor: pointer; transition: all 0.15s; font-weight: 600; font-family: 'Courier New', monospace; letter-spacing: 0.3px;">▲ PRINT</button>
                <button onclick="window.currentBillingApp.deletePayment('${paymentId}')" style="font-size: 10px; padding: 6px 10px; background: #000000; color: #ffffff; border: 1px solid #000000; border-radius: 2px; cursor: pointer; transition: all 0.15s; font-weight: 600; font-family: 'Courier New', monospace; letter-spacing: 0.3px;">✕ DELETE</button>
                <button onclick="window.currentBillingApp.editPayment('${paymentId}')" style="font-size: 10px; padding: 6px 10px; background: #ffffff; color: #000000; border: 1px solid #000000; border-radius: 2px; cursor: pointer; transition: all 0.15s; font-weight: 600; font-family: 'Courier New', monospace; letter-spacing: 0.3px;">✎ EDIT</button>
              </div>
              <div style="${attachmentData ? 'display: block;' : 'display: none;'} margin-top: 12px; padding-top: 12px; border-top: 1px solid #eaeaea;">
                <div style="font-size: 10px; color: #666; margin-bottom: 8px; font-weight: 800; text-transform: uppercase;">Image Attachment Thumbnail:</div>
                <img src="${attachmentData}" onclick="window.currentLedgerView.showAttachmentViewer('${paymentId}')" style="max-height: 160px; max-width: 100%; border-radius: 6px; border: 1px solid #ddd; padding: 2px; background: #fff; box-shadow: 0 2px 4px rgba(0,0,0,0.05); object-fit: contain; cursor: pointer;">
              </div>
            `;
            record.style.background = '#f5f5f5';
            record.style.borderColor = '#000000';
            record.style.boxShadow = 'inset 0 0 0 2px #000000';
          }
          detailsDiv.style.display = 'block';
        }
      });
    });
  }

  showAttachmentViewer(paymentId) {
    const paymentObj = window.currentBillingApp?.billingData?.payments?.find(p => p.id == paymentId);
    if (!paymentObj || !paymentObj.attachment_data) return;

    const imageUrl = paymentObj.attachment_data;
    const isCredit = paymentObj.type === 'CREDIT_NOTE';
    const RefName = paymentObj.reference_number || (isCredit ? 'Credit Note' : 'Payment');
    const title = '🖼️ Attachment: ' + RefName;

    const modalId = 'unified-doc-modal-' + Date.now();
    const modal = document.createElement('div');
    modal.id = modalId;
    modal.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;background:rgba(0,0,0,0.6);display:flex;align-items:center;justify-content:center;z-index:2147483646;pointer-events:auto;';

    modal.innerHTML = `
      <div style="position:fixed;top:5%;left:5%;width:90%;height:90%;background:white;border-radius:8px;display:flex;flex-direction:column;box-shadow:0 10px 40px rgba(0,0,0,0.6);z-index:2147483647;font-family:'Courier New',monospace;">
        <div style="padding:16px;border-bottom:1px solid rgba(0,0,0,0.1);display:flex;justify-content:space-between;align-items:center;">
          <h3 style="margin:0;font-size:14px;font-weight:700;letter-spacing:0.5px;"></h3>
          <div style="display:flex;gap:8px;align-items:center;color:#666;">
            <span style="font-size:10px;color:#999;">Hold Z + scroll/drag to zoom/pan | Double-click to reset</span>
            <button id="close-attachment-modal" style="background:none;border:none;font-size:24px;cursor:pointer;color:#666;margin-left:12px;">&times;</button>
          </div>
        </div>
        <div style="flex:1;overflow:auto;display:flex;align-items:center;justify-content:center;background:#f5f5f5;">
          <img id="unified-attachment-img" src="${imageUrl}" style="max-width:100%;max-height:100%;object-fit:contain;" />
        </div>
        <div style="padding:12px;border-top:1px solid rgba(0,0,0,0.1);background:#fafbfc;display:flex;gap:8px;justify-content:flex-end;">
          <button id="download-attachment-btn" style="padding:8px 16px;background:#4CAF50;color:white;border:none;border-radius:4px;cursor:pointer;font-weight:600;font-size:11px;">📥 Download</button>
          <button id="close-attachment-btn" style="padding:8px 16px;background:#999;color:white;border:none;border-radius:4px;cursor:pointer;font-weight:600;font-size:11px;">Close</button>
        </div>
      </div>
    `;
    
    document.body.appendChild(modal);

    const closeHandler = () => {
      modal.remove();
    };

    document.getElementById('close-attachment-modal').onclick = closeHandler;
    document.getElementById('close-attachment-btn').onclick = closeHandler;
    document.getElementById('download-attachment-btn').onclick = () => {
      const a = document.createElement('a');
      a.href = imageUrl;
      a.download = `Attachment-${RefName}.png`;
      a.click();
    };

    modal.onclick = (e) => {
      if (e.target === modal) closeHandler();
    };

    // Setup zoom/pan interactions
    (function setupPreviewInteractions() {
      const img = document.getElementById('unified-attachment-img');
      if (!img) return;

      const modalEl = document.getElementById(modalId);
      let scale = 1;
      let minScale = 0.2;
      let maxScale = 5;
      let translate = { x: 0, y: 0 };
      let isPanning = false;
      let lastPointer = { x: 0, y: 0 };
      let zPressed = false;

      const applyTransform = () => {
        img.style.transform = `translate(${translate.x}px, ${translate.y}px) scale(${scale})`;
        img.style.transformOrigin = 'center center';
      };

      // Keyboard controls
      window.addEventListener('keydown', (e) => {
        if (e.key === 'z' || e.key === 'Z') zPressed = true;
      });
      window.addEventListener('keyup', (e) => {
        if (e.key === 'z' || e.key === 'Z') zPressed = false;
      });

      // Wheel zoom when Z held
      modalEl.addEventListener('wheel', (ev) => {
        if (!zPressed) return;
        ev.preventDefault();
        const delta = -ev.deltaY;
        const factor = delta > 0 ? 1.12 : 0.88;
        const prevScale = scale;
        scale = Math.min(maxScale, Math.max(minScale, scale * factor));

        // Zoom towards pointer
        const rect = img.getBoundingClientRect();
        const offsetX = ev.clientX - rect.left - rect.width / 2;
        const offsetY = ev.clientY - rect.top - rect.height / 2;
        translate.x -= offsetX * (scale / prevScale - 1);
        translate.y -= offsetY * (scale / prevScale - 1);

        applyTransform();
      }, { passive: false });

      // Prevent context menu when panning
      modalEl.addEventListener('contextmenu', (ev) => {
        if (zPressed) ev.preventDefault();
      });

      // Pointer pan (right button) when Z held
      modalEl.addEventListener('pointerdown', (ev) => {
        if (!(zPressed && ev.button === 2)) return;
        ev.preventDefault();
        isPanning = true;
        lastPointer.x = ev.clientX;
        lastPointer.y = ev.clientY;
        modalEl.setPointerCapture(ev.pointerId);
        img.style.cursor = 'grabbing';
      });

      modalEl.addEventListener('pointermove', (ev) => {
        if (!isPanning) return;
        ev.preventDefault();
        const dx = ev.clientX - lastPointer.x;
        const dy = ev.clientY - lastPointer.y;
        lastPointer.x = ev.clientX;
        lastPointer.y = ev.clientY;
        translate.x += dx;
        translate.y += dy;
        applyTransform();
      });

      modalEl.addEventListener('pointerup', (ev) => {
        if (!isPanning) return;
        isPanning = false;
        try { modalEl.releasePointerCapture(ev.pointerId); } catch (e) {}
        img.style.cursor = 'auto';
      });

      // Double click resets
      img.addEventListener('dblclick', (ev) => {
        ev.preventDefault();
        scale = 1;
        translate.x = 0;
        translate.y = 0;
        applyTransform();
      });

      // Initial styles
      img.style.transition = 'transform 120ms ease-out';
      img.style.willChange = 'transform';
      img.style.cursor = 'auto';
      applyTransform();
    })();
  }

  async updateBillDate(billId, newDateStr, element) {
    const record = document.querySelector(`.ledger-bill-record[data-bill-id="${billId}"]`) || 
                   document.querySelector(`.timeline-record-card[data-bill-id="${billId}"]`);
    
    if (record) record.classList.add('transitioning');

    try {
      // Expecting DD-MM-YYYY or DD MMM YYYY (from timeline)
      // Normalize to YYYY-MM-DD
      let dateParts;
      if (newDateStr.includes('-')) {
        dateParts = newDateStr.split('-');
      } else {
        // Fallback or handle "03 Apr 2026" format
        const d = new Date(newDateStr);
        if (isNaN(d.getTime())) throw new Error("Invalid date format");
        dateParts = [d.getDate(), d.getMonth() + 1, d.getFullYear()];
      }

      if (dateParts.length !== 3) throw new Error("Invalid date format. Use DD-MM-YYYY");
      
      const day = String(dateParts[0]).padStart(2, '0');
      const month = String(dateParts[1]).padStart(2, '0');
      const year = dateParts[2];
      const isoDate = `${year}-${month}-${day}`;

      log.debug(`Updating Bill ${billId} date to ${isoDate}`);
      
      const response = await fetch(`/api/billing/${billId}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ invoice_date: isoDate })
      });

      if (!response.ok) throw new Error("Failed to update bill date");

      window.currentBillingApp.showNotification('✓ Date updated successfully', 'success');
      
      // Update local storage if needed
      const bill = this.billingApp.billingData.bills.find(b => b.id == billId);
      if (bill) bill.invoice_date = isoDate;
      
      // Trigger update animation
      if (record) {
        record.classList.remove('transitioning');
        this.applyLedgerSyncAnimations({ updatedBillIds: new Set([billId]) });
      }
      
    } catch (error) {
      log.error(error);
      if (record) record.classList.remove('transitioning');
      window.currentBillingApp.showNotification(`✕ Error: ${error.message}`, 'error');
    }
  }

  async updatePaymentDate(paymentId, newDateStr, element) {
    const record = document.querySelector(`.ledger-payment-record[data-payment-id="${paymentId}"]`) || 
                   document.querySelector(`.timeline-record-card[data-payment-id="${paymentId}"]`);
    
    if (record) record.classList.add('transitioning');

    try {
      // Normalize date parts
      let dateParts;
      if (newDateStr.includes('-')) {
        dateParts = newDateStr.split('-');
      } else {
        const d = new Date(newDateStr);
        if (isNaN(d.getTime())) throw new Error("Invalid date format");
        dateParts = [d.getDate(), d.getMonth() + 1, d.getFullYear()];
      }

      if (dateParts.length !== 3) throw new Error("Invalid date format. Use DD-MM-YYYY");
      
      const day = String(dateParts[0]).padStart(2, '0');
      const month = String(dateParts[1]).padStart(2, '0');
      const year = dateParts[2];
      const isoDate = `${year}-${month}-${day}`;

      log.debug(`Updating Payment ${paymentId} date to ${isoDate}`);
      
      const response = await fetch(`/api/billing/payments/${paymentId}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ created_at: isoDate })
      });

      if (!response.ok) throw new Error("Failed to update payment date");

      window.currentBillingApp.showNotification('✓ Date updated successfully', 'success');
      
      // Update local storage
      const payment = this.billingApp.billingData.payments.find(p => p.id == paymentId);
      if (payment) payment.created_at = isoDate;

      // Trigger update animation
      if (record) {
        record.classList.remove('transitioning');
        this.applyLedgerSyncAnimations({ updatedPaymentIds: new Set([paymentId]) });
      }
      
    } catch (error) {
      log.error(error);
      if (record) record.classList.remove('transitioning');
      window.currentBillingApp.showNotification(`✕ Error: ${error.message}`, 'error');
    }
  }

  async getLedgerData() {
    try {
      const isWorker = this.isWorkerUser();
      const scoped = this.billingApp?.getScopedBillingData ? this.billingApp.getScopedBillingData() : null;
      const accessibleNames = scoped && isWorker ? new Set(scoped.contacts.map(c => c.name).filter(Boolean)) : null;

      // Fetch customers with current_due (deduplicated & cached via BillingAPI)
      const result = this.billingApp?.api?.getLedgerCustomers 
        ? await this.billingApp.api.getLedgerCustomers({ forceRefresh: true }) 
        : await (await fetch('/api/billing/ledger/customers')).json();
      let ledgerCustomers = result.data || [];

      // Filter ledger customers for workers
      if (isWorker && accessibleNames) {
        ledgerCustomers = ledgerCustomers.filter(c => accessibleNames.has(c.customerName));
      }

      // Get local bills, payments, and orders for additional metrics (scoped for worker)
      const bills = scoped ? scoped.bills : (this.billingApp.billingData.bills || []);
      const payments = scoped ? scoped.payments : (this.billingApp.billingData.payments || []);
      const orders = scoped ? scoped.orders : (this.billingApp.billingData.orders || []);
      
      // Create map of customer data from ledger API
      const ledgerMap = {};
      ledgerCustomers.forEach(c => {
        ledgerMap[c.customerName] = c;
      });

      // Create map of local bills, payments, and orders by customer (scoped for worker)
      const localMap = {};
      const ensureLocalEntry = (c) => {
        if (!localMap[c]) localMap[c] = { customerName: c, bills: [], payments: [], orders: [] };
      };
      bills.forEach(b => {
        const c = b.customer_name || b.customer || 'Unknown';
        if (isWorker && accessibleNames && !accessibleNames.has(c)) return;
        ensureLocalEntry(c);
        localMap[c].bills.push(b);
      });
      payments.forEach(p => {
        const c = p.customer_name || p.customer || 'Unknown';
        if (isWorker && accessibleNames && !accessibleNames.has(c)) return;
        ensureLocalEntry(c);
        localMap[c].payments.push(p);
      });
      orders.forEach(o => {
        if (o.status && String(o.status).toLowerCase() === 'cancelled') return;
        const c = o.customer_name || o.customer || 'Unknown';
        if (isWorker && accessibleNames && !accessibleNames.has(c)) return;
        ensureLocalEntry(c);
        localMap[c].orders.push(o);
      });

      // Merge ledger data with local metrics
      const mergedData = {};
      
      // First add all customers from ledger - USE DATABASE VALUE, DON'T RECALCULATE
      Object.keys(ledgerMap).forEach(name => {
        const ledgerCustomer = ledgerMap[name];
        mergedData[name] = {
          customer_id: ledgerCustomer.customer_id,
          customerName: name,
          active: ledgerCustomer.active || 'ACTIVE',
          last_activity: ledgerCustomer.last_activity,
          opening_balance: ledgerCustomer.opening_balance || 0,
          exclude_from_stats: ledgerCustomer.exclude_from_stats || 0,
          created_by_role: ledgerCustomer.created_by_role,
          created_by_name: ledgerCustomer.created_by_name,
          last_edited_by_role: ledgerCustomer.last_edited_by_role,
          last_edited_by_name: ledgerCustomer.last_edited_by_name,
          amountDue: ledgerCustomer.amountDue, // USE DATABASE VALUE AS SINGLE SOURCE OF TRUTH (includes opening balance)
          current_due: ledgerCustomer.current_due || 0, // Current due without opening balance
          total_debit: ledgerCustomer.total_debit || 0,
          total_credit: ledgerCustomer.total_credit || 0,
          total_outstanding: ledgerCustomer.total_outstanding || 0, // Total (invoices + opening balance - payments)
          total_bills: ledgerCustomer.total_bills || 0,
          total_payments: ledgerCustomer.total_payments || 0,
          lastOrderDate: ledgerCustomer.lastOrderDate || 'N/A',
          lastBillDate: ledgerCustomer.lastBillDate || 'N/A',
          lastPaymentDate: ledgerCustomer.lastPaymentDate || 'N/A',
          bills: localMap[name]?.bills || [],
          payments: localMap[name]?.payments || [],
          orders: localMap[name]?.orders || [],
          ledger_token: ledgerCustomer.ledger_token || ledgerCustomer.ledgerToken || ledgerCustomer.token || null,
          ledgerToken: ledgerCustomer.ledger_token || ledgerCustomer.ledgerToken || ledgerCustomer.token || null,
          token: ledgerCustomer.ledger_token || ledgerCustomer.ledgerToken || ledgerCustomer.token || null,
          share_url: ledgerCustomer.share_url || null
        };
      });

      // Then add any local customers not in ledger (for real-time unsaved data)
      // These get calculated since they don't have a database row yet
      Object.keys(localMap).forEach(name => {
        if (!mergedData[name]) {
          const metrics = this.calculateCustomerMetrics(localMap[name].bills, localMap[name].payments, localMap[name].orders);
          mergedData[name] = {
            customer_id: null,
            customerName: name,
            active: 'ACTIVE',
            last_activity: null,
            opening_balance: 0, // Local data doesn't have opening balance from DB
            amountDue: metrics.amountDue,
            current_due: metrics.amountDue,
            total_outstanding: metrics.amountDue,
            daysOverdue: metrics.daysOverdue,
            lastOrderDate: metrics.lastOrderDate,
            lastBillDate: metrics.lastBillDate,
            lastPaymentDate: metrics.lastPaymentDate,
            daysSinceLastOrder: metrics.daysSinceLastOrder,
            daysSinceLastBill: metrics.daysSinceLastBill,
            daysSinceLastPayment: metrics.daysSinceLastPayment,
            bills: localMap[name].bills,
            payments: localMap[name].payments,
            orders: localMap[name].orders
          };
        } else {
          // For customers in ledger, calculate additional metrics from local data
          const metrics = this.calculateCustomerMetrics(mergedData[name].bills, mergedData[name].payments, mergedData[name].orders);
          mergedData[name].daysOverdue = metrics.daysOverdue;
          if (metrics.lastOrderDate !== 'N/A') mergedData[name].lastOrderDate = metrics.lastOrderDate;
          if (metrics.lastBillDate !== 'N/A') mergedData[name].lastBillDate = metrics.lastBillDate;
          if (metrics.lastPaymentDate !== 'N/A') mergedData[name].lastPaymentDate = metrics.lastPaymentDate;
          mergedData[name].daysSinceLastOrder = metrics.daysSinceLastOrder;
          mergedData[name].daysSinceLastBill = metrics.daysSinceLastBill;
          mergedData[name].daysSinceLastPayment = metrics.daysSinceLastPayment;
        }
      });

      return Object.values(mergedData).sort((a, b) => a.customerName.localeCompare(b.customerName));
    } catch (error) {
      log.error('Error fetching ledger data:', error);
      // Fallback to local calculation if API fails
      return this.getLedgerDataLocal();
    }
  }

  /**
   * Fallback local ledger data calculation (for when API is unavailable)
   */
  getLedgerDataLocal() {
    const isWorker = this.isWorkerUser();
    const scoped = this.billingApp?.getScopedBillingData ? this.billingApp.getScopedBillingData() : null;
    const bills = scoped ? scoped.bills : (this.billingApp.billingData.bills || []);
    const payments = scoped ? scoped.payments : (this.billingApp.billingData.payments || []);
    const orders = scoped ? scoped.orders : (this.billingApp.billingData.orders || []);
    const contacts = scoped ? scoped.contacts : (this.billingApp.billingData.contacts || []);
    const accessibleNames = scoped && isWorker ? new Set(contacts.map(c => c.name).filter(Boolean)) : null;

    const map = {};
    const ensureEntry = (c) => {
      if (!map[c]) map[c] = { customerName: c, bills: [], payments: [], orders: [] };
    };
    bills.forEach(b => {
      const c = b.customer_name || b.customer || 'Unknown';
      if (isWorker && accessibleNames && !accessibleNames.has(c)) return;
      ensureEntry(c);
      map[c].bills.push(b);
    });
    payments.forEach(p => {
      const c = p.customer_name || p.customer || 'Unknown';
      if (isWorker && accessibleNames && !accessibleNames.has(c)) return;
      ensureEntry(c);
      map[c].payments.push(p);
    });
    orders.forEach(o => {
      if (o.status && String(o.status).toLowerCase() === 'cancelled') return;
      const c = o.customer_name || o.customer || 'Unknown';
      if (isWorker && accessibleNames && !accessibleNames.has(c)) return;
      ensureEntry(c);
      map[c].orders.push(o);
    });
    Object.values(map).forEach(cd => {
      // Find exclusion flag & worker audit from contacts data
      const contact = contacts.find(con => con.name === cd.customerName);
      cd.exclude_from_stats = contact ? (contact.exclude_from_stats || 0) : 0;
      if (contact) {
        cd.created_by_role = contact.created_by_role;
        cd.created_by_name = contact.created_by_name;
        cd.last_edited_by_role = contact.last_edited_by_role;
        cd.last_edited_by_name = contact.last_edited_by_name;
      }
      
      Object.assign(cd, this.calculateCustomerMetrics(cd.bills, cd.payments, cd.orders));
    });
    return Object.values(map).sort((a, b) => a.customerName.localeCompare(b.customerName));
  }

  renderTimelineView(ledgerData) {
    this.showTimelineView(ledgerData);
  }

  showTimelineView(ledgerData) {
    window.currentViewMode = 'timeline';
    this.updateLedgerActionButtonsVisibility(window.currentSelectedCustomer || null);
    
    // Find the main workspace
    const customerHeader = document.getElementById('ledgerSelectedCustomer');
    if (!customerHeader) return;
    
    let mainWorkspace = customerHeader.closest('[style*="flex: 1; display: flex; flex-direction: column"]');
    if (!mainWorkspace) {
      mainWorkspace = customerHeader.parentElement.parentElement;
    }
    if (!mainWorkspace) return;

    // Collect all bills and payments with their dates
    const allRecords = [];
    
    // Filter by selected customer if one exists
    const recordsToProcess = window.currentSelectedCustomer 
      ? ledgerData.filter(c => c.customerName === window.currentSelectedCustomer)
      : ledgerData;

    const timelineSettlementMap = {};
    recordsToProcess.forEach(customer => {
      try {
        const customerMap = this.calculateSettlementMap(customer.bills || [], customer.payments || [], customer.opening_balance || 0);
        Object.assign(timelineSettlementMap, customerMap);
      } catch (_) {}
      (customer.bills || []).forEach(bill => {
        allRecords.push({
          type: 'BILL',
          date: bill.invoice_date || bill.bill_date || bill.date || '2026-01-01',
          item: bill

        });
      });
      (customer.payments || []).forEach(payment => {
        allRecords.push({
          type: 'PAYMENT',
          date: payment.payment_date || payment.date || payment.created_at || '2026-01-01',
          item: payment

        });
      });
    });

    // Sort by date (newest first)
    allRecords.sort((a, b) => new Date(b.date) - new Date(a.date));

    // Create timeline HTML
    let timelineHTML = `
      <div style="flex: 1; overflow-y: auto; padding: 32px; background: #ffffff;">
        <div style="max-width: 600px; position: relative;">
    `;

    // Draw timeline
    let previousMonth = null;
    allRecords.forEach((record, idx) => {
      const isLastItem = idx === allRecords.length - 1;
      const recordDate = new Date(record.date);
      const dateStr = recordDate.toLocaleDateString('en-IN', { year: 'numeric', month: 'short', day: 'numeric' });
      const currentMonth = recordDate.toLocaleDateString('en-IN', { year: 'numeric', month: 'long' });
      
      // Add month divider when month changes
      if (previousMonth && previousMonth !== currentMonth) {
        timelineHTML += `
          <div style="display: flex; margin: 32px 0; position: relative; align-items: center;">
            <div style="flex: 1; height: 1px; background: #cccccc; margin-right: 12px;"></div>
            <span style="font-size: 10px; color: #999999; font-weight: 700; text-transform: uppercase; white-space: nowrap; font-family: 'Courier New', monospace;">${currentMonth}</span>
            <div style="flex: 1; height: 1px; background: #cccccc; margin-left: 12px;"></div>
          </div>
        `;
      }
      
      previousMonth = currentMonth;
      
      let cardHTML = '';
      const item = record.item;
      const recordId = `${record.type.toLowerCase()}-${item.id}`;

      if (record.type === 'BILL') {
        const bill = item;
        const displayId = bill.reference_no || `BILL-${bill.id}`;
        const status = bill.status || 'Pending';
        const statusSym = status === 'Paid' ? '✓' : (status === 'Overdue' ? '✕' : '○');
        const statusBorder = status === 'Paid' ? '#000000' : (status === 'Overdue' ? '#000000' : '#666666');
        const statusBg = status === 'Paid' ? '#ffffff' : (status === 'Overdue' ? '#f5f5f5' : '#fafafa');
        const amount = (bill.total || 0).toFixed(2);

        const billSettlement = timelineSettlementMap[bill.id];
        cardHTML = `
          <div class="timeline-record-card ledger-bill-record" data-record-id="${recordId}" data-bill-id="${bill.id}" data-invoice-no="${bill.invoice_no || bill.id}" data-settled="${billSettlement?.settled ? '1' : '0'}" data-settlement-days="${billSettlement?.days ?? ''}" style="padding: 12px 16px; border: 1px solid ${statusBorder}; border-radius: 3px; background: ${statusBg}; transition: all 0.15s; font-family: 'Courier New', monospace;">
            <div style="display: flex; justify-content: space-between; align-items: start; margin-bottom: 8px;">
              <div style="font-weight: 700; color: #000000; font-size: 13px; letter-spacing: 0.3px;">${displayId}</div>
              <div style="font-size: 10px; font-weight: 800; color: #000000; background: transparent; padding: 2px 4px; border: 1px solid #000000; border-radius: 2px; text-transform: uppercase; letter-spacing: 0.4px;">${statusSym} ${status}</div>
            </div>
            <div style="display: flex; justify-content: space-between; align-items: center; font-size: 12px; color: #000000; margin-bottom: 4px; gap: 8px;">
              <span>█ <span class="editable-date">${dateStr}</span></span>
              ${this.renderBillAmountWithDue(bill, billSettlement)}
            </div>
            <div style="font-size: 11px; color: #666666; letter-spacing: 0.2px;">◆ ${bill.customer_name || 'Unknown'}</div>
            ${this.renderOrderSummaryStrip(this.getLinkedOrdersForBill(bill), bill, timelineSettlementMap[bill.id])}
            <div id="actions-${recordId}" style="display: none; margin-top: 10px; padding-top: 10px; border-top: 1px solid #e0e0e0;"></div>
          </div>
        `;
      } else {
        const payment = item;
        const isCredit = payment.type === 'CREDIT_NOTE';
        const displayRef = payment.reference_number || (isCredit ? '📋 CREDIT NOTE' : '✓ PAYMENT');
        const amount = (payment.amount || 0).toFixed(2);
        const creditAmount = (payment.credit_amount || payment.amount || 0).toFixed(2);
        const method = payment.payment_medium || payment.method || 'Cash';
        const reason = payment.reason || 'N/A';

        cardHTML = `
          <div class="timeline-record-card ledger-payment-record${isCredit ? ' credit-note-card' : ''}" data-record-id="${recordId}" data-payment-id="${payment.id}" style="padding: 12px 16px; border: 2px solid #000000; border-radius: 3px; background: #ffffff; transition: all 0.15s; font-family: 'Courier New', monospace;">
            <div style="display: flex; justify-content: space-between; align-items: start; margin-bottom: 8px;">
              <div class="payment-ref-number" style="font-weight: 700; color: #000000; font-size: 13px; letter-spacing: 0.3px;">${displayRef}</div>
              <div style="font-size: 10px; font-weight: 800; color: #ffffff; background: ${isCredit ? '#f59e0b' : '#000000'}; padding: 2px 4px; border: 1px solid #000000; border-radius: 2px; text-transform: uppercase; letter-spacing: 0.4px;">${isCredit ? '+ CR' : '✓ DONE'}</div>
            </div>
            <div style="display: flex; justify-content: space-between; font-size: 12px; color: #000000; margin-bottom: 4px;">
              <span>█ <span class="editable-date">${dateStr}</span></span>
              <span style="font-weight: 700; color: ${isCredit ? '#f59e0b' : '#000000'};">+₹${isCredit ? creditAmount : amount}</span>
            </div>
            <div style="font-size: 11px; color: #666666; letter-spacing: 0.2px;">◆ ${payment.customer_name || 'Unknown'} | ${isCredit ? reason : method}</div>
            <div id="actions-${recordId}" style="display: none; margin-top: 10px; padding-top: 10px; border-top: 1px solid #e0e0e0;"></div>
          </div>
        `;
      }
      
      timelineHTML += `
        <div class="timeline-record" data-record-id="${recordId}" data-record-type="${record.type}" data-record-id-value="${item.id}" data-invoice-no="${item.invoice_no || item.id}" style="display: flex; margin-bottom: 32px; position: relative; cursor: pointer;">
          <!-- Timeline Line -->
          <div style="width: 2px; background: #1a1a1a; margin-right: 24px; position: relative; flex-shrink: 0;">
            <div style="width: 12px; height: 12px; background: #000000; border-radius: 50%; position: absolute; left: -5px; top: 0; border: 2px solid #ffffff;"></div>
            ${!isLastItem ? `<div style="position: absolute; width: 2px; height: 40px; background: #1a1a1a; top: 20px; left: 0;"></div>` : ''}
          </div>
          <!-- Content -->
          <div style="flex: 1;">
            <div style="font-size: 11px; color: #666666; font-family: 'Courier New', monospace; margin-bottom: 4px; font-weight: 600; text-transform: uppercase;">█ <span class="editable-date">${dateStr}</span></div>
            ${cardHTML}
          </div>
        </div>
      `;
    });

    timelineHTML += `
        </div>
      </div>
    `;

    // Calculate metrics based on selected customer — use same format as list view
    let headerTitle = 'All Customers';
    let metricsText = 'Select a customer to view financial records';

    if (window.currentSelectedCustomer) {
      const customerData = recordsToProcess[0];
      if (customerData) {
        headerTitle = window.currentSelectedCustomer;
        const due = customerData.amountDue || 0;
        const openingBalance = customerData.opening_balance || 0;
        const daysOverdue = customerData.daysOverdue || 0;
        const lastBill = customerData.lastBillDate || '—';
        const lastPayment = customerData.lastPaymentDate || '—';
        
        // FIFO Logic: Apply total credit to opening balance first
        let displayDue = '';
        if (openingBalance !== 0) {
          const total_debit = customerData.total_debit || 0;
          const total_credit = customerData.total_credit || 0;
          const remainingOpening = Math.max(0, openingBalance - total_credit);
          const remainingInvoices = total_debit - Math.max(0, total_credit - openingBalance);
          displayDue = `Amount Due: ₹${due.toFixed(2)} (Invoices: ₹${remainingInvoices.toFixed(2)} | Opening: ₹${remainingOpening.toFixed(2)})`;
        } else {
          displayDue = due < 0 ? `Credit: ₹${Math.abs(due).toFixed(2)}` : `Amount Due: ₹${due.toFixed(2)}`;
        }
        
        const total_credit = customerData.total_credit || 0;
        metricsText = `${displayDue} | Total Payments: ₹${total_credit.toFixed(2)} | Days Overdue: ${daysOverdue > 0 ? daysOverdue : 'None'} | Last Bill: ${lastBill} | Last Payment: ${lastPayment}`;
      }
    } else {
      const totalDue = ledgerData.reduce((sum, c) => sum + (c.amountDue || 0), 0);
      const totalOpening = ledgerData.reduce((sum, c) => sum + (c.opening_balance || 0), 0);
      const totalDebit = ledgerData.reduce((sum, c) => sum + (c.total_debit || 0), 0);
      const totalCredit = ledgerData.reduce((sum, c) => sum + (c.total_credit || 0), 0);
      
      // Calculate sum of individual FIFO results for accurate summary breakdown
      let totalRemainingOpening = 0;
      let totalRemainingInvoices = 0;
      ledgerData.forEach(c => {
        const ob = c.opening_balance || 0;
        const dr = c.total_debit || 0;
        const cr = c.total_credit || 0;
        totalRemainingOpening += Math.max(0, ob - cr);
        totalRemainingInvoices += dr - Math.max(0, cr - ob);
      });
      
      headerTitle = 'All Customers';
      let displayTotalDue = '';
      if (totalOpening !== 0) {
        displayTotalDue = `Total Amount Due: ₹${totalDue.toFixed(2)} (Invoices: ₹${totalRemainingInvoices.toFixed(2)}, Opening: ₹${totalRemainingOpening.toFixed(2)})`;
      } else {
        displayTotalDue = totalDue < 0 ? `Total Credit: ₹${Math.abs(totalDue).toFixed(2)}` : `Total Amount Due: ₹${totalDue.toFixed(2)}`;
      }
      metricsText = `${displayTotalDue} | Total Collected: ₹${totalCredit.toFixed(2)} | Customers: ${ledgerData.length}`;
    }

    // Determine button styles from persisted filter so render doesn't flicker
    const prevFilter = window.currentLedgerFilter || 'BOTH';
    const billsBtnInline = prevFilter === 'BILLS' ? 'background: #000000; color: #ffffff;' : 'background: #ffffff; color: #000000;';
    const paymentsBtnInline = prevFilter === 'PAYMENTS' ? 'background: #000000; color: #ffffff;' : 'background: #ffffff; color: #000000;';
    const allBtnInline = prevFilter === 'BOTH' ? 'background: #000000; color: #ffffff;' : 'background: #ffffff; color: #000000;';

    // Clear the workspace
    mainWorkspace.innerHTML = `
      <div style="padding: 24px 32px; background: #ffffff; border-bottom: 2px solid #000000; flex-shrink: 0;">
        <h1 id="ledgerSelectedCustomer" style="margin: 0 0 4px 0; font-size: 28px; font-weight: 900; color: #000000; letter-spacing: -0.5px;">${headerTitle}</h1>
        <p id="ledgerCustomerMetrics" style="margin: 0; font-size: 12px; color: #666666; font-weight: 500;">${metricsText}</p>
      </div>
      <div class="ledger-filter-controls" style="padding: 6px 16px; background: #f5f5f5; border-bottom: 1px solid #e0e0e0; display: flex; gap: 8px; align-items: center; flex-shrink: 0;">
        <button id="ledgerViewBills" style="padding: 6px 10px; font-size: 11px; font-weight: 700; border: 2px solid #000000; ${billsBtnInline} cursor: pointer; border-radius: 2px; transition: all 0.2s;">BILLS</button>
        <button id="ledgerViewPayments" style="padding: 6px 10px; font-size: 11px; font-weight: 700; border: 2px solid #000000; ${paymentsBtnInline} cursor: pointer; border-radius: 2px; transition: all 0.2s;">PAYMENTS</button>
        <button id="ledgerViewAll" style="padding: 6px 10px; font-size: 11px; font-weight: 700; border: 2px solid #000000; ${allBtnInline} cursor: pointer; border-radius: 2px; transition: all 0.2s;">BOTH</button>
        <div style="flex: 1;"></div>
        <button id="ledgerListViewBtn" style="padding: 6px 10px; font-size: 11px; font-weight: 700; border: 2px solid #000000; background: #ffffff; color: #000000; cursor: pointer; border-radius: 2px; transition: all 0.2s;">☰ LIST</button>
        <button id="ledgerTimeViewBtn" style="padding: 6px 10px; font-size: 11px; font-weight: 700; border: 2px solid #000000; background: #000000; color: #ffffff; cursor: pointer; border-radius: 2px; transition: all 0.2s;">▬ TIME</button>
      </div>
      ${timelineHTML}
    `;

    // Re-attach button listeners
    setTimeout(() => {
      this.setupViewToggleButtons(ledgerData);
      this.attachTimelineRecordListeners();
      this.setupTimelineViewFilters();
    }, 0);
  }

  setupTimelineViewFilters() {
    const viewBillsBtn = document.getElementById('ledgerViewBills');
    const viewPaymentsBtn = document.getElementById('ledgerViewPayments');
    const viewAllBtn = document.getElementById('ledgerViewAll');

    if (!viewBillsBtn || !viewPaymentsBtn || !viewAllBtn) return;

    viewBillsBtn.onclick = () => {
      document.querySelectorAll('.timeline-record').forEach(record => {
        if (record.dataset.recordType === 'BILL') {
          record.style.display = 'flex';
        } else {
          record.style.display = 'none';
        }
      });
      window.currentLedgerFilter = 'BILLS';
      viewBillsBtn.style.background = '#000000';
      viewBillsBtn.style.color = '#ffffff';
      viewPaymentsBtn.style.background = '#ffffff';
      viewPaymentsBtn.style.color = '#000000';
      viewAllBtn.style.background = '#ffffff';
      viewAllBtn.style.color = '#000000';
    };

    viewPaymentsBtn.onclick = () => {
      document.querySelectorAll('.timeline-record').forEach(record => {
        if (record.dataset.recordType === 'PAYMENT') {
          record.style.display = 'flex';
        } else {
          record.style.display = 'none';
        }
      });
      window.currentLedgerFilter = 'PAYMENTS';
      viewPaymentsBtn.style.background = '#000000';
      viewPaymentsBtn.style.color = '#ffffff';
      viewBillsBtn.style.background = '#ffffff';
      viewBillsBtn.style.color = '#000000';
      viewAllBtn.style.background = '#ffffff';
      viewAllBtn.style.color = '#000000';
    };

    viewAllBtn.onclick = () => {
      document.querySelectorAll('.timeline-record').forEach(record => {
        record.style.display = 'flex';
      });
      window.currentLedgerFilter = 'BOTH';
      viewAllBtn.style.background = '#000000';
      viewAllBtn.style.color = '#ffffff';
      viewBillsBtn.style.background = '#ffffff';
      viewBillsBtn.style.color = '#000000';
      viewPaymentsBtn.style.background = '#ffffff';
      viewPaymentsBtn.style.color = '#000000';
    };

    // Restore previously selected filter for timeline view
    const prevFilter = window.currentLedgerFilter || 'BOTH';
    if (prevFilter === 'BILLS') viewBillsBtn.onclick();
    else if (prevFilter === 'PAYMENTS') viewPaymentsBtn.onclick();
    else viewAllBtn.onclick();
  }

  attachTimelineRecordListeners() {
    document.querySelectorAll('.timeline-record').forEach(record => {
      record.addEventListener('click', (e) => {
        e.stopPropagation();
        const recordId = record.dataset.recordId;
        const recordType = record.dataset.recordType;
        const recordIdValue = record.dataset.recordIdValue;
        const invoiceNo = record.dataset.invoiceNo;
        const actionsDiv = document.getElementById(`actions-${recordId}`);
        const card = record.querySelector('.timeline-record-card');
        const isExpanded = actionsDiv.style.display !== 'none';

        // Collapse all other records
        document.querySelectorAll('.timeline-record').forEach(r => {
          if (r !== record) {
            const otherId = r.dataset.recordId;
            const otherActionsDiv = document.getElementById(`actions-${otherId}`);
            const otherCard = r.querySelector('.timeline-record-card');
            if (otherActionsDiv) otherActionsDiv.style.display = 'none';
            if (otherCard) {
              otherCard.style.background = '#ffffff';
              otherCard.style.borderColor = '#000000';
            }
          }
        });

        if (isExpanded) {
          actionsDiv.style.display = 'none';
          if (card) {
            card.style.background = '#ffffff';
            card.style.borderColor = '#000000';
          }
        } else {
          const actionButtons = recordType === 'BILL'
            ? `<button class="timeline-delete-bill" data-bill-id="${recordIdValue}" style="font-size: 10px; padding: 6px 10px; background: #000000; color: #ffffff; border: 1px solid #000000; border-radius: 2px; cursor: pointer; transition: all 0.15s; font-weight: 600; font-family: 'Courier New', monospace; letter-spacing: 0.3px;">✕ DELETE</button>
              <button onclick="window.currentLedgerView.viewDocument('invoice', '${recordIdValue}')" style="font-size: 10px; padding: 6px 10px; background: #000000; color: #ffffff; border: 1px solid #000000; border-radius: 2px; cursor: pointer; transition: all 0.15s; font-weight: 600; font-family: 'Courier New', monospace; letter-spacing: 0.3px;">◆ VIEW</button>
              <button onclick="window.currentBillingApp.exportBill('${recordIdValue}')" style="font-size: 10px; padding: 6px 10px; background: #ffffff; color: #000000; border: 1px solid #000000; border-radius: 2px; cursor: pointer; transition: all 0.15s; font-weight: 600; font-family: 'Courier New', monospace; letter-spacing: 0.3px;">█ EXPORT</button>
              <button onclick="window.currentBillingApp.printDocument('invoice', '${recordIdValue}')" style="font-size: 10px; padding: 6px 10px; background: #ffffff; color: #000000; border: 1px solid #000000; border-radius: 2px; cursor: pointer; transition: all 0.15s; font-weight: 600; font-family: 'Courier New', monospace; letter-spacing: 0.3px;">▲ PRINT</button>
              <button onclick="window.currentBillingApp.editBill('${recordIdValue}')" style="font-size: 10px; padding: 6px 10px; background: #ffffff; color: #000000; border: 1px solid #000000; border-radius: 2px; cursor: pointer; transition: all 0.15s; font-weight: 600; font-family: 'Courier New', monospace; letter-spacing: 0.3px;">✎ EDIT</button>`
            : `<button class="timeline-delete-payment" data-payment-id="${recordIdValue}" style="font-size: 10px; padding: 6px 10px; background: #000000; color: #ffffff; border: 1px solid #000000; border-radius: 2px; cursor: pointer; transition: all 0.15s; font-weight: 600; font-family: 'Courier New', monospace; letter-spacing: 0.3px;">✕ DELETE</button>
              <button onclick="window.currentLedgerView.viewDocument('payment', '${recordIdValue}')" style="font-size: 10px; padding: 6px 10px; background: #000000; color: #ffffff; border: 1px solid #000000; border-radius: 2px; cursor: pointer; transition: all 0.15s; font-weight: 600; font-family: 'Courier New', monospace; letter-spacing: 0.3px;">◆ VIEW</button>
              <button onclick="window.currentBillingApp.exportPayment('${recordIdValue}')" style="font-size: 10px; padding: 6px 10px; background: #ffffff; color: #000000; border: 1px solid #000000; border-radius: 2px; cursor: pointer; transition: all 0.15s; font-weight: 600; font-family: 'Courier New', monospace; letter-spacing: 0.3px;">█ EXPORT</button>
              <button onclick="window.currentBillingApp.printDocument('payment', '${recordIdValue}')" style="font-size: 10px; padding: 6px 10px; background: #ffffff; color: #000000; border: 1px solid #000000; border-radius: 2px; cursor: pointer; transition: all 0.15s; font-weight: 600; font-family: 'Courier New', monospace; letter-spacing: 0.3px;">▲ PRINT</button>
              <button onclick="window.currentBillingApp.editPayment('${recordIdValue}')" style="font-size: 10px; padding: 6px 10px; background: #ffffff; color: #000000; border: 1px solid #000000; border-radius: 2px; cursor: pointer; transition: all 0.15s; font-weight: 600; font-family: 'Courier New', monospace; letter-spacing: 0.3px;">✎ EDIT</button>`;

          const cardSettlement = card && card.dataset.settlementDays !== ''
            ? { settled: card.dataset.settled === '1', days: Number(card.dataset.settlementDays) }
            : null;
          const expandedOrderHtml = recordType === 'BILL' ? this.renderExpandedOrderDetails(recordIdValue, cardSettlement) : '';
          actionsDiv.innerHTML = `${expandedOrderHtml}<div style="display: flex; gap: 4px; flex-wrap: wrap;">${actionButtons}</div>`;
          
          // Attach event listeners to delete buttons
          const deleteBillBtn = actionsDiv.querySelector('.timeline-delete-bill');
          if (deleteBillBtn) {
            deleteBillBtn.addEventListener('click', (e) => {
              e.stopPropagation();
              (window.currentBillingApp || this.billingApp).deleteBill(recordIdValue);
            });
          }
          
          const deletePaymentBtn = actionsDiv.querySelector('.timeline-delete-payment');
          if (deletePaymentBtn) {
            deletePaymentBtn.addEventListener('click', (e) => {
              e.stopPropagation();
              (window.currentBillingApp || this.billingApp).deletePayment(recordIdValue);
            });
          }
          
          actionsDiv.style.display = 'block';
          if (card) {
            card.style.background = '#f0f0f0';
            card.style.borderColor = '#666666';
          }
        }
      });
    });
  }

  async viewDocument(type, documentId) {
    try {
      // Determine API endpoint and titles based on type
      let endpoint = '';
      let title = '';
      
      if (type === 'invoice') {
        endpoint = '/api/billing/preview-invoice-pdf';
        title = `Invoice ${documentId}`;
      } else if (type === 'estimate') {
        endpoint = '/api/billing/preview-estimate-pdf';
        title = `Estimate ${documentId?.estimate_no || 'Preview'}`;
      } else if (type === 'payment' || type === 'credit-note') {
        endpoint = '/api/billing/preview-payment-pdf';
        title = type === 'credit-note' ? `Credit Note ${documentId}` : `Payment ${documentId}`;
      } else if (type === 'opening-balance') {
        endpoint = '/api/billing/preview-opening-balance';
        title = `Opening Balance - ${documentId}`;
      } else {
        throw new Error('Invalid document type');
      }

      // Show loading indicator
      const loadingId = 'document-loading-' + Date.now();
      const loadingDiv = document.createElement('div');
      loadingDiv.id = loadingId;
      loadingDiv.style.cssText = 'position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);background:white;padding:20px;border-radius:8px;box-shadow:0 2px 10px rgba(0,0,0,0.3);z-index:9999;font-family:"Courier New",monospace;';
      loadingDiv.innerHTML = '<p>🔄 Loading document...</p>';
      document.body.appendChild(loadingDiv);

      // Fetch preview
      const API_BASE = window.BILLING_API_BASE || '';
      const requestBody = {};
      if (type === 'estimate') {
        Object.assign(requestBody, documentId);
      } else if (type === 'invoice') {
        // If documentId is a number/string numeric, treat as invoiceId
        const docIdNum = parseInt(documentId);
        if (!isNaN(docIdNum) && docIdNum > 0) {
          requestBody.invoiceId = docIdNum;
        }
        requestBody.invoiceNo = documentId;
      }
      else if (type === 'payment' || type === 'credit-note') requestBody.paymentId = documentId;
      else if (type === 'opening-balance') requestBody.customerName = documentId;

      const response = await fetch(`${API_BASE}${endpoint}?format=pdf`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(requestBody)
      });

      if (!response.ok) {
        const contentType = response.headers.get('content-type') || '';
        if (contentType.includes('application/json')) {
          const error = await response.json();
          throw new Error(error.details || error.error || 'Failed to load document');
        } else {
          const txt = await response.text();
          throw new Error(txt || 'Failed to load document');
        }
      }

      const blob = await response.blob();
      if (blob.type !== 'application/pdf') {
        throw new Error(`Expected a PDF preview, received ${blob.type || 'an unknown content type'}`);
      }
      const pdfUrl = URL.createObjectURL(blob);

      const loadingEl = document.getElementById(loadingId);
      if (loadingEl) loadingEl.remove();

      // Create unified modal
      const modalId = 'unified-doc-modal-' + Date.now();
      const modal = document.createElement('div');
      modal.id = modalId;
      modal.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;background:rgba(0,0,0,0.6);display:flex;align-items:center;justify-content:center;z-index:2147483646;pointer-events:auto;';

      modal.innerHTML = `
        <div style="position:fixed;top:5%;left:5%;width:90%;height:90%;background:white;border-radius:8px;display:flex;flex-direction:column;box-shadow:0 10px 40px rgba(0,0,0,0.6);z-index:2147483647;font-family:'Courier New',monospace;">
          <div style="padding:16px;border-bottom:1px solid rgba(0,0,0,0.1);display:flex;justify-content:space-between;align-items:center;">
            <h3 style="margin:0;font-size:14px;font-weight:700;letter-spacing:0.5px;"></h3>
            <div style="display:flex;gap:8px;align-items:center;color:#666;">
              <span style="font-size:10px;color:#999;">Use the PDF controls to navigate pages, zoom, print, or download</span>
              <button id="close-document-modal" style="background:none;border:none;font-size:24px;cursor:pointer;color:#666;margin-left:12px;">&times;</button>
            </div>
          </div>
          <div style="flex:1;overflow:hidden;background:#f5f5f5;">
            <iframe id="unified-document-pdf" title="PDF document preview" style="width:100%;height:100%;border:0;background:#f5f5f5;"></iframe>
          </div>
          <div style="padding:12px;border-top:1px solid rgba(0,0,0,0.1);background:#fafbfc;display:flex;gap:8px;justify-content:flex-end;">
            <button id="download-document-btn" style="padding:8px 16px;background:#4CAF50;color:white;border:none;border-radius:4px;cursor:pointer;font-weight:600;font-size:11px;">📥 Download</button>
            <button id="close-document-btn" style="padding:8px 16px;background:#999;color:white;border:none;border-radius:4px;cursor:pointer;font-weight:600;font-size:11px;">Close</button>
          </div>
        </div>
      `;
      
      document.body.appendChild(modal);
      modal.querySelector('h3').textContent = title;
      modal.querySelector('#unified-document-pdf').src = pdfUrl;

      const closeHandler = () => {
        modal.remove();
        URL.revokeObjectURL(pdfUrl);
      };

      modal.querySelector('#close-document-modal').onclick = closeHandler;
      modal.querySelector('#close-document-btn').onclick = closeHandler;
      modal.querySelector('#download-document-btn').onclick = () => {
        if (type === 'estimate') {
          this.billingApp.estimateEditor.exportEstimate(documentId);
        } else if (type === 'opening-balance') {
          this.exportOpeningBalance(documentId);
        } else {
          const a = document.createElement('a');
          a.href = pdfUrl;
          a.download = `${type}-${documentId}.pdf`;
          a.click();
        }
      };

      modal.onclick = (e) => {
        if (e.target === modal) closeHandler();
      };

    } catch (error) {
      const loadingEl = document.querySelector('[id^="document-loading-"]');
      if (loadingEl) loadingEl.remove();

      log.error('Document View Error:', error);
      this.showNotification(`✗ Error: ${error.message}`, 'error', {
        title: 'Document Preview Error',
        copyText: error.message,
        duration: 8000
      });
    }
  }

  calculateCustomerMetrics(bills, payments, orders = []) {
    const totalBilled = (bills || []).reduce((s, b) => s + (b.grand_total || b.total || b.amount || 0), 0);
    const totalPaid = (payments || []).filter(p => p.type === 'PAYMENT').reduce((s, p) => s + (p.amount || 0), 0);
    const totalCredits = (payments || []).filter(p => p.type === 'CREDIT_NOTE').reduce((s, p) => s + (p.credit_amount || 0), 0);
    const due = totalBilled - totalPaid - totalCredits;

    const getLatestIsoDate = (records, pickDate) => {
      if (!records || records.length === 0) return null;
      let bestTs = -1;
      let bestIso = null;
      for (const rec of records) {
        const parsed = LedgerView.parseCivilDate(pickDate(rec));
        const ts = parsed?.dateObj?.getTime() || 0;
        if (parsed && ts >= bestTs) {
          bestTs = ts;
          bestIso = parsed.isoDate;
        }
      }
      return bestIso;
    };

    const latestOrderDate = getLatestIsoDate(
      (orders || []).filter(o => !o.status || String(o.status).toLowerCase() !== 'cancelled'),
      o => o.order_date || o.created_at
    );
    const latestBillDate = getLatestIsoDate(bills, b => b.invoice_date || b.bill_date || b.created_at);
    const latestPaymentDate = getLatestIsoDate(payments, p => p.payment_date || p.date || p.created_at);

    const daysO = latestOrderDate ? LedgerView.getCivilDaysDiff(latestOrderDate) : null;
    const daysB = latestBillDate ? LedgerView.getCivilDaysDiff(latestBillDate) : null;
    const daysP = latestPaymentDate ? LedgerView.getCivilDaysDiff(latestPaymentDate) : null;
    const overdue = due > 0 && daysB && daysB > 30 ? daysB - 30 : 0;

    return { 
      amountDue: due, 
      total_debit: totalBilled,
      total_credit: totalPaid + totalCredits,
      daysOverdue: overdue, 
      lastOrderDate: latestOrderDate || 'N/A',
      lastBillDate: latestBillDate || 'N/A', 
      lastPaymentDate: latestPaymentDate || 'N/A', 
      daysSinceLastOrder: daysO,
      daysSinceLastBill: daysB, 
      daysSinceLastPayment: daysP 
    };
  }



  async exportOpeningBalance(customerName) {
    try {
      const loadingId = 'pdf-export-loading-' + Date.now();
      const loadingDiv = document.createElement('div');
      loadingDiv.id = loadingId;
      loadingDiv.style.cssText = 'position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);background:white;padding:20px;border-radius:8px;box-shadow:0 2px 10px rgba(0,0,0,0.3);z-index:9999;';
      loadingDiv.innerHTML = '<p>🔄 Generating PDF...</p>';
      document.body.appendChild(loadingDiv);

      const API_BASE = window.BILLING_API_BASE || '';
      const response = await fetch(`${API_BASE}/api/billing/export-opening-balance`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ customerName: customerName })
      });

      if (!response.ok) {
        const contentType = response.headers.get('content-type') || '';
        if (contentType.includes('application/json')) {
          const error = await response.json();
          throw new Error(error.details || error.error || 'Failed to generate PDF');
        } else {
          const txt = await response.text();
          throw new Error(txt || 'Failed to generate PDF');
        }
      }

      const blob = await response.blob();
      const fileName = `opening-balance-${customerName.replace(/\s+/g, '-')}.pdf`;
      
      // Use the new LedgerFileUtils to handle Save-As and Per-Customer folders
      const result = await window.LedgerFileUtils.exportToLocation(customerName, fileName, blob);

      const loadingEl = document.getElementById(loadingId);
      if (loadingEl) loadingEl.remove();

      if (result.success && !result.cancelled) {
        // Show success notification
        const toastId = 'pdf-success-' + Date.now();
        const toast = document.createElement('div');
        toast.id = toastId;
        toast.style.cssText = 'position:fixed;bottom:20px;right:20px;background:#4CAF50;color:white;padding:16px;border-radius:4px;z-index:9999;font-weight:600;';
        
        let message = `✓ ${fileName} saved successfully`;
        if (result.folder) message = `✓ Saved to ${result.folder}/${fileName}`;
        else if (result.fallback) message = `✓ ${fileName} downloaded successfully`;
        
        toast.textContent = message;
        document.body.appendChild(toast);
        setTimeout(() => { if (document.getElementById(toastId)) document.getElementById(toastId).remove(); }, 4000);
      }
    } catch (error) {
      const loadingEl = document.querySelector('[id^="pdf-export-loading-"]');
      if (loadingEl) loadingEl.remove();
      log.error('Export Error:', error);
      this.showNotification(`Export failed: ${error.message}`, 'error');
    }
  }

  async setExportFolder(customerName) {
    if (!customerName) return;
    const handle = await window.LedgerFileUtils.pickDirectory(customerName);
    if (handle) {
      // Update button appearance to confirm the folder is saved
      const folderBtn = document.getElementById('setLedgerFolderBtn');
      if (folderBtn) {
        folderBtn.innerHTML = `✅ ${handle.name}`;
        folderBtn.style.background = '#e8f5e9';
        folderBtn.style.borderColor = '#4CAF50';
        folderBtn.style.color = '#2e7d32';
      }
      // Show toast instead of blocking alert
      const toastId = 'folder-set-toast-' + Date.now();
      const toast = document.createElement('div');
      toast.id = toastId;
      toast.style.cssText = 'position:fixed;bottom:20px;right:20px;background:#4CAF50;color:white;padding:16px;border-radius:4px;z-index:9999;font-weight:600;font-family:"Courier New",monospace;';
      toast.textContent = `✓ Export folder set for ${customerName}: ${handle.name}`;
      document.body.appendChild(toast);
      setTimeout(() => { const el = document.getElementById(toastId); if (el) el.remove(); }, 4000);
    }
  }

  async printOpeningBalance(customerName) {
    try {
      const API_BASE = window.BILLING_API_BASE || '';
      const printUrl = `${API_BASE}/api/billing/print-opening-balance?customerName=${encodeURIComponent(customerName)}`;
      const w = window.open(printUrl, '_blank');
      if (!w) {
        throw new Error('Print window blocked - please allow popups');
      }
    } catch (error) {
      log.error('Opening Balance PDF Print Error:', error);
      this.showNotification(`Print failed: ${error.message}`, 'error');
    }
  }

  async editOpeningBalance(customerName) {
    try {
      // Prompt user for new opening balance value
      const response = await fetch(`/api/contacts?search=${encodeURIComponent(customerName)}`);
      if (!response.ok) throw new Error('Failed to fetch customer data');
      
      const result = await response.json();
      const contacts = result.data || result;
      const customer = Array.isArray(contacts) ? contacts.find(c => c.name && c.name.toLowerCase() === customerName.toLowerCase()) : null;
      
      if (!customer) throw new Error('Customer not found');

      const currentBalance = customer.opening_balance || 0;
      const newBalance = prompt(`Enter new opening balance for ${customerName}:\n\nCurrent: ₹${currentBalance.toFixed(2)}`, currentBalance.toFixed(2));
      
      if (newBalance === null) return; // User cancelled

      const newValue = parseFloat(newBalance);
      if (isNaN(newValue)) {
        this.showNotification('Invalid amount entered', 'warning');
        return;
      }

      // Update opening balance via contacts API
      const updateResponse = await fetch(`/api/contacts/${customer.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ opening_balance: newValue })
      });

      if (!updateResponse.ok) {
        const error = await updateResponse.json();
        throw new Error(error.error || 'Failed to update opening balance');
      }

      this.showNotification(`Opening balance updated to ₹${newValue.toFixed(2)}`, 'success');
      
      // Refresh ledger view
      this.loadDualLedgerView();
    } catch (error) {
      this.showNotification(`Error: ${error.message}`, 'error');
    }
  }

  updateLedgerActionButtonsVisibility(selectedCustomer) {
    const allBox = document.getElementById('ledgerAllCustomersActions');
    const custBox = document.getElementById('ledgerSelectedCustomerActions');
    if (allBox) allBox.style.display = selectedCustomer ? 'none' : 'flex';
    if (custBox) custBox.style.display = selectedCustomer ? 'flex' : 'none';
  }

  bindLedgerConsolidatedActions() {
    const bind = (id, fn) => {
      const el = document.getElementById(id);
      if (el && !el.dataset.bound) {
        el.dataset.bound = 'true';
        el.addEventListener('click', fn);
      }
    };
    bind('ledgerAllViewBtn', () => this.openConsolidatedLedgerModal('all'));
    bind('ledgerAllExportPdfBtn', () => this.exportConsolidatedLedgerPdf('all', 'ledgerAllExportPdfBtn'));
    bind('ledgerAllPrintBtn', () => this.printConsolidatedLedger('all'));

    bind('ledgerCustViewBtn', () => this.openConsolidatedLedgerModal('customer'));
    bind('ledgerCustExportPdfBtn', () => this.exportConsolidatedLedgerPdf('customer', 'ledgerCustExportPdfBtn'));
    bind('ledgerCustPrintBtn', () => this.printConsolidatedLedger('customer'));
  }

  getActiveLedgerTimeFilter() {
    const val = document.getElementById('ledgerDateFilter')?.value || 'all';
    if (val === 'this-month') return 'month';
    return val;
  }

  async exportConsolidatedLedgerPdf(mode, btnId) {
    const btn = btnId ? document.getElementById(btnId) : null;
    const oldHtml = btn ? btn.innerHTML : '';
    try {
      const ledgerData = window.currentLedgerData || [];
      const params = new URLSearchParams();
      params.set('timeFilter', this.getActiveLedgerTimeFilter());

      let fileName = 'Consolidated_All_Customers_Ledger.pdf';
      if (mode === 'customer') {
        const selectedName = window.currentSelectedCustomer;
        if (!selectedName) {
          this.showNotification('Please select a customer first', 'warning');
          return;
        }
        const custObj = ledgerData.find(c => c.customerName === selectedName);
        if (custObj && (custObj.customer_id || custObj.customerId)) {
          params.set('customerId', String(custObj.customer_id || custObj.customerId));
        } else {
          params.set('customerName', selectedName);
        }
        fileName = `Ledger_${selectedName.replace(/\s+/g, '_')}.pdf`;
      }

      if (btn) {
        btn.disabled = true;
        btn.innerHTML = '⏳ EXPORTING...';
      }

      const response = await fetch(`/api/billing/ledger/export-pdf?${params.toString()}`, {
        credentials: 'same-origin'
      });
      if (!response.ok) {
        let errMsg = `HTTP ${response.status}`;
        try { const j = await response.json(); if (j?.error) errMsg = j.error; } catch (_) {}
        throw new Error(errMsg);
      }

      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = fileName;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      this.showNotification(`Exported ${fileName}`, 'success');
    } catch (error) {
      this.showNotification(`PDF Export failed: ${error.message}`, 'error');
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.innerHTML = oldHtml;
      }
    }
  }

  buildStatementRowsWithBreakpoints(customer) {
    const MONTHS_FULL = [
      'JANUARY', 'FEBRUARY', 'MARCH', 'APRIL', 'MAY', 'JUNE',
      'JULY', 'AUGUST', 'SEPTEMBER', 'OCTOBER', 'NOVEMBER', 'DECEMBER'
    ];
    const combined = [];
    (customer.bills || []).forEach(b => {
      combined.push({
        id: b.id,
        date: new Date(b.invoice_date || b.created_at),
        type: 'BILL',
        ref: b.invoice_no || `INV-${b.id}`,
        debit: Number(b.amount ?? b.grand_total ?? b.total_amount ?? 0),
        credit: 0
      });
    });
    (customer.payments || []).forEach(p => {
      const isCredit = p.type === 'CREDIT_NOTE';
      const amt = Number(isCredit ? (p.credit_amount ?? p.amount ?? 0) : (p.amount ?? 0));
      combined.push({
        id: p.id,
        date: new Date(p.payment_date || p.created_at),
        type: isCredit ? 'CREDIT NOTE' : 'PAYMENT',
        ref: p.reference_number || 'PMT',
        debit: 0,
        credit: amt
      });
    });
    combined.sort((a, b) => a.date - b.date);

    let running = Number(customer.opening_balance || 0);
    const enriched = combined.map(item => {
      if (item.type === 'BILL') running += item.debit;
      else running -= item.credit;
      return {
        ...item,
        runningBalance: running,
        year: item.date.getFullYear(),
        month: item.date.getMonth()
      };
    });

    const yearsMap = new Map();
    for (const r of enriched) {
      const y = r.year;
      const mKey = `${y}-${String(r.month + 1).padStart(2, '0')}`;
      if (!yearsMap.has(y)) {
        yearsMap.set(y, { year: y, billsCount: 0, billsTotal: 0, paymentsCount: 0, paymentsTotal: 0, closingBalance: r.runningBalance, months: new Map() });
      }
      const yg = yearsMap.get(y);
      if (!yg.months.has(mKey)) {
        yg.months.set(mKey, { key: mKey, label: `${MONTHS_FULL[r.month]} ${y}`, billsCount: 0, billsTotal: 0, paymentsCount: 0, paymentsTotal: 0, closingBalance: r.runningBalance, rows: [] });
      }
      const mg = yg.months.get(mKey);
      mg.rows.push(r);
      if (r.type === 'BILL') {
        yg.billsCount++; yg.billsTotal += r.debit;
        mg.billsCount++; mg.billsTotal += r.debit;
      } else {
        yg.paymentsCount++; yg.paymentsTotal += r.credit;
        mg.paymentsCount++; mg.paymentsTotal += r.credit;
      }
      yg.closingBalance = r.runningBalance;
      mg.closingBalance = r.runningBalance;
    }
    return { yearsMap, openingBalance: Number(customer.opening_balance || 0), finalBalance: running };
  }

  renderStatementTableHtml(customer, { interactive = false } = {}) {
    const fmt = (n) => '₹' + Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const fmtDate = (d) => (!d || Number.isNaN(d.getTime())) ? 'N/A' : d.toLocaleDateString('en-IN', { year: 'numeric', month: 'short', day: 'numeric' }).toUpperCase();
    const { yearsMap, openingBalance } = this.buildStatementRowsWithBreakpoints(customer);

    let rowsHtml = `
      <tr style="border-bottom: 1px solid #cbd5e1; background: #f8fafc;">
        <td style="padding: 7px 8px;">-</td>
        <td style="padding: 7px 8px; font-weight: 700;">OPENING BALANCE</td>
        <td style="padding: 7px 8px;">-</td>
        <td style="padding: 7px 8px; text-align: right;">-</td>
        <td style="padding: 7px 8px; text-align: right;">-</td>
        <td style="padding: 7px 8px; text-align: right; font-weight: 800;">${fmt(openingBalance)}</td>
      </tr>
    `;

    if (yearsMap.size === 0) {
      rowsHtml += `<tr><td colspan="6" style="padding: 18px; text-align: center; color: #64748b;">No transactions recorded</td></tr>`;
    }

    yearsMap.forEach(yg => {
      const yNet = yg.billsTotal - yg.paymentsTotal;
      rowsHtml += `
        <tr style="background: #0f172a; color: #ffffff;">
          <td colspan="6" style="padding: 8px 10px; font-weight: 800; font-size: 11px;">
            <div style="display: flex; justify-content: space-between; flex-wrap: wrap; gap: 6px;">
              <span>◆ YEAR ${yg.year}</span>
              <span style="font-size: 10px; color: #cbd5e1;">Bills: ${fmt(yg.billsTotal)} (${yg.billsCount}) | Pmts: ${fmt(yg.paymentsTotal)} (${yg.paymentsCount}) | Net: ${fmt(yNet)} | Year-End: ${fmt(yg.closingBalance)}</span>
            </div>
          </td>
        </tr>
      `;

      yg.months.forEach(mg => {
        rowsHtml += `
          <tr style="background: #e2e8f0; color: #0f172a;">
            <td colspan="6" style="padding: 6px 10px; font-weight: 800; font-size: 10px; border-left: 4px solid #0f172a;">
              <div style="display: flex; justify-content: space-between; flex-wrap: wrap; gap: 6px;">
                <span>▸ ${mg.label}</span>
                <span>${mg.billsCount} Bills (${fmt(mg.billsTotal)}) • ${mg.paymentsCount} Pmts (${fmt(mg.paymentsTotal)}) • Month-End: ${fmt(mg.closingBalance)}</span>
              </div>
            </td>
          </tr>
        `;

        mg.rows.forEach((item, idx) => {
          const refCell = interactive && item.id
            ? `<button type="button" onclick="window.currentBillingApp && window.currentBillingApp.printDocument('${item.type === 'BILL' ? 'invoice' : 'payment'}', '${item.id}')" style="background: none; border: none; padding: 0; color: #1d4ed8; font-weight: 700; text-decoration: underline; cursor: pointer; font-family: inherit; font-size: inherit;">${item.ref}</button>`
            : item.ref;

          rowsHtml += `
            <tr style="border-bottom: 1px solid #e2e8f0; background: ${idx % 2 === 0 ? '#ffffff' : '#f8fafc'};">
              <td style="padding: 6px 8px;">${fmtDate(item.date)}</td>
              <td style="padding: 6px 8px; font-weight: 700; color: ${item.type === 'BILL' ? '#0f172a' : '#047857'};">${item.type}</td>
              <td style="padding: 6px 8px;">${refCell}</td>
              <td style="padding: 6px 8px; text-align: right;">${item.debit > 0 ? fmt(item.debit) : '-'}</td>
              <td style="padding: 6px 8px; text-align: right; color: #047857;">${item.credit > 0 ? fmt(item.credit) : '-'}</td>
              <td style="padding: 6px 8px; text-align: right; font-weight: 700;">${fmt(item.runningBalance)}</td>
            </tr>
          `;
        });
      });
    });

    return `
      <table style="width: 100%; border-collapse: collapse; font-size: 11px; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, monospace;">
        <thead>
          <tr style="background: #1e293b; color: #ffffff; text-align: left;">
            <th style="padding: 8px;">DATE</th>
            <th style="padding: 8px;">TYPE</th>
            <th style="padding: 8px;">REFERENCE</th>
            <th style="padding: 8px; text-align: right;">DEBIT (SALE)</th>
            <th style="padding: 8px; text-align: right;">CREDIT (PMT)</th>
            <th style="padding: 8px; text-align: right;">RUNNING BAL</th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>
    `;
  }

  openConsolidatedLedgerModal(mode) {
    const ledgerData = window.currentLedgerData || [];
    const oldModal = document.getElementById('consolidatedLedgerModal');
    if (oldModal) oldModal.remove();

    const fmt = (n) => '₹' + Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

    let title = 'CONSOLIDATED ALL-CUSTOMERS LEDGER';
    let bodyHtml = '';

    if (mode === 'customer') {
      const selectedName = window.currentSelectedCustomer;
      const customer = ledgerData.find(c => c.customerName === selectedName);
      if (!customer) {
        this.showNotification('Please select a customer first', 'warning');
        return;
      }
      title = `LEDGER STATEMENT — ${customer.customerName.toUpperCase()}`;
      bodyHtml = `
        <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 10px; margin-bottom: 16px;">
          <div style="padding: 10px; border: 2px solid #0f172a; background: #f8fafc;"><div style="font-size: 10px; color: #64748b; font-weight: 700;">OPENING BALANCE</div><div style="font-size: 16px; font-weight: 900;">${fmt(customer.opening_balance || 0)}</div></div>
          <div style="padding: 10px; border: 2px solid #0f172a; background: #f8fafc;"><div style="font-size: 10px; color: #64748b; font-weight: 700;">TOTAL BILLED</div><div style="font-size: 16px; font-weight: 900;">${fmt(customer.total_debit || 0)}</div></div>
          <div style="padding: 10px; border: 2px solid #0f172a; background: #f8fafc;"><div style="font-size: 10px; color: #64748b; font-weight: 700;">TOTAL PAYMENTS</div><div style="font-size: 16px; font-weight: 900; color: #047857;">${fmt(customer.total_credit || 0)}</div></div>
          <div style="padding: 10px; border: 2px solid #0f172a; background: ${(customer.amountDue || 0) > 0 ? '#fef2f2' : '#ecfdf5'};"><div style="font-size: 10px; color: #64748b; font-weight: 700;">OUTSTANDING DUE</div><div style="font-size: 16px; font-weight: 900; color: ${(customer.amountDue || 0) > 0 ? '#b91c1c' : '#047857'};">${fmt(customer.amountDue || 0)}</div></div>
        </div>
        <div style="border: 2px solid #0f172a; overflow: auto;">${this.renderStatementTableHtml(customer, { interactive: true })}</div>
      `;
    } else {
      const activeCusts = ledgerData.filter(c => !this.isExcluded(c) && ((c.bills?.length || 0) > 0 || (c.payments?.length || 0) > 0 || Number(c.opening_balance || 0) !== 0));
      const totalDue = activeCusts.reduce((s, c) => s + Number(c.amountDue || 0), 0);
      const totalBilled = activeCusts.reduce((s, c) => s + Number(c.total_debit || 0), 0);
      const totalPaid = activeCusts.reduce((s, c) => s + Number(c.total_credit || 0), 0);

      const sectionsHtml = activeCusts.map(c => `
        <details style="border: 2px solid #0f172a; margin-bottom: 10px; background: #ffffff;">
          <summary style="padding: 10px 14px; cursor: pointer; background: #f8fafc; font-weight: 800; font-size: 12px; display: flex; justify-content: space-between; align-items: center;">
            <span>▸ ${c.customerName} <span style="font-size: 10px; font-weight: 600; color: #64748b;">(${(c.bills || []).length} Bills, ${(c.payments || []).length} Pmts)</span></span>
            <span style="color: ${(c.amountDue || 0) > 0 ? '#b91c1c' : '#047857'};">Due: ${fmt(c.amountDue || 0)}</span>
          </summary>
          <div style="padding: 10px; border-top: 1px solid #cbd5e1; overflow-x: auto;">
            ${this.renderStatementTableHtml(c, { interactive: true })}
          </div>
        </details>
      `).join('');

      bodyHtml = `
        <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 10px; margin-bottom: 16px;">
          <div style="padding: 10px; border: 2px solid #0f172a; background: #f8fafc;"><div style="font-size: 10px; color: #64748b; font-weight: 700;">CUSTOMERS</div><div style="font-size: 16px; font-weight: 900;">${activeCusts.length}</div></div>
          <div style="padding: 10px; border: 2px solid #0f172a; background: #f8fafc;"><div style="font-size: 10px; color: #64748b; font-weight: 700;">TOTAL BILLED</div><div style="font-size: 16px; font-weight: 900;">${fmt(totalBilled)}</div></div>
          <div style="padding: 10px; border: 2px solid #0f172a; background: #f8fafc;"><div style="font-size: 10px; color: #64748b; font-weight: 700;">TOTAL COLLECTED</div><div style="font-size: 16px; font-weight: 900; color: #047857;">${fmt(totalPaid)}</div></div>
          <div style="padding: 10px; border: 2px solid #0f172a; background: #fef2f2;"><div style="font-size: 10px; color: #64748b; font-weight: 700;">TOTAL OUTSTANDING</div><div style="font-size: 16px; font-weight: 900; color: #b91c1c;">${fmt(totalDue)}</div></div>
        </div>
        <div>${sectionsHtml}</div>
      `;
    }

    const modal = document.createElement('div');
    modal.id = 'consolidatedLedgerModal';
    modal.style.cssText = 'position: fixed; inset: 0; background: rgba(0,0,0,0.65); z-index: 2147483645; display: flex; align-items: center; justify-content: center; padding: 20px;';
    modal.innerHTML = `
      <div style="background: #ffffff; width: min(1100px, 96vw); max-height: 90vh; border: 3px solid #000000; display: flex; flex-direction: column; box-shadow: 8px 8px 0 #000000; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, monospace;">
        <div style="padding: 14px 18px; background: #0f172a; color: #ffffff; display: flex; justify-content: space-between; align-items: center; gap: 10px; flex-wrap: wrap;">
          <div style="font-weight: 900; font-size: 13px; letter-spacing: 0.5px;">${title}</div>
          <div style="display: flex; gap: 8px; align-items: center;">
            <button id="modalExportPdfBtn" style="padding: 6px 12px; font-size: 11px; font-weight: 700; background: #1d4ed8; color: #ffffff; border: 1px solid #93c5fd; cursor: pointer;">📄 EXPORT INTERACTIVE PDF</button>
            <button id="modalPrintLedgerBtn" style="padding: 6px 12px; font-size: 11px; font-weight: 700; background: #ffffff; color: #0f172a; border: 1px solid #ffffff; cursor: pointer;">🖨️ PRINT</button>
            <button id="modalCloseLedgerBtn" style="padding: 6px 10px; font-size: 11px; font-weight: 900; background: #ef4444; color: #ffffff; border: none; cursor: pointer;">✕ CLOSE</button>
          </div>
        </div>
        <div style="padding: 18px; overflow-y: auto; flex: 1;">${bodyHtml}</div>
      </div>
    `;
    document.body.appendChild(modal);

    modal.querySelector('#modalCloseLedgerBtn').onclick = () => modal.remove();
    modal.addEventListener('click', (e) => { if (e.target === modal) modal.remove(); });
    modal.querySelector('#modalExportPdfBtn').onclick = () => this.exportConsolidatedLedgerPdf(mode, 'modalExportPdfBtn');
    modal.querySelector('#modalPrintLedgerBtn').onclick = () => this.printConsolidatedLedger(mode);
  }

  printConsolidatedLedger(mode) {
    const ledgerData = window.currentLedgerData || [];
    const fmt = (n) => '₹' + Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const todayStr = new Date().toLocaleDateString('en-IN', { year: 'numeric', month: 'short', day: 'numeric' }).toUpperCase();

    let title = 'CONSOLIDATED ALL-CUSTOMERS LEDGER';
    let contentHtml = '';

    if (mode === 'customer') {
      const selectedName = window.currentSelectedCustomer;
      const customer = ledgerData.find(c => c.customerName === selectedName);
      if (!customer) {
        this.showNotification('Please select a customer first', 'warning');
        return;
      }
      title = `CUSTOMER STATEMENT — ${customer.customerName}`;
      contentHtml = `
        <div style="display: flex; justify-content: space-between; font-size: 12px; font-weight: 700; margin-bottom: 14px; border-bottom: 1px solid #000; padding-bottom: 8px;">
          <span>CUSTOMER: ${customer.customerName}</span>
          <span>OUTSTANDING DUE: ${fmt(customer.amountDue || 0)}</span>
          <span>DATE: ${todayStr}</span>
        </div>
        ${this.renderStatementTableHtml(customer, { interactive: false })}
      `;
    } else {
      const activeCusts = ledgerData.filter(c => !this.isExcluded(c) && ((c.bills?.length || 0) > 0 || (c.payments?.length || 0) > 0 || Number(c.opening_balance || 0) !== 0));
      const totalDue = activeCusts.reduce((s, c) => s + Number(c.amountDue || 0), 0);
      contentHtml = `
        <div style="display: flex; justify-content: space-between; font-size: 12px; font-weight: 700; margin-bottom: 14px; border-bottom: 1px solid #000; padding-bottom: 8px;">
          <span>CUSTOMERS: ${activeCusts.length}</span>
          <span>TOTAL OUTSTANDING: ${fmt(totalDue)}</span>
          <span>DATE: ${todayStr}</span>
        </div>
      ` + activeCusts.map(c => `
        <div style="margin-bottom: 22px; page-break-inside: avoid;">
          <div style="background: #000; color: #fff; padding: 6px 10px; font-weight: 800; font-size: 12px; display: flex; justify-content: space-between;">
            <span>${c.customerName}</span>
            <span>Due: ${fmt(c.amountDue || 0)}</span>
          </div>
          ${this.renderStatementTableHtml(c, { interactive: false })}
        </div>
      `).join('');
    }

    const w = window.open('', '_blank');
    if (!w) {
      this.showNotification('Print popup blocked — please allow popups', 'warning');
      return;
    }
    w.document.write(`<!DOCTYPE html><html><head><title>${title}</title><style>
      body { font-family: sans-serif; padding: 18px; color: #000; }
      @media print { * { -webkit-print-color-adjust: exact !important; print-color-adjust: exact !important; } }
    </style></head><body>
      <div style="text-align: center; border-bottom: 3px double #000; padding-bottom: 10px; margin-bottom: 16px;">
        <h1 style="margin: 0; font-size: 22px; font-weight: 900;">UTKAL CHEMICAL AUSHADHALAYA</h1>
        <p style="margin: 4px 0 0; font-size: 11px; font-weight: 700; letter-spacing: 1px;">${title}</p>
      </div>
      ${contentHtml}
    </body></html>`);
    w.document.close();
    w.focus();
    setTimeout(() => { w.print(); }, 250);
  }

  injectLedgerStyles() {
    if (document.getElementById('ledger-styles')) return;

    const link = document.createElement('link');
    link.id = 'ledger-styles';
    link.rel = 'stylesheet';
    link.href = '/modules/billing/css/ledger.css';
    // document.head.appendChild(link); /* Disabled for Vite */
  }

  /**
   * Industrial Standard UI: Subtle pulse highlight on the workspace when updated
   */
  applyUpdatePulse() {
    const container = document.getElementById('ledgerMainWorkspace');
    if (!container) return;
    
    container.classList.add('animate-stat-change');
    setTimeout(() => {
      if (container) container.classList.remove('animate-stat-change');
    }, 1000);
  }
}

// Ensure global availability
window.LedgerView = LedgerView;
