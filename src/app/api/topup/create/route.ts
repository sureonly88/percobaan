import { NextRequest, NextResponse } from "next/server";
import { ResultSetHeader } from "mysql2";
import pool from "@/lib/db";
import { getAuthToken, unauthorized } from "@/lib/api-auth";
import { denyIfUnauthorized } from "@/lib/rbac";
import { createSnapTransaction } from "@/lib/midtrans";
import { initiateFinpayPayment, isFinpayConfigured } from "@/lib/finpay";
import { getActiveTopupGateway, getAppPublicUrl, gatewayLabel } from "@/lib/topup-gateway";
import { RowDataPacket } from "mysql2";

const NOMINAL_OPTIONS = [50_000, 100_000, 200_000, 500_000, 1_000_000, 2_000_000, 5_000_000];

/**
 * POST /api/topup/create
 * Body: { nominal: number }
 * Membuat transaksi di gateway aktif (env TOPUP_GATEWAY: midtrans | finpay) dan
 * mengembalikan URL halaman bayar (snapUrl — nama field dipertahankan untuk kedua gateway).
 */
export async function POST(request: NextRequest) {
  const auth = await getAuthToken(request);
  if (!auth) return unauthorized();
  const check = denyIfUnauthorized(auth.role, "/api/topup/create", "POST");
  if (!check.allowed) return NextResponse.json(check.response, { status: 403 });

  try {
    const body = await request.json();
    const nominal = Number(body.nominal);

    if (!nominal || !NOMINAL_OPTIONS.includes(nominal)) {
      return NextResponse.json(
        { error: `Nominal tidak valid. Pilihan: ${NOMINAL_OPTIONS.map(n => n.toLocaleString("id-ID")).join(", ")}` },
        { status: 400 }
      );
    }

    // Resolve loket
    const loketCode = auth.loketCode;
    if (!loketCode) {
      return NextResponse.json({ error: "Akun tidak terhubung ke loket" }, { status: 400 });
    }

    const [loketRows] = await pool.query<RowDataPacket[]>(
      "SELECT id, nama FROM lokets WHERE loket_code = ? LIMIT 1",
      [loketCode]
    );
    if (loketRows.length === 0) {
      return NextResponse.json({ error: "Loket tidak ditemukan" }, { status: 404 });
    }

    const loketName = loketRows[0].nama;
    const gateway = getActiveTopupGateway();
    if (gateway === "finpay" && !isFinpayConfigured()) {
      return NextResponse.json({ error: "Payment gateway Finpay belum dikonfigurasi. Hubungi admin." }, { status: 503 });
    }
    const now = new Date();
    const ts = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}${String(now.getHours()).padStart(2, "0")}${String(now.getMinutes()).padStart(2, "0")}${String(now.getSeconds()).padStart(2, "0")}`;
    const rand = Math.random().toString(36).substring(2, 8).toUpperCase();
    const requestCode = `TOPUP-${ts}-${rand}`;
    // order_id Midtrans maks. 50 karakter & karakter terbatas → kode loket dibersihkan & dipotong
    const loketPart = loketCode.replace(/[^A-Za-z0-9]/g, "").slice(0, 14) || "LOKET";
    // Finpay: order.id maks. 30 karakter (Alpha Dash) → tanpa kode loket, tahun 2 digit (25 karakter).
    const orderId = gateway === "finpay"
      ? `TOPUP-${ts.slice(2)}-${rand}`
      : `TOPUP-${loketPart}-${ts}-${rand}`; // ≤ 42 karakter
    const itemName = `Top-up Saldo ${loketName} - Rp ${nominal.toLocaleString("id-ID")}`;
    const EXPIRY_MINUTES = 24 * 60; // sama dengan expires_at di bawah

    let snap: { token: string | null; redirect_url: string };
    if (gateway === "finpay") {
      const [userRows] = await pool.query<RowDataPacket[]>(
        "SELECT name, email, phone FROM users WHERE username = ? LIMIT 1",
        [auth.username]
      );
      const u = userRows[0] || {};
      const fullName = String(u.name || auth.name || auth.username).trim();
      const [firstName, ...rest] = fullName.split(/\s+/);
      const appUrl = getAppPublicUrl();
      const fp = await initiateFinpayPayment({
        orderId,
        amount: nominal,
        description: itemName,
        timeoutMinutes: EXPIRY_MINUTES,
        customer: {
          id: auth.username,
          firstName: firstName || auth.username,
          lastName: rest.join(" ") || undefined,
          email: u.email ? String(u.email) : null,
          mobilePhone: u.phone ? String(u.phone) : null,
        },
        url: {
          callbackUrl: `${appUrl}/api/finpay/notification`,
          successUrl: `${appUrl}/topup/finish`,
          failUrl: `${appUrl}/topup/error`,
          backUrl: `${appUrl}/topup/unfinish`,
        },
        meta: { loketCode, requestCode },
      });
      snap = { token: null, redirect_url: fp.redirectUrl };
    } else {
      snap = await createSnapTransaction({
        orderId,
        grossAmount: nominal,
        customerName: auth.name || auth.username,
        itemName,
        expiryMinutes: EXPIRY_MINUTES,
      });
    }

    // Expiry: 24 hours from now (sama dengan expiry yang dikirim ke Midtrans)
    const expiresAt = new Date(now.getTime() + EXPIRY_MINUTES * 60 * 1000);

    // Insert record
    await pool.execute<ResultSetHeader>(
      `INSERT INTO topup_requests 
       (request_code, loket_code, username, nominal, fee, total_bayar,
        status, gateway, gateway_order_id, snap_token, snap_url, expires_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 0, ?, 'PENDING', ?, ?, ?, ?, ?, NOW(), NOW())`,
      [
        requestCode,
        loketCode,
        auth.username,
        nominal,
        nominal,
        gateway,
        orderId,
        snap.token,
        snap.redirect_url,
        expiresAt,
      ]
    );

    return NextResponse.json({
      success: true,
      requestCode,
      orderId,
      nominal,
      gateway,
      gatewayLabel: gatewayLabel(gateway),
      snapToken: snap.token,
      snapUrl: snap.redirect_url,
      expiresAt: expiresAt.toISOString(),
    });
  } catch (error) {
    console.error("[topup/create]", error);
    return NextResponse.json({ error: `Gagal membuat transaksi top-up di ${gatewayLabel(getActiveTopupGateway())}` }, { status: 500 });
  }
}
