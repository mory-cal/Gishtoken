# GishCoin Mini App — production backend starter

This project stores balances, mining state, tasks and referrals in PostgreSQL. Users can open it in a normal browser with a persistent guest account, or authenticate through Telegram Mini App when available.

## Important
- This is a deployable starter, not a live service. It cannot become public until you deploy it, configure a real PostgreSQL database, set secrets, and configure the Telegram bot.
- Never put `BOT_TOKEN` in frontend code or send it in chat.
- The Telegram bot must be an administrator of the channel so `getChatMember` can verify membership.
- The referral reward is currently 100 points and is granted once when a new Telegram user starts the bot with `/start ref_<inviter_id>`.
- The app's referral link uses the bot deep-link format. The bot webhook records the referral and sends the user a Mini App button.
- Mining accrual is calculated by the server when the user requests state; it is capped at the six-hour end time.
- Browser visitors receive a random server-side guest account with a 180-day HttpOnly session cookie. Telegram Mini App users continue to authenticate with signed `initData`. Guest accounts are not automatically linked to a Telegram identity; clearing cookies or changing browser/device can make a guest account inaccessible. Add account recovery/linking before treating points as valuable.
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
- `POST /api/auth` — validate Telegram initData or create a persistent browser guest session.
- `GET /api/me` — account state, points, mining state and referral link.
- `POST /api/mine/start` — start a six-hour mining period.
- `POST /api/tasks/channel` — verify Telegram channel membership and award once.
- `POST /api/tasks/daily` — daily claim, award once.
- `POST /telegram/webhook` — Telegram bot webhook for `/start ref_<id>`.
- `GET /health` — health check.
\n\n## Browser access\n- Normal browsers are now allowed. The first visit creates a guest account in PostgreSQL.\n- Keep HTTPS enabled in production so the session cookie is secure.\n- Guest accounts are tied to the browser session and are not recoverable across devices unless an account-linking/recovery feature is added.\n- Channel membership rewards still require Telegram identity and cannot be verified for guest-only accounts.\n