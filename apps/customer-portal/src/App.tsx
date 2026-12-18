import React, { useCallback, useEffect, useState } from 'react';
import { AlertCircle, Lock, RefreshCw, Sparkles } from 'lucide-react';
import { ThemeProvider } from './shared/theme/ThemeProvider';
import { FloatingDock, PortalTab } from './shared/ui/FloatingDock';
import { UcaLogo } from './shared/ui/UcaLogo';
import { portalApi } from './shared/api/portalApi';
import {
  CartItem,
  CatalogProduct,
  LedgerResponse,
  PaymentLinkResponse,
} from './shared/api/types';
import { LedgerPage } from './features/ledger/LedgerPage';
import { OrderPage } from './features/order/OrderPage';
import { PaymentPage } from './features/checkout/PaymentPage';

const SESSION_KEY = 'uca_portal_session_v1';

interface PortalSession {
  token?: string;
  payCode?: string;
}

function parseInitialSession(): PortalSession {
  const path = window.location.pathname;
  const params = new URLSearchParams(window.location.search);

  let token = params.get('token') || params.get('t') || undefined;
  let payCode = params.get('code') || params.get('c') || undefined;

  const cMatch = path.match(/^\/(?:c|l|ledger)\/([a-zA-Z0-9_-]+)/i);
  if (cMatch?.[1]) token = cMatch[1];

  const pMatch = path.match(/^\/(?:p|pay)\/([a-zA-Z0-9_-]+)/i);
  if (pMatch?.[1]) payCode = pMatch[1];

  if (token || payCode) {
    const sess: PortalSession = { token, payCode };
    sessionStorage.setItem(SESSION_KEY, JSON.stringify(sess));
    // Keep URL clean as single-URL SPA (uca.faizal.uk)
    window.history.replaceState(null, '', '/');
    return sess;
  }

  try {
    const raw = sessionStorage.getItem(SESSION_KEY);
    if (raw) return JSON.parse(raw) as PortalSession;
  } catch {
    // ignore invalid session
  }
  return {};
}

const PortalAppInner: React.FC = () => {
  const [session, setSession] = useState<PortalSession>(() => parseInitialSession());
  const [activeTab, setActiveTab] = useState<PortalTab>(() =>
    session.payCode && !session.token ? 'pay' : 'overview'
  );
  const [ledger, setLedger] = useState<LedgerResponse | null>(null);
  const [catalog, setCatalog] = useState<CatalogProduct[]>([]);
  const [paymentLink, setPaymentLink] = useState<PaymentLinkResponse | null>(null);
  const [payAmountOverride, setPayAmountOverride] = useState<number>(0);
  const [cart, setCart] = useState<CartItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [stale, setStale] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const loadSessionData = useCallback(async (sess: PortalSession) => {
    if (!sess.token && !sess.payCode) return;
    setLoading(true);
    setError(null);
    try {
      let anyStale = false;
      if (sess.token) {
        const [ledgerRes, itemsRes] = await Promise.all([
          portalApi.getLedger(sess.token),
          portalApi.getCustomerItems(sess.token),
        ]);
        setLedger(ledgerRes.data);
        setCatalog(itemsRes.data.catalog || []);
        anyStale = anyStale || ledgerRes.stale || itemsRes.stale;
        portalApi.trackEvent(sess.token, 'VIEW');
      }
      if (sess.payCode) {
        const payRes = await portalApi.getPaymentLink(sess.payCode);
        setPaymentLink(payRes.data);
        anyStale = anyStale || payRes.stale;
      }
      setStale(anyStale);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load portal data');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadSessionData(session);
  }, [session, loadSessionData]);

  const startDemoSession = () => {
    const next: PortalSession = { token: 'demo', payCode: 'DEMO2026' };
    sessionStorage.setItem(SESSION_KEY, JSON.stringify(next));
    setSession(next);
    setActiveTab('overview');
  };

  const outstandingAmount = ledger
    ? Math.max(
        0,
        (ledger.customer.opening_balance || 0) +
          ledger.bills.reduce((s, b) => s + Number(b.amount ?? b.grand_total ?? 0), 0) -
          ledger.payments.reduce((s, p) => s + Number(p.credit_amount ?? p.amount ?? 0), 0)
      )
    : paymentLink?.amount || 0;

  const buyingPower = ledger
    ? Math.max(0, Number(ledger.customer.credit_limit || 500000) - outstandingAmount)
    : 0;

  return (
    <div className="min-h-screen pb-28">
      {/* Minimal Top Brand Header */}
      <header className="no-print mx-auto flex max-w-6xl items-center justify-between px-4 pt-6 pb-4 sm:px-6">
        <div className="flex items-center gap-3">
          <UcaLogo size={38} />
          <div>
            <div className="text-sm font-semibold text-slate-950 dark:text-white">
              Utkal Chemical Aushadhalaya
            </div>
            <div className="text-xs text-slate-500 dark:text-slate-400">
              {ledger?.customer.name || paymentLink?.customer_name || 'Customer Portal'}
            </div>
          </div>
        </div>

        <div className="flex items-center gap-2">
          {(ledger?.is_demo || paymentLink?.is_demo) && (
            <span className="rounded-full bg-indigo-500/10 px-2.5 py-1 text-[11px] font-medium text-indigo-600 dark:bg-indigo-400/15 dark:text-indigo-300">
              Demo Mode
            </span>
          )}
          {(session.token || session.payCode) && (
            <button
              type="button"
              onClick={() => loadSessionData(session)}
              title="Refresh"
              className="rounded-full border border-slate-200 p-2 text-slate-500 transition hover:bg-white hover:text-slate-900 dark:border-white/10 dark:text-slate-400 dark:hover:bg-white/10 dark:hover:text-white"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            </button>
          )}
        </div>
      </header>

      <main className="mx-auto max-w-6xl px-4 sm:px-6">
        {stale && (
          <div className="mb-4 flex items-center gap-2 rounded-2xl border border-amber-500/20 bg-amber-500/10 px-4 py-2.5 text-xs text-amber-700 dark:text-amber-300">
            <AlertCircle className="h-4 w-4 shrink-0" />
            <span>
              Live sync paused — showing your last synced snapshot. UPI QR and Bank Transfer remain active.
            </span>
          </div>
        )}

        {toast && (
          <div className="mb-4 rounded-2xl border border-emerald-500/20 bg-emerald-500/10 px-4 py-3 text-xs font-medium text-emerald-700 dark:text-emerald-300">
            {toast}
          </div>
        )}

        {/* Direct-Link-Only Notice when opened without a customer token/payment link */}
        {!session.token && !session.payCode && (
          <div className="mx-auto mt-16 max-w-md">
            <div className="squircle-surface animate-page-in p-8 text-center">
              <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-2xl bg-slate-100 text-slate-600 dark:bg-white/10 dark:text-slate-300">
                <Lock className="h-5 w-5" />
              </div>
              <h1 className="mt-4 text-lg font-semibold text-slate-950 dark:text-white">
                Private Customer Portal
              </h1>
              <p className="mt-1.5 text-xs leading-relaxed text-slate-500 dark:text-slate-400">
                Please open your unique ledger or payment link shared by Utkal Chemical Aushadhalaya
                to view statements, place orders, or make payments.
              </p>

              {import.meta.env.DEV && (
                <div className="mt-6 border-t border-slate-200/70 pt-5 dark:border-white/10">
                  <button
                    type="button"
                    onClick={startDemoSession}
                    className="inline-flex w-full items-center justify-center gap-2 rounded-2xl bg-indigo-500/10 py-2.5 text-xs font-medium text-indigo-600 transition hover:bg-indigo-500/20 dark:bg-indigo-400/15 dark:text-indigo-300"
                  >
                    <Sparkles className="h-3.5 w-3.5" />
                    <span>Launch Local Demo (Dev Only)</span>
                  </button>
                </div>
              )}
            </div>
          </div>
        )}

        {error && (
          <div className="squircle-surface p-8 text-center">
            <p className="text-sm font-medium text-rose-600 dark:text-rose-400">{error}</p>
            <p className="mt-1 text-xs text-slate-400">
              This link may be invalid or expired. Please request a fresh link from UCA.
            </p>
          </div>
        )}

        {loading && !ledger && !paymentLink && (
          <div className="squircle-surface flex items-center justify-center py-20 text-sm text-slate-400">
            Syncing account details...
          </div>
        )}

        {!error && activeTab === 'overview' && ledger && session.token && (
          <div key="page-overview" className="animate-page-in">
            <LedgerPage
              ledger={ledger}
              token={session.token}
              onGoToOrder={() => setActiveTab('order')}
              onGoToPay={(amt) => {
                if (typeof amt === 'number') setPayAmountOverride(amt);
                setActiveTab('pay');
              }}
            />
          </div>
        )}

        {!error && activeTab === 'order' && session.token && (
          <div key="page-order" className="animate-page-in">
            <OrderPage
              token={session.token}
              catalog={catalog}
              buyingPower={buyingPower}
              cart={cart}
              onUpdateCart={setCart}
              onOrderSuccess={(res) => {
                setToast(`Order ${res.order_number} placed (₹${res.total_amount.toLocaleString('en-IN')}).`);
                loadSessionData(session);
                if (res.payNow) {
                  setPayAmountOverride(res.total_amount);
                  setActiveTab('pay');
                } else {
                  setActiveTab('overview');
                }
              }}
            />
          </div>
        )}

        {!error && activeTab === 'pay' && (paymentLink || ledger) && (
          <div key="page-pay" className="animate-page-in">
            <PaymentPage
              paymentLink={paymentLink}
              bankDetails={ledger?.bank_details}
              fallbackAmount={payAmountOverride || outstandingAmount}
              customerName={ledger?.customer.name}
              onConfirmed={() => loadSessionData(session)}
            />
          </div>
        )}
      </main>

      {(session.token || session.payCode) && (
        <FloatingDock
          activeTab={activeTab}
          onSelectTab={setActiveTab}
          hasCustomerSession={Boolean(session.token)}
          cartCount={cart.reduce((s, c) => s + c.quantity, 0)}
          outstandingAmount={outstandingAmount}
        />
      )}
    </div>
  );
};

export const App: React.FC = () => (
  <ThemeProvider>
    <PortalAppInner />
  </ThemeProvider>
);

export default App;
