import express from "express";
import crypto from "node:crypto";
import pg from "pg";
import dotenv from "dotenv";
import helmet from "helmet";
import rateLimit from "express-rate-limit";

dotenv.config();
const { Pool } = pg;
const required = ["DATABASE_URL", "BOT_TOKEN", "BOT_USERNAME", "WEBAPP_URL", "CHANNEL_USERNAME", "WEBHOOK_SECRET"];
const missing = required.filter((key) => !process.env[key]);
if (missing.length) {
  console.error(`Missing required environment variables: ${missing.join(", ")}`);
  process.exit(1);
}

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1);
app.use(helmet({ contentSecurityPolicy: false, crossOriginEmbedderPolicy: false, crossOriginResourcePolicy: false }));
app.use(express.json({ limit: "32kb" }));
app.use(express.urlencoded({ extended: false, limit: "8kb" }));

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_SSL === "true" ? { rejectUnauthorized: false } : undefined,
  max: Number(process.env.DB_POOL_MAX || 10),
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000,
});
const BOT_TOKEN = process.env.BOT_TOKEN;
const BOT_USERNAME = process.env.BOT_USERNAME.replace(/^@/, "");
const CHANNEL = process.env.CHANNEL_USERNAME.startsWith("@")
  ? process.env.CHANNEL_USERNAME
  : `@${process.env.CHANNEL_USERNAME}`;
const WEBAPP_URL = process.env.WEBAPP_URL;
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET;
const MINING_MS = 6 * 60 * 60 * 1000;
const TICK_MS = 10_000;
const POINTS_PER_TICK = 2;
const REFERRAL_REWARD = Number(process.env.REFERRAL_REWARD || 100);

const apiLimiter = rateLimit({ windowMs: 60_000, limit: 120, standardHeaders: "draft-7", legacyHeaders: false });
const authLimiter = rateLimit({ windowMs: 60_000, limit: 30, standardHeaders: "draft-7", legacyHeaders: false });
app.use("/api", apiLimiter);

await pool.query(`
  CREATE TABLE IF NOT EXISTS users (
    telegram_id BIGINT PRIMARY KEY,
    username TEXT,
    first_name TEXT,
    points BIGINT NOT NULL DEFAULT 0 CHECK (points >= 0),
    mining_started_at TIMESTAMPTZ,
    mining_ends_at TIMESTAMPTZ,
    mining_last_paid_at TIMESTAMPTZ,
    referred_by BIGINT REFERENCES users(telegram_id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK (referred_by IS NULL OR referred_by <> telegram_id)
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
  CREATE INDEX IF NOT EXISTS referrals_inviter_idx ON referrals(inviter_id);
`);

function verifyTelegramInitData(initData) {
  if (!initData) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash || !/^[a-f0-9]{64}$/i.test(hash)) return null;
  params.delete("hash");
  const authDate = Number(params.get("auth_date") || 0);
  const now = Math.floor(Date.now() / 1000);
  const maxAge = Number(process.env.INIT_DATA_MAX_AGE_SECONDS || 86_400);
  if (!authDate || authDate > now + 60 || now - authDate > maxAge) return null;

  const dataCheckString = [...params.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");
  const secretKey = crypto.createHmac("sha256", "WebAppData").update(BOT_TOKEN).digest();
  const calculated = crypto.createHmac("sha256", secretKey).update(dataCheckString).digest("hex");
  const expected = Buffer.from(calculated, "hex");
  const supplied = Buffer.from(hash, "hex");
  if (expected.length !== supplied.length || !crypto.timingSafeEqual(expected, supplied)) return null;

  try {
    const user = JSON.parse(params.get("user") || "null");
    if (!user?.id || !/^\d{1,20}$/.test(String(user.id))) return null;
    return { user, startParam: params.get("start_param") || "" };
  } catch {
    return null;
  }
}

async function upsertUser(tgUser) {
  await pool.query(
    `INSERT INTO users (telegram_id, username, first_name)
     VALUES ($1,$2,$3)
     ON CONFLICT (telegram_id) DO UPDATE SET
       username=EXCLUDED.username,
       first_name=EXCLUDED.first_name,
       updated_at=NOW()`,
    [String(tgUser.id), tgUser.username || null, tgUser.first_name || null]
  );
}

async function applyReferral(newUserId, payload) {
  const match = /^ref_?(\d{1,20})$/.exec(payload || "");
  if (!match) return false;
  const inviterId = match[1];
  if (inviterId === String(newUserId)) return false;

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const invited = await client.query(
      "SELECT referred_by FROM users WHERE telegram_id=$1 FOR UPDATE",
      [String(newUserId)]
    );
    const inviter = await client.query(
      "SELECT telegram_id FROM users WHERE telegram_id=$1",
      [inviterId]
    );
    if (!invited.rowCount || invited.rows[0].referred_by || !inviter.rowCount) {
      await client.query("COMMIT");
      return false;
    }
    const inserted = await client.query(
      `INSERT INTO referrals(invited_id,inviter_id)
       VALUES($1,$2) ON CONFLICT (invited_id) DO NOTHING RETURNING invited_id`,
      [String(newUserId), inviterId]
    );
    if (inserted.rowCount) {
      await client.query(
        "UPDATE users SET referred_by=$2 WHERE telegram_id=$1 AND referred_by IS NULL",
        [String(newUserId), inviterId]
      );
      await client.query(
        "UPDATE users SET points=points+$2, updated_at=NOW() WHERE telegram_id=$1",
        [inviterId, REFERRAL_REWARD]
      );
    }
    await client.query("COMMIT");
    return Boolean(inserted.rowCount);
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function telegramApi(method, body) {
  const response = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(12_000),
  });
  const data = await response.json();
  if (!response.ok || !data.ok) throw new Error(data.description || `Telegram ${method} failed`);
  return data.result;
}

async function requireTelegram(req, res, next) {
  try {
    const verified = verifyTelegramInitData(req.get("X-Telegram-Init-Data") || "");
    if (!verified) return res.status(401).json({ error: "TELEGRAM_AUTH_REQUIRED", message: "مینی‌اپ را از داخل ربات رسمی GishCoin باز کن." });
    await upsertUser(verified.user);
    if (verified.startParam) await applyReferral(verified.user.id, verified.startParam);
    req.telegram = verified;
    req.userId = String(verified.user.id);
    next();
  } catch (error) {
    console.error("Authentication error:", error);
    res.status(500).json({ error: "AUTH_ERROR" });
  }
}

async function settleMining(userId) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const q = await client.query(
      `SELECT points, mining_started_at, mining_ends_at, mining_last_paid_at
       FROM users WHERE telegram_id=$1 FOR UPDATE`,
      [String(userId)]
    );
    if (!q.rowCount) throw new Error("USER_NOT_FOUND");
    const user = q.rows[0];
    const now = Date.now();
    const end = user.mining_ends_at ? new Date(user.mining_ends_at).getTime() : 0;
    const last = user.mining_last_paid_at ? new Date(user.mining_last_paid_at).getTime() : 0;
    let points = Number(user.points);
    if (end > 0 && last > 0) {
      const cutoff = Math.min(now, end);
      const ticks = Math.max(0, Math.floor((cutoff - last) / TICK_MS));
      if (ticks > 0) {
        points += ticks * POINTS_PER_TICK;
        await client.query(
          "UPDATE users SET points=$2, mining_last_paid_at=$3, updated_at=NOW() WHERE telegram_id=$1",
          [String(userId), points, new Date(last + ticks * TICK_MS)]
        );
      }
    }
    await client.query("COMMIT");
    return {
      points,
      miningEndsAt: end > now ? new Date(end).toISOString() : null,
      miningStartedAt: user.mining_started_at ? new Date(user.mining_started_at).toISOString() : null,
    };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

app.post("/api/auth", authLimiter, async (req, res) => {
  try {
    const verified = verifyTelegramInitData(req.body?.initData || "");
    if (!verified) return res.status(401).json({ error: "TELEGRAM_AUTH_REQUIRED", message: "برای ورود، مینی‌اپ را از داخل ربات تلگرام باز کن." });
    await upsertUser(verified.user);
    if (verified.startParam) await applyReferral(verified.user.id, verified.startParam);
    res.json({ ok: true, user: { id: String(verified.user.id), firstName: verified.user.first_name || "کاربر" } });
  } catch (error) {
    console.error("/api/auth:", error);
    res.status(500).json({ error: "SERVER_ERROR" });
  }
});

app.get("/api/me", requireTelegram, async (req, res) => {
  try {
    const state = await settleMining(req.userId);
    const [tasks, referrals] = await Promise.all([
      pool.query("SELECT task_key FROM task_completions WHERE telegram_id=$1", [req.userId]),
      pool.query("SELECT COUNT(*)::int AS count FROM referrals WHERE inviter_id=$1", [req.userId]),
    ]);
    const today = `daily_${new Date().toISOString().slice(0, 10)}`;
    const taskKeys = tasks.rows.map((row) => row.task_key);
    res.json({
      ...state,
      telegramId: req.userId,
      tasks: taskKeys,
      channelCompleted: taskKeys.includes("channel"),
      dailyCompleted: taskKeys.includes(today),
      referralCount: referrals.rows[0].count,
      referralReward: REFERRAL_REWARD,
      referralLink: `https://t.me/${BOT_USERNAME}?start=ref_${req.userId}`,
    });
  } catch (error) {
    console.error("/api/me:", error);
    res.status(500).json({ error: "SERVER_ERROR" });
  }
});

app.post("/api/mine/start", requireTelegram, async (req, res) => {
  const id = req.userId;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const q = await client.query("SELECT mining_ends_at FROM users WHERE telegram_id=$1 FOR UPDATE", [id]);
    if (q.rows[0]?.mining_ends_at && new Date(q.rows[0].mining_ends_at).getTime() > Date.now()) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "MINING_ALREADY_ACTIVE", message: "استخراج قبلی هنوز تمام نشده است." });
    }
    const started = new Date();
    const ends = new Date(started.getTime() + MINING_MS);
    await client.query(
      `UPDATE users SET mining_started_at=$2, mining_ends_at=$3,
       mining_last_paid_at=$2, updated_at=NOW() WHERE telegram_id=$1`,
      [id, started, ends]
    );
    await client.query("COMMIT");
    res.json({ ok: true, miningEndsAt: ends.toISOString() });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("/api/mine/start:", error);
    res.status(500).json({ error: "SERVER_ERROR" });
  } finally {
    client.release();
  }
});

async function awardTask(userId, taskKey, points) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const inserted = await client.query(
      `INSERT INTO task_completions(telegram_id,task_key)
       VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING task_key`,
      [String(userId), taskKey]
    );
    if (inserted.rowCount) {
      await client.query(
        "UPDATE users SET points=points+$2, updated_at=NOW() WHERE telegram_id=$1",
        [String(userId), points]
      );
    }
    await client.query("COMMIT");
    return Boolean(inserted.rowCount);
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

app.post("/api/tasks/channel", requireTelegram, async (req, res) => {
  try {
    const member = await telegramApi("getChatMember", {
      chat_id: CHANNEL,
      user_id: Number(req.userId),
    });
    const isMember = ["creator", "administrator", "member"].includes(member.status)
      || (member.status === "restricted" && member.is_member === true);
    if (!isMember) return res.status(403).json({ error: "CHANNEL_MEMBERSHIP_REQUIRED", message: "ابتدا عضو کانال GishCoin شو و دوباره بررسی کن." });
    const awarded = await awardTask(req.userId, "channel", 40);
    res.json({ ok: true, awarded });
  } catch (error) {
    console.error("/api/tasks/channel:", error);
    res.status(502).json({ error: "CHANNEL_CHECK_FAILED", message: "بررسی عضویت ناموفق بود. مطمئن شو ربات ادمین کانال است." });
  }
});

app.post("/api/tasks/daily", requireTelegram, async (req, res) => {
  try {
    const day = new Date().toISOString().slice(0, 10);
    const awarded = await awardTask(req.userId, `daily_${day}`, 10);
    res.json({ ok: true, awarded });
  } catch (error) {
    console.error("/api/tasks/daily:", error);
    res.status(500).json({ error: "SERVER_ERROR" });
  }
});

app.post("/telegram/webhook", async (req, res) => {
  if (req.get("X-Telegram-Bot-Api-Secret-Token") !== WEBHOOK_SECRET) return res.sendStatus(403);
  try {
    const message = req.body?.message;
    if (!message?.from?.id) return res.sendStatus(200);
    const match = /^\/start(?:@\w+)?(?:\s+(.+))?$/.exec(message.text || "");
    if (!match) return res.sendStatus(200);

    await upsertUser(message.from);
    const payload = (match[1] || "").trim();
    if (payload) await applyReferral(message.from.id, payload);
    await telegramApi("sendMessage", {
      chat_id: message.chat.id,
      text: "به GishCoin خوش آمدی! برای ورود امن به حساب و مشاهده امتیازها، دکمه زیر را بزن.",
      reply_markup: {
        inline_keyboard: [[{ text: "🚀 ورود به GishCoin", web_app: { url: WEBAPP_URL } }]],
      },
    });
    return res.sendStatus(200);
  } catch (error) {
    console.error("Telegram webhook:", error);
    return res.sendStatus(500);
  }
});

app.get("/health", async (_req, res) => {
  try {
    await pool.query("SELECT 1");
    res.json({ ok: true, database: "connected" });
  } catch {
    res.status(503).json({ ok: false, database: "unavailable" });
  }
});

app.use(express.static("public", { etag: true, maxAge: "1h" }));
app.use((req, res) => res.status(404).json({ error: "NOT_FOUND" }));

const port = Number(process.env.PORT || 3000);
const server = app.listen(port, () => console.log(`GishCoin listening on ${port}`));

async function shutdown(signal) {
  console.log(`${signal} received; shutting down`);
  server.close(async () => {
    await pool.end();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
