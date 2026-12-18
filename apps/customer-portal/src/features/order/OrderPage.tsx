import React, { useMemo, useState } from 'react';
import { Check, Minus, Plus, Search, ShoppingBag, Tag } from 'lucide-react';
import { CartItem, CatalogProduct, CatalogVariant } from '../../shared/api/types';
import { portalApi } from '../../shared/api/portalApi';
import { formatINR } from '../../shared/ui/format';
import { AnimatedNumber } from '../../shared/ui/AnimatedNumber';

interface OrderPageProps {
  token: string;
  catalog: CatalogProduct[];
  buyingPower: number;
  cart: CartItem[];
  onUpdateCart: (next: CartItem[]) => void;
  onOrderSuccess: (result: {
    order_number: string;
    total_amount: number;
    payment_code?: string;
    payNow: boolean;
  }) => void;
}

export const OrderPage: React.FC<OrderPageProps> = ({
  token,
  catalog,
  buyingPower,
  cart,
  onUpdateCart,
  onOrderSuccess,
}) => {
  const [search, setSearch] = useState('');
  const [selectedCategory, setSelectedCategory] = useState<string>('All');
  const [selectedVariants, setSelectedVariants] = useState<Record<number, number>>({});
  const [promoCode, setPromoCode] = useState('');
  const [notes, setNotes] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const categories = useMemo(() => {
    const set = new Set<string>(['All']);
    catalog.forEach((p) => {
      if (p.category) set.add(p.category);
    });
    return Array.from(set);
  }, [catalog]);

  const filteredProducts = useMemo(() => {
    const q = search.trim().toLowerCase();
    return catalog.filter((p) => {
      const catMatch = selectedCategory === 'All' || p.category === selectedCategory;
      const textMatch = !q || p.name.toLowerCase().includes(q) || p.category.toLowerCase().includes(q);
      return catMatch && textMatch;
    });
  }, [catalog, search, selectedCategory]);

  const getActiveVariant = (product: CatalogProduct): CatalogVariant | undefined => {
    const chosenId = selectedVariants[product.id];
    return product.variants.find((v) => v.id === chosenId) || product.variants[0];
  };

  const getQtyInCart = (variantId: number) =>
    cart.find((c) => c.variant_id === variantId)?.quantity || 0;

  const adjustCart = (product: CatalogProduct, variant: CatalogVariant, delta: number) => {
    const existing = cart.find((c) => c.variant_id === variant.id);
    if (!existing && delta > 0) {
      onUpdateCart([
        ...cart,
        {
          product_id: product.id,
          product_name: product.name,
          variant_id: variant.id,
          batch_id: variant.batch_id,
          batch_no: variant.batch_no,
          unit: variant.unit,
          price: variant.price,
          quantity: delta,
        },
      ]);
      return;
    }
    if (!existing) return;
    const nextQty = existing.quantity + delta;
    if (nextQty <= 0) {
      onUpdateCart(cart.filter((c) => c.variant_id !== variant.id));
    } else {
      onUpdateCart(
        cart.map((c) => (c.variant_id === variant.id ? { ...c, quantity: nextQty } : c))
      );
    }
  };

  const subtotal = useMemo(
    () => cart.reduce((sum, item) => sum + item.price * item.quantity, 0),
    [cart]
  );

  const promoDiscount = useMemo(() => {
    if (promoCode.trim().toUpperCase() === 'FIRST10') {
      return Math.round(subtotal * 0.1);
    }
    return 0;
  }, [subtotal, promoCode]);

  const total = Math.max(0, subtotal - promoDiscount);
  const withinBuyingPower = total <= buyingPower;

  const handleSubmit = async (payNow: boolean) => {
    if (cart.length === 0 || submitting) return;
    setError(null);
    setSubmitting(true);
    try {
      const res = await portalApi.submitOrder({
        token,
        items: cart,
        promo_code: promoCode.trim() || undefined,
        notes: notes.trim() || undefined,
        payment_intent: payNow ? 'pay_now' : 'credit',
      });
      onUpdateCart([]);
      onOrderSuccess({
        order_number: res.data.order_number,
        total_amount: res.data.total_amount,
        payment_code: res.data.payment_code,
        payNow,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to place order');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
      {/* Left Catalog Surface */}
      <section className="squircle-surface p-5 sm:p-6 lg:col-span-8">
        <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-center">
          <div>
            <h2 className="text-lg font-semibold text-slate-950 dark:text-white">
              Wholesale Catalog
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Select pack sizes and quantities for direct dispatch
            </p>
          </div>

          <div className="relative w-full sm:w-64">
            <Search className="pointer-events-none absolute top-1/2 left-3.5 h-4 w-4 -translate-y-1/2 text-slate-400" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search products..."
              className="w-full rounded-full border border-slate-200 bg-transparent py-2 pr-4 pl-9 text-sm outline-none transition focus:border-indigo-500 dark:border-white/10"
            />
          </div>
        </div>

        {/* Category Pills */}
        <div className="mt-4 flex flex-wrap gap-2">
          {categories.map((cat) => (
            <button
              key={cat}
              type="button"
              onClick={() => setSelectedCategory(cat)}
              className={`rounded-full px-3.5 py-1.5 text-xs font-medium transition ${
                selectedCategory === cat
                  ? 'bg-slate-900 text-white dark:bg-white dark:text-slate-950'
                  : 'bg-slate-100 text-slate-600 hover:bg-slate-200/70 dark:bg-white/5 dark:text-slate-300 dark:hover:bg-white/10'
              }`}
            >
              {cat}
            </button>
          ))}
        </div>

        {/* Product List */}
        <div key={selectedCategory} className="animate-content-in mt-5 grid grid-cols-1 gap-3.5 sm:grid-cols-2">
          {filteredProducts.map((product) => {
            const activeVar = getActiveVariant(product);
            if (!activeVar) return null;
            const qty = getQtyInCart(activeVar.id);

            return (
              <div
                key={product.id}
                className="accent-tile flex flex-col justify-between p-4 transition hover:border-slate-300 dark:hover:border-white/20"
              >
                <div>
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <span className="text-[11px] font-medium text-slate-400">
                        {product.category}
                      </span>
                      <h3 className="text-sm font-semibold text-slate-900 dark:text-white">
                        {product.name}
                      </h3>
                    </div>
                    <span className="tabular-nums text-sm font-semibold text-slate-900 dark:text-white">
                      {formatINR(activeVar.price)}
                    </span>
                  </div>

                  {/* Variant Pack Pills */}
                  <div className="mt-3 flex flex-wrap gap-1.5">
                    {product.variants.map((v) => {
                      const isSel = v.id === activeVar.id;
                      return (
                        <button
                          key={v.id}
                          type="button"
                          onClick={() =>
                            setSelectedVariants((prev) => ({ ...prev, [product.id]: v.id }))
                          }
                          className={`rounded-full px-2.5 py-1 text-[11px] font-medium transition ${
                            isSel
                              ? 'bg-indigo-500/15 text-indigo-700 ring-1 ring-indigo-500/30 dark:bg-indigo-400/20 dark:text-indigo-300'
                              : 'bg-slate-100 text-slate-600 hover:bg-slate-200/70 dark:bg-white/5 dark:text-slate-400'
                          }`}
                        >
                          {v.unit}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="mt-4 flex items-center justify-between border-t border-slate-100 pt-3 dark:border-white/5">
                  <span className="text-[11px] text-slate-500 dark:text-slate-400">
                    Batch {activeVar.batch_no || 'Latest'}
                    {typeof activeVar.stock === 'number' ? ` · ${activeVar.stock} avail` : ''}
                  </span>

                  {qty === 0 ? (
                    <button
                      type="button"
                      onClick={() => adjustCart(product, activeVar, 1)}
                      className="inline-flex items-center gap-1 rounded-full bg-slate-900 px-3.5 py-1.5 text-xs font-medium text-white transition hover:bg-slate-800 dark:bg-white dark:text-slate-950"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      <span>Add</span>
                    </button>
                  ) : (
                    <div className="inline-flex items-center gap-2 rounded-full border border-slate-200 bg-slate-50 px-1.5 py-1 dark:border-white/10 dark:bg-white/5">
                      <button
                        type="button"
                        onClick={() => adjustCart(product, activeVar, -1)}
                        className="rounded-full p-1 text-slate-600 hover:bg-white dark:text-slate-300 dark:hover:bg-white/10"
                      >
                        <Minus className="h-3 w-3" />
                      </button>
                      <span className="tabular-nums min-w-[20px] text-center text-xs font-semibold">
                        {qty}
                      </span>
                      <button
                        type="button"
                        onClick={() => adjustCart(product, activeVar, 1)}
                        className="rounded-full p-1 text-slate-600 hover:bg-white dark:text-slate-300 dark:hover:bg-white/10"
                      >
                        <Plus className="h-3 w-3" />
                      </button>
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {/* Right Sticky Floating Cart */}
      <aside className="lg:col-span-4">
        <div className="squircle-surface sticky top-6 p-5 sm:p-6">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <ShoppingBag className="h-4 w-4 text-slate-500" />
              <h3 className="text-base font-semibold text-slate-950 dark:text-white">
                Order Summary
              </h3>
            </div>
            <span className="rounded-full bg-slate-100 px-2.5 py-0.5 text-xs font-medium text-slate-600 dark:bg-white/10 dark:text-slate-300">
              {cart.reduce((s, c) => s + c.quantity, 0)} units
            </span>
          </div>

          {cart.length === 0 ? (
            <div className="py-10 text-center text-xs text-slate-400">
              Your order cart is empty. Add items from the catalog.
            </div>
          ) : (
            <div className="mt-4 max-h-60 space-y-3 overflow-y-auto pr-1">
              {cart.map((item) => (
                <div key={item.variant_id} className="flex items-center justify-between gap-2 text-xs">
                  <div className="min-w-0">
                    <div className="truncate font-medium text-slate-900 dark:text-white">
                      {item.product_name}
                    </div>
                    <div className="text-slate-500 dark:text-slate-400">
                      {item.unit} × {item.quantity}
                    </div>
                  </div>
                  <div className="tabular-nums font-medium text-slate-900 dark:text-white">
                    {formatINR(item.price * item.quantity)}
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* Promo Code */}
          <div className="mt-5 border-t border-slate-200/70 pt-4 dark:border-white/10">
            <div className="relative">
              <Tag className="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
              <input
                type="text"
                value={promoCode}
                onChange={(e) => setPromoCode(e.target.value)}
                placeholder="Promo code (try FIRST10)"
                className="w-full rounded-xl border border-slate-200 bg-transparent py-2 pr-3 pl-8 text-xs uppercase outline-none transition focus:border-indigo-500 dark:border-white/10"
              />
            </div>

            {promoDiscount > 0 && (
              <div className="mt-2 flex items-center justify-between text-xs text-emerald-600 dark:text-emerald-400">
                <span className="inline-flex items-center gap-1">
                  <Check className="h-3.5 w-3.5" /> FIRST10 applied
                </span>
                <span className="tabular-nums font-medium">−{formatINR(promoDiscount)}</span>
              </div>
            )}

            <textarea
              rows={2}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="Dispatch notes (optional)..."
              className="mt-3 w-full rounded-xl border border-slate-200 bg-transparent p-2.5 text-xs outline-none transition focus:border-indigo-500 dark:border-white/10"
            />
          </div>

          {/* Totals & Buying Power */}
          <div className="mt-4 space-y-2 border-t border-slate-200/70 pt-4 dark:border-white/10">
            <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
              <span>Available Buying Power</span>
              <span className="font-medium">
                <AnimatedNumber value={buyingPower} />
              </span>
            </div>
            <div className="flex items-center justify-between text-base font-semibold text-slate-950 dark:text-white">
              <span>Order Total</span>
              <AnimatedNumber value={total} />
            </div>

            {!withinBuyingPower && total > 0 && (
              <p className="text-[11px] text-amber-600 dark:text-amber-400">
                Exceeds available credit line — use "Place Order & Pay Now" to settle immediately.
              </p>
            )}
            {error && <p className="text-xs text-rose-600 dark:text-rose-400">{error}</p>}
          </div>

          <div className="mt-5 space-y-2.5">
            <button
              type="button"
              disabled={cart.length === 0 || submitting}
              onClick={() => handleSubmit(true)}
              className="w-full rounded-2xl bg-slate-900 py-3 text-sm font-medium text-white transition hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-40 dark:bg-white dark:text-slate-950 dark:hover:bg-slate-100"
            >
              {submitting ? 'Submitting...' : 'Place Order & Pay Now'}
            </button>
            <button
              type="button"
              disabled={cart.length === 0 || submitting || !withinBuyingPower}
              onClick={() => handleSubmit(false)}
              className="w-full rounded-2xl border border-slate-200 py-2.5 text-xs font-medium text-slate-700 transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-40 dark:border-white/10 dark:text-slate-300 dark:hover:bg-white/5"
            >
              Submit Order on Credit
            </button>
          </div>
        </div>
      </aside>
    </div>
  );
};
