'use strict';

const demoData = require('./demo-data');
const { createWebhookController } = require('./webhook-controller');
const { createRazorpayController } = require('./razorpay-controller');

/**
 * Registers all public customer-facing routes under /api/billing/public/*
 * Keeps customer portal, self-order, payment gateway, and aggregator webhooks
 * cleanly separated from internal MacOS ERP routes.
 */
function registerPublicBillingRoutes(router, handlers, { db, broadcastSSE } = {}) {
  const webhookController = createWebhookController(db, { broadcastSSE });
  const razorpayController = createRazorpayController(db, { broadcastSSE });

  // ============= PUBLIC PAYMENT GATEWAY =============
  router.get('/public/pay/:code', (req, res, next) => {
    if (demoData.isDemoPayCode(req.params.code)) {
      return res.json(demoData.getDemoPaymentLink(req.params.code));
    }
    return handlers.getPublicPaymentLinkData(req, res, next);
  });

  router.post('/public/pay/:code/confirm', (req, res, next) => {
    if (demoData.isDemoPayCode(req.params.code)) {
      return res.json(demoData.confirmDemoPayment(req.params.code, req.body));
    }
    return handlers.confirmPublicPaymentLink(req, res, next);
  });

  router.get('/public/pay/:code/receipt.pdf', handlers.getPublicPaymentReceiptPdf);

  // ============= PUBLIC LEDGER & SELF-ORDER =============
  const handlePublicLedger = (req, res, next) => {
    const id = req.params.customerId || req.params.token || req.query.token || req.query.id;
    if (demoData.isDemoToken(id)) {
      return res.json(demoData.getDemoLedger());
    }
    return handlers.getPublicLedger(req, res, next);
  };

  router.get('/public/ledger/:customerId', handlePublicLedger);
  router.get('/public/ledger/token/:token', handlePublicLedger);
  router.get('/public/ledger/t/:token', handlePublicLedger);

  router.get('/public/customer-items/:token', (req, res, next) => {
    if (demoData.isDemoToken(req.params.token)) {
      return res.json(demoData.getDemoCustomerItems());
    }
    return handlers.getPublicCustomerItems(req, res, next);
  });

  router.post('/public/kiosk-order', (req, res, next) => {
    const token = req.body?.token || req.body?.ledger_token;
    if (demoData.isDemoToken(token)) {
      const result = demoData.submitDemoKioskOrder(req.body);
      return res.status(result.status).json(result.payload);
    }
    return handlers.submitPublicKioskOrder(req, res, next);
  });

  router.post('/public/track-event', (req, res, next) => {
    const token = req.body?.token || req.body?.ledgerToken;
    if (demoData.isDemoToken(token)) {
      return res.json({ success: true, is_demo: true });
    }
    return handlers.trackPublicLedgerEvent(req, res, next);
  });

  router.post('/public/export-invoice-pdf', handlers.exportInvoicePDF);
  router.get('/public/ledger/:customerId/export-pdf', handlers.exportPublicLedgerPDF);
  router.get('/public/ledger/:token/invoice/:invoiceId.pdf', handlers.getPublicLedgerInvoicePdf);
  router.get('/public/ledger/:token/payment/:paymentId.pdf', handlers.getPublicLedgerPaymentPdf);
  router.get('/public/ledger/:customerId/tracking', handlers.getLedgerTracking);

  // ============= PAYMENT AGGREGATOR CHECKOUT & WEBHOOKS =============
  router.post('/public/razorpay/create-order', razorpayController.createOrder);
  router.post('/public/razorpay/verify-payment', razorpayController.verifyPayment);
  router.post('/public/webhooks/razorpay', webhookController.handleRazorpayWebhook);
}

module.exports = { registerPublicBillingRoutes };
