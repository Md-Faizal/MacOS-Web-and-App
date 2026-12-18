import React, { useMemo, useState } from 'react';
import {
  ArrowUpRight,
  Download,
  FileText,
  Printer,
  Search,
  ShoppingBag,
} from 'lucide-react';
import { LedgerResponse } from '../../shared/api/types';
import { portalApi } from '../../shared/api/portalApi';
import { downloadCsv, formatINR, formatShortDate } from '../../shared/ui/format';
import { AnimatedNumber } from '../../shared/ui/AnimatedNumber';
import { AnimatedSegmentedSlider } from '../../shared/ui/AnimatedSegmentedSlider';

interface LedgerPageProps {
  ledger: LedgerResponse;
  token: string;
  onGoToOrder: () => void;
  onGoToPay: (amount?: number) => void;
}

type TableTab = 'bills' | 'payments' | 'orders';

export const LedgerPage: React.FC<LedgerPageProps> = ({
  ledger,
  token,
  onGoToOrder,
  onGoToPay,
}) => {
  const [tableTab, setTableTab] = useState<TableTab>('bills');
  const [search, setSearch] = useState('');
  const [sortOrder, setSortOrder] = useState<'desc' | 'asc'>('desc');

  const stats = useMemo(() => {
    const bills = ledger.bills || [];
    const payments = ledger.payments || [];
    const opening = Number(ledger.customer.opening_balance || 0);
    const totalPurchases = bills.reduce(
      (sum, b) => sum + Number(b.amount ?? b.grand_total ?? 0),
      0
    );
    const totalPaid = payments.reduce(
      (sum, p) =>
        sum + Number(p.type === 'CREDIT_NOTE' ? p.credit_amount ?? p.amount ?? 0 : p.amount ?? 0),
      0
    );
    const outstanding = Math.max(0, opening + totalPurchases - totalPaid);
    const creditLimit = Number(ledger.customer.credit_limit || 500000);
    const buyingPower = Math.max(0, creditLimit - outstanding);
    const paidPct = totalPurchases > 0 ? Math.min(100, Math.round((totalPaid / (totalPurchases + opening)) * 100)) : 100;

    // Due aging buckets across unpaid bills
    let bucket0to7 = 0;
    let bucket8to15 = 0;
    let bucket16to30 = 0;
    let bucket30plus = 0;
    let remPaid = totalPaid;

    const sortedOldest = [...bills].sort((a, b) =>
      String(a.invoice_date || a.created_at || '').localeCompare(
        String(b.invoice_date || b.created_at || '')
      )
    );
    for (const bill of sortedOldest) {
      const amt = Number(bill.amount ?? bill.grand_total ?? 0);
      const settled = Math.min(amt, remPaid);
      remPaid = Math.max(0, remPaid - settled);
      const due = Math.max(0, amt - settled);
      if (due <= 0) continue;

      const age =
        typeof bill.age_days === 'number'
          ? bill.age_days
          : Math.max(
              0,
              Math.floor(
                (Date.now() - new Date(bill.invoice_date || bill.created_at || Date.now()).getTime()) /
                  86_400_000
              )
            );
      if (age <= 7) bucket0to7 += due;
      else if (age <= 15) bucket8to15 += due;
      else if (age <= 30) bucket16to30 += due;
      else bucket30plus += due;
    }

    return {
      totalPurchases,
      totalPaid,
      outstanding,
      creditLimit,
      buyingPower,
      paidPct,
      aging: { bucket0to7, bucket8to15, bucket16to30, bucket30plus },
    };
  }, [ledger]);

  const filteredRows = useMemo(() => {
    const q = search.trim().toLowerCase();
    const cmp = (aDate?: string, bDate?: string) => {
      const diff = String(aDate || '').localeCompare(String(bDate || ''));
      return sortOrder === 'desc' ? -diff : diff;
    };

    if (tableTab === 'bills') {
      return [...(ledger.bills || [])]
        .filter((b) => !q || String(b.invoice_no).toLowerCase().includes(q))
        .sort((a, b) => cmp(a.invoice_date || a.created_at, b.invoice_date || b.created_at));
    }
    if (tableTab === 'payments') {
      return [...(ledger.payments || [])]
        .filter(
          (p) =>
            !q ||
            String(p.reference_number || '').toLowerCase().includes(q) ||
            String(p.payment_medium || '').toLowerCase().includes(q)
        )
        .sort((a, b) => cmp(a.payment_date || a.created_at, b.payment_date || b.created_at));
    }
    return [...(ledger.orders || [])]
      .filter(
        (o) =>
          !q ||
          String(o.order_number).toLowerCase().includes(q) ||
          String(o.status || o.current_stage || '').toLowerCase().includes(q)
      )
      .sort((a, b) => cmp(a.order_date, b.order_date));
  }, [ledger, tableTab, search, sortOrder]);

  const handleExportCsv = () => {
    const rows = (ledger.bills || []).map((b) => [
      b.invoice_no,
      formatShortDate(b.invoice_date || b.created_at),
      Number(b.amount ?? b.grand_total ?? 0).toFixed(2),
      b.status || 'recorded',
    ]);
    downloadCsv(`statement_${ledger.customer.name.replace(/\s+/g, '_')}.csv`, [
      'Invoice',
      'Date',
      'Amount (INR)',
      'Status',
    ], rows);
  };

  return (
    <div className="space-y-6">
      {/* Primary Squircle Summary Surface + Rounded Accent Tiles */}
      <section className="squircle-surface p-6 sm:p-8">
        <div className="flex flex-col justify-between gap-6 lg:flex-row lg:items-center">
          <div>
            <div className="flex items-center gap-2.5">
              <span className="inline-flex items-center rounded-full bg-emerald-500/10 px-2.5 py-1 text-xs font-medium text-emerald-700 dark:bg-emerald-400/15 dark:text-emerald-300">
                {stats.outstanding === 0 ? 'Settled' : stats.aging.bucket30plus > 0 ? 'Action Needed' : 'Healthy Credit'}
              </span>
              {ledger.customer.vip_tier && (
                <span className="inline-flex items-center rounded-full bg-indigo-500/10 px-2.5 py-1 text-xs font-medium text-indigo-700 dark:bg-indigo-400/15 dark:text-indigo-300">
                  {ledger.customer.vip_tier} Tier
                </span>
              )}
            </div>
            <p className="mt-3 text-sm text-slate-500 dark:text-slate-400">
              Total Outstanding Balance
            </p>
            <h1 className="mt-1 text-4xl font-semibold tracking-tight text-slate-950 dark:text-white sm:text-5xl">
              <AnimatedNumber value={stats.outstanding} />
            </h1>
          </div>

          <div className="no-print flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={() => onGoToPay(stats.outstanding)}
              className="inline-flex items-center gap-2 rounded-2xl bg-slate-900 px-5 py-3 text-sm font-medium text-white transition hover:bg-slate-800 dark:bg-white dark:text-slate-950 dark:hover:bg-slate-100"
            >
              <span>Pay Balance</span>
              <ArrowUpRight className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={onGoToOrder}
              className="inline-flex items-center gap-2 rounded-2xl border border-slate-200 bg-white px-5 py-3 text-sm font-medium text-slate-900 transition hover:bg-slate-50 dark:border-white/10 dark:bg-white/5 dark:text-white dark:hover:bg-white/10"
            >
              <ShoppingBag className="h-4 w-4" />
              <span>Place Order</span>
            </button>
          </div>
        </div>

        {/* Rounded Accenting Tiles */}
        <div className="mt-8 grid grid-cols-1 gap-4 sm:grid-cols-3">
          <div className="accent-tile p-4">
            <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
              <span>Available Buying Power</span>
              <span className="tabular-nums font-medium text-slate-700 dark:text-slate-300">
                Line {formatINR(stats.creditLimit)}
              </span>
            </div>
            <div className="mt-1.5 text-xl font-semibold text-slate-900 dark:text-white">
              <AnimatedNumber value={stats.buyingPower} />
            </div>
            <div className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-slate-100 dark:bg-white/10">
              <div
                className="h-full rounded-full bg-emerald-500 transition-all duration-300"
                style={{
                  width: `${Math.min(100, Math.round((stats.buyingPower / Math.max(1, stats.creditLimit)) * 100))}%`,
                }}
              />
            </div>
          </div>

          <div className="accent-tile p-4">
            <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
              <span>Total Purchases</span>
              <span>{ledger.bills.length} bills</span>
            </div>
            <div className="mt-1.5 text-xl font-semibold text-slate-900 dark:text-white">
              <AnimatedNumber value={stats.totalPurchases} />
            </div>
            <div className="mt-2 flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
              <span>Settled</span>
              <span className="tabular-nums font-medium text-emerald-600 dark:text-emerald-400">
                <AnimatedNumber value={stats.paidPct} format="percent" /> ({formatINR(stats.totalPaid)})
              </span>
            </div>
          </div>

          <div className="accent-tile p-4">
            <div className="text-xs text-slate-500 dark:text-slate-400">Due Aging Breakdown</div>
            <div className="mt-2.5 grid grid-cols-2 gap-x-4 gap-y-1.5 text-xs">
              <div className="flex justify-between">
                <span className="text-slate-500 dark:text-slate-400">0–7d</span>
                <span className="tabular-nums font-medium">{formatINR(stats.aging.bucket0to7)}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-500 dark:text-slate-400">8–15d</span>
                <span className="tabular-nums font-medium text-amber-600 dark:text-amber-400">
                  {formatINR(stats.aging.bucket8to15)}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-500 dark:text-slate-400">16–30d</span>
                <span className="tabular-nums font-medium text-orange-600 dark:text-orange-400">
                  {formatINR(stats.aging.bucket16to30)}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-500 dark:text-slate-400">30+d</span>
                <span className="tabular-nums font-medium text-rose-600 dark:text-rose-400">
                  {formatINR(stats.aging.bucket30plus)}
                </span>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* Transactions Squircle Surface */}
      <section className="squircle-surface overflow-hidden">
        <div className="flex flex-col justify-between gap-4 border-b border-slate-200/70 px-6 py-4 dark:border-white/10 sm:flex-row sm:items-center">
          <AnimatedSegmentedSlider
            value={tableTab}
            onChange={setTableTab}
            options={[
              { id: 'bills', label: 'Bills' },
              { id: 'payments', label: 'Payments' },
              { id: 'orders', label: 'Orders' },
            ]}
          />

          <div className="no-print flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search className="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search reference..."
                className="w-44 rounded-full border border-slate-200 bg-transparent py-1.5 pr-3 pl-8 text-xs outline-none transition focus:border-indigo-500 dark:border-white/10"
              />
            </div>

            <button
              type="button"
              onClick={() => setSortOrder((s) => (s === 'desc' ? 'asc' : 'desc'))}
              className="rounded-full border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-600 transition hover:bg-slate-50 dark:border-white/10 dark:text-slate-300 dark:hover:bg-white/5"
            >
              {sortOrder === 'desc' ? 'Newest' : 'Oldest'}
            </button>

            <button
              type="button"
              onClick={handleExportCsv}
              className="inline-flex items-center gap-1.5 rounded-full border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-600 transition hover:bg-slate-50 dark:border-white/10 dark:text-slate-300 dark:hover:bg-white/5"
            >
              <Download className="h-3.5 w-3.5" />
              <span>CSV</span>
            </button>

            <a
              href={portalApi.getLedgerPdfUrl(token)}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1.5 rounded-full border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-600 transition hover:bg-slate-50 dark:border-white/10 dark:text-slate-300 dark:hover:bg-white/5"
            >
              <FileText className="h-3.5 w-3.5" />
              <span>PDF</span>
            </a>

            <button
              type="button"
              onClick={() => window.print()}
              className="inline-flex items-center gap-1.5 rounded-full border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-600 transition hover:bg-slate-50 dark:border-white/10 dark:text-slate-300 dark:hover:bg-white/5"
            >
              <Printer className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        <div key={tableTab} className="animate-content-in overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-slate-200/60 text-xs font-medium text-slate-500 dark:border-white/10 dark:text-slate-400">
                <th className="px-6 py-3.5">Reference</th>
                <th className="px-6 py-3.5">Date</th>
                <th className="px-6 py-3.5">Status</th>
                <th className="px-6 py-3.5 text-right">Amount</th>
                <th className="no-print px-6 py-3.5 text-right">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200/60 dark:divide-white/5">
              {filteredRows.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-6 py-10 text-center text-sm text-slate-400">
                    No matching records found.
                  </td>
                </tr>
              ) : (
                filteredRows.map((row: any) => {
                  if (tableTab === 'bills') {
                    const amt = Number(row.amount ?? row.grand_total ?? 0);
                    const isPaid = row.status === 'paid';
                    return (
                      <tr key={row.id} className="transition hover:bg-slate-50/70 dark:hover:bg-white/[0.02]">
                        <td className="font-mono-code px-6 py-4 text-xs font-medium text-slate-900 dark:text-white">
                          {row.invoice_no}
                        </td>
                        <td className="tabular-nums px-6 py-4 text-xs text-slate-500 dark:text-slate-400">
                          {formatShortDate(row.invoice_date || row.created_at)}
                        </td>
                        <td className="px-6 py-4">
                          <span
                            className={`inline-flex rounded-full px-2.5 py-0.5 text-xs font-medium ${
                              isPaid
                                ? 'bg-emerald-500/10 text-emerald-700 dark:bg-emerald-400/15 dark:text-emerald-300'
                                : 'bg-amber-500/10 text-amber-700 dark:bg-amber-400/15 dark:text-amber-300'
                            }`}
                          >
                            {isPaid ? 'Paid' : 'Open'}
                          </span>
                        </td>
                        <td className="tabular-nums px-6 py-4 text-right font-medium text-slate-900 dark:text-white">
                          {formatINR(amt)}
                        </td>
                        <td className="no-print px-6 py-4 text-right">
                          <div className="inline-flex items-center gap-2">
                            <a
                              href={portalApi.getInvoicePdfUrl(token, row.id)}
                              target="_blank"
                              rel="noreferrer"
                              className="text-xs font-medium text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white"
                            >
                              PDF
                            </a>
                            {!isPaid && (
                              <button
                                type="button"
                                onClick={() => onGoToPay(amt)}
                                className="rounded-full bg-indigo-500/10 px-3 py-1 text-xs font-medium text-indigo-600 transition hover:bg-indigo-500/20 dark:bg-indigo-400/15 dark:text-indigo-300"
                              >
                                Pay
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  }

                  if (tableTab === 'payments') {
                    const amt = Number(
                      row.type === 'CREDIT_NOTE' ? row.credit_amount ?? row.amount ?? 0 : row.amount ?? 0
                    );
                    return (
                      <tr key={row.id} className="transition hover:bg-slate-50/70 dark:hover:bg-white/[0.02]">
                        <td className="font-mono-code px-6 py-4 text-xs font-medium text-slate-900 dark:text-white">
                          {row.reference_number || `PMT-${row.id}`}
                        </td>
                        <td className="tabular-nums px-6 py-4 text-xs text-slate-500 dark:text-slate-400">
                          {formatShortDate(row.payment_date || row.created_at)}
                        </td>
                        <td className="px-6 py-4">
                          <span className="inline-flex rounded-full bg-slate-100 px-2.5 py-0.5 text-xs font-medium text-slate-700 dark:bg-white/10 dark:text-slate-300">
                            {row.payment_medium || row.type || 'PAYMENT'}
                          </span>
                        </td>
                        <td className="tabular-nums px-6 py-4 text-right font-medium text-emerald-600 dark:text-emerald-400">
                          −{formatINR(amt)}
                        </td>
                        <td className="no-print px-6 py-4 text-right text-xs text-slate-400">
                          Recorded
                        </td>
                      </tr>
                    );
                  }

                  return (
                    <tr key={row.id} className="transition hover:bg-slate-50/70 dark:hover:bg-white/[0.02]">
                      <td className="font-mono-code px-6 py-4 text-xs font-medium text-slate-900 dark:text-white">
                        {row.order_number}
                      </td>
                      <td className="tabular-nums px-6 py-4 text-xs text-slate-500 dark:text-slate-400">
                        {formatShortDate(row.order_date)}
                      </td>
                      <td className="px-6 py-4">
                        <span className="inline-flex rounded-full bg-indigo-500/10 px-2.5 py-0.5 text-xs font-medium capitalize text-indigo-700 dark:bg-indigo-400/15 dark:text-indigo-300">
                          {row.current_stage || row.status || 'pending'}
                        </span>
                      </td>
                      <td className="tabular-nums px-6 py-4 text-right font-medium text-slate-900 dark:text-white">
                        {formatINR(row.total_amount)}
                      </td>
                      <td className="no-print px-6 py-4 text-right text-xs text-slate-500 dark:text-slate-400">
                        {row.item_count || row.items?.length || 0} items
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
};
