# Verification and remaining gaps — 18 November 2026

## Verified

- `npm test`: 78 tests pass (isolated MongoDB replica set; no real data touched), including the full design lifecycle in `tests/design-flows.test.js`.
- `npm run smoke`: live API against the configured MongoDB — health, admin login, dashboard, catalog and 21 Back Office list screens return 200 (read-only; background jobs disabled).
- `npm run check` and Prettier formatting pass. Postman covers all 148 routes (checked by test).

## Remaining work / decisions

1. **Client confirmations** listed in BUSINESS_RULES.md (thresholds and allowances run on designer defaults).
2. **Stripe webhook secret** (`STRIPE_WEBHOOK_SECRET`) is still empty; card payments are confirmed only after it is set. "Mark as paid" works.
3. **Rotate credentials**: the previous `.env.example` contained the MongoDB password, Stripe test key, OpenAI key and Gmail app password. They were removed from the example file but should be rotated because the file may have been shared.
4. **Push notifications** to mobile devices are not wired (in-app + Socket.IO + email only). Store device tokens when a push provider is chosen.
5. **E-signature** is consent metadata (name, title, time, IP), not a qualified e-signature provider.
6. **PDFs** are generated without a template engine (plain A4 layout). Replace with branded templates if required.
7. **Route optimisation** is nearest-neighbour; travel-time optimisation is Phase 2. Distances need `Property.location` (lat/lng) — send it from the address picker.
8. Website shows monthly prices; the business model is annual plans (Essential €880 / Pro €2,640 / Elite €4,400). Align the website copy with the client.
9. `/contact`, `/contracts-renewals`, `/equipment-manuals-warranties` pages are not built on the client website yet; the APIs exist (`POST /public/leads`, `GET /contracts`, `GET /documents`).

---

Previous notes (16–17 November) follow for history.

# Verification and remaining gaps — 16 November 2026

## Verified locally

- Dependency installation and application imports succeed on Node 22.17.0. package-lock.json records resolved versions.
- npm run check passes. npm test passes 63 tests, including isolated HTTP, worker and transactional scheduling scenarios, with no skipped tests.
- Runtime tests start their own MongoDB replica set. They do not read or modify the application's database.
- Coverage includes installation quote/signature/payment/completion, concurrent manual payments, renewal retries, refresh rotation/logout, tenant/chat permissions, invalid inputs, quote-specific repair balance, recurrence, shift end, overlap and concurrent assignment.
- Stripe signatures and settlement checks are tested with locally generated test signatures, without hosted Stripe API calls or actual money movement.
- File signatures and Madrid DST conversions have focused tests. Postman JSON and endpoint inventory checks pass.
- npm audit --omit=dev reports 0 known vulnerabilities for the installed production dependency tree. Nodemailer, Zod and OpenAI SDK were updated; provider calls need account-level acceptance testing.

## Deployment and integration requirements

1. MongoDB replica set is required for payment settlement, physical installation activation and technician assignment transactions. A standalone MongoDB is insufficient. Check existing data for duplicate contract quote references before applying the new unique index.
2. Test real frontend payloads. Workflow schemas now reject unknown fields, invalid dates and invalid approval booleans. Local upload URLs are supported for evidence. Only development serves local uploads; configure Cloudinary elsewhere.
3. Test Stripe PaymentIntent creation, SMTP, Cloudinary, AI replies and Socket.IO with actual configurations. The local environment has now been checked with read-only SMTP, Stripe and AI requests. No email, payment or AI completion was generated. Cloudinary credentials and the application upload flow have since passed verification. Stripe webhook signing secret remains missing.
4. Payment/installation persistence has transactional guards and retryable activation; notifications and audit delivery have no durable outbox. Quote/report/correction/extra-entitlement workflows need broader fault-injection and concurrency tests. Reconcile historical duplicate invoices and partial workflows before migration.
5. Private media delivery, malware scanning and provider-grade signature/PDF implementation remain open. Header validation alone is not full file sanitization. Current signatures are recorded consent metadata.
6. Refunds/disputes, partial payments, travel-time optimization, offline stock/media synchronization, future recurring billing and deployment observability/backup procedures remain separate work.

## Business decisions still required

- Client sign-off for maintenance beginning at physical completion, extra-visit allowance, chemical allowance, sensitive pool corrections and repair billing thresholds. Approval flags remain off by default.
- Extra-visit entitlement is an explicit office action, not an automatic completion hook. Cancellation/no-show/reset rules are unspecified.
- Chemical allowances must be centrally configured with matching units; no pool-volume formula was supplied.
- CUSTOM recurrence is rejected; WEEKLY/FORTNIGHTLY are supported. Weekly recurrence does not guarantee exactly 52 visits; an annual commercial visit cap needs an agreed allocation/cancellation policy.
- Multi-pool contracts, automatic expiry/revocation and full timezone/travel-window acceptance criteria remain undefined or incomplete.

This audit improves and tests the supplied backend. It does not certify every production path as error-free.


The subsequent MVC refactor is documented in ARCHITECTURE.md. Model definitions, collection names and indexes match the pre-refactor snapshot; all 99 extracted business action bodies were compared with the original syntax trees. This structural change introduces no database migration or new business policy.


Compact setup update (17 November 2026): feature files are grouped into 10 modules and model definitions into 9 files. The existing 27 model schemas and all 98 Postman endpoints remain. Actual configured MongoDB replica set, admin login, dashboard and catalog were tested using npm run smoke. SMTP authentication, Stripe credentials and AI model metadata access passed read-only provider checks. See README.md for one-command development startup and missing Cloudinary/webhook settings.


18 November 2026: AUTO_ASSIGN_CRON_ENABLED is now wired to a real startup/interval worker and enabled locally. Tests cover actual server startup, interval ticks, shutdown, disabled state, retry, capacity/shift constraints, lease contention, batch progress and protection against overwriting a manual assignment. Postman sample visit dates are relative rather than fixed in 2027. Cloudinary application upload succeeded and the generated asset was deleted. Stripe event settlement still requires STRIPE_WEBHOOK_SECRET.


Automation review: rolling recurring-visit generation, live weekly route views, transactional report publication, office review notifications, and active-schedule uniqueness have been added and regression-tested. See AUTOMATION_CHECK.md for verified automatic actions and intentional manual steps. The new unique Schedule index was checked against current data (zero duplicate active pool/contract schedules). Hosted Stripe webhook verification still awaits STRIPE_WEBHOOK_SECRET.
