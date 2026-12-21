/**
 * Finpay Payment Gateway — Hosted Payment untuk top-up saldo.
 * Dokumentasi: https://docs.finpay.id (Finpay PG → Hosted Payment, After Payment).
 *
 * Alur:
 *   1. POST {base}/pg/payment/card/initiate  → redirecturl halaman bayar Finpay (semua metode).
 *   2. Finpay mengirim callback POST ke url.callbackUrl setelah pelanggan membayar.
 *   3. Status final SELALU diambil dari GET {base}/pg/payment/card/check/{orderId}
 *      (rekomendasi dokumentasi: cara paling aman memverifikasi callback).
 *
 * Auth: Basic base64(MerchantId:MerchantKey). Kode respons 7 digit = HTTP(3)+service(2)+case(2);
 * "2000000" = sukses.
 *
 * Env: FINPAY_MERCHANT_ID, FINPAY_MERCHANT_KEY, FINPAY_IS_PRODUCTION (default false → devo).
 */
import { createHmac, timingSafeEqual } from "crypto";

const DEV_BASE = "https://devo.finnet.co.id";
const LIVE_BASE = "https://live.finnet.co.id";
const REQUEST_TIMEOUT_MS = 20_000;

export const FINPAY_SUCCESS_CODE = "2000000";

/** order.id Finpay: "Alpha Dash", maks. 30 karakter. */
export const FINPAY_ORDER_ID_RE = /^[A-Za-z0-9_-]{1,30}$/;

function getConfig() {
  const merchantId = process.env.FINPAY_MERCHANT_ID || "";
  const merchantKey = process.env.FINPAY_MERCHANT_KEY || "";
  const isProduction = process.env.FINPAY_IS_PRODUCTION === "true";
  if (!merchantId || !merchantKey) throw new Error("FINPAY_MERCHANT_ID / FINPAY_MERCHANT_KEY belum diset");
  return { merchantId, merchantKey, isProduction, baseUrl: isProduction ? LIVE_BASE : DEV_BASE };
}

export function isFinpayConfigured(): boolean {
  return !!(process.env.FINPAY_MERCHANT_ID && process.env.FINPAY_MERCHANT_KEY);
}

function authHeader(): string {
  const { merchantId, merchantKey } = getConfig();
  return "Basic " + Buffer.from(`${merchantId}:${merchantKey}`).toString("base64");
}

async function finpayFetch(path: string, init: RequestInit): Promise<{ status: number; json: Record<string, unknown> | null; text: string }> {
  const { baseUrl } = getConfig();
  const res = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      Authorization: authHeader(),
      ...(init.headers || {}),
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    cache: "no-store",
  });
  const text = await res.text();
  let json: Record<string, unknown> | null = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, json, text };
}

// ── Hosted Payment (initiate) ──────────────────────────────────────────────

export interface FinpayInitiateRequest {
  orderId: string;
  amount: number;
  description: string;
  /** Batas bayar (menit). Default Finpay 1.440. */
  timeoutMinutes?: number;
  customer: {
    id: string;
    firstName: string;
    lastName?: string;
    email?: string | null;
    mobilePhone?: string | null;
  };
  url: {
    callbackUrl: string;
    successUrl: string;
    failUrl: string;
    backUrl: string;
  };
  /** Data bebas yang dikembalikan Finpay di callback (meta.data). */
  meta?: Record<string, string>;
}

export interface FinpayInitiateResponse {
  redirectUrl: string;
  expiryLink: string | null;
  raw: Record<string, unknown>;
}

/** Nomor HP ke format internasional (+62…) seperti contoh dokumentasi; selain itu dikosongkan. */
export function toFinpayPhone(phone: string | null | undefined): string | undefined {
  const digits = String(phone || "").replace(/[^0-9]/g, "");
  if (!digits) return undefined;
  let intl = digits;
  if (intl.startsWith("0")) intl = "62" + intl.slice(1);
  else if (intl.startsWith("8")) intl = "62" + intl;
  if (!intl.startsWith("62") || intl.length < 10 || intl.length > 15) return undefined;
  return "+" + intl;
}

function isValidEmail(email: string | null | undefined): email is string {
  return !!email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 320;
}

export async function initiateFinpayPayment(req: FinpayInitiateRequest): Promise<FinpayInitiateResponse> {
  if (!FINPAY_ORDER_ID_RE.test(req.orderId)) {
    throw new Error(`order.id Finpay tidak valid (maks. 30 karakter, A-Z 0-9 - _): ${req.orderId}`);
  }
  if (!Number.isInteger(req.amount) || req.amount <= 0) throw new Error("Nominal Finpay harus bilangan bulat positif");

  const customer: Record<string, string> = {
    id: req.customer.id.slice(0, 320),
    firstName: req.customer.firstName.slice(0, 50) || "Agen",
  };
  if (req.customer.lastName) customer.lastName = req.customer.lastName.slice(0, 50);
  if (isValidEmail(req.customer.email)) customer.email = req.customer.email;
  const phone = toFinpayPhone(req.customer.mobilePhone);
  if (phone) customer.mobilePhone = phone;

  const body = {
    customer,
    order: {
      id: req.orderId,
      amount: String(req.amount),
      currency: "IDR",
      description: req.description.slice(0, 127),
      ...(req.timeoutMinutes && req.timeoutMinutes > 0 ? { timeout: String(Math.floor(req.timeoutMinutes)) } : {}),
    },
    url: req.url,
    ...(req.meta ? { meta: { data: req.meta } } : {}),
  };

  const { status, json, text } = await finpayFetch("/pg/payment/card/initiate", { method: "POST", body: JSON.stringify(body) });
  const code = String(json?.responseCode ?? "");
  const redirectUrl = String(json?.redirecturl ?? json?.redirectUrl ?? "");
  if (code !== FINPAY_SUCCESS_CODE || !redirectUrl) {
    const msg = json?.responseMessage ? String(json.responseMessage) : text.slice(0, 300);
    throw new Error(`Finpay initiate gagal (HTTP ${status}, ${code || "-"}): ${msg}`);
  }
  return { redirectUrl, expiryLink: json?.expiryLink ? String(json.expiryLink) : null, raw: json! };
}

// ── Status Check ───────────────────────────────────────────────────────────

export interface FinpayStatus {
  orderId: string;
  /** order.amount — nominal order yang kita minta. */
  orderAmount: number | null;
  /** result.payment.amount — nominal yang dibayar (bisa tidak ada). */
  paidAmount: number | null;
  /** result.payment.status, mis. PAID, CAPTURED, PENDING, EXPIRED. Kosong bila belum ada. */
  paymentStatus: string;
  channel: string | null;
  reference: string | null;
  raw: Record<string, unknown>;
}

function toNumberOrNull(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/**
 * Tanyakan status order ke Finpay. Mengembalikan null bila order belum dikenal Finpay
 * (mis. halaman bayar belum pernah dibuka). Melempar error bila Finpay tidak bisa dihubungi
 * atau menjawab tidak wajar — pemanggil memperlakukannya sebagai "belum pasti".
 */
export async function getFinpayStatus(orderId: string): Promise<FinpayStatus | null> {
  const { status, json, text } = await finpayFetch(`/pg/payment/card/check/${encodeURIComponent(orderId)}`, { method: "GET" });
  const code = String(json?.responseCode ?? "");
  if (!json) throw new Error(`Finpay check status: respons bukan JSON (HTTP ${status}): ${text.slice(0, 200)}`);
  if (code !== FINPAY_SUCCESS_CODE) {
    // "Transaction Not Found" (case 06 di service 20, atau 404xx01) → order belum ada di Finpay.
    if (/^(2002006|4041001)$/.test(code) || /not\s*found/i.test(String(json.responseMessage || ""))) return null;
    throw new Error(`Finpay check status ${code || `HTTP ${status}`}: ${String(json.responseMessage || text).slice(0, 200)}`);
  }
  const data = (json.data && typeof json.data === "object" ? json.data : {}) as Record<string, unknown>;
  const order = (data.order && typeof data.order === "object" ? data.order : {}) as Record<string, unknown>;
  const result = (data.result && typeof data.result === "object" ? data.result : {}) as Record<string, unknown>;
  const payment = (result.payment && typeof result.payment === "object" ? result.payment : {}) as Record<string, unknown>;
  return {
    orderId: String(order.id ?? orderId),
    orderAmount: toNumberOrNull(order.amount),
    paidAmount: toNumberOrNull(payment.amount),
    paymentStatus: String(payment.status ?? "").toUpperCase(),
    channel: payment.channel ? String(payment.channel) : null,
    reference: payment.reference ? String(payment.reference) : null,
    raw: json,
  };
}

/** Status Finpay (appendix Status List) → status internal top-up. */
export function mapFinpayStatus(status: string): "SUCCESS" | "PENDING" | "FAILED" | "EXPIRED" {
  switch (status.toUpperCase()) {
    case "PAID":
    case "CAPTURED":
      return "SUCCESS";
    case "FAILURE":
    case "CANCELLED":
    // Dikembalikan sebelum kita kredit → tidak ada dana yang diterima.
    case "REFUNDED":
    case "PARTIALLY_REFUNDED":
      return "FAILED";
    case "EXPIRED":
      return "EXPIRED";
    default:
      // PENDING, INITIATED, REQUEST_INITIATED, AUTHORIZED, AUTHENTICATED, PARTIALLY_CAPTURED, …
      // → belum final / belum lunas penuh
      return "PENDING";
  }
}

/** Status yang membalik pembayaran yang sudah lunas. */
export const FINPAY_REVERSAL_STATUSES = new Set(["REFUNDED", "PARTIALLY_REFUNDED", "CANCELLED", "FAILURE"]);

// ── Callback signature ─────────────────────────────────────────────────────

/** Meniru json_encode() PHP default: "/" di-escape, karakter non-ASCII jadi \uXXXX. */
function phpJsonEncode(value: unknown): string {
  return JSON.stringify(value)
    .replace(/\//g, "\\/")
    .replace(/[\u007f-￿]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
}

function hexEquals(a: string, b: string): boolean {
  try {
    const x = Buffer.from(a, "hex");
    const y = Buffer.from(b, "hex");
    return x.length > 0 && x.length === y.length && timingSafeEqual(x, y);
  } catch {
    return false;
  }
}

/**
 * Verifikasi signature callback: hash_hmac("sha512", json_encode($fields), $key) dengan
 * $fields = isi callback tanpa "signature". Dokumentasi tidak merinci kunci & encoding JSON,
 * jadi dicoba merchant key dengan beberapa bentuk encoding. Hasil ini hanya penyaring awal —
 * saldo tetap hanya dikredit dari jawaban Check Status Finpay.
 */
export function verifyFinpaySignature(rawBody: string): boolean {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return false;
  }
  const signature = String(parsed?.signature ?? "").toLowerCase();
  if (!/^[0-9a-f]{128}$/.test(signature)) return false;
  const { merchantKey } = getConfig();
  const fields = { ...parsed };
  delete fields.signature;

  const candidates = new Set<string>([phpJsonEncode(fields), JSON.stringify(fields)]);
  // Body mentah dengan pasangan "signature" dibuang (urutan & format asli dipertahankan).
  const stripped = rawBody
    .replace(/,\s*"signature"\s*:\s*"[0-9a-fA-F]*"/, "")
    .replace(/"signature"\s*:\s*"[0-9a-fA-F]*"\s*,?/, "")
    .trim();
  candidates.add(stripped);

  for (const c of Array.from(candidates)) {
    const expected = createHmac("sha512", merchantKey).update(c).digest("hex");
    if (hexEquals(expected, signature)) return true;
  }
  return false;
}
