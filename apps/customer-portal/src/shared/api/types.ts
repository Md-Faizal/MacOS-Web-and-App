export interface CustomerInfo {
  id: number;
  name: string;
  phone?: string;
  email?: string;
  address?: string;
  gstin?: string;
  ledger_token: string;
  opening_balance?: number;
  current_due?: number;
  balance?: number;
  credit_limit?: number | null;
  vip_tier?: string;
}

export interface LedgerBill {
  id: number;
  invoice_no: string;
  invoice_date?: string;
  created_at?: string;
  due_date?: string | null;
  amount: number;
  grand_total?: number;
  paid_amount?: number;
  status?: string;
  age_days?: number;
}

export interface LedgerPayment {
  id: number;
  reference_number?: string;
  payment_date?: string;
  created_at?: string;
  amount: number;
  credit_amount?: number;
  type?: 'PAYMENT' | 'CREDIT_NOTE' | string;
  payment_medium?: string | null;
}

export interface OrderItemSummary {
  product_name: string;
  pack?: string;
  batch_no?: string;
  quantity: number;
  unit_price: number;
  line_total: number;
}

export interface LedgerOrder {
  id: number;
  order_number: string;
  current_stage?: string;
  status?: string;
  order_date?: string;
  total_amount: number;
  bill_reference?: string | null;
  item_count?: number;
  items?: OrderItemSummary[];
}

export interface BankDetails {
  company_name?: string;
  upi_id?: string;
  account_holder?: string;
  account_number?: string;
  ifsc?: string;
  branch?: string;
  account_type?: string;
}

export interface LedgerResponse {
  customer: CustomerInfo;
  bills: LedgerBill[];
  payments: LedgerPayment[];
  orders: LedgerOrder[];
  bank_details?: BankDetails;
  is_demo?: boolean;
}

export interface CatalogVariant {
  id: number;
  unit: string;
  batch_id?: number | null;
  batch_no?: string;
  mrp: number;
  price: number;
  exp_date?: string | null;
  stock?: number;
}

export interface CatalogProduct {
  id: number;
  name: string;
  category: string;
  classification?: string;
  variant_id?: number | null;
  batch_id?: number | null;
  price: number;
  variants: CatalogVariant[];
}

export interface CustomerItemsResponse {
  customer_name?: string;
  catalog: CatalogProduct[];
  recent_items?: Array<{
    product_id: number;
    product_name: string;
    qty: number;
    rate: number;
    pack_value?: string;
  }>;
  is_demo?: boolean;
}

export interface UpiTranche {
  part: number;
  total_parts: number;
  amount: number;
  note: string;
  upi_uri: string;
  qr_data_url: string;
}

export interface PaymentLinkResponse {
  code: string;
  status: string;
  amount: number;
  customer_name: string;
  customer_token?: string;
  company_name: string;
  description: string;
  invoices: Array<{ invoice_no: string; invoice_date?: string; amount: number }>;
  is_split: boolean;
  tranches: UpiTranche[];
  bank_details: BankDetails;
  confirmation?: {
    utr: string;
    amount_claimed: number;
    payer_name: string;
    notes?: string;
    submitted_at: string;
  } | null;
  is_demo?: boolean;
}

export interface CartItem {
  product_id: number;
  product_name: string;
  variant_id: number;
  batch_id?: number | null;
  batch_no?: string;
  unit: string;
  price: number;
  quantity: number;
}
