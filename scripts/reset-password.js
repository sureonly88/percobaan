#!/usr/bin/env node
/**
 * Reset password user (mis. admin yang lupa password) langsung di database.
 *
 *   npm run reset-password            → menanyakan username (default: admin)
 *   npm run reset-password -- kasir   → langsung untuk user "kasir"
 *
 * Password baru diketik di terminal (tidak tampil, tidak disimpan ke file,
 * tidak masuk riwayat shell). Disimpan sebagai hash bcrypt (cost 12), sama
 * seperti saat login. Aksi dicatat di audit_logs (PASSWORD_RESET_CLI) tanpa
 * isi password. Koneksi DB memakai variabel DB_* di .env.
 */
require("dotenv").config({ path: require("path").resolve(__dirname, "../.env") });
const os = require("os");
const readline = require("readline");
const { createHash } = require("crypto");
const mysql = require("mysql2/promise");
const bcrypt = require("bcryptjs");

const MIN_LENGTH = 8;

function ask(question, { hidden = false } = {}) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) {
      // Sembunyikan karakter yang diketik.
      rl._writeToOutput = (s) => {
        if (s.includes(question)) rl.output.write(s);
        else if (s.includes("\n") || s.includes("\r")) rl.output.write("\n");
      };
    }
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer);
    });
  });
}

// Sama dengan canonicalJson di src/lib/audit-log.ts agar hash chain valid.
function canonicalJson(value) {
  if (value === undefined) return "null";
  const stringify = (v) => {
    if (v === null || typeof v !== "object") return JSON.stringify(v);
    if (Array.isArray(v)) return `[${v.map(stringify).join(",")}]`;
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stringify(v[k])}`).join(",")}}`;
  };
  return stringify(value);
}

async function writeAudit(conn, payload) {
  const [[head]] = await conn.query(
    "SELECT hash FROM audit_logs WHERE id = (SELECT MAX(id) FROM audit_logs) FOR UPDATE"
  );
  const prevHash = head ? head.hash : null;
  const hash = createHash("sha256").update(`${prevHash ?? ""}|${canonicalJson(payload)}`).digest("hex");
  await conn.execute(
    `INSERT INTO audit_logs (actor_type, actor_username, actor_role, actor_ip, action, entity_type, entity_id,
       before_json, after_json, context_json, prev_hash, hash)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      payload.actorType, payload.actorUsername, payload.actorRole, payload.actorIp,
      payload.action, payload.entityType, payload.entityId,
      null, null, JSON.stringify(payload.context), prevHash, hash,
    ]
  );
}

async function main() {
  if (!process.stdin.isTTY) {
    console.error("Jalankan skrip ini langsung di terminal (butuh input interaktif).");
    process.exit(1);
  }

  const username = (process.argv[2] || (await ask("Username [admin]: ")).trim() || "admin").trim();

  const conn = await mysql.createConnection({
    host: process.env.DB_HOST || "127.0.0.1",
    port: Number(process.env.DB_PORT) || 3306,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD || "",
    database: process.env.DB_NAME || "pedami_payment",
  });

  try {
    const [[user]] = await conn.query(
      "SELECT id, username, name, role, status FROM users WHERE username = ? LIMIT 1",
      [username]
    );
    if (!user) {
      console.error(`User "${username}" tidak ditemukan di database ${process.env.DB_NAME || "pedami_payment"}.`);
      process.exitCode = 1;
      return;
    }
    console.log(`User: ${user.username} (${user.name}) — role ${user.role}, status ${user.status}`);

    const pw1 = await ask("Password baru: ", { hidden: true });
    if (pw1.length < MIN_LENGTH) {
      console.error(`Password minimal ${MIN_LENGTH} karakter. Tidak ada yang diubah.`);
      process.exitCode = 1;
      return;
    }
    const pw2 = await ask("Ulangi password baru: ", { hidden: true });
    if (pw1 !== pw2) {
      console.error("Password tidak sama. Tidak ada yang diubah.");
      process.exitCode = 1;
      return;
    }

    const hashed = await bcrypt.hash(pw1, 12);

    await conn.beginTransaction();
    await conn.query("UPDATE users SET password = ? WHERE id = ?", [hashed, user.id]);
    await writeAudit(conn, {
      actorType: "system",
      actorUsername: null,
      actorRole: null,
      actorIp: null,
      action: "PASSWORD_RESET_CLI",
      entityType: "user",
      entityId: String(user.id),
      before: null,
      after: null,
      context: { username: user.username, host: os.hostname(), osUser: os.userInfo().username },
    });
    await conn.commit();

    console.log(`Password "${user.username}" berhasil direset.`);
    if (user.status !== "aktif") {
      console.log(`Catatan: status user "${user.status}", login tetap ditolak sampai status diubah menjadi aktif.`);
    }
  } catch (err) {
    try { await conn.rollback(); } catch { /* abaikan */ }
    throw err;
  } finally {
    await conn.end();
  }
}

main().catch((err) => {
  console.error("Gagal reset password:", err.message);
  process.exit(1);
});
