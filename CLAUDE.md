# Pedami Payment — catatan untuk Claude

Aplikasi loket pembayaran multi-produk (PDAM, PLN pra/pascabayar, BPJS, Telkom, pulsa) untuk kasir, supervisor, dan admin.
Komunikasi dengan pemilik proyek memakai Bahasa Indonesia.

## Stack & perintah
- Next.js 14 App Router, React 18, next-auth 4 (JWT), MySQL/MariaDB via `mysql2` (`src/lib/db.ts`), Tailwind, ikon Material Symbols.
- Node minimum **22.23.4** (patch Node2Shell / CVE-2026-111497). Dockerfile memakai `node:22.23.4-alpine`; `nixpacks.toml` tidak mengunci versi patch.
- `npm run reset-password [-- username]` (reset password user lewat terminal, input tersembunyi, tercatat di audit `PASSWORD_RESET_CLI`).
- `npm run dev` (port 3000), `npm run migrate` (menjalankan `database/migrations/*.sql`, dicatat di `schema_migrations`), `npm run check:rbac`.
- Typecheck: `./node_modules/.bin/tsc --noEmit -p .`
- **Jangan menjalankan `next dev` kedua** di folder yang sama saat server pengguna aktif di :3000 — `.next` rusak dan sesi login error. Uji lewat :3000.
- Rahasia (password admin, kunci API provider) hanya di `.env`; jangan ditulis ke file lain atau commit. Variabel baru didokumentasikan di `.env.example`.

## Provider & mock
- `PDAM_MOCK=true` / `LUNASIN_MOCK=true` memakai `src/lib/pdam-mock.ts` / `lunasin-mock.ts`. Skenario dipilih dari awalan ID pelanggan:
  - PDAM: `1111` sukses, `2222`/`3333` multi-bulan, `4444` timeout→advice sukses, `5555` timeout→advice kosong, `7777` error 406, `9999` HTTP 500→advice sukses, `9898` HTTP 500→advice kosong, `9797` timeout + konfirmasi terlambat.
  - Lunasin: `7777` error, `8888` pending, `9191` timeout→advice sukses, `9292` timeout→advice gagal, `9393` timeout→advice selalu error, `9494` timeout→advice selalu pending (keduanya: 3x advice → Review Transaksi). Nominal token PLN dikirim lewat `input2`.

## Aturan uang (jangan dilanggar)
- **Validasi nominal di server**: total tagihan diambil dari snapshot inquiry (`src/lib/inquiry-snapshots.ts`, tabel `inquiry_snapshots`, TTL `INQUIRY_SNAPSHOT_TTL_MINUTES`), bukan dari angka kiriman browser. Snapshot dikonsumsi saat sukses.
- **Model hold saldo** (`src/lib/transaction-balance.ts`): saldo loket didebit *sebelum* memanggil provider dan tetap ditahan selama status PENDING / PENDING_ADVICE / PENDING_REVIEW. FAILED → dilepas, SUCCESS → disesuaikan ke nominal final. Gunakan `reconcileTransactionHold` / `settleTransactionBalance`, jangan mengubah `lokets.saldo` langsung.
- Setiap mutasi saldo lewat `src/lib/saldo-mutations.ts` dan tercatat di `loket_balance_ledger` (`reference_type='TRANSACTION'`, `reference_id=transaction_code`).
- Hasil provider yang tidak pasti (timeout, jaringan, 5xx, respons rusak — `isPdamOutcomeUnknown` / `isLunasinOutcomeUnknown`) **tidak boleh dianggap gagal**: jadikan PENDING_ADVICE dengan hold tetap.
- Advice dibatasi `ADVICE_MAX_ATTEMPTS` (default 3, `src/lib/advice-policy.ts`); setelah habis → PENDING_REVIEW.
- Advice yang sukses (PDAM & Lunasin) memposting jurnal GL + komisi lewat `postTransactionSuccessEffects` (`src/lib/gl/post-transaction-success.ts`); jurnal ditunda selama masih ada item PENDING/PENDING_ADVICE/PENDING_REVIEW di transaksi yang sama. Dimensi layanan jurnal mengikuti alur pay: PDAM `PDAM_TAGIHAN`, Lunasin kode produk; nominal Lunasin dari `rp_total/rp_amount/rp_admin` provider.
- **Maker-checker**:
  - Review transaksi (`src/lib/transaction-review.ts`, `/review-transaksi`): keputusan SUCCESS langsung berlaku; keputusan FAILED (refund) harus disetujui user lain.
  - Pembatalan transaksi sukses (`src/lib/transaction-void.ts`, `/pembatalan`): pengaju ≠ penyetuju; menghasilkan refund ledger, jurnal REVERSAL, dan komisi VOID.
  - Transaksi tergantung (`/pending-transaksi`, API `stale-pending`): "Batalkan" hanya boleh bila provider terbukti belum dihubungi (`assessProviderContact`); selain itu kirim ke review.
- Data transaksi tidak dihapus: DELETE di `/api/pelanggan` mengembalikan 410 — pakai alur pembatalan.
- `gl_journal_entries` append-only (trigger DB); koreksi dengan entri REVERSAL (`reverses_entry_id`). Audit log berantai hash (`src/lib/audit-log.ts`) — catat aksi sensitif dengan `auditLog`.
- Update saldo manual (`POST /api/saldo`) khusus admin, relatif (credit/debit), ledger tipe `MANUAL_ADJUST`.

## Top-up saldo (payment gateway)
- Gateway top-up baru dipilih env `TOPUP_GATEWAY` = `midtrans` (default) | `finpay` (`src/lib/topup-gateway.ts`). Top-up lama selalu diselesaikan lewat gateway di kolom `topup_requests.gateway`. Payment link tetap Midtrans.
- Penyelesaian satu tempat: `src/lib/topup-settlement.ts` (`applyTopupGatewayResult`, `syncTopupFromGateway`) — kredit saldo hanya dari jawaban cek status gateway, idempoten, nominal wajib sama.
- Finpay Hosted Payment (`src/lib/finpay.ts`): initiate `POST /pg/payment/card/initiate`, cek status `GET /pg/payment/card/check/{orderId}` (devo/live.finnet.co.id, Basic MerchantId:MerchantKey, sukses = `2000000`). order.id maks. 30 karakter (`TOPUP-yyMMddHHmmss-XXXXXX`). Callback `POST /api/finpay/notification`: signature HMAC-SHA512 hanya penyaring, status dari cek status; 5xx agar Finpay mengirim ulang. Redirect kembali ke `/topup/finish?orderId=`.

## Hak akses & navigasi
- RBAC terpusat di `src/lib/rbac.ts` (`ROLE_PAGES`, `API_PERMISSIONS`, `canAccessPage`, `canAccessApi`, `denyIfUnauthorized`); `src/middleware.ts` memakai `canAccessPage` (harus di `src/`, bukan root — di root Next tidak memuatnya). Middleware berjalan di runtime edge: jangan impor modul Node (mysql2, @opentelemetry/*); externals OTel di `next.config.js` hanya untuk `nextRuntime === "nodejs"`.
- Menambah halaman/API baru → daftarkan di `rbac.ts`, lalu jalankan `npm run check:rbac`. Fetch yang di UI hanya dipanggil role tertentu ditandai komentar `// rbac-check: admin, supervisor`.
- Susunan menu satu sumber: `src/ui/nav-config.ts` (dipakai `AppTopNav` dan `AppSidebar`). Di layar < xl menu tampil sebagai drawer kiri, bukan fullscreen.
- Versi mobile (PWA agen keliling) di `/m` (`src/app/m`, `src/ui/mobile`, `src/lib/mobile`); HP yang membuka `/` dialihkan ke `/m` kecuali cookie `prefer_desktop=1`. Halaman `/m` jangan menautkan ke halaman desktop (kecuali tombol "Buka versi desktop"); menu Akun punya versi sendiri: `/m/topup`, `/m/tutup-kasir`, `/m/pengaturan`, `/m/panduan` (memakai API yang sama dengan desktop). Supervisor di `/m` hanya punya `/m/persetujuan` (inbox Review/Pembatalan/Setoran, memanggil API desktop yang sama), `/m/pantau-agen`, `/m/riwayat`, `/m/laporan` (scope semua loket), `/m/akun`, `/m/pengaturan`, `/m/panduan`; HP supervisor dialihkan ke `/m/persetujuan` (`mobileHomeFor`). Kasir dikecualikan dari `/m/persetujuan` dan `/m/pantau-agen` lewat `ROLE_PAGE_DENY` di `rbac.ts`. Pantau Agen (`src/lib/agent-monitor.ts`, API `/api/pantau-agen`, admin & supervisor, hanya baca): ringkasan per agen hari ini; "terakhir aktif" dari tabel `user_presence` yang diisi `usePresence` di `AppShell` lewat `POST /api/presence` (maks. sekali per menit, tanpa lokasi). Laporan masalah transaksi (agen → admin/supervisor): `src/lib/transaction-reports.ts`, API `/api/laporan-transaksi`, halaman `/m/masalah`, tabel `transaction_reports` + `transaction_report_messages`; hanya percakapan, tidak mengubah transaksi.
- Panduan pengguna in-app: `/panduan`, kontennya di `src/app/panduan/content.ts` — perbarui saat fitur berubah.

## Angka PDAM
- `provider_response` PDAM berisi string bertitik ribuan (`"58.500"` = 58500): selalu parse dengan `parsePdamNumber` (`src/lib/pdam-number.ts`, aman untuk client), jangan `Number()`/`parseFloat`. `metadata_json` PDAM punya dua gaya kunci: snake_case (`harga_air`, `stand_lalu`, …) dan camelCase (`harga`, `standLalu`, …).

## API migrasi ke pedami-payment
- `GET /report/migrasi/pdambjm` (`src/app/report/migrasi/pdambjm/route.ts`, path publik di middleware): format respons sama dengan endpoint pedami-payment (baris `pdambjm_trans`), sumber `multi_payment_items` PDAM `PDAM_NATIVE` SUCCESS (+ VOID → `flag_transaksi='D'` bila `include_deleted=1`), filter `paid_at`. Auth header `report-token` vs `REPORT_API_TOKENS` di `.env`. Item LEGACY (service_type `PDAM`) tidak ikut.

## Cetak struk
- Isi struk (ReceiptBillItem[]) disusun SATU tempat: `buildReceiptBills` di `src/lib/receipt-bills.ts` — dipakai cetak otomatis/tombol setelah lunas (`buildPaymentPrintData` di `pembayaran/page.tsx`) dan API `/api/pembayaran/reprint` (Pembayaran, Laporan, Riwayat, Cetak Ulang, Monitoring, Detail Pelanggan). Jangan menyusun field struk sendiri di halaman. Cetak ulang selalu `isCopy` + audit `REPRINT_RECEIPT`; kasir dibatasi loketnya sendiri. Cetak ulang di Pembayaran: `?idPelanggan=&list=1` → pilih → `?multiPaymentCode=` (seluruh pembayaran, seperti struk asli).
- Dua formatter harus selalu diubah bersamaan: `print-bridge/formatter.js` (ESC/P via print-bridge di PC kasir) dan `src/lib/print-receipt.ts` (cetak dari browser).
- Kertas continuous form 9½" × 11"/3: **1 tagihan = 1 lembar = 22 baris** (`pageLines` di `print-bridge/config.json`). Baris berlebih dipangkas menurut prioritas `drop`.
- PLN Prabayar: Pesan Biller tidak dicetak; token satu baris `TOKEN PLN : xxxx-xxxx-…`.
- Cetak otomatis setelah lunas dipicu `useEffect` di `pembayaran/page.tsx`. Bila bridge gagal, cadangannya iframe tersembunyi (bukan `window.open`, yang diblokir browser tanpa klik).
- Perubahan print-bridge harus disalin manual ke setiap PC kasir lalu service-nya di-restart.

## Celah yang diketahui (belum dikerjakan)
- Halaman Pelanggan masih membolehkan admin menambah transaksi manual berstatus SUCCESS dan mengedit nominal transaksi sukses (usulan: batasi / jadikan maker-checker).
- Komisi bisa hilang diam-diam: `commission_ledger` punya UNIQUE `(payment_item_id, target)` tanpa FK. Bila item lama (mis. hasil import LEGACY) dihapus lalu id `multi_payment_items` terpakai ulang, INSERT komisi item baru kena `ER_DUP_ENTRY` dan di-skip tanpa log.
- Belum ada pengaman versi Node minimum saat start aplikasi maupun di print-bridge (`engines` print-bridge masih `>=18`).
