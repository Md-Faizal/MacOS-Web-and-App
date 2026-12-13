module.exports = function (router, handlers) {
  // ============= PREFERENCES =============
  // These must come BEFORE the /:id route to avoid the generic route catching them!
  router.get('/preference/:customerName/:productName', handlers.getPreference);          // GET /api/billing/preference/:customerName/:productName
  router.get('/preferences/:customerName', handlers.getCustomerPreferences);             // GET /api/billing/preferences/:customerName
  router.get('/customer-bill-items/:customerName', handlers.getCustomerBillItems);      // GET /api/billing/customer-bill-items/:customerName
  router.post('/preference', handlers.savePreference);                                   // POST /api/billing/preference
  router.delete('/preference/:customerName/:productName', handlers.deletePreference);    // DELETE /api/billing/preference/:customerName/:productName

  // ============= PDF GENERATION =============
  // Invoice PDFs
  router.post('/preview-invoice-pdf', handlers.previewInvoicePDF);      // POST /api/billing/preview-invoice-pdf - Generate preview PDF
  router.post('/export-invoice-pdf', handlers.exportInvoicePDF);        // POST /api/billing/export-invoice-pdf - Generate export PDF
  router.get('/print-invoice-pdf', handlers.printInvoicePDF);           // GET /api/billing/print-invoice-pdf - Generate print PDF

  // Estimate / Quotation PDFs
  router.post('/preview-estimate-pdf', handlers.previewEstimatePDF);    // POST /api/billing/preview-estimate-pdf - Generate estimate preview PDF/JPG
  router.post('/export-estimate-pdf', handlers.exportEstimatePDF);      // POST /api/billing/export-estimate-pdf - Generate estimate export PDF

  // ============= ESTIMATES =============
  router.get('/estimates/next-number', handlers.getNextEstimateNumber);
  router.get('/estimates', handlers.getEstimates);
  router.post('/estimates', handlers.createEstimate);
  router.get('/estimates/:id', handlers.getEstimate);
  router.patch('/estimates/:id/validity', handlers.updateEstimateValidity);
  router.put('/estimates/:id', handlers.updateEstimate);
  router.delete('/estimates/:id', handlers.deleteEstimate);

  // Payment & Credit Note PDFs
  router.post('/preview-payment-pdf', handlers.previewPaymentPDF);      // POST /api/billing/preview-payment-pdf - Generate preview PDF
  router.post('/export-payment-pdf', handlers.exportPaymentPDF);        // POST /api/billing/export-payment-pdf - Generate export PDF
  router.get('/print-payment-pdf', handlers.printPaymentPDF);           // GET /api/billing/print-payment-pdf - Generate print PDF

  // Opening Balance PDFs
  router.post('/preview-opening-balance', handlers.previewOpeningBalancePDF);  // POST /api/billing/preview-opening-balance - Generate preview image
  router.post('/export-opening-balance', handlers.exportOpeningBalancePDF);  // POST /api/billing/export-opening-balance - Generate opening balance PDF
  router.get('/print-opening-balance', handlers.printOpeningBalancePDF);  // GET /api/billing/print-opening-balance - Generate print PDF

  // ============= PUBLIC PAYMENT GATEWAY =============
  router.get('/public/pay/:code', handlers.getPublicPaymentLinkData);          // GET /api/billing/public/pay/:code - Customer Payment Gateway data
  router.post('/public/pay/:code/confirm', handlers.confirmPublicPaymentLink); // POST /api/billing/public/pay/:code/confirm - Submit payment claim
  router.get('/public/pay/:code/receipt.pdf', handlers.getPublicPaymentReceiptPdf); // GET /api/billing/public/pay/:code/receipt.pdf - Stream Rust WASM PDF receipt

  // ============= PAYMENT LINKS MANAGEMENT =============
  router.post('/payment-links', handlers.createPaymentLink);                   // POST /api/billing/payment-links - Generate short payment link
  router.get('/payment-links', handlers.getPaymentLinks);                      // GET /api/billing/payment-links - List payment links & stats
  router.put('/payment-links/:id', handlers.updatePaymentLink);                // PUT /api/billing/payment-links/:id - Update link details before approval
  router.post('/payment-links/:id/settle', handlers.settlePaymentLink);        // POST /api/billing/payment-links/:id/settle - Settle link into ledger
  router.delete('/payment-links/:id', handlers.deletePaymentLink);             // DELETE /api/billing/payment-links/:id - Delete payment link

  // ============= PUBLIC ENDPOINTS =============
  router.get('/public/ledger/:customerId', handlers.getPublicLedger); // GET /api/billing/public/ledger/:customerId - Get public ledger data (token or ID)
  router.get('/public/ledger/token/:token', handlers.getPublicLedger);
  router.get('/public/ledger/t/:token', handlers.getPublicLedger);
  router.post('/public/export-invoice-pdf', handlers.exportInvoicePDF); // POST /api/billing/public/export-invoice-pdf - Public export PDF
  router.post('/public/track-event', handlers.trackPublicLedgerEvent); // POST /api/billing/public/track-event - Telemetry action beacon
  router.get('/public/customer-items/:token', handlers.getPublicCustomerItems); // GET /api/billing/public/customer-items/:token - Customer purchase history for kiosk & pattern engine
  router.post('/public/kiosk-order', handlers.submitPublicKioskOrder); // POST /api/billing/public/kiosk-order - Submit self-ordering kiosk order
  router.get('/public/ledger/:customerId/export-pdf', handlers.exportPublicLedgerPDF);
  router.get('/public/ledger/:token/invoice/:invoiceId.pdf', handlers.getPublicLedgerInvoicePdf);
  router.get('/public/ledger/:token/payment/:paymentId.pdf', handlers.getPublicLedgerPaymentPdf);
  router.get('/public/ledger/:customerId/tracking', handlers.getLedgerTracking);
  router.get('/ledger/:token/tracking', handlers.getLedgerTracking);

  // ============= BILLS/INVOICES =============
  router.get('/events', handlers.subscribeSSE); // GET /api/billing/events - Real-time SSE event stream
  router.get('/sync/fingerprint', handlers.getFingerprint); // GET /api/billing/sync/fingerprint - Rust State Fingerprint & ETag
  router.post('/calculate', handlers.calculateBill); // POST /api/billing/calculate - Authoritative calculation engine
  router.post('/orders/:id/convert-to-invoice', handlers.convertOrderToInvoice); // POST /api/billing/orders/:id/convert-to-invoice - Server order fulfillment
  router.post('/', handlers.createBill);           // POST /api/billing - Create bill
  router.get('/', handlers.getBills);              // GET /api/billing - List bills
  router.get('/summary', handlers.getBillingSummary); // GET /api/billing/summary - Billing summary
  router.get('/dashboard-metrics', handlers.getDashboardMetrics); // GET /api/billing/dashboard-metrics - Pre-calculated KPIs
  router.get('/ledger/customers', handlers.getLedgerCustomers); // GET /api/billing/ledger/customers - Get customers with ledger balances
  router.get('/ledger/export-pdf', handlers.exportLedgerPDF); // GET /api/billing/ledger/export-pdf - Export interactive PDF (all or selected customer)
  router.get('/customers/:id/statement', handlers.getCustomerStatement); // GET /api/billing/customers/:id/statement - Customer ledger statement
  router.get('/customer/:id/statement', handlers.getCustomerStatement);  // GET /api/billing/customer/:id/statement - Customer ledger statement alias
  router.get('/settings/app-settings', handlers.getAppSettings); // GET /api/billing/settings/app-settings - Get app settings
  router.post('/settings/app-settings', handlers.saveAppSettings); // POST /api/billing/settings/app-settings - Save app settings
  router.get('/:id', handlers.getBill);            // GET /api/billing/:id - Get bill detail (must be last!)
  router.put('/:id', handlers.updateBill);         // PUT /api/billing/:id - Update bill
  router.delete('/:id', handlers.deleteBill);      // DELETE /api/billing/:id - Delete bill

  return router;
};
