import { NextRequest, NextResponse } from "next/server";
import { isFinpayConfigured, verifyFinpaySignature } from "@/lib/finpay";
import { syncTopupFromGateway } from "@/lib/topup-settlement";

/**
 * POST /api/finpay/notification — Notification Callback Finpay (url.callbackUrl top-up).
 *
 * Sesuai dokumentasi Finpay (After Payment → Notification Callback & Handle):
 *   - isi callback TIDAK dipercaya: status & nominal diambil dari Check Status Finpay
 *     (cara verifikasi paling aman menurut dokumentasi), lalu diproses idempoten;
 *   - signature HMAC-SHA512 diperiksa sebagai penyaring. Callback tanpa signature valid tetap
 *     memicu cek status, tetapi dibatasi (maks. 1x/15 detik per order) agar tidak bisa dipakai
 *     membanjiri API Finpay;
 *   - Finpay hanya mengirim ulang bila HTTP 5xx (1, 5, 15, 30, 60 menit) → 500 bila Check Status
 *     gagal dihubungi, 2xx bila sudah diproses / tidak relevan.
 */
function reply(httpStatus: number, responseCode: string, responseMessage: string, extra: Record<string, unknown> = {}) {
  return NextResponse.json({ responseCode, responseMessage, ...extra }, { status: httpStatus });
}

export async function POST(request: NextRequest) {
  if (!isFinpayConfigured()) return reply(503, "5031000", "Finpay not configured");

  const raw = await request.text().catch(() => "");
  let body: Record<string, unknown> = {};
  try {
    body = JSON.parse(raw);
  } catch {
    return reply(400, "4001000", "Invalid JSON");
  }
  const order = (body.order && typeof body.order === "object" ? body.order : {}) as Record<string, unknown>;
  const orderId = String(order.id || "");
  if (!orderId) return reply(400, "4001002", "Invalid Mandatory Field order.id");
  if (!orderId.startsWith("TOPUP-")) return reply(200, "2000000", "Ignored (unknown order prefix)");

  const signatureOk = verifyFinpaySignature(raw);
  if (!signatureOk) console.warn("[finpay/notification] Signature tidak cocok untuk", orderId, "— diverifikasi lewat Check Status");

  try {
    const outcome = await syncTopupFromGateway(orderId, { force: signatureOk, source: "webhook", throwOnError: true });
    if (!outcome) return reply(200, "2000000", signatureOk ? "No status change" : "Accepted for verification");
    switch (outcome.kind) {
      case "not_found":
        return reply(200, "2000000", "Order not found, ignored");
      case "amount_mismatch":
        console.error("[finpay/notification] Nominal tidak sesuai untuk", orderId);
        return reply(200, "2000000", "Amount mismatch, held for review");
      case "already_final":
        return reply(200, "2000000", "Already processed", { status: outcome.status });
      default:
        return reply(200, "2000000", "Success", { status: outcome.status });
    }
  } catch (error) {
    console.error("[finpay/notification] Check Status gagal untuk", orderId, error instanceof Error ? error.message : error);
    return reply(500, "5001000", "Status verification failed, please retry");
  }
}
