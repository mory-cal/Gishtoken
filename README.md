# GishCoin Mini App — production backend starter

This project moves balances, mining state, task completion and referral attribution to PostgreSQL and authenticates users using Telegram Mini App `initData`.

## Important
- This is a deployable starter, not a live service. It cannot become public until you deploy it, configure a real PostgreSQL database, set secrets, and configure the Telegram bot.
- Never put `BOT_TOKEN` in frontend code or send it in chat.
- The Telegram bot must be an administrator of the channel so `getChatMember` can verify membership.
- The referral reward is currently 100 points and is granted once when a new Telegram user starts the bot with `/start ref_<inviter_id>`.
- The app's referral link uses the bot deep-link format. The bot webhook records the referral and sends the user a Mini App button.
- Mining accrual is calculated by the server when the user requests state; it is capped at the six-hour end time.
- The browser is not trusted. API calls require a fresh, valid Telegram-signed initData payload. This blocks ordinary browsers that do not have valid Telegram Mini App data, but cannot prevent someone from copying/replaying a still-valid signed payload until it expires. For higher assurance, add short-lived server sessions and stricter origin/rate-limit controls.
- `daily` is a daily claim task; it is not a notification permission check, because browsers cannot provide a trustworthy server-side proof of notification permission.

## Setup
1. Install Node.js 20+ and PostgreSQL.
2. Copy `.env.example` to `.env` and fill all values.
3. Set `DATABASE_URL` and `DATABASE_SSL` to match your database provider.
4. Set `BOT_TOKEN` privately from BotFather. `BOT_USERNAME` is the bot username without `@`.
5. Set `WEBAPP_URL` to the HTTPS URL where this app is deployed.
6. Ensure the bot is an administrator in `@gishcoin43`.
7. Install and run:
   ```bash
   npm install
   npm start
   ```
8. Configure Telegram webhook once (replace values; do not commit secrets):
   ```bash
   curl -X POST "https://api.telegram.org/bot$BOT_TOKEN/setWebhook" \
     -d "url=https://YOUR-DOMAIN.example/telegram/webhook" \
     -d "secret_token=$WEBHOOK_SECRET"
   ```
9. In BotFather, configure the Mini App / menu button to open `WEBAPP_URL`. The webhook also sends a Web App button after `/start`.

## Security checklist before real users
- Use HTTPS only.
- Use a strong random `WEBHOOK_SECRET`.
- Restrict CORS (currently no cross-origin API is enabled) and add rate limiting.
- Add monitoring, database backups, abuse controls, and an admin panel.
- Confirm reward policy and referral anti-fraud rules.
- Consider a proper session exchange: validate initData once, issue an HttpOnly Secure SameSite cookie, and stop sending initData on every API request.
- Do not advertise points as cash or a token until token issuance, legal, tax, and custody questions have been resolved.

## Endpoints
- `POST /api/auth` — validate Telegram initData and upsert account.
- `GET /api/me` — account state, points, mining state and referral link.
- `POST /api/mine/start` — start a six-hour mining period.
- `POST /api/tasks/channel` — verify Telegram channel membership and award once.
- `POST /api/tasks/daily` — daily claim, award once.
- `POST /telegram/webhook` — Telegram bot webhook for `/start ref_<id>`.
- `GET /health` — health check.
