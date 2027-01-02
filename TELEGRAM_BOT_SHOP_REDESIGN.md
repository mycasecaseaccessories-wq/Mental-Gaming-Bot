# Telegram Bot Shop Redesign (Phase 5)

Unified Game Products + Digital Products shopping in the existing Telegram
bot, on the same shared product catalog, IDs, pricing, variants and
availability as the Mini App (Phase 4) and Admin (Phase 3). No new bot,
no separate product database, no live supplier ordering.

## 1. Existing Bot Architecture

Telegraf bot in `artifacts/bot` (commands, scenes, services, Mongoose
models), shared logic in `lib/product-core`, HTTP store API in
`artifacts/api-server`, Mini App in `artifacts/landing`. Phase 5 extends
these in place: new `commands/botShop.js` + `utils/botShop.js`, variant
checkout in `lib/product-core/variant.js` shared by bot `OrderService`
and API `POST /orders`. Existing commands, admin flows, automations,
wallet and payment logic are preserved.

## 2. Main Menu

🛍 Open Mini App (existing configured Web App URL), 🎮 Game Products,
💻 Digital Products, 🔍 Search Products, 📦 My Orders, 💰 Wallet,
👤 My Account, plus all pre-existing entries. Old labels keep working.
No cart row: the bot has no cart, and none was invented.

## 3. Game Products

productClass `GAME` → catalog/subcategory (real counts) → product list
(admin `sortOrder`, unpurchasable last, 10/page pagination) → existing
product detail. Categories come from the shared catalog, never hardcoded.
Empty states are bilingual (Burmese + English).

## 4. Digital Products

Same navigation for productClass `DIGITAL`, same shared records; no
duplicated or hardcoded supplier products. Only customer-safe fields show.

## 5. Product Message Format

Reusable allow-list message builder (`utils/botShop.js`): photo + caption
when an image exists, clean text fallback otherwise. Shows name, category,
description, selling/original price and real discount only when configured,
availability, region/duration/account type/warranty/delivery when present.
Supplier cost, credentials, mapping IDs and admin notes are never read.
All interpolated text is HTML-escaped.

## 6. Product Variants

Variant buttons show name + price + availability; out-of-stock and
coming-soon variants cannot be selected. Selection is stored in session
(`orderVariantId`) and re-validated against the product at checkout;
stale selections are dropped. Products without variants keep the original
single-product flow unchanged.

## 7. Search

Force-reply input, Burmese and English queries against the shared catalog,
cancel/back actions, pagination, empty and no-results states. User input
is escaped in formatted replies; private SKUs are not exposed.

## 8. Availability

In Stock / Out of Stock / Coming Soon / Unavailable, from backend data.
Unpurchasable states are blocked in UI and re-checked at checkout;
cached availability never authorizes an order. Hidden/disabled products
are not exposed. Supplier availability is not treated as guaranteed
fulfillment.

## 9. Checkout Integration

Existing order flow only — no bot-only checkout engine. Backend
(`OrderService.createOrder` in bot, `POST /orders` in API) is authoritative
for price, stock and totals. Variant orders charge the variant price
(no flash sale on variants; tier discount still applies in API), reserve
variant stock atomically inside the transaction, and snapshot
`variantId`/`variantName` on the order. Cancel/refund and reservation
expiry restore variant stock exactly once; unlimited (`-1`) variant stock
is never decremented or inflated. Duplicate-submission guards are the
existing ones (session state in bot, Idempotency-Key in API). Wallet and
payment behavior unchanged.

## 10. Game Checkout Fields

Config-driven fields from the product/catalog (Game ID, Server/Zone ID,
player name where configured); only required fields are asked, required
values validated, values preserved through checkout. No per-game hardcoding.

## 11. Digital Checkout Fields

Config-driven fields (account email/type, plan, duration, region) shown
only when configured, with delivery expectations where available.
Supplier credentials/internal data never shown.

## 12. Order History

Existing My Orders flow; orders show variant name when present, reorder
preserves the variant. Only the authenticated customer's orders, existing
pagination and status behavior preserved.

## 13. Wallet Integration

Existing wallet menu/APIs, presentation only. No wallet logic change, no
separate bot wallet, balances only from backend records.

## 14. Mini App Deep Links

Open Mini App uses the existing configured Web App URL. Deep links reuse
Phase 4 routes: `/game`, `/digital`, `/search`, `/products/:id`
(variant via `?variantId=` on checkout). No invented route formats.

## 15. Callback Safety

All callback payloads < 64 bytes. Stale/malformed callbacks get a friendly
bilingual reply instead of acting. Product/variant IDs are re-validated
server-side at checkout, so replayed or stale callbacks cannot create
orders at old prices or against depleted stock. Existing rate limits and
duplicate guards unchanged.

## 16. Performance and Reliability

Catalog reads reuse existing queries; pagination bounds list sizes.
Missing images fall back to text; deleted/disabled products fail safe
with understandable bilingual errors. No new dependencies.

## 17. Security

Allow-list shaping everywhere customer-facing; sentinel leak tests cover
supplier cost/mapping exposure in bot messages and public API. Variant
resolution never reads supplier fields. Admin notification includes the
variant line only. No secrets in code, callbacks or logs.

## 18. Tests and Results

Bot suite: **311/311 pass, 0 fail, 0 cancelled** (279 baseline + 21 bot
shop UI + 11 variant checkout; one stale source-regex assertion in
`auditFixApi.test.js` updated to the variant-aware reservation line,
no-variant semantics unchanged). API typecheck pass, landing typecheck
pass, landing build pass, api-server dist rebuilt, Vercel API bundle
rebuilt (esbuild invoked directly; pnpm unavailable in the build env).

## 19. Known Limitations

- Live Telegram client / live MongoDB NOT VERIFIED — unit tests only.
- Legacy products without `productClass` do not appear in Game/Digital
  lists until classified in Admin.
- No multi-item cart (none existed; not invented).
- Flash-sale pricing does not apply to variant orders (by design).
- `artifacts/api-server/dist/index.mjs.map` (~7.8 MB) may exceed the
  snapshot push limit; rebuild dist at deploy time regardless.

## 20. Remaining Work

Classify legacy products, live end-to-end verification on a test bot +
Atlas replica set, deploy-time env/bundle checks. Order routing / live
supplier sync remains future work (explicitly out of scope here).

## 21. Recommended Phase 6

Shared Integration & End-to-End Testing across Admin + Bot + Mini App
(shared IDs/pricing/availability, OWN/API/MANUAL_SUPPLIER scenarios,
financial integrity, PASS/FAIL/BLOCKED/NOT TESTED report).
