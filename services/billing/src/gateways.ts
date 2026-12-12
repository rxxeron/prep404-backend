// Payment provider adapters, ported from v1.
// SSLCommerz: hosted checkout (bKash, Nagad, Rocket and cards behind one page). Nothing is granted from what the
//   browser or the IPN says: every success is confirmed server-to-server with the validation API first.
// SMS: non-merchant bKash/Nagad. A phone holding the Prep404 wallet SIM forwards "money received" SMS; they are
//   matched to the TrxID a learner submitted. A broken balance chain (possible fake SMS) never auto-verifies.
import { createHash, randomBytes } from 'node:crypto';

export interface SslcommerzConfig { storeId: string; storePassword: string; sandbox: boolean; fetch?: typeof fetch }

export function loadSslcommerzConfig(env: NodeJS.ProcessEnv = process.env): SslcommerzConfig | null {
  const storeId = (env.SSLCZ_STORE_ID ?? '').trim(), storePassword = (env.SSLCZ_STORE_PASSWORD ?? '').trim();
  if (!storeId || !storePassword) return null;
  // sandbox unless explicitly live, so a missing flag never charges real money
  return { storeId, storePassword, sandbox: (env.SSLCZ_SANDBOX ?? 'true').toLowerCase() !== 'false' };
}
const host = (c: SslcommerzConfig) => (c.sandbox ? 'https://sandbox.sslcommerz.com' : 'https://securepay.sslcommerz.com');
const bdt = (paisa: number) => (paisa / 100).toFixed(2);

export interface InitInput { tranId: string; amountPaisa: number; productName: string; customerName: string; customerEmail: string;
  customerPhone: string; callbackBase: string }

export async function sslInit(c: SslcommerzConfig, i: InitInput): Promise<string> {
  const form = new URLSearchParams({
    store_id: c.storeId, store_passwd: c.storePassword, total_amount: bdt(i.amountPaisa), currency: 'BDT', tran_id: i.tranId,
    success_url: `${i.callbackBase}/return/success`, fail_url: `${i.callbackBase}/return/fail`, cancel_url: `${i.callbackBase}/return/cancel`,
    ipn_url: `${i.callbackBase}/ipn`, shipping_method: 'NO', product_name: i.productName.slice(0, 100), product_category: 'Education',
    product_profile: 'non-physical-goods', num_of_item: '1', cus_name: i.customerName.slice(0, 50) || 'Prep404 Student',
    cus_email: i.customerEmail || 'student@prep404.com', cus_phone: i.customerPhone || '01700000000',
    cus_add1: 'Dhaka', cus_city: 'Dhaka', cus_country: 'Bangladesh', value_a: 'prep404',
  });
  const r = await (c.fetch ?? fetch)(`${host(c)}/gwprocess/v4/api.php`, { method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form.toString(), signal: AbortSignal.timeout(15_000) });
  const data = (await r.json().catch(() => ({}))) as Record<string, unknown>;
  const url = String(data.GatewayPageURL ?? '');
  if (!r.ok || String(data.status ?? '').toUpperCase() !== 'SUCCESS' || !/^https:\/\//.test(url))
    throw new Error(`SSLCommerz init failed: ${String(data.failedreason ?? r.status)}`);
  return url;
}

export type SslValidation = Record<string, unknown> & { status?: string; tran_id?: string; val_id?: string; amount?: string;
  currency?: string; currency_type?: string; currency_amount?: string; bank_tran_id?: string; risk_level?: string };

export async function sslValidate(c: SslcommerzConfig, valId: string): Promise<SslValidation> {
  const qs = new URLSearchParams({ val_id: valId, store_id: c.storeId, store_passwd: c.storePassword, format: 'json', v: '1' });
  const r = await (c.fetch ?? fetch)(`${host(c)}/validator/api/validationserverAPI.php?${qs}`, { signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error(`SSLCommerz validation HTTP ${r.status}`);
  return (await r.json()) as SslValidation;
}

export type Verdict = { ok: true; txnId: string; risky: boolean } | { ok: false; reason: string };
/** Does this validation response really pay for our payment? */
export function judge(v: SslValidation, expected: { tranId: string; amountPaisa: number }): Verdict {
  const status = String(v.status ?? '').toUpperCase();
  if (status !== 'VALID' && status !== 'VALIDATED') return { ok: false, reason: `status ${status || 'missing'}` };
  if (v.tran_id !== expected.tranId) return { ok: false, reason: 'tran_id mismatch' };
  const currency = String(v.currency_type ?? v.currency ?? '').toUpperCase();
  if (currency !== 'BDT') return { ok: false, reason: `currency ${currency}` };
  const paid = Math.round(Number(v.currency_amount ?? v.amount) * 100);
  if (!Number.isFinite(paid) || paid !== expected.amountPaisa) return { ok: false, reason: `amount ${paid} != ${expected.amountPaisa}` };
  return { ok: true, txnId: String(v.bank_tran_id || v.val_id || ''), risky: String(v.risk_level ?? '0') === '1' };
}

// ---------------- SMS ----------------
export type Wallet = 'bkash' | 'nagad';
export interface ParsedSms { wallet: Wallet; amountPaisa: number; senderNumber: string | null; trxId: string; balancePaisa: number | null }

const SENDERS: Record<string, Wallet> = { bkash: 'bkash', '16247': 'bkash', nagad: 'nagad', '16167': 'nagad' };
const paisa = (s?: string) => { if (!s) return null; const n = Number(s.replace(/,/g, '')); return Number.isFinite(n) ? Math.round(n * 100) : null; };
const phone = (s?: string) => { if (!s) return null; const d = s.replace(/\D/g, '');
  if (d.length === 13 && d.startsWith('880')) return `0${d.slice(3)}`; return d.length === 11 && d.startsWith('01') ? d : null; };
export const walletForSender = (sender: string): Wallet | null => SENDERS[sender.trim().toLowerCase().replace(/[^a-z0-9]/g, '')] ?? null;

/** null for anything that is not an incoming-money SMS from the official bKash/Nagad senders. */
export function parsePaymentSms(sender: string, body: string): ParsedSms | null {
  const wallet = walletForSender(sender); if (!wallet) return null;
  const text = body.replace(/\s+/g, ' ').trim();
  const balance = paisa(text.match(/Balance\s*:?\s*Tk\s*([\d,]+(?:\.\d+)?)/i)?.[1]);
  if (wallet === 'bkash') {
    // "You have received Tk 499.00 from 01812555019. Fee Tk 0.00. Balance Tk 18,240.50. TrxID BKC7H2Q9XL at 11/12/2026 21:27"
    const m = text.match(/received\s+Tk\s*([\d,]+(?:\.\d+)?)\s+from\s+(\+?\d[\d\s-]{9,16})/i), trx = text.match(/TrxID\s*:?\s*([A-Z0-9]{8,12})/i);
    if (!m || !trx) return null;
    const amt = paisa(m[1]); if (!amt) return null;
    return { wallet, amountPaisa: amt, senderNumber: phone(m[2]), trxId: trx[1].toUpperCase(), balancePaisa: balance };
  }
  // "Money Received. Amount: Tk 499.00 Sender: 01812555019 Ref: ... TxnID: 73A9K2M1 Balance: Tk 1,234.00 11/12/2026 21:27"
  if (!/received/i.test(text)) return null;
  const amt = paisa(text.match(/Amount\s*:?\s*Tk\s*([\d,]+(?:\.\d+)?)/i)?.[1]), trx = text.match(/TxnID\s*:?\s*([A-Z0-9]{6,12})/i);
  if (!amt || !trx) return null;
  return { wallet, amountPaisa: amt, senderNumber: phone(text.match(/Sender\s*:?\s*(\+?\d[\d\s-]{9,16})/i)?.[1]), trxId: trx[1].toUpperCase(), balancePaisa: balance };
}

/** true = chain holds, false = broken (possible fake SMS), null = can't tell. */
export const balanceChainOk = (prev: number | null, amount: number, next: number | null) => (prev == null || next == null ? null : prev + amount === next);
export const hashDeviceToken = (t: string) => createHash('sha256').update(t).digest();
export const newDeviceToken = () => `p404sms_${randomBytes(24).toString('base64url')}`;
