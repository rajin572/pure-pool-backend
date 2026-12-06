# Change log — 19 November 2026 (Back Office Figma review)

Every frame of the Back Office Dashboard Figma page was compared with the backend. Added: visit Change time (conflict warning + force), cancel reasons with customer/technician notification and Undo, technician notification on assignment, request Cancel assignment + assigned by + visit summary, quote reminder / change and resend / cancel, report send-back issues, equipment condition, technician invite email (sets own password), technician email/employee number edit, Not available (impact preview, reassign or leave unassigned, Mark as available), Remove from team, This week per-day counts, AI handoff system message, water range defaults and Stabiliser amount from the Figma. Tests no longer can send real email. 159 endpoints, 80 tests.

---

# Change log — 19 November 2026 (client decisions)

- **#1 Maintenance term from the contract start date.** Payment fixes `startsAt`/`endsAt` (office-set start or payment date, +12 months); installation no longer moves the term; visits start after installation. New `PATCH /contracts/:id` to set/move the start before installation.
- **#2 Free extra visit** confirmed: 1 per pool per contract year (EXTRA visits), reset on renewal.
- **#3 Chemicals** charged to the customer: approving a pending charge now issues the invoice immediately.
- **#4 Pool corrections**: shape, water type, surface and address now also need Back Office verification (customer address changes included); approval can send a price adjustment quote (`priceAdjustment`), invoiced on acceptance. Accepting EXTRA/OTHER quotes now issues an invoice.
- **#5 Repairs**: deposit and signature thresholds set to 0 — every repair is signature → 50 % deposit → 50 % balance after completion.
- Policies marked `clientApproved: true`; the chemical allowance formula remains unconfirmed.
- 149 endpoints; tests updated (78 passing).

---

# Change log — 18 November 2026 (design alignment)

The backend was compared screen by screen with the Figma file and both deployed frontends, then completed. Summary:

- **Designer rules now active by default** (previously switched off until client approval): free extra visit, chemical allowance with review queue, commercial correction split, repair deposit/signature thresholds. Values awaiting client confirmation are marked `clientApproved: false` in `GET /settings/policies` and can be changed with `PUT /settings/:key`.
- **Registration as designed**: 6-digit email codes (verify email, forgot password), one-call pool wizard (`POST /onboarding/pool`), pending customers limited to onboarding, automatic installation quote on approval.
- **Back Office screens**: overview attention feed and today's team, sidebar counts, global search, schedule board/calendar, technician suggestions with distance and capacity, "Auto-assign all" without IDs, customer summaries/notes/blocking, sign-up missing fields, technician stats, invoice KPIs and payment history, reminders, void, PDF downloads, new contract form, contract tabs, pending-charge invoicing, conversation sections/unread/read receipts/groups, catalog validation/reorder/delete-unused, policy endpoint.
- **Technician app**: home, visit details, report drafts, automatic report flags, equipment replace/update, quote request with ≥2 photos and pre-filled lines (parts list + labour rate), incident reporting, location heartbeat, language `nl`.
- **Client app/web**: public plans, water condition with ranges/history, pool settings with direct vs reviewed changes, quote decline reasons and reopen, request cancel, technician direct message, notification count/read-all.
- **Automation added**: installation job on payment, maintenance schedule fallback (installation weekday + installing technician), repair job scheduling, automatic repair balance, automatic extra-visit allowance, quote expiry, contract expiry, renewal reminders, overdue invoices, real-time notifications.
- **Numbers**: `INV-`, `QT-`, `CT-`, `SR-`, `EM-` yearly sequences and `PT-` employee codes.
- **Fixes**: technicians could not see quotes they raised; documents list empty for technicians; request visits typed as REPAIR without a quote; duplicate direct conversations; send-back left the visit SUBMITTED; several routes without input validation (catalog, plans, equipment, documents, leads, settings); `.env.example` contained live credentials (now placeholders — rotate the exposed keys).
- 148 endpoints (was 98); Postman updated; 78 automated tests passing.

---

> Historical revision notes. Engineering verification and fixes from 16 November 2026 supersede the old limitations below; see `AUDIT_REPORT.md` and `VALIDATION_AND_GAPS.md`. Client policy decisions remain pending.

# Pure Pool — Designer Update / Client Decisions / Code Change Notes

Date: 12 November 2026 — revision 1.1 of the original backend source archive.

## Implemented code changes

- **Activation split**: installation payment confirms contract and unlocks installation scheduling; it does **not** turn on maintenance. `paymentConfirmedAt` and `installationCompletedAt` are separate, including on contract/pool. Explicit POST `/visits/:id/complete-installation` starts 12-month maintenance, generates recurring visits when configured, and does not depend on office report approval. Repeated calls cannot advance the start date.
- **Installation scheduling guard**: no INSTALLATION job before a signed paid installation contract. Link installation visit with contract.
- **Free extra visit**: `ExtraVisitEntitlement` keyed by pool, contract and year; office entitlement action handles one free (if approved) then creates `PendingCharge`. This entitlement is **not** enforced automatically on all existing extra jobs and requires orchestration/integration work.
- **Chemical overage**: tracked in report, optional allowances/reason, pending review queue only when approved configuration enabled. No direct invoice. Allowance calculation from pool volume is **not implemented** because formulas/units have not been provided.
- **Pool corrections**: length/width/depth/volume/type require approval; access/location/surface notes can update directly. Append audit events; no signed contract repricing. Mixed correction requests are held together for approval.
- **Repairs**: quote acceptance immutable snapshot, accepted user/time/IP/user-agent; customer signature endpoint for above-threshold approved policy; full or deposit invoice on acceptance, and office balance invoice after paid deposit and job completion. Repair invoice payment does not activate maintenance.
- **Documentation**: Postman and screen-to-API map synchronized with 98 registered endpoints.

## Not approved by client yet — do not enable by default

1. **Maintenance term start at physical installation completion** — designer recommended; affects renewal/end dates. Current code follows designer flow; must be contractually signed off before production.
2. **Free extra visit** — proposed *one per pool, per contract year*. `complimentaryExtraVisitPolicy.clientApproved` must be true before the entitlement action works.
3. **Chemical overuse** — proposed allowance by pool volume with abnormal usage reason and office review. Do not set `chemicalAllowancePolicy.clientApproved` until confirmed. Actual volumetric threshold algorithm unspecified.
4. **Commercial pool correction approval** — designer supplied category behavior; final client sign-off recommended.
5. **Repair deposits/signatures** — deposit amount threshold, percentage and mandatory-signature threshold are NOT specified. Keep `repairBillingPolicy.clientApproved=false` until verified. Do not invent €500/40% example values as actual policy.

## Known engineering limitations requiring testing / next work

- Provider-grade legally verifiable e-signatures and PDF artifacts have not been integrated (current signature is acceptance metadata).
- Multi-document Mongo transactions / event-outbox and high-concurrency Stripe/manual-payment collision handling need production integration tests; parallel identical request retries can still require extra database controls.
- Policy-enabled chemical allowance must use centrally calculated allowance, not a client-supplied unlimited value; until configured, no overage billing should take place.
- Complimentary free visit counter is not invoked automatically on completing an EXTRA job. It is an office action requiring integration into the full workflow; cancelled/no-show visit policy is unconfirmed.
- Repair balance requires an explicit completed `repairVisitId`; this confirms physical completion of that visit, but the corresponding quote-to-job relationship still needs persistent linking and integration validation.
- Real npm package install, MongoDB, Stripe, email, Cloudinary, OpenAI and runtime end-to-end testing are not verified in this sandbox environment. `npm run check` and `npm test` validate syntax/source logic but do not substitute for integration tests.
- Live customer frontend still advertises monthly plans that conflict with confirmed installation-first single year-1 invoice flow; clarify actual pricing UI with client.
- This is updated source code, NOT a claim that the whole platform is production-ready.
