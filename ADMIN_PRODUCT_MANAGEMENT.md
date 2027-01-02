# Admin Product Management (Phase 3)

Centralized admin management for OWN, API-supplier and MANUAL_SUPPLIER
products over the shared catalog used by the Telegram Bot, Mini App and
website. Extends the existing admin (`/admin/products` in the landing/Mini
App admin, Black & Gold); no separate admin app. Backend logic lives in
`lib/product-core/admin.js` (shared, unit-tested), exposed by
`artifacts/api-server/src/routes/adminProducts.ts` under
`/api/store/admin/product-management/*` and the Phase 2
`/api/store/admin/supply/*` routes.

## 1. Admin Navigation

`/admin/products` is a tabbed shell: **Dashboard, Library, Categories,
Suppliers, Mappings, Import / Export, Activity**. Product create/edit and
detail (variants, pricing, stock, preview) open from the Library. Existing
admin modules and routes are unchanged.

## 2. Product Library

Server-side search (name, ID, SKU, category, supplier, external product ID),
filters (GAME/DIGITAL, OWN/API/MANUAL_SUPPLIER, supplier, active/hidden,
in-stock/out-of-stock/coming-soon, product type, fulfillment mode,
with/without variants), sorting (newest, oldest, name, selling price, cost,
stock, custom sort order) and pagination. Rows show image, name, ID,
category/subcategory, source, supplier, type, fulfillment, selling price,
cost (MANAGER+ only — the whole API is MANAGER+), stock/availability,
status, merchandising flags and last-updated. The dashboard shows real
counts (total/active/hidden, by source and class, out-of-stock, coming
soon, with variants, active/disabled suppliers, mapping errors) — no fake
statistics; loading/error/empty states included.

## 3. Product Create/Edit

Basic info (name, description, image, gallery, SKU, GAME/DIGITAL class,
subcategory/catalog, tags), source selector with dynamic fields, product
type (DirectTopup/DigitalCode) and fulfillment mode (Manual/Auto) kept as
independent fields, status (active/hidden/out-of-stock/coming-soon/disabled
per existing conventions). Validation: an API product cannot save without a
valid supplier mapping; a MANUAL_SUPPLIER product requires a supplier
reference; legacy products (no `productSource`) behave as OWN and stay
editable. Credentials never appear in product forms.

## 4. Category Manager

Create/edit/hide/activate/delete categories with display name, description,
image, icon and sort order. GAME and DIGITAL are product classes; catalog
categories (e.g. Mobile Legends, AI Tools) are data, not hardcoded — admins
add new ones without code changes. Duplicate names are rejected.

## 5. Subcategory Manager

Hierarchical catalog: main category → subcategory → product, with parent
change, hide/activate, image/icon, sort order and safe product moves
(`move-products`). Circular parents and invalid hierarchy are rejected;
deleting a category with products/subcategories is blocked so products are
never orphaned; legacy category strings keep working.

## 6. Variant Manager

Embedded variants on the product (existing model extended): stable variant
ID, name, SKU, selling/original price, cost, stock, availability, duration,
region, account type, supplier mapping reference, sort order, active flag.
Variant price/stock are independent of the parent; products without variants
work unchanged. API variants validate their supplier mapping reference.

## 7. Supplier Manager

List/detail/create/edit/activate/disable suppliers with code, type, status,
currencies, mapped-product count, last sync and connection status fields.
Credentials are **never stored**: only the environment-variable name
(`credentialRef`) is recorded (Phase 2 design); secret-shaped fields are
rejected, responses are allow-listed, nothing secret is logged or displayed.
No live supplier calls are made in this phase, so connection status/last
sync reflect recorded data only — no invented balances.

## 8. Supplier Product Mapping

View/create/edit/disable mappings between internal products and external
supplier products, duplicate detection (`check-duplicate`), mapping status,
supplier cost and last-sync time. Multiple mappings per product are allowed;
nothing auto-switches suppliers or changes selling prices. Supplier catalog
import is not implemented — mappings are registered manually (documented
limitation).

## 9. Pricing Manager

Selling/original/cost/supplier-cost, currency and pricing modes FIXED,
COST_PLUS, PERCENTAGE_MARKUP, FIXED_MARKUP with decimal-safe MMK rounding.
Supplier-cost changes never silently change the selling price; applying a
computed price is an explicit admin action (`apply-price`) and writes price
history. Historical order price snapshots are untouched. Cost is MANAGER+
only and never returned by public APIs (verified by test).

## 10. Stock Manager

Internal stock is managed separately from supplier/API/manual availability
(`IN_STOCK` / `OUT_OF_STOCK` / `COMING_SOON` / `DISABLED`). Invalid stock
values are rejected, checkout validation is unchanged, unavailable products
warn clearly, and stock is never auto-increased from unverified supplier
data.

## 11. Product Ordering

Persisted `sortOrder` with bulk ordering endpoint, category/subcategory
ordering, and explicit merchandising flags (featured/popular/best-seller/
new-arrival/special-offer as configured flags — never fabricated from
invented sales data). Bot, Mini App and website read the same ordering with
a safe fallback. Drag-and-drop is not implemented; ordering is numeric/bulk
(documented limitation).

## 12. Import / Export

CSV export for products, categories and variants. Product import is
preview-first (dry-run with validation, duplicate detection and per-row
error report) before an explicit apply; existing products are never
silently overwritten and IDs are preserved. Exports contain no credentials;
cost columns stay inside the MANAGER+ admin API. No external supplier
catalog is auto-imported.

## 13. Product Media

Main image + gallery images and category images via the existing image-URL /
upload workflow with type/size validation where the existing infrastructure
supports it; existing image URLs are preserved and originals are not
modified. No new storage provider was introduced.

## 14. Permissions

All Phase 3 endpoints sit behind Telegram auth + adminAuth + MANAGER-level
gate (OWNER/ADMIN/MANAGER; STAFF/SUPPORT get 403), matching the bot's role
hierarchy. Cost/supplier data, credential references, mapping and pricing
changes, bulk import and supplier disabling are therefore MANAGER+ only and
not exposed to the web portal or public APIs.

## 15. Activity Logs

Product create/edit/hide, price/cost/stock changes, category, variant,
supplier, mapping and bulk-import actions write audit entries
(`artifacts/api-server/src/lib/audit.ts`, viewable in the Activity tab).
Secrets/credentials are never included in logs.

## 16. API Changes

New: `/api/store/admin/product-management/{dashboard,products,products/:id,
products/:id/stock,products/:id/pricing-rule,products/:id/apply-price,
products/:id/price-history,products/:id/variants[/:variantId],categories,
categories/:id[/move-products],ordering/bulk,export/:kind,
import/products/preview,import/products/apply,activity}` (MANAGER+).
Extended: `/api/store/admin/supply/*` supplier/mapping CRUD + availability +
price preview. Customer/public API contracts unchanged; `publicProduct`
still exposes no source/cost.

## 17. Database Changes

Additive only: product fields (sku, tags, galleryImages, embedded variants,
sortOrder, merchandising flags), catalog hierarchy fields, supplier/
supplier-product/pricing-rule/price-history models (Phase 2 collections now
have Mongoose models and are included in bot backup coverage). Partial
unique index on product SKU (legacy null/missing SKUs cannot collide).
No records deleted or recreated; no destructive migration.

## 18. Test Results

Actually executed 2027-01-02 on this branch: bot test suite **268/268 pass,
0 fail, 0 cancelled** (incl. new `adminProductManagement.test.js`: library
search/filter/sort/pagination, source validation, category hierarchy,
variant independence, supplier secret rejection, pricing modes/history,
stock separation, CSV preview, permission/public-exposure checks); API
typecheck pass; landing typecheck pass; API build pass; landing build pass
(chunk-size warning only); Vercel API bundle + api-server dist rebuilt.
Live MongoDB / running API / live Telegram were **not** verified (no VPS
yet) — test against a test database before merge/deploy.

## 19. Known Limitations

- No live supplier synchronization, connection testing or auto-ordering
  (Phase 4+); supplier status/sync fields are recorded data only.
- Supplier catalog import not implemented; mappings are manual.
- No drag-and-drop ordering (numeric/bulk ordering instead).
- Bot-side price changes do not yet write price history (admin API does).
- Product preview in admin is a simplified shared-data preview, not exact
  Bot rendering.
- `dist/index.mjs.map` not committed (push size limit); rebuild at deploy.

## 20. Remaining Work

Phase 4 recommendation: order routing by `productSource` (OWN stock /
API auto-delivery once supplier API access exists / MANUAL_SUPPLIER queue
with admin fulfilment), supplier sync + connection tests with real
credentials via env refs, bot price-history parity, drag-and-drop ordering,
and live verification on VPS + Atlas replica set with a test database first.
