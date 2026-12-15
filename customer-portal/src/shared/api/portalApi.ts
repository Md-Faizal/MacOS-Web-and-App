import {
  CartItem,
  CustomerItemsResponse,
  LedgerResponse,
  PaymentLinkResponse,
} from './types';

export interface ApiResult<T> {
  data: T;
  stale: boolean;
}

async function fetchPortalJson<T>(url: string, init?: RequestInit): Promise<ApiResult<T>> {
  const res = await fetch(url, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers || {}),
    },
  });

  const stale = res.headers.get('X-Portal-Stale') === '1';
  if (!res.ok) {
    let errMsg = `Request failed (${res.status})`;
    try {
      const body = await res.json();
      errMsg = body?.error || body?.message || errMsg;
    } catch {
      // ignore non-json error body
    }
    throw new Error(errMsg);
  }

  const data = (await res.json()) as T;
  return { data, stale };
}

export const portalApi = {
  getLedger: async (token: string): Promise<ApiResult<LedgerResponse>> => {
    const res = await fetchPortalJson<any>(`/api/portal/ledger/${encodeURIComponent(token)}`);
    const payload = res.data?.data ?? res.data;
    return {
      stale: res.stale,
      data: {
        ...payload,
        bills: Array.isArray(payload?.bills) ? payload.bills : [],
        payments: Array.isArray(payload?.payments) ? payload.payments : [],
        orders: Array.isArray(payload?.orders) ? payload.orders : [],
        bank_details: payload?.bank_details || payload?.bank,
      } as LedgerResponse,
    };
  },

  getCustomerItems: async (token: string): Promise<ApiResult<CustomerItemsResponse>> => {
    const res = await fetchPortalJson<any>(`/api/portal/items/${encodeURIComponent(token)}`);
    const payload = res.data?.data ?? res.data;
    return {
      stale: res.stale,
      data: {
        ...payload,
        catalog: Array.isArray(payload?.catalog) ? payload.catalog : [],
        recent_items: Array.isArray(payload?.items) ? payload.items : payload?.recent_items || [],
      } as CustomerItemsResponse,
    };
  },

  submitOrder: (payload: {
    token: string;
    items: CartItem[];
    promo_code?: string;
    notes?: string;
    payment_intent?: 'credit' | 'pay_now';
  }) =>
    fetchPortalJson<{
      success: boolean;
      order_number: string;
      total_amount: number;
      discount_applied?: number;
      payment_code?: string;
      message?: string;
    }>('/api/portal/order', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  getPaymentLink: (code: string) =>
    fetchPortalJson<PaymentLinkResponse>(`/api/portal/pay/${encodeURIComponent(code)}`),

  confirmPayment: (
    code: string,
    payload: {
      utr?: string;
      utrs?: string[];
      amount: number;
      payer_name: string;
      notes?: string;
    }
  ) =>
    fetchPortalJson<{
      success: boolean;
      status: string;
      code: string;
      confirmation?: PaymentLinkResponse['confirmation'];
      message?: string;
    }>(`/api/portal/pay/${encodeURIComponent(code)}/confirm`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  trackEvent: (token: string, eventType: string, metadata?: Record<string, unknown>) => {
    fetch('/api/portal/track', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, eventType, metadata }),
      keepalive: true,
    }).catch(() => {});
  },

  createRazorpayOrder: (payload: {
    amount: number;
    currency?: string;
    receipt?: string;
    notes?: Record<string, string>;
  }) =>
    fetchPortalJson<{
      order_id: string;
      amount: number;
      currency: string;
      receipt?: string;
      key_id?: string;
    }>('/api/portal/razorpay/create-order', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  verifyRazorpayPayment: (payload: {
    razorpay_order_id: string;
    razorpay_payment_id: string;
    razorpay_signature: string;
    link_code?: string;
    amount_inr?: number;
    payer_name?: string;
  }) =>
    fetchPortalJson<{
      success: boolean;
      verified: boolean;
      order_id: string;
      payment_id: string;
      confirmation?: PaymentLinkResponse['confirmation'];
    }>('/api/portal/razorpay/verify-payment', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  getLedgerPdfUrl: (token: string) => `/api/portal/ledger/${encodeURIComponent(token)}/export-pdf`,
  getInvoicePdfUrl: (token: string, invoiceId: number) =>
    `/api/portal/ledger/${encodeURIComponent(token)}/invoice/${invoiceId}`,
  getPaymentReceiptPdfUrl: (code: string) =>
    `/api/portal/pay/${encodeURIComponent(code)}/receipt.pdf`,
};
