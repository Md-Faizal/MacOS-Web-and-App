import React, { useMemo, useState } from 'react';
import {
  CheckCircle2,
  Copy,
  ExternalLink,
  FileDown,
  Landmark,
  QrCode,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import { BankDetails, PaymentLinkResponse } from '../../shared/api/types';
import { portalApi } from '../../shared/api/portalApi';
import { formatINR } from '../../shared/ui/format';
import { AnimatedNumber } from '../../shared/ui/AnimatedNumber';
import { AnimatedSegmentedSlider } from '../../shared/ui/AnimatedSegmentedSlider';
import { MagneticRangeSlider } from '../../shared/ui/MagneticRangeSlider';

declare global {
  interface Window {
    Razorpay?: new (options: Record<string, unknown>) => {
      open: () => void;
      on: (event: string, handler: (response: any) => void) => void;
    };
  }
}

interface PaymentPageProps {
  paymentLink: PaymentLinkResponse | null;
  bankDetails?: BankDetails;
  fallbackAmount?: number;
  customerName?: string;
  onConfirmed?: () => void;
}

type PayMethod = 'upi' | 'bank' | 'aggregator';

export const PaymentPage: React.FC<PaymentPageProps> = ({
  paymentLink,
  bankDetails,
  fallbackAmount = 0,
  customerName = 'Customer',
  onConfirmed,
}) => {
  const [method, setMethod] = useState<PayMethod>('upi');
  const [activeTrancheIdx, setActiveTrancheIdx] = useState(0);
  const [customAmount, setCustomAmount] = useState<number>(
    paymentLink?.amount || fallbackAmount || 0
  );
  const [utr, setUtr] = useState('');
  const [payerName, setPayerName] = useState(paymentLink?.customer_name || customerName);
  const [notes, setNotes] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [copiedField, setCopiedField] = useState<string | null>(null);
  const [confirmedInfo, setConfirmedInfo] = useState(paymentLink?.confirmation || null);
  const [error, setError] = useState<string | null>(null);

  const bank: BankDetails = paymentLink?.bank_details || bankDetails || {};
  const upiId = bank.upi_id || '';
  const companyName = bank.company_name || paymentLink?.company_name || 'Utkal Chemical Aushadhalaya';

  const payableAmount = paymentLink ? paymentLink.amount : customAmount;
  const tranches = useMemo(() => {
    if (paymentLink?.tranches?.length) return paymentLink.tranches;
    if (!upiId) return [];
    // Generate dynamic UPI payload using live MacOS bank/UPI settings
    const amt = Math.max(0, payableAmount);
    const limit = 100000;
    const count = Math.max(1, Math.ceil(amt / limit));
    const list = [];
    let rem = amt;
    for (let i = 1; i <= count; i++) {
      const partAmt = Math.min(rem, limit);
      const note = `UCA-LEDGER-P${i}`;
      const uri = `upi://pay?pa=${encodeURIComponent(upiId)}&pn=${encodeURIComponent(
        companyName
      )}&am=${partAmt.toFixed(2)}&cu=INR&tn=${encodeURIComponent(note)}`;
      list.push({
        part: i,
        total_parts: count,
        amount: partAmt,
        note,
        upi_uri: uri,
        qr_data_url: `https://api.qrserver.com/v1/create-qr-code/?size=240x240&data=${encodeURIComponent(uri)}`,
      });
      rem = Math.max(0, rem - partAmt);
    }
    return list;
  }, [paymentLink, payableAmount, upiId, companyName]);

  const activeTranche = tranches[activeTrancheIdx] || tranches[0];

  const copyText = async (label: string, value?: string) => {
    if (!value) return;
    await navigator.clipboard.writeText(value);
    setCopiedField(label);
    setTimeout(() => setCopiedField(null), 1500);
  };

  const handleConfirm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!utr.trim()) return;
    setError(null);
    setSubmitting(true);
    try {
      const code = paymentLink?.code || 'DEMO2026';
      const res = await portalApi.confirmPayment(code, {
        utr: utr.trim(),
        amount: payableAmount,
        payer_name: payerName.trim() || customerName,
        notes: notes.trim(),
      });
      setConfirmedInfo(
        res.data.confirmation || {
          utr: utr.trim(),
          amount_claimed: payableAmount,
          payer_name: payerName,
          submitted_at: new Date().toISOString(),
        }
      );
      onConfirmed?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to submit confirmation');
    } finally {
      setSubmitting(false);
    }
  };

  const handleRazorpayCheckout = async () => {
    setError(null);
    const amountPaise = Math.round(payableAmount * 100);
    if (amountPaise < 100) {
      setError('Minimum online payment amount is ₹1.00 (100 paise).');
      return;
    }
    if (!window.Razorpay) {
      setError('Razorpay Checkout script failed to load. Please refresh and try again.');
      return;
    }

    setSubmitting(true);
    try {
      const code = paymentLink?.code || '';
      const orderRes = await portalApi.createRazorpayOrder({
        amount: amountPaise,
        currency: 'INR',
        receipt: code ? `uca_${code}_${Date.now()}` : `uca_ledger_${Date.now()}`,
        notes: {
          ...(code ? { link_code: code } : {}),
          customer_name: payerName || customerName,
        },
      });

      const key = import.meta.env.VITE_RAZORPAY_KEY_ID || orderRes.data.key_id;
      if (!key) {
        throw new Error('Razorpay key ID is not configured.');
      }

      const rzp = new window.Razorpay({
        key,
        amount: orderRes.data.amount,
        currency: orderRes.data.currency,
        name: paymentLink?.company_name || 'Utkal Chemical Aushadhalaya',
        description: paymentLink?.description || 'Statement Balance Settlement',
        order_id: orderRes.data.order_id,
        prefill: {
          name: payerName || customerName,
        },
        theme: {
          color: '#0f172a',
        },
        modal: {
          ondismiss: () => {
            setSubmitting(false);
            setError('Payment cancelled. You can retry anytime.');
          },
        },
        handler: async (response: {
          razorpay_order_id: string;
          razorpay_payment_id: string;
          razorpay_signature: string;
        }) => {
          try {
            const verifyRes = await portalApi.verifyRazorpayPayment({
              razorpay_order_id: response.razorpay_order_id,
              razorpay_payment_id: response.razorpay_payment_id,
              razorpay_signature: response.razorpay_signature,
              link_code: code || undefined,
              amount_inr: payableAmount,
              payer_name: payerName || customerName,
            });
            setConfirmedInfo(
              verifyRes.data.confirmation || {
                utr: response.razorpay_payment_id,
                amount_claimed: payableAmount,
                payer_name: payerName || customerName,
                submitted_at: new Date().toISOString(),
              }
            );
            onConfirmed?.();
          } catch (verifyErr) {
            setError(
              verifyErr instanceof Error
                ? verifyErr.message
                : 'Payment signature verification failed.'
            );
          } finally {
            setSubmitting(false);
          }
        },
      });

      rzp.on('payment.failed', (resp: any) => {
        setSubmitting(false);
        const desc = resp?.error?.description || 'Payment failed. Please try another method.';
        setError(desc);
      });

      rzp.open();
    } catch (err) {
      setSubmitting(false);
      setError(err instanceof Error ? err.message : 'Unable to start Razorpay checkout.');
    }
  };

  return (
    <div className="squircle-surface overflow-hidden">
      <div className="grid grid-cols-1 lg:grid-cols-12">
        {/* Left Summary Column (Stripe Checkout style) */}
        <div className="border-b border-slate-200/70 bg-slate-50/70 p-6 dark:border-white/10 dark:bg-white/[0.02] sm:p-8 lg:col-span-5 lg:border-r lg:border-b-0">
          <div className="flex items-center gap-2 text-xs font-medium text-slate-500 dark:text-slate-400">
            <ShieldCheck className="h-4 w-4 text-emerald-500" />
            <span>{paymentLink?.company_name || 'Utkal Chemical Aushadhalaya'}</span>
          </div>

          <div className="mt-6">
            <p className="text-xs text-slate-500 dark:text-slate-400">Amount Payable</p>
            <div className="mt-1 text-4xl font-semibold tracking-tight text-slate-950 dark:text-white">
              <AnimatedNumber value={payableAmount} />
            </div>
            <p className="mt-2 text-xs text-slate-600 dark:text-slate-300">
              Account: <span className="font-medium">{paymentLink?.customer_name || customerName}</span>
            </p>
            <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
              {paymentLink?.description || 'Statement Balance Settlement'}
            </p>
          </div>

          {/* Custom Amount Slider when paying from Ledger */}
          {!paymentLink && fallbackAmount > 0 && (
            <div className="accent-tile mt-6 p-4">
              <div className="mb-2 flex items-center justify-between text-xs">
                <span className="text-slate-500 dark:text-slate-400">Custom Payment Amount</span>
                <button
                  type="button"
                  onClick={() => {
                    setCustomAmount(fallbackAmount);
                    setActiveTrancheIdx(0);
                  }}
                  className="font-medium text-indigo-600 dark:text-indigo-400"
                >
                  Full Due
                </button>
              </div>
              <MagneticRangeSlider
                min={100}
                max={fallbackAmount}
                value={customAmount}
                onChange={(next) => {
                  setCustomAmount(next);
                  setActiveTrancheIdx(0);
                }}
              />
            </div>
          )}

          {/* Covered Invoices */}
          {paymentLink?.invoices && paymentLink.invoices.length > 0 && (
            <div className="mt-6 space-y-2 border-t border-slate-200/70 pt-5 dark:border-white/10">
              <div className="text-xs font-medium text-slate-500 dark:text-slate-400">
                Invoices Included
              </div>
              {paymentLink.invoices.map((inv) => (
                <div key={inv.invoice_no} className="flex items-center justify-between text-xs">
                  <span className="font-mono-code text-slate-700 dark:text-slate-300">
                    {inv.invoice_no}
                  </span>
                  <span className="tabular-nums font-medium text-slate-900 dark:text-white">
                    {formatINR(inv.amount)}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Right Payment Terminal Column */}
        <div className="p-6 sm:p-8 lg:col-span-7">
          {confirmedInfo ? (
            <div className="flex flex-col items-center justify-center py-8 text-center">
              <div className="flex h-12 w-12 items-center justify-center rounded-full bg-emerald-500/15 text-emerald-600 dark:text-emerald-400">
                <CheckCircle2 className="h-6 w-6" />
              </div>
              <h3 className="mt-4 text-xl font-semibold text-slate-950 dark:text-white">
                Remittance Submitted
              </h3>
              <p className="mt-1 max-w-sm text-xs text-slate-500 dark:text-slate-400">
                Reference <span className="font-mono-code font-medium">{confirmedInfo.utr}</span> for{' '}
                {formatINR(confirmedInfo.amount_claimed)} has been logged for verification.
              </p>

              <div className="mt-6 flex flex-wrap justify-center gap-3">
                {paymentLink?.code && (
                  <a
                    href={portalApi.getPaymentReceiptPdfUrl(paymentLink.code)}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-2 rounded-2xl bg-slate-900 px-5 py-2.5 text-xs font-medium text-white dark:bg-white dark:text-slate-950"
                  >
                    <FileDown className="h-4 w-4" />
                    <span>Download Receipt PDF</span>
                  </a>
                )}
                <button
                  type="button"
                  onClick={() => setConfirmedInfo(null)}
                  className="rounded-2xl border border-slate-200 px-4 py-2.5 text-xs font-medium text-slate-600 dark:border-white/10 dark:text-slate-300"
                >
                  Submit Another Reference
                </button>
              </div>
            </div>
          ) : (
            <>
              {/* Draggable Segmented Method Selector */}
              <AnimatedSegmentedSlider
                value={method}
                onChange={setMethod}
                options={[
                  { id: 'upi', label: 'UPI QR (0%)', icon: QrCode },
                  { id: 'bank', label: 'Bank Transfer', icon: Landmark },
                  { id: 'aggregator', label: 'Cards / Net', icon: Sparkles },
                ]}
              />

              {method === 'upi' && (
                <div key="method-upi" className="animate-content-in mt-6 space-y-5">
                  {tranches.length > 1 && (
                    <div className="accent-tile p-3.5">
                      <div className="flex items-center justify-between text-xs">
                        <span className="font-medium text-slate-700 dark:text-slate-200">
                          UPI Split Tranches (₹1,00,000 NPCI cap)
                        </span>
                        <span className="tabular-nums text-slate-400">
                          Part {activeTranche.part} of {activeTranche.total_parts}
                        </span>
                      </div>
                      <div className="mt-2.5 flex flex-wrap gap-2">
                        {tranches.map((t, idx) => (
                          <button
                            key={t.part}
                            type="button"
                            onClick={() => setActiveTrancheIdx(idx)}
                            className={`rounded-full px-3 py-1 text-xs font-medium transition ${
                              idx === activeTrancheIdx
                                ? 'bg-slate-900 text-white dark:bg-white dark:text-slate-950'
                                : 'bg-slate-100 text-slate-600 dark:bg-white/10 dark:text-slate-300'
                            }`}
                          >
                            Part {t.part} · {formatINR(t.amount)}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  {activeTranche ? (
                    <div className="flex flex-col items-center rounded-2xl border border-slate-200/80 bg-white p-6 text-center dark:border-white/10 dark:bg-white/[0.03]">
                      <img
                        src={activeTranche.qr_data_url}
                        alt="UPI Payment QR"
                        className="h-44 w-44 rounded-xl bg-white p-2 shadow-xs"
                      />
                      <div className="mt-3 text-sm font-semibold text-slate-900 dark:text-white">
                        Scan to pay <AnimatedNumber value={activeTranche.amount} />
                      </div>
                      <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                        GPay, PhonePe, Paytm, or BHIM · VPA: {bank.upi_id}
                      </p>
                      <a
                        href={activeTranche.upi_uri}
                        className="mt-4 inline-flex items-center gap-2 rounded-full bg-slate-900 px-5 py-2.5 text-xs font-medium text-white transition hover:bg-slate-800 dark:bg-white dark:text-slate-950"
                      >
                        <span>Open UPI App</span>
                        <ExternalLink className="h-3.5 w-3.5" />
                      </a>
                    </div>
                  ) : (
                    <div className="accent-tile p-6 text-center text-xs text-slate-500 dark:text-slate-400">
                      UPI VPA is not configured in MacOS Settings yet. Please use Bank Transfer or contact support.
                    </div>
                  )}
                </div>
              )}

              {method === 'bank' && (
                <div key="method-bank" className="animate-content-in mt-6 space-y-2.5">
                  {[
                    ['Beneficiary', bank.account_holder],
                    ['Account Number', bank.account_number],
                    ['IFSC Code', bank.ifsc],
                    ['Bank & Branch', bank.branch],
                    ['UPI VPA', bank.upi_id],
                  ].map(([label, val]) => (
                    <div
                      key={String(label)}
                      className="accent-tile flex items-center justify-between px-4 py-3"
                    >
                      <div>
                        <div className="text-[11px] text-slate-500 dark:text-slate-400">{label}</div>
                        <div className="font-mono-code text-xs font-medium text-slate-900 dark:text-white">
                          {val || '—'}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => copyText(String(label), val)}
                        className="inline-flex items-center gap-1 rounded-full border border-slate-200 px-3 py-1 text-[11px] font-medium text-slate-600 hover:bg-slate-50 dark:border-white/10 dark:text-slate-300"
                      >
                        <Copy className="h-3 w-3" />
                        <span>{copiedField === label ? 'Copied' : 'Copy'}</span>
                      </button>
                    </div>
                  ))}
                </div>
              )}

              {method === 'aggregator' && (
                <div key="method-agg" className="animate-content-in accent-tile mt-6 p-6 text-center">
                  <Sparkles className="mx-auto h-6 w-6 text-indigo-500" />
                  <h4 className="mt-3 text-sm font-semibold text-slate-900 dark:text-white">
                    Instant Checkout via Razorpay
                  </h4>
                  <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                    Pay instantly using Credit/Debit Cards, NetBanking, UPI, or Wallets with automatic verification.
                  </p>
                  {error && <p className="mt-3 text-xs text-rose-600 dark:text-rose-400">{error}</p>}
                  <button
                    type="button"
                    disabled={submitting || payableAmount < 1}
                    onClick={handleRazorpayCheckout}
                    className="mt-5 inline-flex items-center justify-center gap-2 rounded-2xl bg-slate-900 px-6 py-3 text-xs font-medium text-white transition hover:bg-slate-800 disabled:opacity-50 dark:bg-white dark:text-slate-950"
                  >
                    <span>
                      {submitting ? 'Opening Checkout...' : `Pay ${formatINR(payableAmount)} with Razorpay`}
                    </span>
                  </button>
                </div>
              )}

              {/* UTR Remittance Confirmation Form */}
              {method !== 'aggregator' && (
                <form
                  onSubmit={handleConfirm}
                  className="mt-6 space-y-3 border-t border-slate-200/70 pt-5 dark:border-white/10"
                >
                  <div className="text-xs font-semibold text-slate-900 dark:text-white">
                    Confirm Payment Reference (UTR)
                  </div>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <input
                      type="text"
                      required
                      value={utr}
                      onChange={(e) => setUtr(e.target.value)}
                      placeholder="12-digit UTR / Ref No *"
                      className="font-mono-code rounded-xl border border-slate-200 bg-transparent px-3.5 py-2.5 text-xs outline-none transition focus:border-indigo-500 dark:border-white/10"
                    />
                    <input
                      type="text"
                      value={payerName}
                      onChange={(e) => setPayerName(e.target.value)}
                      placeholder="Payer Name"
                      className="rounded-xl border border-slate-200 bg-transparent px-3.5 py-2.5 text-xs outline-none transition focus:border-indigo-500 dark:border-white/10"
                    />
                  </div>
                  <input
                    type="text"
                    value={notes}
                    onChange={(e) => setNotes(e.target.value)}
                    placeholder="Optional notes..."
                    className="w-full rounded-xl border border-slate-200 bg-transparent px-3.5 py-2 text-xs outline-none transition focus:border-indigo-500 dark:border-white/10"
                  />
                  {error && <p className="text-xs text-rose-600 dark:text-rose-400">{error}</p>}
                  <button
                    type="submit"
                    disabled={submitting}
                    className="w-full rounded-2xl bg-slate-900 py-3 text-xs font-medium text-white transition hover:bg-slate-800 disabled:opacity-50 dark:bg-white dark:text-slate-950"
                  >
                    {submitting ? 'Recording...' : 'Submit Payment Reference'}
                  </button>
                </form>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
};
