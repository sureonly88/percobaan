/**
 * Penyelesaian top-up saldo (Midtrans atau Finpay) — satu tempat untuk dua pemicu:
 *   1. Notifikasi gateway (Midtrans /api/midtrans/notification, Finpay /api/finpay/notification)
 *      — keduanya memakai jawaban cek status gateway sebagai sumber kebenaran.
 *   2. Cek status ke API gateway saat agen membuka status top-up — cadangan bila notifikasi
 *      tidak sampai.
 * Gateway mengikuti kolom topup_requests.gateway (bukan env aktif), sehingga top-up lama tetap
 * selesai walau TOPUP_GATEWAY diganti.
 *
 * Aman dipanggil berulang / bersamaan: baris top-up dikunci (FOR UPDATE) dan saldo hanya
 * dikredit sekali (status SUCCESS/FAILED tidak diproses ulang).
 */
import type { RowDataPacket, ResultSetHeader } from "mysql2";
import pool from "@/lib/db";
import { createNotificationSafe } from "@/lib/notifications";
import { creditLoketBalance } from "@/lib/saldo-mutations";
import { getTransactionStatus, mapMidtransStatus } from "@/lib/midtrans";
import { FINPAY_REVERSAL_STATUSES, getFinpayStatus, mapFinpayStatus } from "@/lib/finpay";
import { auditLog } from "@/lib/audit-log";
import { gatewayLabel, normalizeGateway, type TopupGateway } from "@/lib/topup-gateway";

/** Status yang membalik pembayaran yang sudah lunas (mis. settlement → deny untuk Permata VA). */
export const GATEWAY_REVERSAL_STATUSES = new Set(["deny", "refund", "partial_refund", "chargeback", "partial_chargeback"]);

/**
 * Pembayaran yang sudah lunas dibalik oleh gateway (deny setelah settlement, refund,
 * chargeback). Saldo TIDAK dipotong otomatis — admin & supervisor diberi peringatan untuk
 * ditinjau. Dicatat sekali per order + status (audit log) agar tidak berulang.
 */
export async function notifyGatewayReversal(opts: { kind: "topup" | "payment-link"; orderId: string; transactionStatus: string; amount: number; loketCode?: string; gateway?: TopupGateway }) {
  const label = gatewayLabel(opts.gateway || "midtrans");
  const marker = `${opts.orderId}:${opts.transactionStatus}`;
  const [existing] = await pool.query<RowDataPacket[]>(
    "SELECT id FROM audit_logs WHERE action = 'GATEWAY_REVERSAL_ALERT' AND entity_id = ? LIMIT 1",
    [marker]
  );
  if (existing[0]) return;
  await auditLog({
    actorType: "system",
    actorUsername: opts.gateway || "midtrans",
    action: "GATEWAY_REVERSAL_ALERT",
    entityType: opts.kind === "topup" ? "topup_request" : "payment_invoice",
    entityId: marker,
    context: opts,
  });
  const what = opts.kind === "topup" ? `Top-up ${opts.loketCode ? `loket ${opts.loketCode} ` : ""}` : "Payment link ";
  for (const role of ["admin", "supervisor"]) {
    await createNotificationSafe({
      recipientUsername: "",
      recipientRole: role,
      category: "saldo",
      severity: "error",
      title: `Pembayaran ${label} dibalik`,
      message: `${what}${opts.orderId} (Rp ${Math.round(opts.amount).toLocaleString("id-ID")}) yang sudah lunas berubah menjadi "${opts.transactionStatus}" di ${label}. Saldo/invoice tidak diubah otomatis — mohon ditinjau.`,
      link: opts.kind === "topup" ? "/topup" : "/payment-links",
    });
  }
}

export interface GatewayResult {
  /** Default "midtrans". */
  gateway?: TopupGateway;
  orderId: string;
  transactionStatus: string;
  fraudStatus?: string;
  grossAmount: string | number;
  /** Nominal yang benar-benar dibayar, bila gateway melaporkannya terpisah (Finpay). */
  paidAmount?: number | null;
  paymentType?: string;
  transactionId?: string;
  payload: unknown;
  source: "webhook" | "status-check";
}

export type SettleOutcome =
  | { kind: "not_found" }
  | { kind: "amount_mismatch" }
  | { kind: "already_final"; status: string }
  | { kind: "updated"; status: string; credited: boolean };

export async function applyTopupGatewayResult(r: GatewayResult): Promise<SettleOutcome> {
  const gateway = r.gateway || "midtrans";
  const label = gatewayLabel(gateway);
  const newStatus = gateway === "finpay" ? mapFinpayStatus(r.transactionStatus) : mapMidtransStatus(r.transactionStatus, r.fraudStatus);
  const isReversal = gateway === "finpay" ? FINPAY_REVERSAL_STATUSES.has(r.transactionStatus) : GATEWAY_REVERSAL_STATUSES.has(r.transactionStatus);
  let credited: { username: string; loketCode: string; nominal: number } | null = null;

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [rows] = await connection.query<RowDataPacket[]>(
      "SELECT id, loket_code, username, nominal, status FROM topup_requests WHERE gateway_order_id = ? AND gateway = ? LIMIT 1 FOR UPDATE",
      [r.orderId, gateway]
    );
    if (rows.length === 0) {
      await connection.rollback();
      return { kind: "not_found" };
    }
    const topup = rows[0];
    const nominal = Number(topup.nominal || 0);
    const paidShort = r.paidAmount != null && Math.round(Number(r.paidAmount)) < nominal;
    if (newStatus === "SUCCESS" && (Math.round(Number(r.grossAmount || 0)) !== nominal || paidShort)) {
      await connection.rollback();
      return { kind: "amount_mismatch" };
    }
    if (topup.status === "SUCCESS" || topup.status === "FAILED") {
      await connection.rollback();
      if (topup.status === "SUCCESS" && isReversal) {
        await notifyGatewayReversal({
          gateway,
          kind: "topup",
          orderId: r.orderId,
          transactionStatus: r.transactionStatus,
          amount: nominal,
          loketCode: String(topup.loket_code),
        });
      }
      return { kind: "already_final", status: String(topup.status) };
    }
    // Status sama dan masih menunggu → tidak ada yang berubah
    if (newStatus === topup.status) {
      await connection.rollback();
      return { kind: "updated", status: newStatus, credited: false };
    }

    const fields = ["status = ?", "payment_method = ?", "gateway_tx_id = ?", "webhook_payload = ?", "updated_at = NOW()"];
    const params: unknown[] = [newStatus, r.paymentType || null, r.transactionId || null, JSON.stringify(r.payload)];
    if (newStatus === "SUCCESS") fields.push("paid_at = NOW()");
    await connection.execute<ResultSetHeader>(
      `UPDATE topup_requests SET ${fields.join(", ")} WHERE id = ? AND status NOT IN ('SUCCESS','FAILED')`,
      [...params, topup.id]
    );

    if (newStatus === "SUCCESS") {
      const credit = await creditLoketBalance({
        connection,
        loketCode: String(topup.loket_code),
        amount: nominal,
        ledger: {
          type: "TOPUP",
          referenceType: "TOPUP_ORDER",
          referenceId: r.orderId,
          note: r.source === "webhook" ? `Top-up otomatis ${label}` : `Top-up ${label} (cek status)`,
        },
      });
      if (!credit.ok) throw new Error("Gagal kredit saldo loket topup");

      const now = new Date();
      const p = (n: number) => String(n).padStart(2, "0");
      const saldoRequestCode = `TOPUP-AUTO-${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}-${Math.random().toString(36).substring(2, 8).toUpperCase()}`;
      await connection.execute<ResultSetHeader>(
        `INSERT INTO request_saldo
           (request_code, username, kode_loket, request_saldo, tgl_request, ket_request,
            is_verifikasi, verifikasi_saldo, username_verifikasi, tgl_verifikasi,
            status_verifikasi, ket_verifikasi, id_bank_tujuan, created_at, updated_at)
         VALUES (?, ?, ?, ?, NOW(), ?, 1, ?, 'SYSTEM', NOW(), 'APPROVED', ?, 0, NOW(), NOW())`,
        [
          saldoRequestCode,
          topup.username,
          topup.loket_code,
          nominal,
          `Top-up otomatis via ${label} (${r.paymentType || "online"}) - Order: ${r.orderId}`,
          nominal,
          r.source === "webhook" ? "Diverifikasi otomatis oleh payment gateway" : "Diverifikasi lewat cek status ke payment gateway",
        ]
      );
      credited = { username: String(topup.username), loketCode: String(topup.loket_code), nominal };
    }

    await connection.commit();
  } catch (error) {
    try {
      await connection.rollback();
    } catch {
      /* abaikan */
    }
    throw error;
  } finally {
    connection.release();
  }

  if (credited) {
    await createNotificationSafe({
      recipientUsername: credited.username,
      recipientRole: null,
      category: "saldo",
      severity: "info",
      title: "Top-up Saldo Berhasil",
      message: `Top-up saldo Rp ${credited.nominal.toLocaleString("id-ID")} berhasil via ${r.paymentType || "pembayaran online"}.`,
      link: "/saldo",
    });
    console.log(`[topup/${r.source}] SUCCESS: ${r.orderId} → +${credited.nominal} for ${credited.loketCode}`);
  }
  return { kind: "updated", status: newStatus, credited: !!credited };
}

// Batasi panggilan ke API gateway per order (halaman status melakukan polling)
const lastSync = new Map<string, number>();
const SYNC_INTERVAL_MS = 15_000;

/**
 * Tanyakan status order ke gateway-nya (sesuai kolom gateway) lalu terapkan. Dipanggil saat
 * status top-up dibuka dan masih PENDING, dan oleh callback Finpay. Gagal menghubungi gateway →
 * diam (status DB tetap), dicoba lagi nanti; opts.throwOnError untuk pemanggil yang perlu tahu.
 */
export async function syncTopupFromGateway(
  orderId: string,
  opts: { force?: boolean; source?: GatewayResult["source"]; throwOnError?: boolean } = {}
): Promise<SettleOutcome | null> {
  const now = Date.now();
  if (!opts.force && now - (lastSync.get(orderId) || 0) < SYNC_INTERVAL_MS) return null;
  lastSync.set(orderId, now);
  const [gwRows] = await pool.query<RowDataPacket[]>("SELECT gateway FROM topup_requests WHERE gateway_order_id = ? LIMIT 1", [orderId]);
  if (!gwRows[0]) return { kind: "not_found" };
  const gateway = normalizeGateway(gwRows[0].gateway);
  if (gateway === "finpay") {
    try {
      const st = await getFinpayStatus(orderId);
      // Belum dikenal Finpay / belum ada status pembayaran → tidak ada yang berubah.
      if (!st || !st.paymentStatus) return null;
      if (st.orderId && st.orderId !== orderId) throw new Error(`order.id Finpay (${st.orderId}) tidak cocok`);
      return await applyTopupGatewayResult({
        gateway,
        orderId,
        transactionStatus: st.paymentStatus,
        grossAmount: st.orderAmount ?? st.paidAmount ?? 0,
        paidAmount: st.paidAmount,
        paymentType: st.channel ? `finpay-${st.channel}` : "finpay",
        transactionId: st.reference || undefined,
        payload: st.raw,
        source: opts.source || "status-check",
      });
    } catch (e) {
      console.warn(`[topup/finpay-status] ${orderId}:`, e instanceof Error ? e.message.slice(0, 200) : e);
      if (opts.throwOnError) throw e;
      return null;
    }
  }
  try {
    const st = await getTransactionStatus(orderId);
    // Midtrans menjawab HTTP 200 + status_code "404" untuk order yang belum pernah dibayar
    // (halaman Snap tidak diselesaikan) → tidak ada yang berubah.
    if (!st.transaction_status) return null;
    return await applyTopupGatewayResult({
      orderId,
      transactionStatus: st.transaction_status,
      fraudStatus: st.fraud_status,
      grossAmount: st.gross_amount,
      paymentType: st.payment_type,
      transactionId: st.transaction_id,
      payload: st,
      source: "status-check",
    });
  } catch (e) {
    // Midtrans mengembalikan 404 untuk order yang belum dibayar/dibuka — wajar
    console.warn(`[topup/status-check] ${orderId}:`, e instanceof Error ? e.message.slice(0, 160) : e);
    return null;
  }
}
