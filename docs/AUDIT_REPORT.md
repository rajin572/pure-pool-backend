# ব্যাকএন্ড অডিট — ১৬ নভেম্বর ২০২৬

সম্পূর্ণ সোর্স, মডেল, রুট, ব্যবসায়িক নিয়ম, অথেনটিকেশন, বিলিং, শিডিউল, রিপোর্ট, আপলোড ও ডকুমেন্টেশন পর্যালোচনা করা হয়েছে।

সংশোধন করা হয়েছে:

- চ্যাটে অনুমতি এড়িয়ে অন্য গ্রাহককে যোগ করা, অননুমোদিত পুল অ্যাক্সেস এবং টেকনিশিয়ানকে অন্যের রিপোর্ট দেখানোর সমস্যা।
- একই রিফ্রেশ টোকেন একাধিকবার ব্যবহার, সাসপেন্ডেড অ্যাকাউন্টের রিফ্রেশ এবং লগআউট/পাসওয়ার্ড পরিবর্তনের পর পুরোনো টোকেন চালু থাকার সমস্যা।
- পেমেন্টে ডুপ্লিকেট রেকর্ড/আংশিক আপডেট, রিনিউয়াল পুনরায় প্রসেসে মেয়াদ বদল এবং পেমেন্ট রিট্রাইয়ে সক্রিয় পুলের স্ট্যাটাস পিছিয়ে যাওয়া।
- শিফট শেষ, ছুটি, overlapping ভিজিট ও concurrent assignment যাচাই; কনট্রাক্টের বাইরের শিডিউল ও ভুল recurrence ইনপুট আটকানো।
- রিপোর্ট ছাড়া ভিজিট সাবমিট, ভুল approval ইনপুট, অন্য repair job দিয়ে balance invoice এবং গ্রাহক-পুল রেফারেন্স মিসম্যাচ।
- MongoDB filter injection, অকার্যকর ইনপুট, ভুয়া file MIME, ভুল Postman উদাহরণ ও ডকুমেন্টেশনের বিপরীত নিয়ম।
- নিরাপত্তা সতর্কতা থাকা ডিপেন্ডেন্সি আপডেট; lockfile ও বাস্তব MongoDB/HTTP regression tests যোগ করা হয়েছে।

যাচাই: **৩১টি টেস্ট পাস**, syntax check পাস, production dependency audit-এ **০টি পরিচিত vulnerability**। Stripe webhook স্থানীয়ভাবে স্বাক্ষরসহ পরীক্ষা করা হয়েছে।

চালাতে **MongoDB replica set/Atlas লাগবে**। লাইভ Stripe, SMTP, Cloudinary, AI ও frontend integration এখনও পরীক্ষা হয়নি। Client-approved commercial policy, private file delivery, পূর্ণ e-signature, annual visit cap এবং অন্যান্য সীমাবদ্ধতা [VALIDATION_AND_GAPS.md](VALIDATION_AND_GAPS.md)-এ আছে।

ডিপেন্ডেন্সি যাচাইয়ের সূত্র: [Zod security advisory](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5), [Nodemailer releases](https://github.com/nodemailer/nodemailer/releases)।
