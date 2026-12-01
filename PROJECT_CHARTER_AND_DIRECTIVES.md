# 🏛️ دستور المنظومة المعماري والميثاق الهندسي الدائم (Project Charter & Core Directives)
## مشروع محرك استخبارات وأربتراج بينتريست | Pin Arbitrage Engine (PAE)

> **الحالة:** وثيقة معمارية ملزمة (Unified SSOT Architectural Contract — **Post-Wave 6 Clean-Slate Final Architecture**).  
> **البنية المعتمدة:** Fastify v5 (Node.js 22) + Native PostgreSQL 16 (`pae-postgres` على InstaBox VM — ترحيلات `001..029`) + رسم بياني لادائري للوحدات (`0-SCC Module DAG`) + عزل كامل لمساحات العمل المتعددة (`Multi-Workspace Isolation`) + خزنة كوكيز مشفرة بصرامة (`enc:v1:` AES-256-GCM) + تطبيقات واجهة أمامية صافية (`/assets/js/*.js` + `/pae-shell.js`).  
> **الهدف:** توثيق رؤية المشروع والثوابت التقنية النهائية بعد اكتمال الموجات الست (Waves 1–6) لضمان عدم عودة أي طبقات متقادمة أو استثناءات موروثة.

---

## 🎯 1. الرؤية الاستثمارية والأعمدة التشغيلية (Core Vision & Pillars)

محرك **Pin Arbitrage Engine** هو منصة استخبارات وتحليل بيانات متعددة المساحات مصممة لأصحاب مواقع الأربتراج وناشري المحتوى عبر 5 أعمدة متكاملة:

1. **عمود المنافسين وديناميكية المنصة (`Creator Hub` — `/api/creators/*`):**
   * مراقبة الحسابات الصاعدة والمنهارة عبر الفوارق الزمنية الفعلية في `competitor_history_snapshots` (`reach_delta_7d`، `views_delta_7d`، `delta_reach_24h`) والتصفية التلقائية للحسابات الميتة (`0/0` و `1/1`) مع حماية دائمة لحسابات `own` و `system`.
   * التمييز الدقيق بين **Total audience** (`monthly_reach`) و **Impressions** (`profile_views`) والحفاظ على سقف بينترست العام (`10,000,001` / `10M+`).
   * فصل تام بين حذف لقطات الحساب (`DELETE /api/creators/snapshot`) وحذف لقطات الدبوس اليومية (`DELETE /api/pins/:pin_id/snapshots/:target` / `daily-metrics/:date`)، مع تحويل توافقي تلقائي في Fastify من `/api/competitors/*` إلى `/api/creators/*`.

2. **عمود الكلمات المفتاحية والسيرب (`Keywords & SERP Velocity`):**
   * تتبع ترتيب الدبابيس النشطة والمزاحة ضمن `keyword_serp_positions` (`is_displaced = FALSE | TRUE`) وحساب سرعة الحفظ الحقيقية `daily_save_velocity` عبر `pins_daily_metrics` و `src/lib/math.mjs`.
   * رصد الدبابيس المزاحة (Displaced Vault)، فحص فرص الاستحواذ (`vacuum_opportunity_score`)، ونبض الـ 24 ساعة الشامل (`/api/pulse/24h` بميزانية حجم `< 900 KiB` مع الحفاظ على دقة مؤشرات KPI بنسبة 100%).

3. **عمود العناقيد وحملات التتبع (`Campaign Folders, Tracked Pins & Pin Graph`):**
   * عزل صارم لكل مساحة عمل عبر مفاتيح أجنبية مركبة `(folder_id, workspace_id)` عبر جداول `keyword_folders` و `campaign_tracked_pins` و `campaign_pin_graph_seeds` و `workspace_watchlist`.
   * كشف احتكار النطاقات والحسابات والدبابيس المشتركة عبر مصفوفة التقاطع (`calculateFolderCrossover`) وموسّع الرسم البياني (`scripts/cluster-intelligence.mjs`).

4. **عمود الاستكشاف المبكر (`Newborn Discovery Studio` — `/discover`):**
   * اصطياد الدبابيس الصاعدة الحديثة عبر 9 أسطح اكتشاف وتصنيفها بدرجة `golden_score` داخل جدول المرحّلات `newborn_candidates` وبناء العناقيد الدلالية (`newborn_keyword_clusters`).
   * ترقية الدبابيس المؤهلة حصرياً إلى جداول V4 المعتمدة (`universal_master_pins` + `campaign_tracked_pins` للمجلدات أو `workspace_watchlist` للتتبع المستقل) بعد التقاعد النهائي وحذف جدول `newborn_daily_anchors` في الترحيل `028b_drop_newborn_daily_anchors.sql`.

5. **عمود النطاقات وشبكات الإعلانات (`Domains Studio` — `/domains` & `domain_intelligence_rollup`):**
   * **سياسة ظهور النطاقات الصريحة (قاعدة منتج غير قابلة للمساس):** يجب الإبقاء على **100% من المواقع والمنصات الخارجية ظاهرة بالكامل** في `/domains` و `domain_intelligence_rollup` — بما يشمل صراحةً `youtube.com` و `facebook.com` و `instagram.com` و `tiktok.com` و `amazon.com` و `etsy.com` و `amzn.to` و `bit.ly` وسائر المواقع الخارجية.
   * **الاستثناء الوحيد المسموح به:** استبعاد **نطاقات بينترست الداخلية فقط** (`pinterest.*`، `pinimg.com`، `pin.it`) عبر `isPinterestInternalDomain` و `PINTEREST_INTERNAL_DOMAIN_SQL_REGEX` في `src/modules/domains/domain-constants.mjs`. يُحظر نهائياً إعادة إدخال أي قوائم حظر للمنصات الاجتماعية أو المتاجر.
   * فحص `ads.txt`، شبكات الإعلانات، وعمر النطاق (WHOIS/RDAP) عبر الحماية المثبّتة ضد SSRF وتثبيت عناوين IP (`src/lib/net-guard.mjs`).

---

## 🏗️ 2. البنية المعمارية النهائية (Post-Wave 6 Clean-Slate Architecture)

* **رسم بياني لادائري للوحدات (`0-SCC Module DAG` — `scripts/check-module-dag.mjs`):**
  * **صفر (`0`) اعتماديات دائرية (SCCs)** و **صفر (`0`) تصديرات ميتة** في `src/`، وفق تدرج طبقي صارم:
    * `Layer 0`: `src/domain/normalizers.mjs`، `src/lib/math.mjs`، `src/utils.mjs`
    * `Layer 1`: `src/db/client.mjs`، `src/lib/{secret-crypto,net-guard,ttl-cache,cache-registry,sql-guards}.mjs`، `src/ui/{shell-asset,client-assets}.mjs`
    * `Layer 2–3`: `src/domain/pin-intelligence.mjs`، `src/core/pinterest/*`، `src/modules/workspaces/{context,tracking}.mjs`، `src/modules/pins/repository.mjs`، `src/modules/keywords/{folders-crossover-helpers,campaign-enrollment}.mjs`
    * `Layer 4–6`: خدمات النطاق (`src/modules/*`) ← المسارات (`src/routes/*` و `src/plugins/api-routes.mjs`) وواجهات SSR + حزم JS الصافية (`src/ui/**-client-app.mjs` بدون أي وسوم `<script>` مضمّنة) ← نقاط الدخول (`src/server.mjs`، `scripts/*.mjs`، `workers/wake-shield/src/index.mjs`).
* **بوابة الحافة (`workers/wake-shield/src/index.mjs`):** وكيل Cloudflare Zero-Trust يتحقق من الكوكيز الموقعة بـ `HMAC-SHA256`، يحمي من CSRF ومحاولات التخمين، ويوقظ آلة InstaBox عند الطلب.
* **قاعدة البيانات الموحدة (`PostgreSQL 16` — `Migrations 001..029`):**
  * نواة الدبابيس الرباعية (`universal_master_pins`، `pins_daily_metrics`، `keyword_serp_positions`، `competitor_board_pins`) مع عزل مساحات العمل (`workspaces`، `workspace_settings`، `campaign_tracked_pins`، `campaign_pin_graph_seeds`، `workspace_watchlist`)، مع إلغاء جميع التفافات التوافقية المتقادمة لأخطاء المخطط `42703`/`42P01`.
* **المستودع الموحد للدبابيس (`src/modules/pins/repository.mjs:ingestPinsBatch`):** بوابة الكتابة الوحيدة لجميع الأعمدة، تفرض التحقق الصارم من معرفات Snowflake الرقمية (`/^\d{10,30}$/`)، التحديثات الإيجابية المتناظرة لـ `save_count` و `repin_count` (مع الحفاظ على القيم الإيجابية القائمة أمام اللقطات غير المُرطّبة `NULL`/`0`)، التحديثات التصاعدية `GREATEST` لعدادات التفاعل (`comment_count` و `share_count` و `reaction_count`)، والفرز الحتمي `ORDER BY pin_id ASC`.
* **منصة الزواحف الموحدة (`scripts/lib/fleet-runner.mjs`):** إدارة موحدة لدورة حياة أساطيل الـ 20 عاملاً (`ABS(hashtext(pin_id::text)::bigint) % 20 = $workerIndex`) وعقود إيجار النشاط الرسمية لـ InstaBox (`PUT`/`DELETE /activity-leases/{taskId}`) وإغلاق `sql.end()` بأمان داخل `finally`.

---

## 🚫 3. الخطوط الحمراء المعمارية والأمنية (Untouchable Invariants)

1. **معمارية الكوكيز ثنائية النطاق (`Two-Zone Cookie Architecture` — `src/modules/newborn/cookie-router.mjs`):**
   * **`ZONE_AUTH_SESSION`:** تستخدم أسطح الاكتشاف (`RelatedModulesResource`، بحث الدبابيس، خلاصات اللوحات و Home Feed) الكوكيز المشفرة والمعزولة لمساحة العمل النشطة فقط، وتتراجع بهدوء عند `412`/`401` دون تعطيل قاطع الدائرة.
   * **`ZONE_ZERO_COOKIE` (`_auth=0` الصارم):** تعمل نقاط القياس والترطيب (`PinResource`، صفحات `/pin/{id}/`، `Pidgets`، `UserResource`، `InterestResource`) بدون أي كوكيز نهائياً لمنع إخفاء `save_count` أو تجريد `pin_join`.
   * **حظر الكوكيز من جهة العميل وعزل المساحات:** رفض أي كوكيز مرسلة في جسم الطلب (`400 CLIENT_COOKIE_FORBIDDEN`)، ومنع المساحات `id >= 2` تماماً من وراثة كوكي المساحة `1` أو المتغير البيئي `PINTEREST_COOKIE`.
2. **خزنة التشفير الصارمة `enc:v1:` (`src/lib/secret-crypto.mjs` + الترحيل `029_enforce_encrypted_cookies.sql`):**
   * جميع كوكيز مساحات العمل مشفرة إلزامياً بـ `AES-256-GCM` مع ربط `AAD = workspace:${workspaceId}:pinterest_cookie` ودعم تدوير المفاتيح دون توقف عبر `COOKIE_ENCRYPTION_KEY_PREV`.
   * **صفر تراجع للنص الصريح (Zero Plaintext Fallbacks):** الكتابة بدون `COOKIE_ENCRYPTION_KEY` تفشل فوراً بـ `503 COOKIE_ENCRYPTION_KEY_MISSING`، وقراءة أي قيمة غير مسبوقة بـ `enc:v1:` تفشل بـ `500 UNENCRYPTED_SECRET_REJECTED`، مع قيد قاعدة البيانات `chk_ws_settings_cookie_enc_v1`.
3. **دقة العدادات ومنع طفرات التهيئة (`Math & Hydration SSOT`):**
   * `save_count` و `repin_count` عدادان مستقلان؛ يُحظر نسخ `LikeAction` أو `repin_count` إلى `save_count` (`has_explicit_saves === false` يحفظ `save_count = NULL`).
   * قمع قفزة التهيئة الأولية إلى `0` عبر `evaluateCanonicalHydrationRules` وإلزام `calculateDailyVelocity` بتمرير كائن خيارات صريح.
4. **أمان الواجهة وتجزئة حزم العميل (`src/ui/client-assets.mjs` + `public/pae-shell.js`):**
   * جميع ملفات `src/ui/**-client-app.mjs` عبارة عن JavaScript صافٍ بدون وسوم `<script>` وتُخدم كأصول ثابتة غير قابلة للتغيير (`/assets/js/*.js?v=<hash>` مع `immutable` و `ETag` ضعيف `W/"<sha256>"`) مع تمرير طلبات API عبر `window.apiFetch` / `window.safeApiFetch` وجذور مفردة داخل كل `<template x-if>`.

---

## 📋 4. بروتوكول التحقق الإلزامي قبل الاعتماد (Pre-Commit & CI Gates)

قبل اعتماد أي تعديل أو دمجه:
1. **`npm run check`:** يشغّل بالترتيب:
   * `node scripts/check-syntax-and-templates.mjs` (فحص Acorn للصياغة، 10 أصول عميل JS صافية، السكربتات المضمنة، توازن DOM، وجذور `<template x-if>`).
   * `node scripts/check-module-dag.mjs` (تأكيد `0` SCCs، `0` تصديرات ميتة في `src/`، `0` استدعاءات `readFileSync` في `tests/`، `0` اتصالات IP عامة صلبة في `tests/`، و `0` مراجع لـ `newborn_daily_anchors`).
   * `npm run lint` (`eslint --max-warnings=0`).
2. **`DATABASE_URL="" npm test`:** تشغيل الحزم السلوكية العشر الموحدة (`tests/01-*.test.mjs` .. `tests/10-*.test.mjs`) محلياً بنسبة 100% دون اتصال بقاعدة بيانات خارجية أو شبكة عامة، مع حظر تام لاختبارات Regex على النصوص المصدرية.
3. **`npm run test:pg16` (في CI مع `PAE_REQUIRE_PG16=1`):** تشغيل `tests/pg16/real-db-integration.mjs` على خادم PostgreSQL 16 مؤقت للتحقق الفعلي من كامل الترحيلات `001..029` وقيود `enc:v1:` وعزل مساحات العمل.
