# MailPulse — Multi-Gmail IMAP Hub

> **Official Repository:** [github.com/DevEch0/mailpulse](https://github.com/DevEch0/mailpulse) · **Developer:** [DevEch0](https://github.com/DevEch0)

MailPulse is an open-source, self-hosted, multi-account Gmail inbox dashboard built with **Bun**, **Express**, **EJS (SSR)**, **Socket.IO**, **ImapFlow**, **Mailparser**, **MongoDB** (single-collection JSON store), **Alpine.js**, and **Tailwind CSS v4**.

It gives you a fast, dark glassmorphic workspace optimised for mobile, tablet, laptop, and desktop screens—allowing you to manage multiple Gmail accounts from one admin login, inspect the latest 3 emails per account, scroll up to load older history in chunks of 10, view **All Mails** merged across every mailbox, search cached or live IMAP messages, and copy detected OTP codes in one click.

---

## Features

- **Admin Login with Persistent Sessions**
  - Short-lived in-memory **access token** (15 min) paired with a **30-day rotating `HttpOnly` refresh cookie**.
  - Reloading the browser automatically restores your session via `/api/auth/refresh` without forcing repeated sign-ins.
  - First-run inline admin setup when `ADMIN_PASSWORD` is unset, or fixed credentials via environment variables.
  - Changing your admin password revokes all active access and refresh tokens across every device.
- **Multi-Account Gmail Management**
  - Add unlimited Gmail (or compatible IMAP) accounts using Google App Passwords.
  - Update labels, accent colors, IMAP host/port, or replace stored App Passwords anytime.
  - App Passwords are encrypted at rest with **AES-256-GCM** and are never sent back to the browser.
  - Built-in **Test IMAP** action with clear human-readable diagnostics.
- **Smart Email Feed**
  - Opens straight to the **latest 3 emails** per account.
  - **Scroll up** (or click the top history bar) to load **10 older emails** chunk by chunk while preserving scroll position.
  - **All Mails** view merges the latest 3 emails from every saved account in chronological order.
  - Filter tabs: **All**, **Unread**, **Starred**.
- **Search, OTP Helper & Sandboxed Reader**
  - Instant search across indexed subjects, senders, text, and account addresses, plus an optional **Search IMAP Live** trigger.
  - Automatic 4–8 digit OTP / verification code detection with one-click copy.
  - Safe HTML email rendering inside a strict sandboxed `<iframe>` (`sandbox=""` + CSP meta tag) with a **Plain Text** toggle and attachment size list.
- **Real-Time Updates via Socket.IO**
  - Authenticated WebSocket channel streams sync starts, multi-account progress bars, new-mail alerts, read/star toggles, and deletions live.
- **MongoDB Atlas Free Tier (M0) & Gmail Rate-Limit Protection**
  - Single-collection JSON storage (`mail_vault`) with compound indexes, TTL auto-expiry, projections, capped body sizes, and automatic per-account message pruning.
  - Built-in per-account sync mutex, cooldowns, and staggered `Refresh All` requests to protect Gmail IMAP limits.
- **Responsive Dark Glassmorphic UI**
  - Frosted glass surfaces with ambient cyan/indigo/emerald lighting.
  - Persistent sidebar on desktop (`>= 1024px`), collapsible drawer + bottom tab navbar (`All`, `Accounts`, `Search`, `Add`) on mobile/tablet.
  - Keyboard shortcuts: `/` focus search, `R` refresh active mailbox, `Esc` close reader/modals.

---

## Tech Stack

| Layer | Technology |
| --- | --- |
| Runtime | [Bun](https://bun.sh/) (`>= 1.1` recommended) |
| Backend Framework | Express 4 (CommonJS `require()`) |
| Server-Side Rendering | EJS |
| Real-Time Sync | Socket.IO 4 |
| IMAP & Parsing | `imapflow` + `mailparser` |
| Database | MongoDB (single collection) with automatic in-memory fallback |
| Frontend Interactivity | Alpine.js (served locally from `node_modules`) |
| Styling | Tailwind CSS v4 (`@tailwindcss/cli`) |
| HTML Sanitization | `sanitize-html` |
| Unit Tests | `node:test` + `tsx` |

---

## Project Structure

```text
.
├── server.js                  # Express + Socket.IO + auth + API routes + rate-limit guards
├── run.sh                     # One-command build, type-check, test, and start script
├── .env.example               # Environment variable template (never commit .env)
├── package.json
├── public/
│   ├── css/styles.css         # Compiled Tailwind CSS v4 output
│   └── js/app.js              # Alpine.js frontend state, refresh-token flow, Socket.IO client
├── src/
│   ├── styles/input.css       # Tailwind v4 source & dark glassmorphic utilities
│   └── lib/
│       ├── crypto.js          # scrypt password hashing, AES-256-GCM encryption, token helpers
│       ├── db.js              # Single-collection MongoDB / in-memory adapter (M0-tuned)
│       ├── imap-service.js    # ImapFlow + Mailparser client with DNS SSRF checks & body caps
│       ├── mail-utils.js      # Validation, OTP extraction, HTML sanitizer, pagination helpers
│       └── mail-core.test.ts  # Unit tests for crypto, sanitization, SSRF, DB, and pagination
└── views/
    ├── index.ejs              # Main responsive auth & dashboard template
    └── partials/
        ├── head.ejs           # Fonts, stylesheet, ambient lighting backdrop, safe state hydration
        ├── modals.ejs         # Add/Edit Gmail Account, Settings, and delete confirmation dialogs
        └── footer.ejs         # Socket.IO client, app.js, local Alpine.js script
```

---

## Prerequisites

1. **Bun** (`1.1+`) — install from [https://bun.sh](https://bun.sh):
   ```bash
   curl -fsSL https://bun.sh/install | bash
   ```
   Verify installation:
   ```bash
   bun --version
   ```
2. **Git** — to clone the repository.
3. **MongoDB Atlas Free Account (M0)** *(recommended for persistence)* — or a local MongoDB instance. *(If omitted, MailPulse automatically runs using an in-memory single-collection store.)*
4. **Gmail Account(s)** with **2-Step Verification** enabled so you can create a **16-character Google App Password**.

---

## Step-by-Step Local Setup

### 1. Clone the repository

```bash
git clone https://github.com/DevEch0/mailpulse.git
cd mailpulse
```

### 2. Install dependencies

```bash
bun install
```

### 3. Create your `.env` file

Copy `.env.example` to `.env`:

```bash
cp .env.example .env
```

> **Never commit `.env` to GitHub.** It is already ignored via `.gitignore`.

### 4. Generate a `CREDENTIALS_KEY`

`CREDENTIALS_KEY` is the master secret used to encrypt your saved Gmail App Passwords (AES-256-GCM) before storing them in MongoDB.

Generate a strong 64-character hex key using either command:

```bash
# Using OpenSSL
openssl rand -hex 32

# Or using Bun
bun -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Paste the output into `.env`:

```env
CREDENTIALS_KEY=your_64_hex_character_key_here
```

> **Important:** Keep a backup of your `CREDENTIALS_KEY`. If you change or lose it later, previously saved Gmail App Passwords cannot be decrypted and must be re-entered in the Edit Account modal.

### 5. Set up MongoDB Atlas Free Tier (M0)

Follow these exact steps to get a free cloud MongoDB database:

1. Sign up or log in at [https://www.mongodb.com/atlas](https://www.mongodb.com/atlas).
2. Click **Create** / **Build a Database** → choose **M0 FREE** → select the cloud region closest to you → click **Create Deployment**.
3. Under **Database Access**, create a database user with a strong password and **Read and write to any database** (or scope strictly to the `mailpulse` database).
4. Under **Network Access**, add your current IP address (or `0.0.0.0/0` only for temporary testing—prefer your exact IP for production).
5. Return to **Database** → click **Connect** → choose **Drivers** → select **Node.js**.
6. Copy the connection string (`mongodb+srv://...`), replace `<username>` and `<password>` with your database user credentials (URL-encode special characters like `@`, `#`, `:`, `/` in passwords).
7. Paste it into `.env`:
   ```env
   MONGODB_URI=mongodb+srv://<username>:<password>@cluster0.xxxxx.mongodb.net/mailpulse?retryWrites=true&w=majority
   MONGODB_DB_NAME=mailpulse
   MONGODB_COLLECTION=mail_vault
   ```

### 6. Set up Admin Credentials (Optional)

You have two options:

- **Option A — Fixed credentials via `.env` (recommended for servers):**
  ```env
  ADMIN_ID=admin
  ADMIN_PASSWORD=use-a-long-random-password-here
  ```
- **Option B — First-run setup UI:**
  Leave `ADMIN_ID` and `ADMIN_PASSWORD` blank in `.env`. On your first visit to `http://localhost:3000`, MailPulse displays a one-time **Create Admin Account** screen. Once claimed, that setup form locks itself permanently.

### 7. Start the application

You can launch everything with the included helper script:

```bash
chmod +x run.sh
./run.sh
```

`run.sh` automatically checks `node_modules`, builds minified Tailwind CSS, runs type-checking (`tsc --noEmit`), executes the unit test suite, and starts the Bun server on `http://localhost:3000`.

To run checks/build without starting the server:

```bash
./run.sh --build-only
```

Or run manually:

```bash
bun run dev
```

Open **[http://localhost:3000](http://localhost:3000)** in your browser.

---

## Step-by-Step Gmail App Password Setup

MailPulse connects to Gmail via standard IMAP (`imap.gmail.com:993`, SSL/TLS). Google blocks regular Gmail passwords for IMAP—you must use an **App Password**:

1. Sign in to your Google Account → **[https://myaccount.google.com/security](https://myaccount.google.com/security)**.
2. Ensure **2-Step Verification** is turned **ON**.
3. Open **[https://myaccount.google.com/apppasswords](https://myaccount.google.com/apppasswords)** (or search **App passwords** inside Google Account settings).
4. Enter a name like `MailPulse` and click **Create**.
5. Copy the **16-character password** (spaces are allowed; MailPulse strips them automatically).
6. In MailPulse dashboard:
   - Click **Add Gmail Account** (or the **+** tab on mobile).
   - Enter your Gmail address, paste the 16-character App Password, and add a display label (e.g., `Work`, `Personal`, `Billing`).
   - Optionally check **Verify IMAP connection & fetch latest 3 emails right now**.
   - Click **Save Account**.

> **Note:** Make sure IMAP is enabled in Gmail (**Settings → See all settings → Forwarding and POP/IMAP → Enable IMAP**).

---

## Environment Variables Reference

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `PORT` | No | `3000` | HTTP + Socket.IO server port. |
| `ADMIN_ID` | No | `admin` (if `ADMIN_PASSWORD` is set) | Fixed admin username overriding first-run setup. |
| `ADMIN_PASSWORD` | No | *(empty)* | Fixed admin password. When empty, first-run setup UI claims the admin account. |
| `MONGODB_URI` | No | *(empty)* | MongoDB connection string. Falls back to in-memory single-collection store if empty. |
| `MONGODB_DB_NAME` | No | `mailpulse` | MongoDB database name. |
| `MONGODB_COLLECTION` | No | `mail_vault` | Single collection holding all JSON documents. |
| `CREDENTIALS_KEY` | Recommended | Ephemeral per-process key | 64-hex-char secret (`openssl rand -hex 32`) for AES-256-GCM App Password encryption. |
| `SYNC_COOLDOWN_MS` | No | `30000` | Minimum interval (ms) between live IMAP syncs per account (minimum `5000`). |
| `MAX_CACHED_MESSAGES_PER_ACCOUNT` | No | `200` | Maximum cached emails kept per account in MongoDB (minimum `30`). |
| `CORS_ORIGINS` | No | *(empty)* | Comma-separated cross-origin allowlist for Express & Socket.IO (e.g., `https://app.example.com,http://localhost:5173`). Leave empty for strict same-origin only; `*` wildcards are rejected. |

---

## External Service Limits & Built-In Protections

### MongoDB Atlas Free Tier (M0)

| Atlas M0 Limit | Typical Quota | How MailPulse Protects You |
| --- | --- | --- |
| Storage (data + indexes) | **512 MB** | Email `text` is capped at **32 KB**, `htmlSafe` at **64 KB**, attachments store **metadata only** (never binary blobs), and each account auto-prunes oldest cached messages beyond `MAX_CACHED_MESSAGES_PER_ACCOUNT` (default `200`). Expired sessions auto-delete via a MongoDB **TTL index**. |
| Concurrent connections | **500** | Uses a tiny pool: `maxPoolSize: 5`, `minPoolSize: 0`, `maxIdleTimeMS: 30000`. |
| Operations/sec & IOPS | **~100 ops/sec** | In-memory read caches for **sessions** (60s), **accounts list** (30s), and **stats** (15s). Batched `bulkWrite` upserts avoid redundant single-doc writes. |
| Network egress & scans | Shared cluster bandwidth | Summary list, `All Mails`, counts, and stats **never fetch `text`/`htmlSafe`** (MongoDB projections `{ text: 0, htmlSafe: 0 }`). All queries hit compound indexes instead of full collection scans. |

### Gmail IMAP Limits

| Gmail IMAP Limit | Typical Quota | How MailPulse Protects You |
| --- | --- | --- |
| Simultaneous connections | **15 per account** | Strict per-account `syncInFlight` lock ensures only **1** IMAP connection opens per account at a time, and every connection logs out cleanly in `finally`. |
| Rapid repeated logins / throttling | Temporary lockout on bursts | Per-account sync cooldown (`SYNC_COOLDOWN_MS`, default **30s**) serves cached results if clicked repeatedly. Live IMAP search has a **15s** cooldown per account. |
| Multi-account refresh burst | Rate-limit risk on parallel bursts | **Refresh All** syncs accounts sequentially with a **400ms stagger delay** between accounts. |
| Daily IMAP download bandwidth | **~2.5 GB/day** | Fetches only the **latest 3** messages on open/refresh and **10 older messages** per scroll-up chunk—never bulk-syncing entire mailboxes. |
| Rate / quota error handling | `OVERQUOTA` / `Too many connections` | Detected explicitly and surfaced as a clear message telling you to wait before retrying. |

---

## Single-Collection JSON Database Schema (`mail_vault`)

Every entity lives in **one** MongoDB collection (`mail_vault`), differentiated by its `type` field and prefixed `_id`:

| Document `type` | `_id` Format | Key Fields |
| --- | --- | --- |
| `admin_config` | `config:admin` | `adminId`, `passwordHash` (`scrypt`), `updatedAt` |
| `session` | `session:<sha256>` | `tokenHash`, `adminId`, `expiresAt`, `expiresAtDate` (TTL indexed) |
| `refresh_token` | `refresh:<sha256>` | `tokenHash`, `adminId`, `rotatedFrom`, `expiresAt`, `expiresAtDate` (TTL indexed) |
| `account` | `account:<id>` | `id`, `email`, `label`, `host`, `port`, `secure`, `encryptedAppPassword`, `color`, `status`, `lastSyncedAt`, `lastError`, `totalMessages` |
| `message` | `message:<accountId>:<uid>` | `accountId`, `accountEmail`, `uid`, `subject`, `fromName`, `fromAddress`, `to`, `date`, `timestamp`, `snippet`, `text` (<=32KB), `htmlSafe` (<=64KB), `attachmentsMeta`, `seen`, `flagged`, `otpCodes` |

**Indexes automatically created on startup:**
- `{ type: 1, accountId: 1, uid: -1 }`
- `{ type: 1, accountId: 1, timestamp: -1 }`
- `{ type: 1, accountId: 1, seen: 1 }`
- `{ type: 1, accountId: 1, flagged: 1 }`
- `{ type: 1, email: 1 }`
- `{ expiresAtDate: 1 }` with `expireAfterSeconds: 0` (MongoDB TTL auto-cleanup)

---

## Authentication Flow (Permanent Login)

1. When you sign in (or complete first-run setup), the server issues:
   - A **15-minute access token** (returned in JSON, kept **only in JS memory** — never `localStorage` or `sessionStorage`).
   - A **30-day refresh token** (set as an `HttpOnly` cookie with `Path=/`, with only its SHA-256 hash stored in MongoDB).
2. On page reload, the frontend silently calls `POST /api/auth/refresh` (with `X-Requested-With: MailPulse`). The server:
   - Validates the hashed refresh token.
   - **Rotates** it (deletes the old hash, issues a brand-new 30-day cookie).
   - Returns a fresh 15-minute access token so you stay logged in seamlessly.
3. While a tab stays open, the client proactively refreshes 2 minutes before expiry and also retries transparently once on any `401` response.
4. Clicking **Sign Out** deletes both tokens server-side and clears the cookie. Changing the admin password revokes all active sessions and refresh tokens across all devices.

> **Local HTTP vs HTTPS note:** Behind HTTPS (`X-Forwarded-Proto: https` or direct TLS), the refresh cookie sets `Secure; SameSite=None; Partitioned`. On plain HTTP (including `http://localhost:3000` and LAN URLs), it automatically switches to `SameSite=Lax` so local logins and reloads always work seamlessly.

---

## API Endpoints

All routes except `/`, `/api/health`, `/api/auth/status`, `/api/auth/setup`, `/api/auth/login`, `/api/auth/refresh`, and `/api/auth/logout` require `Authorization: Bearer <accessToken>`.

| Method | Endpoint | Purpose |
| --- | --- | --- |
| `GET` | `/api/health` | Runtime & DB mode health check |
| `GET` | `/api/auth/status` | Setup state, DB mode, auth status |
| `POST` | `/api/auth/setup` | One-time first-run admin setup |
| `POST` | `/api/auth/login` | Admin sign in (issues access + refresh cookie) |
| `POST` | `/api/auth/refresh` | Rotates refresh cookie & returns fresh access token |
| `POST` | `/api/auth/logout` | Revokes active tokens & clears refresh cookie |
| `POST` | `/api/auth/change-password` | Updates admin credentials & revokes all other sessions |
| `GET` | `/api/accounts` | List saved accounts with unread/indexed counts |
| `POST` | `/api/accounts` | Add a Gmail account (encrypts App Password) |
| `PUT` | `/api/accounts/:id` | Update label, color, IMAP settings, or App Password |
| `DELETE` | `/api/accounts/:id` | Remove account & its cached emails |
| `POST` | `/api/accounts/:id/test` | Verify IMAP connectivity |
| `GET` | `/api/accounts/:id/messages` | Get latest 3 (or cached page before `beforeUid`) |
| `POST` | `/api/accounts/:id/refresh` | Live IMAP fetch of latest 3 (cooldown-protected) |
| `POST` | `/api/accounts/:id/history` | Load 10 older emails (cache-first, then IMAP) |
| `GET` | `/api/mails/all` | Merged latest 3 emails from every saved account |
| `POST` | `/api/mails/refresh-all` | Staggered live sync across all accounts |
| `GET` | `/api/messages/:id` | Full parsed message (sanitized HTML + plain text + attachments) |
| `PATCH` | `/api/messages/:id` | Toggle `seen` (read/unread) or `flagged` (starred) |
| `DELETE` | `/api/messages/:id` | Delete cached message from DB |
| `GET` | `/api/search?q=&accountId=&live=0\|1` | Search cached index (or trigger cooldown-protected live IMAP search) |
| `GET` | `/api/stats` | Cached account, message, unread, and starred counts |

---

## npm / Bun Scripts

| Command | Description |
| --- | --- |
| `./run.sh` | Install deps (if missing), build CSS, lint, run tests, start server |
| `./run.sh --build-only` | Build Tailwind CSS, run `tsc --noEmit`, run unit tests |
| `bun run dev` | Build CSS and run `server.js` with Bun |
| `bun run start` | Start `server.js` directly with Bun |
| `bun run build:css` | Compile and minify Tailwind CSS v4 to `public/css/styles.css` |
| `bun run lint` | Run TypeScript type check (`tsc --noEmit`) |
| `./node_modules/.bin/tsx --test src/lib/mail-core.test.ts` | Run unit tests (crypto, OTP, sanitizer, SSRF, DB, pagination) |

---

## Security Highlights

- **Passwords & Credentials:** Admin passwords hashed with `scrypt` + random salt; Gmail App Passwords encrypted with **AES-256-GCM** and never returned by APIs.
- **No `localStorage` Secrets:** Access tokens live strictly in memory; refresh tokens use `HttpOnly` cookies verified against SHA-256 hashes in the database.
- **CORS & CSRF Protection:** Express and Socket.IO enforce a strict `CORS_ORIGINS` allowlist (same-origin only by default, wildcard `*` rejected with credentials, `403` on disallowed preflights, `Vary: Origin` header set). Cookie-based auth routes verify same-origin / allowlisted origins or `X-Requested-With`. Login, setup, and password-change endpoints enforce sliding-window IP rate limits (`10 attempts / 15 min`).
- **SSRF Protection:** Custom IMAP hosts are validated syntactically and resolved via DNS before connecting—blocking `localhost`, `.local`, `.internal`, IPv4/IPv6 loopback, RFC1918 private, CGNAT, and cloud metadata (`169.254.169.254`) addresses. Only IMAP ports `993` and `143` are permitted.
- **Safe Email Rendering:** HTML emails are sanitized server-side with `sanitize-html` and isolated in a `<iframe sandbox="">` with a strict `Content-Security-Policy` meta tag.
- **Safe State Hydration:** Server-injected JSON escapes `<`, `>`, `&`, and line separators to prevent `<script>` tag breakouts.
- **Dependency Hygiene:** Run `bun audit` regularly before deploying.

---

## Troubleshooting

| Issue | Fix |
| --- | --- |
| **"Authentication failed. Use a valid 16-character Google App Password"** | Enable 2-Step Verification on Google Account, generate a new App Password, and paste it via **Edit Password**. |
| **"Stored app password could not be decrypted"** | `CREDENTIALS_KEY` changed or was unset across restarts. Set a permanent `CREDENTIALS_KEY` in `.env`, then re-enter the account's App Password. |
| **MongoDB falls back to `In-Memory JSON DB`** | Check `MONGODB_URI`, confirm your IP is allowlisted in Atlas **Network Access**, and URL-encode special characters in the DB password. |
| **Login asks again after restarting server** | Make sure `MONGODB_URI` is configured so refresh tokens persist across restarts. In in-memory mode, restarts clear tokens. |
| **"Gmail IMAP rate or connection limit reached"** | Wait 1–2 minutes. Avoid closing/reopening multiple mail clients connected to the same Gmail account simultaneously. |
| **Mobile styles missing after editing EJS/JS** | Rebuild Tailwind CSS with `bun run build:css` (or restart with `./run.sh`). |

---

## Keyboard Shortcuts

- `/` — Focus search bar
- `R` — Refresh active account or **All Mails**
- `Esc` — Close email reader, drawer, or modal

---

## Credits & Support

- **Developer:** **DevEch0** — [github.com/DevEch0](https://github.com/DevEch0)
- **Official Repository:** [github.com/DevEch0/mailpulse](https://github.com/DevEch0/mailpulse)

This project is open source and anyone is free to clone, run, and use it locally for personal use. **To support the developer, please do not remove the developer credit (`Developer: DevEch0 (github.com/DevEch0)`) or the official GitHub repository links from the UI or documentation.**

---

## License

Released under the **MIT License** — see the [`LICENSE`](./LICENSE) file for details. Copyright (c) 2026 **DevEch0** ([github.com/DevEch0](https://github.com/DevEch0)). You are free to use, modify, self-host, and share this project for personal use (please retain attribution to the developer).
