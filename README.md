# GishCoin Telegram Mini App — server-backed v2

This version uses Telegram's signed Mini App `initData` as the only account identity. Every Telegram user is keyed by their numeric Telegram ID (`BIGINT`) in PostgreSQL. There is no client-created guest ID and no browser-local balance.

## What is implemented

- Telegram `initData` HMAC validation on the server for every authenticated API request.
- PostgreSQL persistence for users, points, mining state, task claims and referrals.
- Six-hour mining calculated and settled by the server (2 points per 10 seconds, capped at the end time).
- Channel membership checked with Telegram `getChatMember` before the 40-point task is awarded. The bot must be an administrator in the channel.
- Daily claim of 10 points, once per UTC day.
- Referral deep links in the format `https://t.me/Gishcoin43bot?start=ref_<TELEGRAM_USER_ID>`.
- Referral attribution happens in the bot `/start` webhook, not from a query parameter trusted by the browser. The new user is attributed once; self-referrals are rejected; inviter receives 100 points once.
- Telegram bot responds to `/start` with a Mini App launch button.
- Basic security headers, API rate limits, webhook secret validation, database health check.

## Important production limitation

This is a deployable application package, not a live service. It becomes operational only after you deploy the Node.js server, create a PostgreSQL database, set the private environment variables, configure the Telegram webhook, and set the Mini App URL in BotFather. GitHub Pages cannot run the Node.js API or PostgreSQL-backed logic; use a Node host such as Render for the combined app and API.

Points are in-app points only. This package does not issue a cryptocurrency token, provide withdrawals, or connect a wallet. Do not promise monetary value or list points as a tradable asset.

## Deploy using GitHub + Render + PostgreSQL

1. Upload the contents of this folder to the root of your `Gishtoken` GitHub repository. The `public/index.html` file is served by the Node server.
2. Create a PostgreSQL database with a provider such as Neon or Render Postgres. Copy its connection string.
3. In Render, create a new Web Service from the GitHub repository. Runtime: Node. Build command: `npm install`. Start command: `npm start`. Health check path: `/health`.
4. Add the environment variables from `.env.example` in the Render service settings. Set `DATABASE_URL`, `BOT_TOKEN`, `WEBAPP_URL`, and `WEBHOOK_SECRET` privately. `WEBAPP_URL` must be the final HTTPS URL of the Render service, ending in `/`.
5. Keep `BOT_TOKEN` only in Render environment variables. Never put it in `public/`, GitHub, screenshots, or chat messages.
6. Add the bot as an administrator of `@gishcoin43` with permission to view members. Without this, the channel task cannot be verified.
7. After deployment, set the Telegram webhook from a trusted terminal. Replace the placeholders; do not paste your bot token into public files:

   ```bash
   curl -X POST "https://api.telegram.org/bot$BOT_TOKEN/setWebhook" \
     -d "url=$WEBAPP_URL/telegram/webhook" \
     -d "secret_token=$WEBHOOK_SECRET"
   ```

   The webhook URL must point to the deployed service. `WEBHOOK_SECRET` must match the value configured in Render.
8. In BotFather, configure the bot's Mini App / menu button to open the same `WEBAPP_URL`. The bot also sends a Web App button after `/start`.
9. Test `/health`, then open `@Gishcoin43bot` in Telegram and press Start. The app must be opened inside Telegram; direct browser access is intentionally not authenticated.

## Referral flow

A user's invite link is created server-side from their verified Telegram ID:

`https://t.me/Gishcoin43bot?start=ref_123456789`

When a new user opens that link and presses Start, Telegram sends `/start ref_123456789` to the webhook. The server verifies the webhook secret, creates/updates the Telegram user, and records the referral in a transaction. The database unique key prevents a second inviter from being attached to the same invited account. The inviter reward is applied only when the referral row is first inserted.

## API

- `POST /api/auth` — validates signed Mini App `initData` and returns Telegram account identity.
- `GET /api/me` — current balance, mining state, task state, referral count and personal invite link.
- `POST /api/mine/start` — starts one six-hour mining period.
- `POST /api/tasks/channel` — verifies channel membership with Telegram, then awards once.
- `POST /api/tasks/daily` — awards one daily claim per UTC date.
- `POST /telegram/webhook` — handles Telegram `/start` and referral payloads.
- `GET /health` — checks database connectivity.

All authenticated API requests must include the raw `Telegram.WebApp.initData` in `X-Telegram-Init-Data`. The server validates the HMAC; the numeric ID sent by the frontend is never trusted.

## Before public launch

- Review the point and referral reward policy, rate limits and abuse monitoring.
- Configure database backups and monitoring.
- Test Telegram auth, membership checks and referrals with separate Telegram accounts.
- Add an admin/support workflow and a privacy policy.
- If points are ever intended to have cash/token value, obtain appropriate legal, tax and security review before promising or enabling conversion.
