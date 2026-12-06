# Pure Pool — সম্পূর্ণ সিস্টেম পরিচিতি (ফ্রন্টএন্ড ডেভেলপারদের জন্য)

এই ডকুমেন্টে বোঝানো হয়েছে Pure Pool আসলে কী, কারা ব্যবহার করে, কোন স্ক্রিন কী কাজ করে, টাকা-পয়সা আর অটোমেশন কীভাবে চলে। API-এর বিস্তারিত তালিকা আলাদা: [API_IMPLEMENTATION_GUIDE.md](API_IMPLEMENTATION_GUIDE.md)। প্রতিটা request-এর হুবহু response দেখতে Postman collection-এর **Examples** দেখুন।

---

## ১. Pure Pool কী?

মাদ্রিদে **সুইমিং পুলের installation আর maintenance সেবা** দেওয়া একটা কোম্পানির ডিজিটাল সিস্টেম। কোম্পানির টেকনিশিয়ান গ্রাহকের পুলে গিয়ে পুল পরিষ্কার করে, পানি পরীক্ষা করে, যন্ত্রপাতি দেখে। সিস্টেমটা সেই পুরো কাজ চালায়: গ্রাহক সাইন-আপ থেকে শুরু করে quote, contract, payment, নিয়মিত visit, মেরামত, জরুরি অবস্থা, report আর চ্যাট পর্যন্ত।

### তিনটা প্রোডাক্ট, একটাই ব্যাকএন্ড

| প্রোডাক্ট | কে ব্যবহার করে | কী দিয়ে বানানো | Role |
| --- | --- | --- | --- |
| **Customer website + app** | পুলের মালিক (ঘর, হোটেল, কমিউনিটি) | Web (Vercel) + mobile app | `CUSTOMER` |
| **Technician app** | মাঠের টেকনিশিয়ান | Mobile app | `TECHNICIAN` |
| **Back Office dashboard** | অফিসের কর্মী, ম্যানেজার | Web (Netlify) | `BACK_OFFICE`, `MANAGER`, `ADMIN` |

তিনটাই একই API (`/api/v1`) ব্যবহার করে। কে কোন data দেখবে সেটা ব্যাকএন্ড role দেখে নিজেই ঠিক করে, তাই ফ্রন্টএন্ডে আলাদা করে ফিল্টার করতে হয় না।

> **ডেমো ডেটা সম্পর্কে:** Figma আর live সাইটে যে নাম, দাম, তারিখ দেখা যায় (Carlos Martínez, €4,400 ইত্যাদি) সবই নমুনা। আসল data আসবে API থেকে।

---

## ২. মূল ব্যবসায়িক ধারণা (এটা না বুঝলে বাকিটা বোঝা যাবে না)

১. **Installation বাধ্যতামূলক।** প্রতিটা গ্রাহককে প্রথমে Pure Pool-এর installation process-এর ভেতর দিয়ে যেতে হয়। "শুধু maintenance নেব" বলে কিছু নেই।

২. **প্রথম বছরের maintenance installation-এর দামের মধ্যেই ধরা।** গ্রাহক একটাই payment করে (installation + ১ম বছরের maintenance)।

৩. **কোনো মাসিক subscription বা auto-charge নেই (V1)।** Stripe-এ recurring subscription বানাতে হবে না। বছরের পর বছর renewal অফিস নিজে হাতে তৈরি করে (গ্রাহক সাইন করে, আলাদা invoice হয়)। ওয়েবসাইটে যে "€60 / month" দেখা যায় সেটা পুরোনো ডিজাইনের নমুনা; ব্যাকএন্ডের হিসাব **বার্ষিক plan**:

| Plan | বার্ষিক দাম | Visit |
| --- | --- | --- |
| Essential | €880 | প্রতি ২ সপ্তাহে |
| Pro | €2,640 | প্রতি সপ্তাহে |
| Elite | €4,400 | প্রতি সপ্তাহে + priority support |

৪. **Maintenance-এর ১২ মাস শুরু হয় contract-এর start date থেকে** (অফিস যে তারিখ দেয়, না দিলে payment-এর তারিখ)। কিন্তু visit তৈরি শুরু হয় installation শেষ হলে।

৫. **Account approve মানে maintenance চালু নয়।** অফিস approve করলে গ্রাহক শুধু login করতে, নিজের pool দেখতে আর quote পেতে পারে।

---

## ৩. গ্রাহকের পুরো যাত্রা (lifecycle)

```
Register → ইমেইল code → Pool তথ্য (৫ ধাপ) → Submit for review
   ↓ (অফিস approve)
Installation quote আসে → গ্রাহক Accept → Contract তৈরি → ডিজিটাল সাইন
   ↓
Invoice (installation + ১ম বছর) → Payment
   ↓ (payment হলে নিজে নিজে)
Installation job বুক হয় → টেকনিশিয়ান assign → installation শেষ
   ↓ (শেষ হলে নিজে নিজে)
Maintenance শুরু: সাপ্তাহিক/পাক্ষিক visit নিজে তৈরি, একই টেকনিশিয়ান, একই দিনে
   ↓ (১২ মাস পর)
অফিস renewal contract তৈরি করে → গ্রাহক সাইন → নতুন invoice → পরের বছর
```

Pool-এর `onboardingStatus`: `PENDING_REVIEW → APPROVED → QUOTED → CONTRACTED → ACTIVE`। এটা দিয়ে গ্রাহকের স্ক্রিনে "আপনি এখন কোন ধাপে" দেখানো যায়।

**অ্যাকাউন্ট approve না হওয়া পর্যন্ত** customer শুধু registration, upload, notification, চ্যাট আর pool তথ্য ব্যবহার করতে পারে। বাকি সবকিছুতে `403 ACCOUNT_PENDING_REVIEW` আসে। এই স্ক্রিনে "আপনার অ্যাকাউন্ট রিভিউ হচ্ছে" দেখাতে হবে।

---

## ৪. টাকা-পয়সার নিয়ম

### ৪.১ Installation / বার্ষিক plan
Quote accept → contract (দাম **lock**, পরে আর বদলায় না) → গ্রাহকের সাইন → Invoice → Payment। **সাইন ছাড়া invoice হয় না।**

### ৪.২ Repair (মেরামত): ৫০% আগে + ৫০% পরে
প্রতিটা repair-এই (ছোট বড় সব):
১. টেকনিশিয়ান quote request করে (**কমপক্ষে ২টা ছবি** লাগে) → অফিস দাম বসিয়ে পাঠায়
২. গ্রাহক accept করে → **ডিজিটাল সাইন বাধ্যতামূলক**
৩. ৫০% deposit invoice → গ্রাহক দিলে repair job বুক হয়
৪. কাজ শেষে report approve হলে বাকি ৫০% invoice **নিজে তৈরি হয়**

### ৪.৩ বাড়তি chemical
Regular chemical plan-এর মধ্যেই। কোনো visit-এ pool-এর আকারের তুলনায় অনেক বেশি লাগলে টেকনিশিয়ান কারণ লিখে দেয়, তখন একটা **pending charge** তৈরি হয়। অফিস যাচাই করে approve করলেই গ্রাহকের কাছে invoice চলে যায়; না চাইলে waive করে।

### ৪.৪ Extra visit
প্রতি pool, প্রতি contract year-এ **১টা extra visit ফ্রি**, renewal হলে আবার ১টা। এর পরের extra visit-এ pending charge তৈরি হয়।

### ৪.৫ Pool তথ্য ভুল হলে
Pool-এর ধরন, মাপ, volume, shape, পানির ধরন, surface বা ঠিকানা বদলাতে হলে (টেকনিশিয়ান বা গ্রাহক যেই করুক) **অফিস যাচাই না করা পর্যন্ত সেভ হয় না**। Access note, equipment note-এর মতো ছোট জিনিস সরাসরি সেভ হয়। অফিস approve করার সময় চাইলে "price adjustment" quote পাঠাতে পারে; গ্রাহক accept করলে invoice হয়। সই করা contract-এর record বদলায় না।

### ৪.৬ Payment কীভাবে হয়
- **Card:** Stripe। ব্যাকএন্ড `clientSecret` দেয়, ফ্রন্টএন্ড Stripe-এর SDK দিয়ে পেমেন্ট নেয়। **Payment confirm হয় Stripe webhook-এ**, ফ্রন্টএন্ড success redirect-এ নয়। তাই পেমেন্টের পর invoice-এর status আবার fetch করতে হবে।
- **অফিস হাতে:** "Mark as paid" (অফলাইন/ব্যাংক ট্রান্সফার)।
- Invoice status: `DRAFT`, `ISSUED`, `PAID`, `VOID`। স্ক্রিনে দেখানোর জন্য API `displayStatus` (`WAITING`, `OVERDUE`, `PAID`) আর `daysLate` দেয়।
- সব দাম ইউরোতে, VAT (IVA) 21%।

---

## ৫. অটোমেশন (ব্যাকএন্ড নিজে যা করে)

ফ্রন্টএন্ডকে এগুলো বানাতে হবে না, শুধু ফলাফল দেখাতে হবে:

| কী ঘটে | কখন |
| --- | --- |
| Installation quote তৈরি | অফিস sign-up approve করলে |
| Contract তৈরি | গ্রাহক installation quote accept করলে |
| Installation job বুক | Installation invoice paid হলে |
| টেকনিশিয়ান assign (দূরত্ব, ব্যস্ততা, shift, ছুটি দেখে) | প্রতি মিনিটে নিজে, অথবা অফিস "Auto-assign all" চাপলে |
| সাপ্তাহিক/পাক্ষিক maintenance visit তৈরি | Installation শেষ হলে; পরে প্রতি ঘণ্টায় ৩৫ দিন আগে পর্যন্ত |
| Repair job বুক | গ্রাহক সাইন/deposit দিলে |
| Repair-এর ৫০% balance invoice | Repair report approve হলে |
| Report-এ flag বসানো (ভুল reading, কম ছবি, ছোট visit, কপি করা reading) | টেকনিশিয়ান report জমা দিলে |
| ফ্রি extra visit গোনা | Extra visit-এর report approve হলে |
| Quote expire | "valid until" পার হলে |
| Contract expire, renewal reminder (৩০ দিন আগে) | নিয়মিত |
| Overdue invoice-এর notification/email | Due date পার হলে |
| "Technician on the way" notification | টেকনিশিয়ান EN_ROUTE করলে |

**যে কাজগুলো সবসময় মানুষ করে:** sign-up approve, quote-এর দাম বসানো, contract সাইন, অফলাইন payment confirm, report approve, pool তথ্য verify, chemical charge verify, incident "sorted" করা, renewal তৈরি।

**Technician assignment-এর নিয়ম:** আগে দেখা হয় shift/ছুটি, তারপর দিনের capacity, তারপর কার কাজ কম ও কে কাছে। কোনো zone-এর বাধা নেই। যে job কাউকে দেওয়া যায় না সেটা Schedule-এর "not yet assigned" তালিকায় থাকে।

---

## ৬. স্ক্রিন-ভিত্তিক গাইড

### ৬.১ Customer website / app

| স্ক্রিন | কী কাজ | মূল data |
| --- | --- | --- |
| Home | কোম্পানির পরিচিতি, plan, FAQ, "Get a free quote" | `GET /public/plans`, `POST /public/leads` |
| Register (৬ ধাপ) | ১) নাম/ইমেইল/পাসওয়ার্ড ২) ইমেইলে আসা ৬ সংখ্যার code ৩) ঠিকানা ৪) pool-এর ধরন/মাপ/পানি ৫) shape ৬) ছবি (সর্বোচ্চ ৪) ৭) equipment note → Review → Submit | `/auth/register`, `/onboarding/pool` |
| Login / Forgot password | ইমেইল → ৬ সংখ্যার code → নতুন পাসওয়ার্ড | `/auth/*` |
| **My Pool** (একাধিক pool থাকলে switcher) | চারটা tab: **Overview** (specs, পরের visit ও টেকনিশিয়ান), **Water Condition** (সর্বশেষ reading, আদর্শ range, chart), **Equipment** (যন্ত্র, warranty, manual), **Service Visit** (visit-এর তালিকা) | `/pools/:id`, `/pools/:id/water` |
| Service History | আগের সব visit: তারিখ, ধরন, টেকনিশিয়ান, pH/chlorine/alkalinity/temp, report | `/visit-reports` |
| Billing | Invoice তালিকা, filter (Paid/Outstanding), sort, Pay, PDF | `/invoices` |
| Quotes & Proposals | তিন tab: Pending / Accepted / Past। Detail-এ খরচের হিসাব, ছবি, টেকনিশিয়ানের নোট, Accept, Decline (কারণসহ), Reopen, PDF | `/quotes` |
| Contract সাইন | Contract পড়ে নাম লিখে সাইন | `/contracts/:id/sign` |
| Service Request | সমস্যা জানানো (যন্ত্র নষ্ট, পানির সমস্যা, special cleaning, জরুরি leak, সাধারণ প্রশ্ন), urgency, ছবি। চলমান request-এর তালিকা (Submitted/Scheduled/In progress/Completed) | `/service-requests` |
| Documents | Warranty, manual, certificate; sort/filter | `/documents` |
| Pool Settings | ঠিকানা, access note, specs বদলানো (কিছু সরাসরি, কিছু অফিসের যাচাইয়ের পর) | `PATCH /pools/:id` |
| Profile menu | নাম, পাসওয়ার্ড, ভাষা (en/es/de/fr/nl), logout | `/auth/me` |
| AI chat bubble | সহায়ক বট; দরকারে অফিসের মানুষকে handoff | `/conversations` |
| Notifications (ঘণ্টা) | সব বার্তা, unread count | `/notifications` |

### ৬.২ Technician app

| স্ক্রিন | কী কাজ |
| --- | --- |
| Login / Forgot / OTP / নতুন পাসওয়ার্ড | অফিস টেকনিশিয়ান বানালে ইমেইলে পাসওয়ার্ড সেট করার code যায় |
| **Home** | চলমান কাজ, "Up next" (আজকের বাকি কাজ), "Completed" |
| **Schedule** | মাসের calendar + নির্বাচিত দিনের তালিকা |
| **+ (Quick action)** | দুটো পথ: **Request a quote** আর **Report incident** |
| **Service Details** | গ্রাহকের নাম, ঠিকানা, Call, Navigate; pool specs; আগের visit-এর reading; যন্ত্র ও warranty; অফিসের নোট; **Start Service** / **Report Issue** |
| **Visit flow** (ধাপে ধাপে, progress bar ও timer সহ) | ১) **Confirm Pool**, "Confirm Arrival" ২) **Before Photos** ৩) **Water Readings** (pH, chlorine, alkalinity, temperature, + / − বোতাম, আদর্শ range-এর রং সহ) ৪) **Work Done** (checklist, chemical + পরিমাণ, parts, যন্ত্র; যন্ত্র Replace/Add, barcode scan) ৫) **After Photos** ৬) **Notes** (গ্রাহকের জন্য ও অফিসের জন্য আলাদা) ৭) **Review & Complete** → "Complete Service" |
| Pool Data Verification (প্রথম visit) | Pool-এর তথ্য ঠিক আছে কিনা মিলিয়ে দেখা, ভুল থাকলে ঠিক করা ("Approve With Corrections") |
| Request a Quote | ধরন (যন্ত্র নষ্ট, ক্ষয়, leak, structural, upgrade), গ্রাহক, যন্ত্র, replacement part, সংখ্যা, শ্রমঘণ্টা, urgency, **≥২ ছবি**, নোট |
| Report Incident / Emergency | গ্রাহক, তীব্রতা (Caution / Critical), ধরন, বিবরণ, ছবি |
| Chat | অফিস ও গ্রুপের সাথে মেসেজ |
| Profile | Edit profile, Password & Security, My Works (শেষ করা কাজ), Language, Notifications, FAQ, Privacy, Terms, Log out |

Visit-এর অবস্থা: `ASSIGNED → EN_ROUTE → IN_PROGRESS → SUBMITTED → COMPLETED`। টেকনিশিয়ান report জমা দিলে `SUBMITTED`; **অফিস approve করলে** `COMPLETED` হয় আর গ্রাহক report দেখতে পায়।

### ৬.৩ Back Office dashboard (বাঁ পাশের মেনু অনুযায়ী)

| মেনু | কী কাজ |
| --- | --- |
| **Overview** | KPI (গ্রাহক, আজকের visit, খোলা সমস্যা, quote বাকি, নতুন sign-up, unpaid invoice), "Needs your attention" তালিকা (Emergency, Price it, Review, Assign, Check), "Today's team" (কে কোথায়, কতগুলো শেষ) |
| **Emergency** | টেকনিশিয়ানের জানানো সমস্যা। Tab: Emergencies/Open/Being handled/Sorted। Detail-এ **Send technician**, **Mark as sorted** |
| **Schedule** | দিনের সব visit টেকনিশিয়ান ধরে। উপরে "Not yet assigned" তালিকা + **Auto-assign all** + **+ New job** (৩ ধাপ: pool বাছাই → কাজের ধরন/urgency → টেকনিশিয়ান ও সময়, সেরা টেকনিশিয়ান "suggested")। Visit ক্লিক করলে drawer: Reassign, Change time, Cancel visit (কারণসহ, Undo)। **Full calendar** |
| **Requests** | গ্রাহকের অনুরোধ। Tab: New/Assigned/In progress/Done। **Assign** (suggested টেকনিশিয়ান), Reassign, Cancel assignment |
| **Quotes** | Tab: To price / Sent / Accepted / Turned down। "To price"-এ গিয়ে দাম বসানো (লাইন, VAT, validity ৭/১৪/৩০/৬০ দিন, শুরুর তারিখ, গ্রাহকের জন্য বার্তা) → **Send to customer** বা Save for later। Sent quote-এ Send a reminder, Change and resend, Cancel |
| **Sign-ups** | নতুন গ্রাহকের তালিকা (Waiting/Approved/Turned down)। Detail-এ গ্রাহকের লেখা তথ্য, **কোন field বাদ আছে** (Missing), Edit করে ঠিক করা, **Approve account** বা **Turn down** (কারণসহ) |
| **Customers** | গ্রাহক তালিকা (ধরন, pool সংখ্যা, এলাকা, plan, contract, payment অবস্থা, শেষ visit; "Show blocked only")। Detail-এর tab: Overview (schedule, যোগাযোগ, billing, notes), **Pools** (specs, equipment, readings, visit history), **Visits**, **Money** (invoice/quote), **Contracts**। **Set up schedule** (কোন pool, কত ঘন ঘন, কোন বার, কখন, কোন টেকনিশিয়ান), **Message** |
| **Visit reports** | জমা পড়া report। Tab: To check / Approved / Sent back। Flag দেখা (যেমন "Low chlorine", "Not enough photos")। Detail: reading-এর সারণি (আজকের, কী হওয়া উচিত, গতবার, পরিবর্তন), ছবি, কাজ, chemical, নোট। **Approve** বা **Send back** (কী ঠিক করতে হবে বেছে) |
| **Technicians** | টিম। Tab: Working today / All। Detail: আজকের কাজ, This week, Recent visits, Quotes raised, Details। **New technician**, Edit details, **Mark as not available** (কারণ, কয়টা visit প্রভাবিত, reassign নাকি unassigned রাখা), **Remove from team** |
| **Invoices** | KPI (মোট বাকি, ৩০+ দিন বাকি, এ মাসে আদায়, payment rate)। Tab: All/Paid/Waiting/Overdue। **New invoice**। Detail: Mark as paid, Send reminder, Download PDF, payment history |
| **Contracts** | Tab: Active / Ending soon / Expired। **New contract**। Detail: কী কী অন্তর্ভুক্ত, সাইনের অবস্থা, গুরুত্বপূর্ণ তারিখ, PDF |
| **Messages** | তিনটা ভাগ: Technicians / Groups / Customer chats। Unread সংখ্যা, নতুন কথোপকথন ও গ্রুপ তৈরি, গ্রাহকের পাশে pool/contract/payment তথ্য। AI থেকে handoff হয়ে এলে ওপরে banner |
| **Settings › Staff** | অফিসের কর্মী যোগ (ইমেইল invite), role |
| **Settings › Prices and services** | ছয়টা tab: **Plans**, **Labour and parts** (ঘণ্টার মজুরি + parts তালিকা), **Equipment** (ধরন ও brand), **Chemicals** (একক ও স্বাভাবিক পরিমাণ), **Water ranges** (pH, chlorine, alkalinity, temperature-এর সীমা + live preview), **Visit checklist** (ক্রম বদলানো যায়) |
| **Profile** | নিজের তথ্য, পাসওয়ার্ড |

**Header-এ:** search box (গ্রাহক/pool/টেকনিশিয়ান), notification ঘণ্টা, আর লাল **emergency banner** (খোলা জরুরি সমস্যা থাকলে)। বাঁ মেনুর badge-এর সংখ্যা আসে `GET /dashboard/navigation-counts` থেকে।

---

## ৭. Real-time আর notification

- সব notification database-এ জমা থাকে (`GET /notifications`) এবং একই সময়ে Socket.IO দিয়ে আসে।
- Socket.IO তে connect করুন `auth: { token: accessToken }` দিয়ে। Event: `notification:new`, `message:new`, `conversation:updated`, `conversation:read`, আর শুধু অফিসের জন্য `office:alert` (নতুন emergency, নতুন request, quote-র দাম বাকি ইত্যাদি)।
- Mobile **push notification এখনও নেই** (শুধু app-এর ভেতরের notification, socket আর email)।

---

## ৮. ফ্রন্টএন্ডে কাজ করার সময় যা মাথায় রাখবেন

1. **সব response একই ছাঁচের:** `{ success: true, data, meta? }` বা `{ success: false, error: { code, message } }`। List-এ `meta` তে `page`, `limit`, `total`, আর অনেক জায়গায় tab-এর গোনা `counts`।
2. **Enum বড় হাতের** (`WATER_QUALITY`, `CAN_WAIT`)। স্ক্রিনে সুন্দর নাম ("Water quality issue") দেখানোর mapping ফ্রন্টএন্ডকে বানাতে হবে।
3. **তারিখ ISO (UTC)।** দেখানোর সময় Europe/Madrid সময়ে বদলাতে হবে। `scheduleBoard`-এর মতো কিছু endpoint স্থানীয় দিন (`YYYY-MM-DD`) নেয়।
4. **টাকা শুধু সংখ্যা** (`4400`)। ইউরো চিহ্ন ও ফরম্যাট ফ্রন্টএন্ডের কাজ।
5. **Token:** `accessToken` ১৫ মিনিটের, `refreshToken` দিয়ে নতুন নিন (`/auth/refresh`)। প্রতিবার refresh করলে নতুন refresh token আসে, পুরোনোটা বাতিল।
6. **Upload:** ছবি আগে `POST /uploads` (multipart, ফিল্ড `files`, সর্বোচ্চ ৪টা, jpg/png/webp/pdf) দিয়ে URL নিন, তারপর সেই URL অন্য request-এ পাঠান।
7. **Role-ভিত্তিক:** একই endpoint (`/visits`, `/quotes`, `/invoices`) role অনুযায়ী আলাদা data দেয়। গ্রাহক শুধু নিজেরটা, টেকনিশিয়ান শুধু নিজের কাজ।
8. **PDF** (`/invoices/:id/pdf`, `/quotes/:id/pdf`, `/contracts/:id/pdf`) সরাসরি ফাইল ফেরত দেয়; `?inline=true` দিলে ব্রাউজারে খোলে।
9. **Error code:** `ACCOUNT_PENDING_REVIEW` (অ্যাকাউন্ট রিভিউতে), `VISIT_CONFLICT` (সময় মিলে গেছে, `force: true` দিয়ে জোর করা যায়), `VALIDATION_ERROR` (message-এ কোন field ভুল)।

---

## ৯. এখনও যা নেই বা অনিশ্চিত

- **Push notification** (mobile)।
- **Chat-এ online status ও typing indicator** (Figma-য় আছে, ব্যাকএন্ডে নেই)।
- **Static পেজ** (FAQ, Terms, Privacy, Water safety) এর content API নেই; ফ্রন্টএন্ডে স্থির লেখা বসাতে হবে।
- ওয়েবসাইটের `/contact` পেজ নেই; contact ফর্ম `POST /public/leads` ব্যবহার করে।
- **ডিজিটাল সাইন** মানে সম্মতির রেকর্ড (নাম, পদবি, সময়, IP), আইনগতভাবে যাচাই-করা e-signature সেবা নয়।
- **Chemical allowance-এর হিসাবের সূত্র** ক্লায়েন্ট এখনও নিশ্চিত করেনি (ডিজাইনারের প্রস্তাবিত সূত্র চলছে)।
- Figma-র সব স্ক্রিন প্রতিটা বিন্দু ধরে মেলানো হয়নি। Back Office সবচেয়ে ভালোভাবে মেলানো। Client mobile app আর auth/FAQ পেজ কম খুঁটিয়ে দেখা। ইন্টিগ্রেশনের সময় কোনো field বা স্ক্রিনের অমিল পেলে জানালে ব্যাকএন্ড দ্রুত ঠিক করা যাবে।
