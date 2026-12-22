import express from "express";
import crypto from "node:crypto";
import pg from "pg";
import dotenv from "dotenv";

dotenv.config();
const { Pool } = pg;
const app = express();
app.use(express.json({ limit: "32kb" }));
app.use(express.urlencoded({ extended: false }));
app.use(express.static("public"));

const required = ["DATABASE_URL", "BOT_TOKEN", "BOT_USERNAME", "WEBAPP_URL", "CHANNEL_USERNAME", "WEBHOOK_SECRET"];
for (const key of required) if (!process.env[key]) console.warn(`Missing environment variable: ${key}`);

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_SSL === "true" ? { rejectUnauthorized: false } : undefined
});
const BOT_TOKEN = process.env.BOT_TOKEN || "";
const BOT_USERNAME = (process.env.BOT_USERNAME || "Gishcoin43bot").replace(/^@/, "");
const CHANNEL = (process.env.CHANNEL_USERNAME || "@gishcoin43").startsWith("@")
  ? process.env.CHANNEL_USERNAME : `@${process.env.CHANNEL_USERNAME}`;
const WEBAPP_URL = process.env.WEBAPP_URL || "";
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || "";
const MINING_MS = 6 * 60 * 60 * 1000;
const POINTS_PER_TICK = 2;
const TICK_MS = 10_000;

await pool.query(`
CREATE TABLE IF NOT EXISTS users (
  telegram_id BIGINT PRIMARY KEY,
  username TEXT,
  first_name TEXT,
  points BIGINT NOT NULL DEFAULT 0,
  mining_started_at TIMESTAMPTZ,
  mining_ends_at TIMESTAMPTZ,
  mining_last_paid_at TIMESTAMPTZ,
  referred_by BIGINT REFERENCES users(telegram_id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS browser_sessions (
  session_hash TEXT PRIMARY KEY,
  telegram_id BIGINT NOT NULL REFERENCES users(telegram_id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE TABLE IF NOT EXISTS task_completions (
  telegram_id BIGINT NOT NULL REFERENCES users(telegram_id) ON DELETE CASCADE,
  task_key TEXT NOT NULL,
  completed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (telegram_id, task_key)
);
CREATE TABLE IF NOT EXISTS referrals (
  invited_id BIGINT PRIMARY KEY REFERENCES users(telegram_id) ON DELETE CASCADE,
  inviter_id BIGINT NOT NULL REFERENCES users(telegram_id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (invited_id <> inviter_id)
);
`);

function verifyTelegramInitData(initData) {
  if (!initData || !BOT_TOKEN) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash) return null;
  params.delete("hash");
  const authDate = Number(params.get("auth_date") || 0);
  // Reject stale login payloads (24 hours).
  if (!authDate || Math.abs(Date.now() / 1000 - authDate) > 86400) return null;

  const dataCheckString = [...params.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");
  const secretKey = crypto.createHmac("sha256", "WebAppData").update(BOT_TOKEN).digest();
  const calculated = crypto.createHmac("sha256", secretKey).update(dataCheckString).digest("hex");
  const a = Buffer.from(calculated, "hex");
  const b = Buffer.from(hash, "hex");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

  try {
    const user = JSON.parse(params.get("user") || "null");
    if (!user?.id) return null;
    return { user, startParam: params.get("start_param") || "" };
  } catch { return null; }
}

function cookieValue(req, name) {
  const entry = (req.headers.cookie || "").split(";").map(x => x.trim()).find(x => x.startsWith(name + "="));
  return entry ? decodeURIComponent(entry.slice(name.length + 1)) : "";
}
async function auth(req, res, next) {
  try {
    const raw = req.get("X-Telegram-Init-Data") || "";
    const verified = verifyTelegramInitData(raw);
    if (verified) {
      await upsertUser(verified.user);
      req.telegram = verified;
      req.userId = String(verified.user.id);
      return next();
    }
    const token = cookieValue(req, "gish_session");
    if (!token) return res.status(401).json({ error: "SESSION_REQUIRED" });
    const hash = crypto.createHash("sha256").update(token).digest("hex");
    const result = await pool.query(
      "SELECT telegram_id FROM browser_sessions WHERE session_hash=$1 AND expires_at>NOW()",
      [hash]
    );
    if (!result.rowCount) return res.status(401).json({ error: "SESSION_EXPIRED" });
    req.userId = String(result.rows[0].telegram_id);
    req.telegram = null;
    next();
  } catch (e) { console.error(e); res.status(500).json({ error: "AUTH_ERROR" }); }
}
async function telegramApi(method, body) {
  const response = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body)
  });
  const data = await response.json();
  if (!response.ok || !data.ok) throw new Error(data.description || "Telegram API error");
  return data.result;
}
async function upsertUser(tgUser) {
  await pool.query(
    `INSERT INTO users (telegram_id, username, first_name)
     VALUES ($1,$2,$3)
     ON CONFLICT (telegram_id) DO UPDATE SET username=EXCLUDED.username,
       first_name=EXCLUDED.first_name, updated_at=NOW()`,
    [String(tgUser.id), tgUser.username || null, tgUser.first_name || null]
  );
}
async function applyReferral(newUserId, payload) {
  const match = /^ref_(\d{1,20})$/.exec(payload || "");
  if (!match) return;
  const inviterId = match[1];
  if (inviterId === String(newUserId)) return;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const invited = await client.query("SELECT referred_by FROM users WHERE telegram_id=$1 FOR UPDATE", [String(newUserId)]);
    const inviter = await client.query("SELECT telegram_id FROM users WHERE telegram_id=$1", [inviterId]);
    if (invited.rowCount && !invited.rows[0].referred_by && inviter.rowCount) {
      await client.query("INSERT INTO referrals(invited_id,inviter_id) VALUES($1,$2) ON CONFLICT DO NOTHING", [String(newUserId), inviterId]);
      await client.query("UPDATE users SET referred_by=$2 WHERE telegram_id=$1 AND referred_by IS NULL", [String(newUserId), inviterId]);
      // Referral reward is granted only once, on successful first /start attribution.
      await client.query("UPDATE users SET points=points+100 WHERE telegram_id=$1", [inviterId]);
    }
    await client.query("COMMIT");
  } catch (e) { await client.query("ROLLBACK"); throw e; }
  finally { client.release(); }
}
async function settleMining(userId) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const q = await client.query(
      `SELECT points, mining_started_at, mining_ends_at, mining_last_paid_at
       FROM users WHERE telegram_id=$1 FOR UPDATE`, [String(userId)]
    );
    if (!q.rowCount) throw new Error("USER_NOT_FOUND");
    const u = q.rows[0], now = Date.now();
    const end = u.mining_ends_at ? new Date(u.mining_ends_at).getTime() : 0;
    const last = u.mining_last_paid_at ? new Date(u.mining_last_paid_at).getTime() : 0;
    let points = Number(u.points);
    if (end > 0 && last > 0) {
      const cutoff = Math.min(now, end);
      const ticks = Math.max(0, Math.floor((cutoff - last) / TICK_MS));
      if (ticks) {
        points += ticks * POINTS_PER_TICK;
        const nextPaid = last + ticks * TICK_MS;
        await client.query("UPDATE users SET points=$2, mining_last_paid_at=$3 WHERE telegram_id=$1",
          [String(userId), points, new Date(nextPaid)]);
      }
    }
    await client.query("COMMIT");
    return { points, miningEndsAt: end > now ? new Date(end).toISOString() : null,
      miningStartedAt: u.mining_started_at ? new Date(u.mining_started_at).toISOString() : null };
  } catch (e) { await client.query("ROLLBACK"); throw e; }
  finally { client.release(); }
}

app.post("/api/auth", async (req, res) => {
  try {
    const verified = verifyTelegramInitData(req.body?.initData || "");
    let id, firstName;
    if (verified) {
      await upsertUser(verified.user);
      id = String(verified.user.id);
      firstName = verified.user.first_name || "";
      await applyReferral(id, verified.startParam || "");
    } else {
      // Reuse a valid browser session; otherwise create a new guest account.
      const existingToken = cookieValue(req, "gish_session");
      const existingHash = existingToken ? crypto.createHash("sha256").update(existingToken).digest("hex") : "";
      const existing = existingHash ? await pool.query(
        "SELECT telegram_id FROM browser_sessions WHERE session_hash=$1 AND expires_at>NOW()",
        [existingHash]
      ) : { rowCount: 0, rows: [] };
      if (existing.rowCount) {
        id = String(existing.rows[0].telegram_id);
      } else {
        const ref = String(req.body?.ref || "");
        id = String(crypto.randomInt(100000000000000, 999999999999999));
        await pool.query(
          "INSERT INTO users (telegram_id, first_name) VALUES ($1, $2)",
          [id, "کاربر مهمان"]
        );
        await applyReferral(id, ref ? `ref_${ref}` : "");
        const token = crypto.randomBytes(32).toString("base64url");
        const hash = crypto.createHash("sha256").update(token).digest("hex");
        await pool.query(
          "INSERT INTO browser_sessions(session_hash,telegram_id,expires_at) VALUES($1,$2,NOW()+INTERVAL '180 days')",
          [hash, id]
        );
        res.cookie("gish_session", token, {
          httpOnly: true, secure: process.env.NODE_ENV === "production",
          sameSite: "lax", maxAge: 180 * 24 * 60 * 60 * 1000, path: "/"
        });
      }
      firstName = "کاربر مهمان";
    }
    const state = await settleMining(id);
    res.json({ ok: true, user: { id, firstName }, ...state });
  } catch (e) { console.error(e); res.status(500).json({ error: "SERVER_ERROR" }); }
});

app.get("/api/me", auth, async (req, res) => {
  try {
    await upsertUser(req.telegram.user);
    const state = await settleMining(req.userId);
    const tasks = await pool.query("SELECT task_key FROM task_completions WHERE telegram_id=$1", [String(req.userId)]);
    const referrals = await pool.query("SELECT COUNT(*)::int AS count FROM referrals WHERE inviter_id=$1", [String(req.userId)]);
    res.json({ ...state, tasks: tasks.rows.map(x => x.task_key), referralCount: referrals.rows[0].count,
      referralLink: `${process.env.PUBLIC_URL || ""}/?ref=${req.userId}` });
  } catch (e) { console.error(e); res.status(500).json({ error: "SERVER_ERROR" }); }
});

app.post("/api/mine/start", auth, async (req, res) => {
  const id = String(req.userId);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const q = await client.query("SELECT mining_ends_at FROM users WHERE telegram_id=$1 FOR UPDATE", [id]);
    const now = new Date();
    if (q.rows[0]?.mining_ends_at && new Date(q.rows[0].mining_ends_at).getTime() > Date.now()) {
      await client.query("ROLLBACK"); return res.status(409).json({ error: "MINING_ALREADY_ACTIVE" });
    }
    await client.query(
      `UPDATE users SET mining_started_at=$2, mining_ends_at=$3, mining_last_paid_at=$2
       WHERE telegram_id=$1`, [id, now, new Date(now.getTime() + MINING_MS)]
    );
    await client.query("COMMIT");
    res.json({ ok: true, miningEndsAt: new Date(now.getTime() + MINING_MS).toISOString() });
  } catch (e) { await client.query("ROLLBACK"); console.error(e); res.status(500).json({ error: "SERVER_ERROR" }); }
  finally { client.release(); }
});

app.post("/api/tasks/channel", auth, async (req, res) => {
  const id = String(req.userId);
  if (!req.telegram) return res.status(400).json({ error: "برای تأیید عضویت کانال، حساب تلگرام را از داخل مینی‌اپ متصل کن." });
  try {
    const member = await telegramApi("getChatMember", { chat_id: CHANNEL, user_id: Number(id) });
    if (!["creator", "administrator", "member"].includes(member.status) && !(member.status === "restricted" && member.is_member)) {
      return res.status(403).json({ error: "CHANNEL_MEMBERSHIP_REQUIRED" });
    }
    const result = await pool.query(
      `INSERT INTO task_completions(telegram_id,task_key) VALUES($1,'channel')
       ON CONFLICT DO NOTHING RETURNING task_key`, [id]
    );
    if (result.rowCount) await pool.query("UPDATE users SET points=points+40 WHERE telegram_id=$1", [id]);
    res.json({ ok: true, awarded: Boolean(result.rowCount) });
  } catch (e) { console.error(e); res.status(502).json({ error: "CHANNEL_CHECK_FAILED", detail: "Check bot admin access and channel username." }); }
});

app.post("/api/tasks/daily", auth, async (req, res) => {
  const id = String(req.userId);
  const day = new Date().toISOString().slice(0,10);
  const key = `daily_${day}`;
  try {
    const result = await pool.query(
      `INSERT INTO task_completions(telegram_id,task_key) VALUES($1,$2)
       ON CONFLICT DO NOTHING RETURNING task_key`, [id,key]
    );
    if (result.rowCount) await pool.query("UPDATE users SET points=points+10 WHERE telegram_id=$1", [id]);
    res.json({ ok: true, awarded: Boolean(result.rowCount) });
  } catch (e) { console.error(e); res.status(500).json({ error: "SERVER_ERROR" }); }
});

// Telegram bot webhook: /start ref_<telegram_id> records referral server-side.
app.post("/telegram/webhook", async (req, res) => {
  if (!WEBHOOK_SECRET || req.get("X-Telegram-Bot-Api-Secret-Token") !== WEBHOOK_SECRET)
    return res.sendStatus(403);
  res.sendStatus(200);
  const msg = req.body?.message;
  if (!msg?.from?.id) return;
  try {
    await upsertUser(msg.from);
    const text = msg.text || "";
    const payload = text.startsWith("/start ") ? text.slice(7).trim() : "";
    await applyReferral(msg.from.id, payload);
    if (WEBAPP_URL) {
      await telegramApi("sendMessage", {
        chat_id: msg.chat.id,
        text: "به GishCoin خوش آمدی! برای ورود به مینی‌اپ روی دکمه زیر بزن.",
        reply_markup: { inline_keyboard: [[{ text: "🚀 ورود به GishCoin", web_app: { url: WEBAPP_URL } }]] }
      });
    }
  } catch (e) { console.error("Webhook handler:", e); }
});

app.get("/health", (_req,res)=>res.json({ok:true}));
const port = Number(process.env.PORT || 3000);
app.listen(port, ()=>console.log(`GishCoin server listening on ${port}`));
