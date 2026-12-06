# Automation — what happens automatically (18 November 2026)

The API process runs one background worker (startup + every `AUTO_ASSIGN_INTERVAL_SECONDS`). Database leases make it safe to run several API instances.

| Automation | Trigger | Result |
| --- | --- | --- |
| Recurring visit generation | Worker, each active schedule hourly | Fills `VISIT_GENERATION_HORIZON_DAYS` (35) of weekly/fortnightly maintenance visits; never duplicates |
| Technician auto-assignment | Worker every minute; "Auto-assign all"; New job with `autoAssign`; request assign without technician | Availability → capacity → workload → distance. Failures stay in the manual queue with a reason |
| Primary technician | Visit generation | Recurring visits go to the pool's technician when available |
| Installation quote | Sign-up approved | INSTALLATION quote created per approved pool (Quotes to price) |
| Contract | Installation quote accepted | Contract with locked price, plan snapshot and visits/year |
| Invoice | Contract signed / repair quote accepted / repair report approved | Sequential `INV-YYYY-NNNN`; repair deposit and balance per policy |
| Installation job | Installation invoice paid | Job booked on the quote's start date; worker assigns it |
| Maintenance start | Technician completes installation | 12-month term, schedule (preferred day or installation weekday), all visits for the term |
| Repair job | Repair invoice issued (full) or deposit paid | REPAIR visit on the quote's start date, offered first to the technician who raised it |
| Report flags | Report submitted | Out-of-range readings, few photos, short visit, copied readings, chemical excess |
| Chemical excess | Report submitted above allowance | Pending charge for review (never an invoice) |
| Free extra visit | EXTRA/EMERGENCY report approved | Allowance consumed, or pending charge when used up |
| Request / incident closure | Report approved | Linked request DONE; incident shown as being handled when its job is assigned |
| Customer notifications | EN_ROUTE, report approved, quote sent, invoice issued, payment, request assigned | In-app notification + Socket.IO `notification:new`; email where configured |
| Office alerts | New request, emergency, quote to price, sign-up submitted, pool correction, accepted/declined quote, contract signed, automation failures | Notification to every office user + `office:alert` |
| Quote expiry | Housekeeping (hourly) | SENT quotes past "valid until" → EXPIRED |
| Contract expiry | Housekeeping | ACTIVE contracts past end → EXPIRED; maintenance and schedules stop unless another contract covers the pool |
| Renewal reminder | Housekeeping, 30 days before end | Office "prepare the renewal" + customer notice (renewal stays manual in V1) |
| Overdue invoices | Housekeeping | Customer notified/emailed once, OVERDUE event on the invoice, office summary |

Intentional manual steps: sign-up approval, quote pricing, sending quotes, contract signature, offline payment confirmation, report approval, correction approval, pending-charge approval/invoicing, incident sorting, renewal creation.

## Configuration

```dotenv
AUTO_ASSIGN_CRON_ENABLED=true
AUTO_ASSIGN_INTERVAL_SECONDS=60
AUTO_ASSIGN_HORIZON_DAYS=7
AUTO_ASSIGN_BATCH_SIZE=50
AUTO_VISIT_GENERATION_ENABLED=true
VISIT_GENERATION_HORIZON_DAYS=35
VISIT_GENERATION_INTERVAL_SECONDS=3600
VISIT_GENERATION_BATCH_SIZE=25
AUTO_HOUSEKEEPING_ENABLED=true
HOUSEKEEPING_INTERVAL_SECONDS=3600
```

`npm run smoke` disables all three jobs so it never changes real data.

## Verification

`tests/design-flows.test.js` runs the whole lifecycle against an isolated MongoDB replica set: registration code, pool wizard, approval → automatic quote, price/send/accept/sign/pay → automatic installation job, technician suggestions and auto-assign, visit flow with draft, correction split, report flags, installation completion → schedule with the same technician, customer pool settings, request → free extra visit, chemical excess → pending charge → explicit invoice, technician quote with ≥2 photos and pre-filled lines, decline/reopen/accept → repair invoice, emergency dispatch, back-office lists, housekeeping idempotence and policy validation. `tests/auto-assignment.test.js` covers the worker itself.
