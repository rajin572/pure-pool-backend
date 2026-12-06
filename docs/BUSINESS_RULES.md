# Pure Pool — Business rules (as implemented)

Sources, in order of precedence: **the client's final decisions (19 November 2026)**, the UI/UX designer's clarifications, the approved Figma file and the deployed frontends. Demo names and prices in the designs are sample data.

Commercial values live in policy settings (`GET /settings/policies`, `PUT /settings/:key`, ADMIN only); they can change without a code change.

## Client decisions (19 November 2026)

| # | Decision | How it works now |
| --- | --- | --- |
| 1 | Maintenance period runs from the **contract start date** | Payment activates the contract and fixes the term: `startsAt` = the start date Back Office set on the contract (`PATCH /contracts/:id`), otherwise the payment date; `endsAt` = +12 months. Installation does not move the term. Maintenance visits are generated once the installation is completed, from then until the contract end. |
| 2 | One free extra visit per pool per contract year, reset on renewal | `complimentaryExtraVisitPolicy`: 1 free EXTRA visit per contract year, applied automatically when the visit report is approved; later extra visits create a charge for Back Office verification. A renewal is a new contract, so the allowance resets. |
| 3 | Customer pays for additional chemicals | Usage above the allowance needs a reason and creates a pending charge (amount = catalog price × excess). Back Office verification **approves and invoices in one step**, or waives it. |
| 4 | Back Office verifies every correction of pool information; pricing may change | Pool type, shape, size, volume, water type, surface and address corrections (from technicians or customers) wait for approval. Operational notes (access, location and equipment notes, photos, preferred day) apply directly. When approving, the office can add a `priceAdjustment`: the customer receives a price adjustment quote, invoiced on acceptance. The signed contract record itself is kept unchanged. |
| 5 | Every repair: 50 % upfront + 50 % on completion, signature mandatory | `repairBillingPolicy` thresholds are 0: acceptance → customer signature → 50 % deposit invoice → repair job booked after the deposit is paid → report approval issues the 50 % balance invoice automatically. |
| 6 | Every customer follows the installation process | Unchanged: no maintenance-only path; sign-up approval creates the installation quote. |

**Still open:** how the included chemical allowance is calculated. The designer's formula is used (catalog usual amount × max(1, pool m³ / 50) × 1.5) and flagged `allowanceFormulaConfirmed: false`.

## Lifecycle

`pending_review → approved → quoted → contracted → active` (`Pool.onboardingStatus`).

1. Register → 6-digit email code → pool wizard → Submit for review.
2. Back Office approves the account (maintenance stays off) → INSTALLATION quote created in "Quotes to price".
3. Office prices (plan, start date, preferred time) and sends → `QUOTED`.
4. Customer accepts → contract with locked price → signature → invoice (installation + first year in one payment).
5. Payment → contract ACTIVE, term starts (decision #1), installation job booked on the quote date.
6. Technician completes installation → pool ACTIVE, weekly/fortnightly visits until the contract end, same technician.
7. Year 2: renewal contract created by Back Office (reminder 30 days before the end); contracts expire automatically.

## Scheduling and assignment

Hard checks: active technician, working day, inside shift, no leave, no overlap, daily capacity. Ranking: workload, then distance to that day's stops or the base location. No zone restriction. Unplaceable jobs stay in the manual queue with a reason. Nearest-neighbour route order.

## Field work and reports

- Visit: `SCHEDULED → ASSIGNED → EN_ROUTE → IN_PROGRESS → SUBMITTED → COMPLETED` (+ CANCELLED / MISSED).
- Report: `DRAFT → TO_CHECK → APPROVED`, or `SENT_BACK` (visit returns to IN_PROGRESS).
- Automatic flags: out-of-range readings, < 2 before/after photos, visit < 30 minutes, readings identical to the previous visit, chemical excess.
- Technicians record chemicals and parts; they never create invoices. Repairs need an accepted quote.

## Requests and emergencies

Customer requests (SR numbers) become EXTRA jobs (EMERGENCY for leaks); urgent ones open an incident. Technicians report incidents (Caution → HIGH, Critical → CRITICAL). "Send technician" creates and assigns an EMERGENCY job.
