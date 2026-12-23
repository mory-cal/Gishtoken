# راهنمای فارسی راه‌اندازی GishCoin نسخه ۲

## چه چیزهایی واقعی شده‌اند؟

- هویت هر حساب فقط از `initData` امضاشده تلگرام گرفته می‌شود؛ شناسه‌ای که از مرورگر یا کاربر ارسال شود قابل اعتماد نیست.
- شناسه عددی تلگرام در PostgreSQL ذخیره می‌شود.
- امتیاز، وضعیت ماینر، تسک‌ها و دعوت‌ها در دیتابیس نگهداری می‌شوند، نه در `localStorage`.
- ماینر ۶ ساعته سمت سرور محاسبه می‌شود: هر ۱۰ ثانیه ۲ امتیاز.
- تسک عضویت کانال با Telegram Bot API بررسی می‌شود.
- پاداش روزانه فقط یک بار در هر روز UTC پرداخت می‌شود.
- لینک دعوت هر نفر از شناسه واقعی تلگرام او ساخته می‌شود؛ نمونه:
  `https://t.me/Gishcoin43bot?start=ref_123456789`
- دعوت فقط وقتی ثبت می‌شود که کاربر جدید روی لینک بزند و Start ربات را اجرا کند. خوددعوتی و ثبت چندباره مسدود است.

## مراحل انتشار

۱. فایل ZIP را باز کن. وارد پوشه `GishCoin_Pro` شو و **محتویات داخل آن** را در ریشه مخزن GitHub به نام `Gishtoken` قرار بده؛ یعنی `server.js`، `package.json`، پوشه `public`، `render.yaml` و فایل‌های راهنما در ریشه مخزن باشند.

۲. یک دیتابیس PostgreSQL بساز (مثلاً در Neon یا Render) و آدرس اتصال آن را نگه دار.

۳. در Render یک Web Service از مخزن GitHub بساز:
- Build Command: `npm install`
- Start Command: `npm start`
- Health Check Path: `/health`
- Runtime: Node

۴. این متغیرها را در بخش Environment سرویس Render تنظیم کن:
- `NODE_ENV` = `production`
- `DATABASE_URL` = آدرس دیتابیس PostgreSQL
- `DATABASE_SSL` = `true` (طبق تنظیم ارائه‌دهنده دیتابیس)
- `BOT_TOKEN` = توکن ربات از BotFather؛ فقط در تنظیمات خصوصی Render
- `BOT_USERNAME` = `Gishcoin43bot`
- `WEBAPP_URL` = آدرس HTTPS سرویس Render که بعد از Deploy می‌گیری، با `/` در انتها
- `CHANNEL_USERNAME` = `@gishcoin43`
- `WEBHOOK_SECRET` = یک رشته تصادفی طولانی و محرمانه
- `REFERRAL_REWARD` = `100`

۵. ربات `@Gishcoin43bot` را در کانال `@gishcoin43` ادمین کن تا بتواند عضویت را بررسی کند.

۶. وبهوک تلگرام را با آدرس نهایی سرویس تنظیم کن. این کار را در ترمینال شخصی انجام بده و مقادیر واقعی را فقط همان‌جا وارد کن؛ توکن را در GitHub یا چت نفرست:

```bash
curl -X POST "https://api.telegram.org/botYOUR_BOT_TOKEN/setWebhook" \
  -d "url=https://YOUR-SERVICE.onrender.com/telegram/webhook" \
  -d "secret_token=YOUR_WEBHOOK_SECRET"
```

۷. در BotFather، آدرس Mini App / Menu Button را روی همان `WEBAPP_URL` بگذار.

۸. آدرس `https://YOUR-SERVICE.onrender.com/health` را باز کن. اگر پاسخ `{"ok":true,"database":"connected"}` دیدی، سرور و دیتابیس به هم وصل‌اند. بعد ربات را در تلگرام باز کن و Start بزن.

## نکات مهم امنیتی

- توکن ربات را هیچ‌وقت در `index.html`، GitHub، اسکرین‌شات یا چت قرار نده.
- GitHub Pages به‌تنهایی نمی‌تواند Node.js و PostgreSQL را اجرا کند؛ این نسخه باید روی یک هاست Node اجرا شود.
- بازکردن مستقیم صفحه در مرورگر عمداً اجازه ورود نمی‌دهد؛ کاربر باید از داخل ربات تلگرام وارد شود.
- امتیازها فعلاً امتیاز داخلی سامانه‌اند، نه رمزارز قابل‌معامله؛ برداشت و اتصال کیف‌پول در این نسخه پیاده‌سازی نشده است.
