'use strict';

const crypto = require('crypto');

/**
 * Razorpay Webhook Controller
 * Verifies X-Razorpay-Signature (HMAC-SHA256) and automates payment collection
 * into MacOS billing without manual UTR entry.
 */
function createWebhookController(db, { broadcastSSE } = {}) {
  return {
    handleRazorpayWebhook: (req, res) => {
      try {
        const secret = process.env.RAZORPAY_WEBHOOK_SECRET || '';
        if (!secret) {
          return res.status(503).json({
            success: false,
            error: 'Razorpay webhook secret not configured on server'
          });
        }

        const signature = req.headers['x-razorpay-signature'];
        if (!signature || typeof signature !== 'string') {
          return res.status(400).json({ success: false, error: 'Missing X-Razorpay-Signature header' });
        }

        const rawBody = req.rawBody
          ? req.rawBody
          : Buffer.from(JSON.stringify(req.body || {}));

        const expected = crypto
          .createHmac('sha256', secret)
          .update(rawBody)
          .digest('hex');

        const sigBuf = Buffer.from(signature, 'utf8');
        const expBuf = Buffer.from(expected, 'utf8');
        if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
          return res.status(401).json({ success: false, error: 'Invalid webhook signature' });
        }

        const event = req.body?.event || '';
        const paymentEntity = req.body?.payload?.payment?.entity || {};
        const paymentId = paymentEntity.id || null;
        const amountInr = Number(paymentEntity.amount || 0) / 100;
        const notes = paymentEntity.notes || {};
        const linkCode = notes.link_code || notes.payment_code || null;

        if (event === 'payment.captured' && paymentId && amountInr > 0) {
          // Idempotent recording if payment_links table has matching code
          if (db && linkCode) {
            const existing = db.prepare(
              "SELECT id, status FROM payment_links WHERE link_code = ?"
            ).get(linkCode);

            if (existing && existing.status !== 'settled') {
              db.prepare(`
                UPDATE payment_links
                SET status = 'settled',
                    utr_number = COALESCE(utr_number, ?),
                    paid_amount = ?,
                    updated_at = CURRENT_TIMESTAMP
                WHERE id = ?
              `).run(paymentId, amountInr, existing.id);

              if (typeof broadcastSSE === 'function') {
                broadcastSSE('payment_settled', {
                  link_code: linkCode,
                  payment_id: paymentId,
                  amount: amountInr,
                  source: 'razorpay_webhook'
                });
              }
            }
          }
        }

        return res.json({ received: true, event, payment_id: paymentId });
      } catch (err) {
        console.error('[Billing/Webhook] Razorpay webhook error:', err.message);
        return res.status(500).json({ success: false, error: 'Webhook processing failed' });
      }
    }
  };
}

module.exports = { createWebhookController };
