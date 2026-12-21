/**
 * Pilihan payment gateway untuk top-up saldo (env TOPUP_GATEWAY = midtrans | finpay).
 *
 * Hanya menentukan gateway untuk top-up BARU. Top-up yang sudah dibuat tetap diselesaikan
 * lewat gateway yang tercatat di kolom topup_requests.gateway, jadi mengganti env tidak
 * membuat top-up yang masih menunggu kehilangan statusnya. Payment link tetap Midtrans.
 */
export type TopupGateway = "midtrans" | "finpay";

export function getActiveTopupGateway(): TopupGateway {
  const v = (process.env.TOPUP_GATEWAY || "midtrans").trim().toLowerCase();
  return v === "finpay" ? "finpay" : "midtrans";
}

export function normalizeGateway(v: unknown): TopupGateway {
  return String(v || "").toLowerCase() === "finpay" ? "finpay" : "midtrans";
}

export function gatewayLabel(g: TopupGateway): string {
  return g === "finpay" ? "Finpay" : "Midtrans";
}

/** Base URL publik aplikasi untuk callback/redirect payment gateway. */
export function getAppPublicUrl(): string {
  return (process.env.APP_PUBLIC_URL || process.env.NEXTAUTH_URL || "http://localhost:3000").replace(/\/$/, "");
}
