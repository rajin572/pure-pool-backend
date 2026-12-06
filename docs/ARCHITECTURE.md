# Compact backend structure

Related features share files. The project uses MVC plus services: JSON is the response view, controllers handle HTTP, services implement business rules and models describe stored data.

| Feature files | Includes |
| --- | --- |
| auth | Login/tokens, staff invitations and technician profiles |
| customers | Customer details, signup review, properties and leads |
| pools | Pools, corrections, equipment and documents |
| catalog | Plans and service/parts/chemical catalogs |
| sales | Quotes, acceptance, signatures and contracts |
| billing | Invoices, payments/webhooks and pending charges/extra entitlements |
| visits | Visits, scheduling, technician actions and reports |
| requests | Service requests and incidents |
| support | Conversations, AI support, uploads and notifications |
| admin | Settings, audits, dashboard and health |

Each feature has one `*.controller.js`, `*.service.js` and `*.routes.js`. Public and protected routes live in the same feature file where needed; `routes/index.js` mounts public routers before authentication and protected routers afterward.

## Models

Nine files group 29 Mongoose definitions (CustomerNote and Counter were added to accounts/admin):

- `accounts.model.js`: users, signup applications, technician profiles, leads.
- `pools.model.js`: properties, pools, equipment, corrections, documents.
- `catalog.model.js`: plans and catalog items.
- `visits.model.js`: schedules, visits and reports.
- `requests.model.js`: service requests and incidents.
- `sales.model.js`: quotes and contracts.
- `billing.model.js`: invoices, payments, extra-visit entitlements and pending charges.
- `support.model.js`: conversations, messages and notifications.
- `admin.model.js`: audit logs and settings.

`models/index.js` preserves named imports. Collections, references, field definitions and indexes are unchanged; this grouping needs no database migration. Embedding invoices, audit history or reports into unrelated documents would change data relationships and has deliberately not been done.

## Shared code

- `services/shared/`: access checks, paginated reads and audit/notification persistence.
- `services/providers/`: SMTP and Stripe adapters.
- `activation.service.js`, `scheduling.service.js`, `settlement.service.js`: shared transactional workflows.
- `utils/api-response.js`: common success/error payloads.
- `errors/app-error.js`: business errors and Mongoose/Zod/Multer normalization.
- `utils/controller.js`: thin controller adapter. Services receive plain context data, not Express request/response objects, and return `{data, created?, meta?}`.

## Setup and checks

`npm run dev` or `npm start` automatically invokes `scripts/setup.js`. Existing admin accounts and catalog records are preserved. Missing local JWT secrets/admin password can be generated into `.env`; SMTP host/from can be completed for a configured Gmail account. A `30d` refresh setting is normalized to `30` days. External provider secrets are never invented.

`npm run doctor:providers` checks SMTP auth, a read-only Stripe balance request and AI model metadata. It sends no email, charges no payment and generates no AI completion. `npm run smoke` starts a temporary real server, signs into the configured admin and checks dashboard/catalog reads.

The tests preserve the original model snapshot and complete Postman route inventory, verify the public authentication boundary, and run isolated MongoDB/HTTP regression scenarios. Formatting is controlled by `.prettierrc.json` and `npm run format`.


Postman is organized by API use rather than mirroring source files: Authentication and User are separate top-level folders; Team groups staff/technicians; resource workflows have meaningful subfolders. Request labels describe actions, and route-inventory checks now inspect method/URL independently of labels. See ../postman/README.md.


## Shared business helpers (18 November 2026)

- `services/shared/policy.js` — commercial policies with designer defaults, validation and merge with stored settings.
- `services/shared/sequence.js` — atomic yearly numbers (INV/QT/CT/SR/EM) and employee codes.
- `services/shared/water.js` — water ranges and GOOD/WARNING/BAD evaluation.
- `services/shared/activity.js` — audit, notifications, office alerts and Socket.IO emission.
- `services/housekeeping.service.js` — quote/contract expiry, renewal reminders, overdue invoices.
- `middleware/account-status.js` — limits pending customers to onboarding.
- `utils/pdf.js` + `createFileController` — PDF downloads.
