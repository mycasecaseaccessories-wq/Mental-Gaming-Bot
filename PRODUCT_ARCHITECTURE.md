# Product Architecture (Phase 2 foundation)

## 1. Current architecture
MongoDB. The bot uses Mongoose (`artifacts/bot`), the API uses the native driver (`artifacts/api-server`), and the Mini App and website are one React app (`artifacts/landing`). There is one `products` collection. Phase 2 adds to it and does not replace it.

## 2. Classification
`productClass`: `GAME` | `DIGITAL` | `null` (not classified). `category` and `catalogId` are unchanged. Existing products are not auto-classified.

## 3. Product source
`productSource`: `OWN` | `API` | `MANUAL_SUPPLIER`. A missing value means `OWN`.

## 4. Fulfillment (unchanged, independent of source)
- `productType`: `DirectTopup` (delivered to a player account) or `DigitalCode` (code from `gamecodes`).
- `deliveryMode`: `Manual` (staff) or `Auto` (intended for a provider API; not wired into orders).
- `accountSource`: customer-facing text.

## 5. Supplier registry (`suppliers`)
`_id` (supplierId), unique `code`, `name`, `supplierType` (API/MANUAL), `status` (ACTIVE/INACTIVE/MAINTENANCE/DISABLED, default INACTIVE), currencies, capabilities, `apiBaseUrl` (https only), `authType`, `credentialRef`, connection fields (no connection is made in this phase).

## 6. Mapping (`supplierproducts`)
Product, supplier, `externalProductId`, `externalSku`, name, cost, currency, availability, `lastSyncedAt`, status, metadata. Unique on supplier + external ID + SKU, so IDs need not be globally unique and one product can have several suppliers. Mappings never overwrite product data.

## 7. Pricing
Internal cost stays in `Product.baseCost`/`baseCurrency`. Supplier cost is a decimal string on the mapping. Selling price stays in `finalPrice`.

| Mode | Price in MMK, rounded up |
|---|---|
| FIXED | fixedPrice |
| PERCENTAGE_MARKUP | cost + cost × percent |
| FIXED_MARKUP | cost + amount |
| COST_PLUS | cost + cost × percent + amount |

New rule math uses BigInt with 6 decimals. Non-MMK cost uses the existing `currencies.rateToMMK`. Rules are stored in `pricingrules` and only previewed; nothing changes `finalPrice` automatically. `finalPrice` and `flashSalePrice` edits through the admin API are written to `pricehistories` with source and actor.

## 8. Stock and availability
`stockCount` is internal stock. Supplier availability lives on mappings. `resolveAvailability` reports both separately for admins. Checkout is unchanged, so supplier availability does not yet block a sale.

## 9. Service boundaries
`lib/product-core` holds source resolution, validation, supplier, mapping, pricing and availability rules. `api-server/src/routes/suppliers.ts` is the HTTP layer.

## 10. API and access control
All under `/api/store/admin/supply`, Telegram auth + MANAGER-level role (OWNER/ADMIN/MANAGER; STAFF/SUPPORT get 403):

- `GET|POST /suppliers`, `PATCH /suppliers/:id`
- `POST /supplier-mappings`, `PATCH /supplier-mappings/:id`
- `GET /products/:id/mappings`, `GET /products/:id/availability`
- `PUT /products/:id/pricing-rule`, `GET /products/:id/price-preview?mappingId=`

Existing admin product list/create/update now also return or accept `productSource` and `productClass` (including through the signed admin portal). Public product responses are unchanged.

## 11. Order compatibility (recommended, not implemented)
For Phase 3, add optional order fields: `productSource`, `supplierId`, `supplierOrderId`, `supplierCostSnapshot`, `supplierCurrency`, `fulfillmentRef`. `productId` and `unitPrice` already exist. Order, wallet and payment code was not changed.

## 12–13. Database and migration
New optional product fields and four new collections. No migration or backfill. Indexes are created on first use of the supply routes, on new collections only.

## 14. Security
API keys are not stored in the database. `credentialRef` names an environment variable (`SUPPLIER_...`). Secret-like fields are rejected and responses are allow-listed. Encrypted credential storage is a future requirement.

## 15. Tests
`artifacts/bot/test/productArchitecture.test.js`. See the Phase 2 report for run results.

## 16. Known limitations
- Not tested against a real MongoDB or a running API; services use in-memory fakes, route authorization is a static check.
- Bot price edits and currency repricing are not written to price history.
- Supplier cost changes have no history.
- No admin UI.
- The new raw collections (`suppliers`, `supplierproducts`, `pricingrules`, `pricehistories`) have no Mongoose models, so the bot backup does not include them yet.
- A product marked API or MANUAL_SUPPLIER still follows today's order flow.
- `hardenSession.test.js`: the "shutdown deadline" test stops the event loop and cancels the tests after it.

## 17. Next phase
Order source snapshot, fulfillment router and manual supplier queue. No real supplier API until those are tested.

## 18. Phase 3: Admin Product Management (backend)

Additive product fields: `sku` (partial-unique), `tags`, `galleryImages`,
`brand`, `supplierId`, `supplierMappingId`, merchandising flags
(`isFeatured/isPopular/isBestSeller/isNewArrival/isSpecialOffer`),
`originalPrice`, admin-only `costPrice`, and availability separation
(`supplierStockCount`, `availabilitySource`; checkout unchanged). Variants
are an embedded array with stable `variantId` and independent
price/stock/status/supplier-mapping; variant writes never touch parent
price/stock. Catalogs gain `productClass` (GAME/DIGITAL/null) and `icon`.

API (all MANAGER+ behind Telegram auth, in `admin.ts`):
`/api/store/admin/product-management` — dashboard metrics, library
list (search incl. supplier/external ids, filters, sorting, pagination),
create/edit with source validation (API = ACTIVE API supplier + ACTIVE
mapping, inline mapping on create with rollback; MANUAL_SUPPLIER = MANUAL
supplier; OWN legacy preserved), stock update, pricing-rule read/save,
explicit `apply-price` (confirm required; supplier-cost changes never
change `finalPrice`), price history, variant CRUD, category CRUD
(cycle prevention, hide/activate, move-products, guarded delete), bulk
ordering/flags, CSV export (products/categories/variants; cost included
only because the route is MANAGER+, credentials never) and CSV import
preview/apply (create-only by default, upsert only by matching id,
duplicate/error report, OWN only). `/api/store/admin/supply` gains
supplier get/activate/disable with mapped counts and mapping
list/get/check-duplicate/disable. Every mutation writes a sanitized
`auditlogs` entry; activity is readable at `.../product-management/activity`.

Pure logic lives in `lib/product-core/admin.js` (validation, hierarchy,
CSV, import planning, views); routes stay thin. Public product responses
are unchanged and never include cost/supplier/variant data. Mongoose
models for `suppliers`, `supplierproducts`, `pricingrules` and
`pricehistories` were added so bot backups cover them. No landing UI in
this phase; bundles/dist are rebuilt at consolidation.
