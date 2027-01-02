# Product System Integration Report (Phase 6)

Environment: local repo copy only, isolated fixtures, no production DB, no real
wallet, no supplier orders, no customer notifications, no deploy/VPS.
Base: main after PR #46 merge (`c300df9`); bot baseline 311/311 verified
before changes, 320/320 after (9 new integration tests).

Statuses: PASS / FAIL / BLOCKED / NOT TESTED, with evidence.

## 1. Integration Architecture
PASS (static + tests). One `products` collection; Admin
(`lib/product-core/admin.js`), public/Mini App (`lib/product-core/public.js`),
Bot (`artifacts/bot/src/utils/botShop.js`) and checkout
(`lib/product-core/variant.js`, API `POST /orders`, bot OrderService) all read
the same canonical records and IDs. No Bot-only or Mini-App-only product store.

## 2. Shared Product Data Verification
PASS. Same ID/category/class/variants/price across admin view, public view,
public variant views and bot message — `integrationPhase6.test.js`
"shared ID/price/variants across admin, public (Mini App) and bot views".
Admin edits flow to both storefronts because both read the same document;
live Admin→storefront propagation NOT TESTED (no live DB/Telegram).

## 3. Product Source Verification
PASS privacy / PARTIAL fulfillment. OWN/API/MANUAL_SUPPLIER sentinel test:
no costPrice/supplierId/supplierMappingId/productSource in public or bot
payloads for any source. API/MANUAL products require active supplier (+mapping
for API) at admin save. FAIL vs full integration: checkout does not route to
supplier, consult supplier availability, or snapshot source/cost on the order
(documented Phase 2 limitation; no real supplier order triggered, per scope).

## 4. Category Integration
PARTIAL. Hierarchy cycle prevention + descendants in admin core; API
`/products?includeChildren=1` uses descendants. FAIL: `GET /catalogs` nests
only direct sub-catalogs under roots (deeper levels counted, not nested);
`GET /catalogs/:id` products are direct-catalog only. Legacy category-name
matching can double-count with duplicate catalog names. Not fixed (API shape
change, needs owner decision).

## 5. Variant Integration
PASS after Phase 6 fixes (below). Variant price/stock/status independent;
selected variantId preserved bot session → order_scene and Mini App → API;
order snapshots variantId/variantName/unitPrice. Invalid/disabled variants
rejected server-side (`resolveOrderVariant`).

## 6. Pricing Consistency
PASS. Flash rule identical in public/bot/API (`0 < flash < final` in window);
variant orders charge variant price, no flash, both surfaces. Pricing modes
FIXED/PERCENTAGE_MARKUP/FIXED_MARKUP/COST_PLUS in `calculatePrice`; FIXED price
does not move when supplier cost changes (integration test). Historical orders
keep amount/unitPrice snapshots; no supplier-cost snapshot (see §3).

## 7. Stock and Availability
PASS after fix. In stock / out of stock / coming soon / hidden / disabled
gated at display and revalidated at checkout; variant decrement is atomic
(elemMatch + enough stock + orderable parent status, transaction,
modifiedCount check) so concurrent checkouts cannot oversell finite variant
stock by construction; live Mongo concurrency NOT TESTED.

## 8. Bot Integration
PASS (tests) / NOT TESTED live. Menu Game/Digital/Search/Orders/Wallet/
Account/Mini App, navigation, pagination, variant selection, search,
callback payloads <64 bytes, stale callback handling — `botShop.test.js`,
`navigation.test.js`. Live Telegram client NOT TESTED.

## 9. Mini App Integration
PASS (typecheck/build + public API tests) / NOT TESTED live. Home/Game/
Digital/Search/detail/checkout/orders consume public API; variant selection
sends variantId. Deep links `/game` `/digital` `/search` `/products/:id`
emitted by bot; variant deep link (`?variantId=`) documented but not emitted
by bot — PARTIAL.

## 10. Admin Integration
PASS (static + unit) / NOT TESTED runtime HTTP. Role levels OWNER>ADMIN/
MANAGER>STAFF/SUPPORT; product-management/supply gated by requireManager;
permission matrix tests exist. No runtime test proving STAFF/SUPPORT 403 on
those endpoints — NOT TESTED.

## 11. Checkout Results
Scenario A OWN: PASS (legacy + variant flows, tests).
Scenario B API: PARTIAL — catalog/privacy PASS, no supplier routing/snapshot,
no real supplier order (out of scope).
Scenario C MANUAL_SUPPLIER: PARTIAL — same, no manual queue/routing.
Duplicate submission: API Idempotency-Key + partial unique index + race
winner return; caveat: if index build fails (existing duplicates) it is
logged/swallowed and protection is lookup-only. Bot duplicate guard is
session-based.

## 12. Order and Financial Integrity
PASS by existing suites (walletAtomicity, phase3Financial, hardenFin,
webhookIdempotency, variantCheckout) — quantity/total/wallet deduction,
duplicate payment/refund guards, stock restore finite-only ungated.
Exactly-once refund/stock-restore across bot+API+expiry paths: static
evidence only, live NOT TESTED. No wallet/payment logic changed in Phase 6.

## 13. API Contract Results
PARTIAL. Invalid class/type/price/availability/section → 400; invalid sort
silently falls back to default. Variant errors carry status+code in core;
API returns status + {error} but drops `code`. Public payload exposes `sku`,
`accountSource`, exact `stockCount`, and variant `attributes` (length-limited
only) — policy confirmation needed; bot image-URL sanitization is weaker than
public API (http/arbitrary strings, Telegram file URLs not dropped).

## 14. Security Results
PASS privacy sentinel tests (public + bot, all three sources); admin gates
static PASS; callback ownership/stale handling tested. Items in §13 remain
review findings, not proven leaks of cost/credentials.

## 15. Automated Test Results
- Bot: `npm test` in artifacts/bot — 320/320 pass, 0 fail/cancelled/skipped
  (311 baseline + 9 new `integrationPhase6.test.js`).
- API typecheck: `tsc -p tsconfig.json --noEmit` PASS; build `node ./build.mjs` PASS.
- Landing typecheck PASS; `vite build` PASS (chunk-size warning only).
- No lint config exists. API/landing have no unit test suites.

## 16. Manual Test Results
NOT TESTED: live Telegram bot, live Mini App in Telegram client, live Mongo
(Atlas replica set), live Admin HTTP permissions, real supplier APIs.
Reason: no VPS/production access in scope; test-environment safety rules.

## 17. Performance Findings
No new dependencies; public queries paginated/filtered server-side; bot
lists paginate 10/page. Ordering defaults differ per surface (Admin
sortOrder; Bot purchasable-first then sortOrder; public API category/name
unless sort requested; sections sortOrder) — FAIL vs "same ordering" claim,
documented, not changed (UX decision). Merchandising flags render in
Mini App sections, not in bot product message — PARTIAL.

## 18. Bugs Fixed
1. Parent stock vs variant availability inconsistency: API/checkout allowed
   a stocked variant when parent stockCount=0, but bot + public availability
   reported out_of_stock. Fixed: `publicAvailability` and bot `availability`
   are variant-aware (variant stock authoritative when variants exist;
   all-variants-OOS = out_of_stock even if parent stocked; parent
   status coming_soon/out_of_stock/hidden still gates). `validateVariantSelection`
   no longer gates on parent stockCount. Regression tests added; one stale
   botShop expectation updated to the checkout-parity rule.
2. Missing variant `status` inconsistency: display treated it as active,
   checkout rejected it. Fixed: `resolveOrderVariant` treats missing/empty
   status as active; atomic decrement gate is now
   `status: {$nin:['hidden','coming_soon','out_of_stock']}`. Regression tests
   added; decrement-shape test updated.
Docs drift found (not rewritten wholesale): MINI_APP_SHOP_REDESIGN.md still
says variants display-only (superseded Phase 5); PRODUCT_ARCHITECTURE.md
says public responses never include variant data (superseded Phase 4/5);
PRODUCT_SYSTEM_AUDIT.md not present in repo.

## 19. Known Limitations
Supplier fulfillment routing/queue/availability gate/order source-cost
snapshot not implemented; legacy products without productClass hidden from
Game/Digital lists; no multi-item cart; flash sale not on variants;
category depth/ordering/flags partials (§4/§17); public sku/attributes
exposure policy open (§13); dist/index.mjs.map exceeds push limit, rebuild
at deploy.

## 20. Not Tested Items
Live Telegram, live Mini App, live Mongo concurrency/transactions, Admin
runtime 403s, supplier APIs, production data migration, deploy/env.

## 21. Remaining Risks
Idempotency index build failure weakening duplicate protection; refund
exactly-once across all paths unverified live; ordering/category-depth
inconsistencies visible to customers; docs drift misleading future work.

## 22. Recommended Next Phase
Phase 7 (owner decision): supplier order routing + order source/cost
snapshot + manual-supplier queue, legacy product classification, then live
E2E on staging/VPS (Atlas replica set, env, spinCostCoins=150 check) before
production. Smaller first: ordering unification + category-depth API fix +
public sku/attributes policy.
