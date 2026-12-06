# Pure Pool — Frontend API Implementation Guide

Base URL: `{API_HOST}/api/v1`. Authenticated endpoints use `Authorization: Bearer <accessToken>`.
Responses: `{ success: true, data, meta? }` or `{ success: false, error: { code, message } }`.
PDF endpoints (`/invoices/:id/pdf`, `/quotes/:id/pdf`, `/contracts/:id/pdf`) return `application/pdf`; add `?inline=true` to open in the browser.

The screens below are the approved Figma pages (App Design – Client, Web Design – Client, App Design – Technician, Back Office Dashboard) and the deployed frontends (Back Office on Netlify, client website on Vercel).

## Back Office dashboard

| Screen | Endpoints |
| --- | --- |
| Sidebar badges, emergency banner | `GET /dashboard/navigation-counts`, `GET /incidents?tab=emergencies` |
| Header search | `GET /search?q=` |
| Overview (KPI cards, Needs your attention, Today's team) | `GET /dashboard/overview` → `needsAttention[]` (type + action: VIEW / PRICE / REVIEW / ASSIGN / CHECK) and `todaysTeam[]` (done/total, "At …", "En route to …", lastUpdateAt) |
| Emergency list / detail | `GET /incidents` (`meta.counts`: emergencies, open, beingHandled, sorted; `tab=open|handling|sorted|emergencies`), `GET /incidents/:id`, **Send technician** `POST /incidents/:id/dispatch`, **Mark as sorted** `PATCH /incidents/:id {status:"RESOLVED", note}` |
| Schedule (day view) | `GET /schedule/board?date=YYYY-MM-DD[&search=]` (unassigned jobs, requests to schedule, technicians with ordered visits and x of y done), **Auto-assign all** `POST /visits/auto-assign {date}`, Full calendar `GET /schedule/calendar?from&to` |
| + New job (3 steps) | Pool search `GET /pools?search=` → `POST /visits {poolId, category, title/notes, urgency, scheduledAt, technicianId | autoAssign}`; **Suggested technician** `GET /visits/technician-suggestions?poolId&scheduledAt&durationMinutes` |
| Visit drawer (Reassign / Change time / Cancel visit / Undo) | `POST /visits/:id/assign`, `PATCH /visits/:id/reschedule {scheduledAt, force}` (409 `VISIT_CONFLICT` = warning), `PATCH /visits/:id/status {status:"CANCELLED", reasonCode, reason}`, `POST /visits/:id/restore` |
| Assign an existing job | `GET /visits/technician-suggestions?visitId=`, `POST /visits/:id/assign {technicianId}` |
| Requests list / detail | `GET /service-requests` (`meta.counts` by status, `tab=open|scheduled|resolved`), `GET /service-requests/:id` (assignedBy, visitSummary), **Cancel assignment** `POST /service-requests/:id/unassign`, **Assign this job** `POST /service-requests/:id/assign {scheduledAt, technicianId?}` (omit technicianId to auto-assign) |
| Quotes list / pricing page | `GET /quotes` (`meta.counts`: TO_PRICE, SENT, ACCEPTED, DECLINED), `GET /quotes/:id`, `PATCH /quotes/:id/price {items[], validForDays 7/14/30/60, proposedStartAt, preferredStartTime, message, send}`, `POST /quotes/:id/send`, sent quote: `POST /quotes/:id/remind`, **Change and resend** `POST /quotes/:id/revise` (SENT, DECLINED, EXPIRED or CANCELLED back to DRAFT), `POST /quotes/:id/cancel` |
| Sign-ups list / review | `GET /signups` (waitingDays, progress, missingFieldCount), `GET /signups/:id`, edit pool `PATCH /pools/:id`, **Approve / Turn down** `POST /signups/:id/review {approve, reason}` |
| Customers list | `GET /customers?search&blocked=true` (customerType, poolCount, area, billing, contractStatus ACTIVE/ENDING_SOON, paymentStatus UP_TO_DATE/OVERDUE, lastVisitAt) |
| Customer page tabs | `GET /customers/:id` (summary, pools, visits with report pH/chlorine, invoices, quotes, contracts, schedules, notes), notes `POST /customers/:id/notes`, block `PATCH /customers/:id/status`, delete (anonymize, ADMIN/MANAGER) `DELETE /customers/:id`, pending requests `GET /customers?deletionRequested=true`, **Set up schedule** `POST /schedules {poolId, frequency, weekDay, startTime, technicianId, replace}`, Message `POST /conversations {participants:[customerId]}` |
| Pool drawer (Overview / Equipment / Readings / Visit history) | `GET /pools/:id`, `GET /pools/:poolId/equipment`, `GET /pools/:id/water` |
| Visit reports list / review | `GET /visit-reports?status=TO_CHECK` (flags, pH, chlorine, photo count, duration; `meta.counts`), `GET /visit-reports/:id` (readingsTable with should-be, last visit, change, last six), **Approve / Send back** `POST /visit-reports/:id/review {approve, reason, issues[]}`, **Create report** `POST /visit-reports` |
| Pool details to check | `GET /pool-corrections?status=REVIEW_REQUIRED`, `POST /pool-corrections/:id/review {approve, reason, priceAdjustment?: {amount}}` |
| Technicians list / page | `GET /technicians?area&workingToday=true` (today done/total, status, `meta.workingToday`), `GET /technicians/:id` (weekDays for This week), `POST /technicians` (invite email to set the password), `PATCH /technicians/:id` (incl. email, employeeCode), Not available: `GET /technicians/:id/availability-impact`, `POST /technicians/:id/unavailability`, `DELETE /technicians/:id/unavailability`, `POST /technicians/:id/remove` |
| Invoices | `GET /invoices?tab=paid|waiting|overdue` (whatFor, displayStatus, daysLate), `GET /invoices/summary`, `GET /invoices/:id` (events = payment history), `GET /invoices/next-number`, `POST /invoices`, `POST /invoices/:id/manual-payment` (Mark as paid), `POST /invoices/:id/remind`, `GET /invoices/:id/pdf` |
| Pending charges (extra visits, excess chemicals) | `GET /pending-charges`, `POST /pending-charges/:id/review` (approve = invoice issued), `POST /pending-charges/:id/invoice` |
| Contracts | `GET /contracts?tab=active|ending-soon|expired` (`meta.counts`, daysLeft), `GET /contracts/:id`, **New contract** `POST /contracts`, set/move the start date `PATCH /contracts/:id {startsAt}`, renewal `POST /contracts/renewals`, `GET /contracts/:id/pdf` |
| Messages | `GET /conversations` (section TECHNICIANS / GROUPS / CUSTOMER_CHATS, title, lastMessage, unreadCount), `GET /conversations/:id/messages?before=`, `POST /conversations/:id/messages`, `POST /conversations/:id/read`, groups `POST /conversations {kind:"GROUP", name, participants}` and `PATCH /conversations/:id` |
| Settings › Staff | `GET /staff`, `POST /staff/invite`, `PATCH /staff/:id` |
| Settings › Prices and services | Plans `GET/POST/PATCH /plans`; Labour rate `PUT /settings/labourRate {value:{hourlyRateEUR}}`; Parts / Equipment types & brands / Chemicals / Water ranges / Visit checklist `GET /catalog?kind=`, `POST /catalog`, `PATCH /catalog/:id`, `DELETE /catalog/:id` (unused only), checklist arrows `PUT /catalog/order {ids}` |
| Business policies | `GET /settings/policies`, `PUT /settings/:key` |
| My profile | `GET /auth/me`, `PATCH /auth/me`, `POST /auth/change-password` |

## Client website and client app

| Screen | Endpoints |
| --- | --- |
| Home pricing | `GET /public/plans` (no auth); Get a free quote / Contact `POST /public/leads` |
| Sign up → Verify code | `POST /auth/register` (returns tokens; code emailed), `POST /auth/verify-email {email, code}`, `POST /auth/resend-verification` |
| Registration steps 1–5 + Review + Success | Photos `POST /uploads` (multipart `files`, max 4) → `POST /onboarding/pool {location, specifications, shape, photos, equipmentNotes, submit}`; progress `GET /onboarding` |
| Log in / Forgot password (email → code → new password) | `POST /auth/login`, `POST /auth/forgot-password`, `POST /auth/verify-reset-code` → `resetToken`, `POST /auth/reset-password {resetToken, newPassword}` |
| My Pool tabs | `GET /pools` (pool switcher), `GET /pools/:id` (specs, nextVisit + technician, equipment, documents), Water condition `GET /pools/:id/water`, Equipment `GET /pools/:poolId/equipment` (warrantyStatus), Service visit `GET /visit-reports?poolId=` |
| Service history | `GET /visit-reports` (date, type, technician name/title, pH, chlorine, alkalinity, temperature), detail `GET /visit-reports/:id` (customer view, approved reports only: `technician {name, avatarUrl}`, `arrivedAt`, `departedAt`, chemicals with `description`, `customerNotes`, `recommendation`; internal notes and flags are never returned), PDF `GET /visit-reports/:id/pdf` (owner customer, approved only; office any) |
| Billing | `GET /invoices?tab=paid|outstanding&sort=newest|oldest|amount-desc|amount-asc`, `GET /invoices/:id`, Pay `POST /invoices/:id/payment-intent`, `GET /invoices/:id/pdf` |
| Quotes & proposals | `GET /quotes?tab=pending|accepted|past`, `GET /quotes/:id` (items with details, photos, technician, daysLeft), Accept `POST /quotes/:id/respond {accept:true}`, Decline modal `{accept:false, reason, note}`, Reopen `POST /quotes/:id/reopen`, PDF `GET /quotes/:id/pdf`, signature for large repairs `POST /quotes/:id/repair-sign` |
| Contract signing / My plans | `GET /contracts`, `GET /contracts/:id`, `POST /contracts/:id/sign {agree, signerName, signerTitle}`, PDF |
| Service requests | `GET /service-requests?tab=open|scheduled|resolved` (customerStatus SUBMITTED/SCHEDULED/IN_PROGRESS/COMPLETED), `POST /service-requests {poolId, kind, urgency, description, attachments}`, `POST /service-requests/:id/cancel` |
| Documents | `GET /documents?kind=WARRANTY|MANUAL|CERTIFICATE&sort=newest|oldest|name` |
| Pool settings | `PATCH /properties/:id` (address), `PATCH /pools/:id` (response `applied[]` vs `reviewRequired[]`) |
| Profile menu | `PATCH /auth/me {name, preferredLocale: en|es|de|fr|nl}`, `POST /auth/change-password`, `POST /auth/logout` |
| Chat bot / support | `POST /conversations {kind:"AI_SUPPORT"}` → `POST /conversations/:id/ai-reply`, `POST /conversations/:id/handoff`; human support `{kind:"CUSTOMER_SUPPORT"}`; Message your technician `POST /conversations {participants:[technicianId]}` |
| Notifications | `GET /notifications`, `GET /notifications/unread-count`, `PATCH /notifications/:id/read`, `POST /notifications/read-all` |

Until Back Office approves the sign-up, a customer session can only use `/auth/*`, `/onboarding*`, `/uploads`, `/notifications*`, `/properties*`, `/pools*`, `/plans` and `/conversations*`; other calls return `403 ACCOUNT_PENDING_REVIEW`.

## Technician app

| Screen | Endpoints |
| --- | --- |
| Home | `GET /technician/home` (inProgress, upNext, completed, counts) |
| Schedule (month + day list) | `GET /schedule/calendar?from&to`, `GET /routes/:technicianId?date=` or `?weekStart=` |
| Service details | `GET /visits/:id` (customer phone, address/location for Navigate, pool spec, lastVisit readings, equipment with warranty, officeNote, firstVisit), Start → `PATCH /visits/:id/status {status:"EN_ROUTE"|"IN_PROGRESS"}` |
| Visit flow catalog | `GET /catalog/field` (checklist, chemicals + units, parts, equipment types/brands, water ranges, labour rate) |
| Confirm pool / Pool data verification | `POST /pools/:poolId/corrections {visitId, changes}` (size/volume/type go to office review; the rest applies now). `changes.poolType|shape|waterType|surfaceType` use the same enums as onboarding: poolType `RESIDENTIAL|COMMERCIAL|UNKNOWN`; waterType `SALTWATER|CHLORINE|BROMINE|UNKNOWN|OTHER`; surfaceType `TILE|LINER_VINYL|POLYESTER_FIBREGLASS|UNKNOWN|OTHER`; shape `RECTANGULAR|SQUARE|CIRCULAR|OVAL|KIDNEY_CURVED|L_SHAPED|INFINITY_1_SIDE|INFINITY_2_SIDE|INFINITY_3_SIDE|SPECIAL_LAGOON` |
| Before photos → Water readings → Work done → After photos → Notes | `POST /uploads`, save each step `PUT /visits/:id/report/draft` (report bodies accept optional `recommendation`, max 2000 chars, shown to the customer once approved), equipment `POST /equipment`, `POST /equipment/:id/replace`, `PATCH /equipment/:id` |
| Review & complete | `POST /visits/:id/report` (returns flags), installation jobs then `POST /visits/:id/complete-installation` |
| + Request a quote (type, customer, equipment, part, qty, labour hours, urgency, ≥2 photos, notes) | `GET /pools?search=` → `POST /quotes` |
| + Report incident / Emergency | `POST /incidents {poolId, severity: CAUTION|CRITICAL, type, description, attachments}` |
| Chat | `GET /conversations`, messages endpoints, `POST /conversations/:id/read`. To talk to the office without knowing a user id: `POST /conversations {}` (kind `DIRECT`, no participants) opens the technician's existing open office chat or creates one with an approved office user (idempotent; no customer data is returned) |
| Profile / My works / Language / Notifications | `GET /auth/me`, `PATCH /auth/me` (name, photo, language, notificationPreferences; phone is office-managed), `GET /visits?status=SUBMITTED,COMPLETED`, `POST /auth/me/deletion-request` |
| Location heartbeat | `POST /technician/location {lat, lng}` |

## Real-time (Socket.IO)

Connect with `auth: { token: accessToken }`. Every user joins `user:<id>`; office users also join `office`.

| Event | Payload |
| --- | --- |
| `notification:new` | stored notification |
| `office:alert` | `{kind, title, body, resourceType, resourceId}` (emergencies, new requests, quotes to price …) |
| `message:new` | after `conversation:join` |
| `conversation:updated` | sent to each participant's `user:<id>` room when a chat's last message, status or unread state changes: `{conversationId, kind, status, handledBy, lastMessageAt, lastMessage:{text, at, senderId, source}, unreadCount}` (`unreadCount` is for that recipient) |
| `conversation:read` | read receipt, sent to the `conversation:<id>` room |

## Main sequences

1. **Customer onboarding** — register → verify code → `POST /onboarding/pool` with `submit:true` → office approves sign-up (an INSTALLATION quote is created automatically in "Quotes to price").
2. **Installation** — office prices (planId, proposedStartAt) and sends → customer accepts (contract created) → signs (invoice issued) → payment (Stripe webhook or Mark as paid) activates the contract, starts the 12-month term (contract start date) and books the installation job on the quote's start date → worker assigns a technician → technician submits the report and calls complete-installation → weekly/fortnightly visits are generated until the contract end with the same technician.
3. **Maintenance visit** — worker assigns visits → technician EN_ROUTE (customer notified) → IN_PROGRESS → drafts → report (flags) → office approves (customer report published).
4. **Customer request** — `POST /service-requests` → office `assign` (auto-assign if no technician) → EXTRA/EMERGENCY job → report approval closes the request; the first extra visit in each contract year is free, later ones create a pending charge.
5. **Repair** — technician quote request → office prices/sends → customer accepts → signs (`/quotes/:id/repair-sign`) → 50 % deposit invoice → after the deposit is paid the REPAIR job is booked on the start date → report approval issues the 50 % balance invoice automatically.

## Full route inventory (160)
### audit-logs
- `GET /audit-logs`

### auth
- `POST /auth/register` (public)
- `POST /auth/login` (public)
- `POST /auth/refresh` (public)
- `POST /auth/forgot-password` (public)
- `POST /auth/verify-reset-code` (public)
- `POST /auth/reset-password` (public)
- `POST /auth/verify-email` (public)
- `POST /auth/resend-verification` (public)
- `POST /auth/logout`
- `GET /auth/me`
- `PATCH /auth/me`
- `POST /auth/me/deletion-request`
- `POST /auth/change-password`
- `POST /auth/request-verification`

### catalog
- `GET /catalog`
- `GET /catalog/field`
- `POST /catalog`
- `PUT /catalog/order`
- `PATCH /catalog/:id`
- `DELETE /catalog/:id`

### contracts
- `GET /contracts`
- `POST /contracts`
- `POST /contracts/renewals`
- `GET /contracts/:id`
- `PATCH /contracts/:id`
- `GET /contracts/:id/pdf`
- `POST /contracts/:id/sign`

### conversations
- `GET /conversations`
- `POST /conversations`
- `PATCH /conversations/:id`
- `GET /conversations/:id/messages`
- `POST /conversations/:id/messages`
- `POST /conversations/:id/read`
- `POST /conversations/:id/handoff`
- `POST /conversations/:id/ai-reply`

### customers
- `GET /customers`
- `GET /customers/:id`
- `PATCH /customers/:id/status`
- `DELETE /customers/:id`
- `GET /customers/:id/notes`
- `POST /customers/:id/notes`

### dashboard
- `GET /dashboard/overview`
- `GET /dashboard/navigation-counts`

### documents
- `GET /documents`
- `POST /documents`

### equipment
- `POST /equipment`
- `PATCH /equipment/:id`
- `POST /equipment/:id/replace`

### incidents
- `GET /incidents`
- `POST /incidents`
- `GET /incidents/:id`
- `PATCH /incidents/:id`
- `POST /incidents/:id/dispatch`

### invoices
- `GET /invoices`
- `GET /invoices/summary`
- `GET /invoices/next-number`
- `POST /invoices`
- `GET /invoices/:id`
- `GET /invoices/:id/pdf`
- `POST /invoices/:id/issue`
- `POST /invoices/:id/remind`
- `POST /invoices/:id/void`
- `POST /invoices/:id/manual-payment`
- `POST /invoices/:id/payment-intent`

### leads
- `GET /leads`
- `PATCH /leads/:id`

### notifications
- `GET /notifications`
- `GET /notifications/unread-count`
- `POST /notifications/read-all`
- `PATCH /notifications/:id/read`

### onboarding
- `GET /onboarding`
- `POST /onboarding/pool`

### pending-charges
- `GET /pending-charges`
- `POST /pending-charges/:id/review`
- `POST /pending-charges/:id/invoice`

### plans
- `GET /plans`
- `POST /plans`
- `PATCH /plans/:id`

### pool-corrections
- `GET /pool-corrections`
- `POST /pool-corrections/:id/review`

### pools
- `GET /pools/:poolId/extra-visit-entitlements`
- `GET /pools/:poolId/equipment`
- `POST /pools`
- `GET /pools`
- `GET /pools/:id`
- `GET /pools/:id/water`
- `PATCH /pools/:id`
- `POST /pools/:poolId/corrections`

### properties
- `POST /properties`
- `GET /properties`
- `PATCH /properties/:id`

### public
- `POST /public/leads` (public)
- `GET /public/plans` (public)

### quotes
- `GET /quotes`
- `POST /quotes`
- `GET /quotes/:id`
- `GET /quotes/:id/pdf`
- `PATCH /quotes/:id/price`
- `POST /quotes/:id/send`
- `POST /quotes/:id/respond`
- `POST /quotes/:id/reopen`
- `POST /quotes/:id/remind`
- `POST /quotes/:id/revise`
- `POST /quotes/:id/cancel`
- `POST /quotes/:id/repair-sign`
- `POST /quotes/:id/repair-balance`

### routes
- `GET /routes/:technicianId`

### schedule
- `GET /schedule/board`
- `GET /schedule/calendar`

### schedules
- `GET /schedules`
- `POST /schedules`
- `POST /schedules/:id/generate`

### search
- `GET /search`

### service-requests
- `GET /service-requests`
- `POST /service-requests`
- `GET /service-requests/:id`
- `POST /service-requests/:id/assign`
- `POST /service-requests/:id/unassign`
- `PATCH /service-requests/:id/status`
- `POST /service-requests/:id/cancel`

### settings
- `GET /settings`
- `GET /settings/policies`
- `PUT /settings/:key`

### signups
- `GET /signups`
- `GET /signups/:id`
- `POST /signups/:id/review`

### staff
- `POST /staff/accept-invite` (public)
- `GET /staff`
- `POST /staff/invite`
- `PATCH /staff/:id`

### technician
- `GET /technician/home`
- `POST /technician/location`

### technicians
- `GET /technicians`
- `POST /technicians`
- `GET /technicians/:id`
- `PATCH /technicians/:id`
- `GET /technicians/:id/availability-impact`
- `POST /technicians/:id/unavailability`
- `DELETE /technicians/:id/unavailability`
- `POST /technicians/:id/remove`

### uploads
- `POST /uploads`

### visit-reports
- `GET /visit-reports`
- `POST /visit-reports`
- `GET /visit-reports/:id`
- `GET /visit-reports/:id/pdf`
- `POST /visit-reports/:id/review`

### visits
- `POST /visits/:id/complimentary-entitlement`
- `POST /visits/:id/report`
- `PUT /visits/:id/report/draft`
- `GET /visits`
- `POST /visits`
- `POST /visits/auto-assign`
- `GET /visits/technician-suggestions`
- `GET /visits/:id`
- `POST /visits/:id/assign`
- `PATCH /visits/:id/reschedule`
- `POST /visits/:id/restore`
- `PATCH /visits/:id/status`
- `POST /visits/:id/complete-installation`

### water-ranges
- `GET /water-ranges`

Public webhook (raw body, outside `/api/v1` routers): `POST /api/v1/webhooks/stripe`.
