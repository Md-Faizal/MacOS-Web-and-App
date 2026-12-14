'use strict';

const crypto = require('crypto');
let Razorpay = null;
try {
  Razorpay = require('razorpay');
} catch (err) {
  console.warn('[Billing/Razorpay] razorpay SDK not installed; checkout endpoint disabled:', err.message);
}

/**
 * Razorpay Standard Web Checkout Controller
 * Handles order creation (POST /orders) and HMAC-SHA256 payment signature verification.
 */
function createRazorpayController(db, { broadcastSSE } = {}) {
  function getClient() {
    if (!Razorpay) return null;
    const keyId = process.env.RAZORPAY_KEY_ID || '';
    const keySecret = process.env.RAZORPAY_KEY_SECRET || '';
    if (!keyId || !keySecret) {
      return null;
    }
    return new Razorpay({ key_id: keyId, key_secret: keySecret });
  }

  return {
    createOrder: async (req, res) => {
      try {
        const client = getClient();
        if (!client) {
          return res.status(401).json({
            success: false,
            error: 'Razorpay credentials are not configured on the server',
          });
        }

        const amountPaise = Math.round(Number(req.body?.amount));
        if (!Number.isFinite(amountPaise) || amountPaise < 100) {
          return res.status(400).json({
            success: false,
            error: 'Amount must be at least 100 paise (₹1.00)',
          });
        }

        const currency = String(req.body?.currency || 'INR').toUpperCase();
        const rawReceipt = String(req.body?.receipt || `uca_${Date.now()}`);
        const receipt = rawReceipt.slice(0, 40);
        const notes = req.body?.notes && typeof req.body.notes === 'object' ? req.body.notes : {};

        const order = await client.orders.create({
          amount: amountPaise,
          currency,
          receipt,
          notes,
        });

        return res.json({
          order_id: order.id,
          amount: order.amount,
          currency: order.currency,
          receipt: order.receipt,
          key_id: process.env.RAZORPAY_KEY_ID,
        });
      } catch (err) {
        const statusCode = err?.statusCode === 401 ? 401 : 500;
        const message =
          err?.error?.description || err?.message || 'Failed to create Razorpay order';
        console.error('[Billing/Razorpay] createOrder error:', message);
        return res.status(statusCode).json({ success: false, error: message });
      }
    },

    verifyPayment: (req, res) => {
      try {
        const keySecret = process.env.RAZORPAY_KEY_SECRET || '';
        if (!keySecret) {
          return res.status(401).json({
            success: false,
            error: 'Razorpay key secret is not configured on the server',
          });
        }

        const {
          razorpay_order_id,
          razorpay_payment_id,
          razorpay_signature,
          link_code,
          amount_inr,
          payer_name,
        } = req.body || {};

        if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
          return res.status(400).json({
            success: false,
            error: 'Missing required payment verification fields',
          });
        }

        const expected = crypto
          .createHmac('sha256', keySecret)
          .update(`${razorpay_order_id}|${razorpay_payment_id}`)
          .digest('hex');

        const providedBuf = Buffer.from(String(razorpay_signature), 'utf8');
        const expectedBuf = Buffer.from(expected, 'utf8');

        if (
          providedBuf.length !== expectedBuf.length ||
          !crypto.timingSafeEqual(providedBuf, expectedBuf)
        ) {
          return res.status(400).json({
            success: false,
            verified: false,
            error: 'Invalid payment signature',
          });
        }

        // Signature verified — settle payment link if present in DB
        if (db && link_code) {
          try {
            const existing = db
              .prepare('SELECT id, status, amount FROM payment_links WHERE link_code = ?')
              .get(String(link_code));
            if (existing && existing.status !== 'settled') {
              const paidAmt = Number(amount_inr || existing.amount || 0);
              db.prepare(`
                UPDATE payment_links
                SET status = 'settled',
                    utr_number = COALESCE(utr_number, ?),
                    paid_amount = ?,
                    updated_at = CURRENT_TIMESTAMP
                WHERE id = ?
              `).run(String(razorpay_payment_id), paidAmt, existing.id);

              if (typeof broadcastSSE === 'function') {
                broadcastSSE('payment_settled', {
                  link_code: String(link_code),
                  payment_id: String(razorpay_payment_id),
                  amount: paidAmt,
                  source: 'razorpay_checkout',
                });
              }
            }
          } catch (dbErr) {
            console.warn('[Billing/Razorpay] payment_links update skipped:', dbErr.message);
          }
        }

        return res.json({
          success: true,
          verified: true,
          order_id: razorpay_order_id,
          payment_id: razorpay_payment_id,
          confirmation: {
            utr: razorpay_payment_id,
            amount_claimed: Number(amount_inr || 0),
            payer_name: payer_name || 'Razorpay Checkout',
            submitted_at: new Date().toISOString(),
          },
        });
      } catch (err) {
        console.error('[Billing/Razorpay] verifyPayment error:', err.message);
        return res.status(500).json({
          success: false,
          error: 'Payment signature verification failed',
        });
      }
    },
  };
}

module.exports = { createRazorpayController };
