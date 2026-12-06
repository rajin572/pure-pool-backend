# Pure Pool Backend

Node.js / Express / MongoDB API for the Pure Pool customer website and app, technician app and Back Office dashboard. 160 endpoints, Socket.IO real-time events and a background worker for scheduling and housekeeping.

## Run locally

```powershell
npm install
npm run dev
```

`npm run dev` / `npm start` run setup first: it validates the environment, checks MongoDB transaction support (replica set or Atlas is required), creates the configured admin if missing and seeds the Back Office defaults from the design (Essential/Pro/Elite plans, parts, chemicals with units, equipment types and brands, water ranges, visit checklist). Existing values are never overwritten.

Admin login: `ADMIN_EMAIL` / `ADMIN_PASSWORD` in `.env` (generated into `.env` when empty, never printed). Health: `GET /health`.

Copy `.env.example` to `.env` for a new environment. `CORS_ORIGINS` must list every frontend origin (the Netlify dashboard and the Vercel website are already included).

## Documentation

| File | Contents |
| --- | --- |
| [docs/API_IMPLEMENTATION_GUIDE.md](docs/API_IMPLEMENTATION_GUIDE.md) | Every screen (Back Office, client web/app, technician app) mapped to its endpoints, real-time events, main sequences, full route list |
| [docs/BUSINESS_RULES.md](docs/BUSINESS_RULES.md) | Lifecycle and designer rules as implemented, values awaiting client confirmation |
| [docs/AUTOMATION_CHECK.md](docs/AUTOMATION_CHECK.md) | What runs automatically and what stays manual |
| [docs/VALIDATION_AND_GAPS.md](docs/VALIDATION_AND_GAPS.md) | Verification results and remaining work |
| [docs/CLIENT_DECISIONS_AND_CHANGELOG.md](docs/CLIENT_DECISIONS_AND_CHANGELOG.md) | Change history |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Code structure |
| [postman/README.md](postman/README.md) | Postman collection guide and test flows |

## Business policies

The client's decisions of 19 November 2026 are the defaults (maintenance term from the contract start, one free extra visit per contract year, chemicals above the allowance charged to the customer, Back Office verification of pool corrections, 50 % + 50 % repairs with mandatory signature). Only the chemical allowance formula is still unconfirmed. See them with `GET /api/v1/settings/policies`; an ADMIN changes them with `PUT /api/v1/settings/:key` — no code change or restart needed.

## Background worker

Runs inside the API process (startup + every 60 s), coordinated with database leases:

- generates upcoming weekly/fortnightly maintenance visits,
- assigns technicians (availability, capacity, workload, distance; leftovers stay in the manual queue),
- hourly housekeeping: expires quotes and contracts, renewal reminders, overdue invoice notices.

Switch parts off with `AUTO_ASSIGN_CRON_ENABLED`, `AUTO_VISIT_GENERATION_ENABLED`, `AUTO_HOUSEKEEPING_ENABLED`.

## Integrations

- **Uploads**: `STORAGE_DRIVER=cloudinary` with Cloudinary keys (local disk only in development).
- **Stripe**: `STRIPE_SECRET_KEY` for payment intents; set `STRIPE_WEBHOOK_SECRET` and point Stripe to `POST /api/v1/webhooks/stripe` to confirm card payments. "Mark as paid" covers offline payments.
- **Email (SMTP)**: verification and reset codes, invitations, invoice and quote notices. Without SMTP in development, codes are printed in the API console.
- **AI support chat**: `OPENAI_API_KEY`, `OPENAI_MODEL`.

## Commands

```powershell
npm run setup             # Safe to rerun; admin + design defaults
npm run doctor            # Environment and integration status
npm run doctor:providers  # Read-only SMTP/Stripe/AI checks
npm run smoke             # Starts the API on the configured DB, read-only checks of 21 screens
npm test                  # 78 tests on an isolated in-memory MongoDB replica set
npm run check             # JavaScript syntax
npm run format            # Prettier
```
