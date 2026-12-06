# Pure Pool — Postman দিয়ে ধাপে ধাপে টেস্ট গাইড

এই গাইড একটা আসল ব্যবসার গল্পের ক্রমে সাজানো: নতুন customer আসে → admin approve করে → installation হয় → maintenance চলে → request, repair আর emergency হয়। **উপর থেকে নিচে ক্রম ধরে চালান।** প্রতিটা ধাপ আগের ধাপের ID ব্যবহার করে, আর এই ID গুলো Postman নিজেই environment-এ save করে রাখে।

`ফোল্ডার › Request-এর নাম` লেখা থাকলে Postman-এ ঠিক ওই নামের request চালাবেন।

---

## ০. প্রস্তুতি (একবারই)

1. Server চালান: `npm run dev`। Console-এ `Pure Pool API listening at http://localhost:5000` আর `[auto-assign] enabled` দেখা যাওয়া উচিত।
2. Postman-এ দুটো ফাইল import করুন (পুরোনো কপি থাকলে মুছে দিন):
   - `postman/Pure_Pool_API.postman_collection.json`
   - `postman/Pure_Pool_Local.postman_environment.json`
3. উপরে ডানদিকে environment **Pure Pool - Local** select করুন।
4. Environment-এ এই value গুলো বসান:

| Variable | কী দেবেন |
| --- | --- |
| `baseUrl` | `http://localhost:5000` |
| `loginEmail` / `loginPassword` | শুরুতে admin: `.env` ফাইলের `ADMIN_EMAIL` / `ADMIN_PASSWORD` |
| `registrationEmail` | **আপনার আসল email** (verification code এখানেই আসবে) |
| `registrationPassword` | যেকোনো password, কমপক্ষে ১০ অক্ষর, যেমন `Customer-pass-2026` |

### Role বদলানোর নিয়ম (খুব গুরুত্বপূর্ণ)

টেস্টে তিনটা account লাগবে। Role বদলাতে `loginEmail` আর `loginPassword` বদলে **Authentication › Sign In** আবার চালান।

| Role | Email | Password |
| --- | --- | --- |
| ADMIN | `.env`-এর `ADMIN_EMAIL` | `.env`-এর `ADMIN_PASSWORD` |
| CUSTOMER | `registrationEmail` | `registrationPassword` |
| TECHNICIAN | `carlos.martinez@example.com` (ধাপ ১-এ তৈরি হবে) | `Tech-password-2026` |

> নিচে প্রতিটা ধাপের পাশে **[ADMIN]**, **[CUSTOMER]** বা **[TECH]** লেখা আছে। ওই role-এ sign in করা না থাকলে 403 আসবে।

---

## ধাপ ১ — Admin প্রস্তুতি [ADMIN]

| # | Request | কী দেখবেন |
| --- | --- | --- |
| 1.1 | Authentication › Sign In | 200, token save হলো |
| 1.2 | User › Get My Profile | `role: "ADMIN"` |
| 1.3 | Catalog › List Plans | Essential / Pro / Elite আছে। **Pro-র `_id` কপি করে environment-এ `planId`-তে বসান** |
| 1.4 | Catalog › List Catalog Items (Params-এ `kind` চালু করে `PART` দিন) | Filter cartridge, Pump seal ইত্যাদি। **যেকোনো একটা part-এর `_id` কপি করে `catalogItemId`-তে বসান** (ধাপ ৮-এ লাগবে) |
| 1.5 | Catalog › Get Technician App Catalog | checklist, chemicals, water ranges |
| 1.6 | Team › Technicians › Create Technician | 201। `technicianId` আর `technicianProfileId` নিজে save হয় |
| 1.7 | Team › Technicians › List Technicians | Carlos দেখা যাবে, `today` সহ |
| 1.8 | Administration › Get Effective Policies | designer-এর default নিয়মগুলো (`clientApproved: false`) |

---

## ধাপ ২ — Customer registration [CUSTOMER]

| # | Request | কী দেখবেন |
| --- | --- | --- |
| 2.1 | Authentication › Register Customer | 201, `nextStep: "VERIFY_EMAIL"`। Token নিজে save হয়, তাই এখন আপনি customer হিসেবে logged in |
| 2.2 | — | `registrationEmail`-এর inbox-এ ৬ সংখ্যার code আসবে। সেটা environment-এ `verificationCode`-এ বসান। না এলে **Resend Verification Code** চালান |
| 2.3 | Authentication › Verify Email | `verified: true` |
| 2.4 | User › Upload Files | Body-তে `files` field-এ একটা ছবি (jpg/png) select করুন। `uploadedFileUrl` save হয় |
| 2.5 | User › Save Pool Registration | 201। `poolId`, `propertyId`, `signupId` save হয়; `missingFields: []` |
| 2.6 | User › Get My Onboarding Status | `nextStep: "WAITING_FOR_APPROVAL"` |
| 2.7 | Billing › Invoices › List Invoices | **403 `ACCOUNT_PENDING_REVIEW` আসাই ঠিক।** Approve না হওয়া পর্যন্ত customer বাকি অংশে ঢুকতে পারে না |

---

## ধাপ ৩ — Sign-up approve [ADMIN]

| # | Request | কী দেখবেন |
| --- | --- | --- |
| 3.1 | Sign In (admin-এ ফিরুন) | |
| 3.2 | Customers › Accounts › List Signup Applications | customer-টা `progress: "READY_FOR_REVIEW"` অবস্থায় |
| 3.3 | Customers › Accounts › Get Signup Application | pool details, `missingFields` |
| 3.4 | Customers › Accounts › Review Signup Application | `installationQuoteIds`-এ একটা ID আসবে। এটা `quoteId`-তে নিজে save হয় |
| 3.5 | Administration › Get Dashboard Overview | `needsAttention`-এ "Quote needs pricing" |
| 3.6 | Sales › Quotes › Get Quote Details | `status: "TO_PRICE"`, `kind: "INSTALLATION"` |

---

## ধাপ ৪ — Installation quote → contract → payment

| # | Role | Request | কী করবেন / দেখবেন |
| --- | --- | --- | --- |
| 4.1 | ADMIN | Sales › Quotes › Price Quote | **Body-তে দুটো জিনিস বদলান:** `"planId": "{{planId}}"` যোগ করুন, আর `"send": true` করুন। `proposedStartAt` = installation-এর তারিখ (`scheduledAt`, মানে পরের কর্মদিবস) |
| 4.2 | ADMIN | Get Quote Details | `status: "SENT"` |
| 4.3 | CUSTOMER | Sign In (customer) → Sales › Quotes › List Quotes | quote দেখা যাবে |
| 4.4 | CUSTOMER | Sales › Quotes › Download Quote PDF | PDF (Postman-এ "Save response" দিয়ে দেখুন) |
| 4.5 | CUSTOMER | Sales › Quotes › Accept or Decline Quote | `nextStep: "SIGN_CONTRACT"`, `contractId` save হয় |
| 4.6 | CUSTOMER | Sales › Contracts › Sign Contract | invoice তৈরি হয় (`INV-2026-xxxx`), `invoiceId` save হয় |
| 4.7 | CUSTOMER | Billing › Invoices › Get Invoice Details | `displayStatus: "WAITING"` |
| 4.8 | ADMIN | Sign In (admin) → Billing › Invoices › Record Received Offline Payment | `status: "PAID"` |
| 4.9 | ADMIN | Field Operations › Visits › List Visits (Params-এ `type=INSTALLATION` দিন) | installation job **নিজে তৈরি হয়েছে**। এর `_id` কপি করে **`visitId`-তে বসান** |
| 4.10 | ADMIN | Field Operations › Visits › Suggest Technicians (Params-এ `visitId`) | Carlos `suggested: true` |
| 4.11 | ADMIN | Field Operations › Visits › Auto-assign Visits | job assign হয়। Body-র `date` = job-এর তারিখ (YYYY-MM-DD)। Server চালু থাকলে ১ মিনিটের মধ্যে worker নিজেও assign করে দেয় |
| 4.12 | ADMIN | Pools › Pool Details › Get Pool Details | `maintenanceStartAt` = payment-এর দিন, `maintenanceEndAt` = ১২ মাস পর (client #1: contract start থেকে term), কিন্তু `maintenanceActive: false` (installation শেষ হলে visit শুরু হবে) |
| 4.13 | ADMIN | (ঐচ্ছিক) Sales › Contracts › Update Contract Term | contract-এর start date নিজে ঠিক করতে চাইলে installation-এর আগে এটা চালান |

---

## ধাপ ৫ — Technician installation visit [TECH]

`loginEmail` = `carlos.martinez@example.com`, `loginPassword` = `Tech-password-2026` দিয়ে Sign In করুন।

| # | Request | কী দেখবেন |
| --- | --- | --- |
| 5.1 | Team › Technicians › Get Technician Home | `upNext`-এ installation job (Params-এ `date` = job-এর তারিখ) |
| 5.2 | Field Operations › Visits › Get Visit Details | customer-এর ফোন, ঠিকানা, pool spec, `firstVisit: true` |
| 5.3 | Field Operations › Visits › Update Visit Status (body `"status": "EN_ROUTE"`) | customer "technician on the way" notification পায় |
| 5.4 | Update Visit Status (body `"status": "IN_PROGRESS"`) | visit শুরু হলো |
| 5.5 | User › Upload Files | before/after ছবি |
| 5.6 | Field Operations › Reports › Save Visit Report Draft | `status: "DRAFT"` |
| 5.7 | Pools › Corrections › Submit Pool Correction | volume বদলানো office review-এ যায় (`applied: false`) |
| 5.8 | Pools › Equipment › Add Pool Equipment | `equipmentId` save হয় |
| 5.9 | Field Operations › Reports › Submit Visit Report | `reportId` save হয়। `flags`-এ "Not enough photos" দেখা যেতে পারে (এটাই ঠিক) |
| 5.10 | Field Operations › Visits › Complete Physical Installation | `scheduling.schedule: "GENERATED"`। Contract-এর বাকি মেয়াদ জুড়ে maintenance visit তৈরি হলো (term বদলায় না) |

---

## ধাপ ৬ — Office review আর customer-এর দিক

| # | Role | Request | কী দেখবেন |
| --- | --- | --- | --- |
| 6.1 | ADMIN | Pools › Corrections › List Pool Corrections | technician-এর correction `REVIEW_REQUIRED` |
| 6.2 | ADMIN | Pools › Corrections › Review Pool Correction | approve। Body-তে `priceAdjustment` থাকলে customer একটা price adjustment quote পায় (client #4); দাম না বদলাতে চাইলে `priceAdjustment` লাইনটা মুছে দিন। Customer quote accept করলে invoice তৈরি হয় |
| 6.3 | ADMIN | Field Operations › Reports › List Visit Reports (Params `status=TO_CHECK`) | flag সহ report |
| 6.4 | ADMIN | Field Operations › Reports › Get Visit Report Details | `readingsTable` (should be, last visit, change) |
| 6.5 | ADMIN | Field Operations › Reports › Approve or Return Visit Report | approve |
| 6.6 | ADMIN | Field Operations › Schedules › List Schedules | weekly schedule, technician Carlos |
| 6.7 | ADMIN | Field Operations › Visits › Get Schedule Board | দিনভিত্তিক technician আর job |
| 6.8 | ADMIN | Customers › Accounts › List Customers / Get Customer Details | plan, contract, payment status, visits |
| 6.9 | CUSTOMER | Pools › Pool Details › Get Pool Details | `maintenanceActive: true`, `nextVisit` |
| 6.10 | CUSTOMER | Pools › Pool Details › Get Pool Water Condition | readings আর good/warning status |
| 6.11 | CUSTOMER | Field Operations › Reports › List Visit Reports | approved report (service history) |

---

## ধাপ ৭ — Service request আর free extra visit

| # | Role | Request | কী দেখবেন |
| --- | --- | --- | --- |
| 7.1 | CUSTOMER | Service Requests › Requests › Create Service Request | `SR-2026-xxxx`, `serviceRequestId` save হয় |
| 7.2 | ADMIN | Service Requests › Requests › List Service Requests | `NEW` |
| 7.3 | ADMIN | Service Requests › Requests › Assign Service Request | **Body-তে `scheduledAt` বদলান:** installation-এর তারিখেই `"YYYY-MM-DDT13:00:00Z"` (`routeDate`-এর তারিখ)। কারণ installation job Carlos-কে ১০টা থেকে ২টা (Madrid time) ব্যস্ত রাখে। EXTRA job তৈরি হয়, `visitId` save হয় |
| 7.4 | TECH | Update Visit Status (`IN_PROGRESS`) → Submit Visit Report | |
| 7.5 | ADMIN | Approve or Return Visit Report | response-এর `meta.followUps.extraVisit.free: true` (এই বছরের প্রথম extra visit free) |
| 7.6 | ADMIN | Billing › Extra Visit Allowance › Get Pool Extra Visit Allowance | `freeVisitsUsed: 1` |
| 7.7 | — | ধাপ ৭.১–৭.৫ আবার করুন, এবার `scheduledAt` = একই তারিখ `T15:00:00Z` | এবার `free: false`, একটা pending charge তৈরি হয় |
| 7.8 | ADMIN | Billing › Pending Charges › List Pending Charges | charge-এর `_id` কপি করে `pendingChargeId`-তে বসান |
| 7.9 | ADMIN | Review Pending Charge (`approve: true`) | approve করলেই customer-এর invoice তৈরি হয় (client #2/#3), `invoiceId` save হয়। Waive করতে `approve: false` |

---

## ধাপ ৮ — Repair quote (technician থেকে)

| # | Role | Request | কী দেখবেন |
| --- | --- | --- | --- |
| 8.1 | TECH | User › Upload Files | ছবি (Request Quote-এ কমপক্ষে ২টা লাগে) |
| 8.2 | TECH | Sales › Quotes › Request Quote | 201। part আর labour-এর লাইন নিজে পূরণ হয়; `quoteId` save হয় |
| 8.3 | ADMIN | Sales › Quotes › List Quotes (`status=TO_PRICE`) | technician-এর quote |
| 8.4 | ADMIN | Price Quote (`"send": true`) | |
| 8.5 | CUSTOMER | Accept or Decline Quote, body `{"accept": false, "reason": "DISCUSS_FIRST"}` | declined |
| 8.6 | CUSTOMER | Sales › Quotes › Reopen Declined Quote | আবার `SENT` |
| 8.7 | CUSTOMER | Accept or Decline Quote, body `{"accept": true}` | `nextStep: "SIGN_REPAIR"`। Client #5: সব repair-এ signature বাধ্যতামূলক, তাই এখনও invoice হয়নি |
| 8.8 | CUSTOMER | Sales › Quotes › Sign Accepted Repair Quote | 50% deposit invoice (`REPAIR_DEPOSIT`), `invoiceId` save হয় |
| 8.9 | ADMIN | Record Received Offline Payment | deposit paid → repair job নিজে বুক হয় (List Visits `type=REPAIR`)। সময় মিলে গেলে job unassigned থাকে; তখন **Assign Visit to Technician** দিয়ে অন্য সময়ে দিন |
| 8.10 | TECH → ADMIN | repair job: IN_PROGRESS → Submit Visit Report → Approve | response-এর `meta.followUps.repairBalance` = বাকি 50% balance invoice, নিজে তৈরি হয় |

---

## ধাপ ৯ — Emergency

| # | Role | Request | কী দেখবেন |
| --- | --- | --- | --- |
| 9.1 | TECH | Service Requests › Incidents › Report Incident | `incidentId` save হয়; office alert পায় |
| 9.2 | ADMIN | Service Requests › Incidents › List Incidents | `meta.counts.emergencies` |
| 9.3 | ADMIN | Send Technician to Incident | Body-তে `"scheduledAt": "YYYY-MM-DDT14:00:00Z"` যোগ করুন (একই তারিখ)। না দিলে "এখন থেকে ৫ মিনিট পর" ধরা হয়, যা রাতে বা ছুটির দিনে shift-এর বাইরে পড়ে 409 দেবে। ফল: EMERGENCY job, `displayStatus: "BEING_HANDLED"` |
| 9.4 | ADMIN | Update Incident Status, body `{"status": "RESOLVED", "note": "Pipe fixed"}` | `SORTED` |

---

## ধাপ ১০ — বাকি Admin স্ক্রিন (যেকোনো ক্রমে) [ADMIN]

- Administration › Get Navigation Counts, Get Dashboard Overview
- Billing › Invoices › Get Invoice Summary, Preview Next Invoice Number, Create Manual Invoice, Send Payment Reminder, Download Invoice PDF, Void Invoice
- Sales › Contracts › List Contracts, Create Contract, Download Contract PDF
- Customers › Accounts › Search Back Office, Add Customer Note, Block or Unblock Customer (শেষে আবার `APPROVED` করে দিন)
- Team › Technicians › Get Technician Details, Update Technician Profile
- Catalog › Create / Update / Reorder / Delete Catalog Item, Create / Update Plan
- Support & AI › Create Support Conversation, Send Conversation Message, Mark Conversation as Read
- Administration › Update Setting (যেমন `settingKey=labourRate`)

## ধাপ ১১ — Password আর logout

1. Authentication › Request Password Reset (`resetEmail` = customer-এর email)
2. Email-এ আসা code `resetCode`-এ বসিয়ে **Verify Password Reset Code** চালান (`resetToken` save হয়)
3. **Reset Password** (`newPassword` বসান) → এরপর নতুন password দিয়ে Sign In
4. Authentication › Sign Out

---

## সাধারণ error আর সমাধান

| Error | কারণ | সমাধান |
| --- | --- | --- |
| 401 `AUTH_INVALID` | token-এর মেয়াদ শেষ বা logout করা | Sign In আবার চালান |
| 403 `FORBIDDEN` | ভুল role-এ logged in | টেবিলে লেখা role-এ Sign In করুন |
| 403 `ACCOUNT_PENDING_REVIEW` | customer এখনও approve হয়নি | ধাপ ৩ শেষ করুন |
| 409 "Customer email must be verified" | Verify Email করা হয়নি | ধাপ ২.৩ |
| 409 "Technician unavailable or outside shift" | তারিখ শনি/রবিবার বা shift-এর (08–17) বাইরে | `scheduledAt` environment-এ খালি রাখুন (পরের কর্মদিবস নিজে বসে) |
| 409 "Technician daily capacity reached" / "overlapping visit" | ওই সময় technician ব্যস্ত | অন্য সময় দিন বা Auto-assign চালান |
| 422 `VALIDATION_ERROR` "Invalid ObjectId" বা url | কোনো variable খালি (যেমন `uploadedFileUrl`, `catalogItemId`) | আগের ধাপটা চালান বা ID কপি করে বসান |
| maintenance schedule `MANUAL_SETUP_REQUIRED` | installation quote-এ `planId` দেওয়া হয়নি | ধাপ ৪.১-এ `planId` যোগ করুন |

## সাবধানতা

- Verification code, reset code, quote আর invoice-এর email **আসল email-এ যায়** (SMTP চালু আছে)।
- **Create Stripe Payment Intent** Stripe-এ আসল (test mode) intent তৈরি করে। **Ask AI Support** OpenAI call করে, যার খরচ আছে।
- পুরো collection একসাথে "Run" করবেন না। উপরের ক্রমে এক এক করে চালান।
- এগুলো সব আপনার `.env`-এর আসল database-এ সেভ হয়। আলাদা test database চাইলে `MONGODB_URI` বদলে নিন।
