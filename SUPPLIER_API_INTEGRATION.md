# Supplier API Integration (Phase 7)

Status labels used throughout:

- **FRAMEWORK IMPLEMENTED** — reusable connector architecture exists in code.
- **MOCK TESTED** — verified against the clearly-labelled mock adapter and unit tests only.
- **REAL SUPPLIER CONNECTED** — none. No real supplier documentation or credentials were available.
- **REAL SUPPLIER NOT TESTED** — every real-supplier path. Nothing in this phase contacts an external provider, submits a real order, moves funds, or touches production.

## 1. Multi-Supplier Architecture

Each supplier is an independent registry record (`suppliers` collection, Phase 2/3) plus an adapter implementing the common connector interface. Adding a supplier means adding an adapter and a registry row; shared Product/Order business logic and the customer Bot/Mini App do not change. Customer-facing behaviour is identical across `OWN`, `API`, and `MANUAL_SUPPLIER` products; supplier identity, cost, and credentials never reach public APIs, the Bot, or the Mini App.

Core logic lives in `lib/product-core/supplier.js` (pure/injectable, no network, no DB) and is re-exported from `lib/product-core`. Admin HTTP surface is `artifacts/api-server/src/routes/suppliers.ts` under the existing MANAGER+ `/admin/supply/*` mount. Admin UI extends the existing Suppliers page (`artifacts/landing/src/pages/admin-products/Suppliers.tsx`); no separate admin site.

## 2. Connector Interface

Capabilities (declared per supplier, stored in `supportedCapabilities`): `AUTH_TEST`, `PRODUCT_LIST`, `PRICE_SYNC`, `STOCK_SYNC`, `BALANCE`, `CREATE_ORDER`, `ORDER_STATUS`, `AVAILABILITY`, plus legacy `TOPUP`, `DIGITAL_CODE`, `VERIFY_PLAYER`.

`validateConnector(adapter)` checks shape; `callConnector(adapter, capability, ...args)` refuses undeclared capabilities with a `SupplierError` (`UNSUPPORTED`, HTTP 501) — unsupported operations never fake success. Logical methods: authenticate/test, balance, product list/details/availability/price, create order, order status, cancel/transaction history only where a real adapter declares them.

## 3. Supplier Configuration

Per-supplier fields: code, name, type (`API`/`MANUAL`), status, supported currencies, capabilities, `apiBaseUrl`, `apiVersion`, `authType`, `accountIdentifier`, `timeoutMs`, retry `{maxAttempts, baseDelayMs, maxDelayMs}`, `isMock`, connection status, last successful/attempted connection, last sanitized error, balance snapshot.

**Credentials are never stored in the database.** `credentialRef` names an environment variable only and must match `SUPPLIER_[A-Z0-9_]{1,64}`; raw secret-looking values are rejected. Responses expose only `hasCredentialRef`; secrets are masked (`maskSecret`) and deep-redacted (`redactSecrets`) in logs and errors. Server-owned fields (balance, connection status) cannot be set by clients (400).

## 4. Authentication Methods

Generic header builders in core: API key, Bearer token, Basic auth, HMAC-SHA256 signature (`buildAuthHeaders`, `verifyHmacSignature`). The caller passes the secret from `process.env[credentialRef]`; it is never logged or returned. These are generic mechanisms only — no supplier-specific format is invented. OAuth2 is not implemented (no documented supplier requires it yet); add it in that supplier's adapter when documentation exists.

## 5. Connection Testing

`POST /suppliers/:id/test-connection` (MANAGER+, rate-limited 5/min + 5s interval, strict timeout). Only a mock supplier can succeed, returning `CONNECTED_MOCK` with mock labelling in API, UI, and logs. Manual suppliers, incomplete config, or a missing real adapter return `NOT_CONFIGURED`/`UNSUPPORTED` — never a fabricated success. Result records connection status, last success/attempt, safe error, capabilities, an API log entry, and an audit entry. No order is created.

## 6. Balance Integration

`GET /suppliers/:id/balance`, `POST /suppliers/:id/balance/refresh`. Balance is per-supplier with currency and `updatedAt`; older than 15 minutes is shown **stale**; unsupported capability is shown as unsupported; mock balances are labelled MOCK sample data. Balances are never combined across suppliers (`summarizeBalances` always returns `combined: null`), never fabricated, and no top-up or transfer is performed.

## 7. Product Synchronization

`POST /suppliers/:id/sync/preview` — preview only. Source is the mock catalog or an admin-posted external list. Core `buildSyncPreview` validates/normalizes external products (id, SKU, name, decimal-string cost, currency, availability, variants), detects duplicates within the batch and against existing mappings, flags invalid/missing-price rows, and diffs price/availability changes (`NEW`/`CHANGED`/`UNCHANGED`/`DUPLICATE`/`INVALID`). The returned plan is explicit: `autoActivate: false`, `autoOverwrite: false`, `sellingPriceChange: false`. Canonical internal Product IDs and manually maintained fields are never overwritten; imported products are never auto-activated.

## 8. Product Mapping

Existing `supplierproducts` mapping extended additively: `externalVariantId`, `internalVariantId`, previous cost, cost change, capped cost history, `syncStatus`, `MAINTENANCE` availability. One internal product may have multiple supplier mappings; duplicate external mapping (including internal-variant duplicates) returns 409; mappings can be disabled; `GET /supplier-mappings/:id/history` returns cost history plus audit activity. Mapping changes never rewrite historical orders and never change the primary supplier automatically.

Known limitation: the legacy unique index `{supplierId, externalProductId, externalSku}` is unchanged (no migration in this phase), so multiple variant mappings sharing external product+SKU are refused with `LEGACY_KEY_EXISTS_DIFFERENT_VARIANT`. Full variant-per-mapping needs a separate index migration.

## 9. Price Synchronization

`POST /suppliers/:id/sync/costs` updates mapping cost only: previous cost, decimal-safe change amount/percent (BigInt minor units, no float), cost history, last synced time. Supplier cost and customer selling price stay separate; selling prices are never silently changed; currency mismatch is `INVALID` (no invented FX rates); invalid/missing prices are rejected. Configured pricing rules from Phase 2/3 remain the only path to selling-price changes, applied explicitly by an admin.

## 10. Availability Synchronization

`POST /suppliers/:id/sync/availability`. States: `AVAILABLE`, `UNAVAILABLE`, `MAINTENANCE`, `UNKNOWN`. Unknown values normalize to `UNKNOWN` and are never interpreted as in stock; stale data is identifiable via `lastSyncedAt` and core `assessAvailability`; a failed sync never marks a product available and never deactivates anything by itself. Supplier availability stays separate from internal stock and is not a fulfilment promise; customer-facing availability follows the existing safe backend policy (Phase 6 variant-aware rules).

## 11. API Monitoring

`SupplierApiLog` model (collection `supplierapilogs`, included in backup coverage) stores only sanitized fields: supplier, request type, time, duration, HTTP status, success/failure, error code/classification, sanitized message, correlation ID. Secrets, authorization headers, full payloads, and personal data are never stored. `GET /supplier-api-logs` filters by supplier, type, status, error code/substring, and date range, paginated (limit ≤ 100), MANAGER+ only.

## 12. Reliability Controls

Core: `withTimeout`, bounded `withRetry` with exponential backoff + jitter **for idempotent operations only** — `createOrder` and other non-idempotent/unknown operations are never blind-retried (unknown defaults to one attempt); circuit breaker (closed/open/half-open, injectable clock); token-bucket rate limiter; correlation IDs; failure classification (auth/timeout/rate-limit/server/client/maintenance/unknown). Route-level test-connection rate limiting is in-memory per instance. For real order creation, a future adapter must use supplier idempotency keys where available and reconcile uncertain outcomes before any retry.

## 13. Order Integration Preparation

`buildSupplierOrderDraft` / `POST /suppliers/:id/order-prep` produce a `PREPARED` draft only: internal order ID, supplier ID, external product/variant IDs, supplier cost snapshot, currency, correlation ID, duplicate-guard key, warnings, `submitted: false`, `supplierOrderId: null`. There is deliberately no submit, refund, or complete function. Existing Order IDs, customer order status, Wallet, and Payment logic are untouched; no order is marked completed without verified fulfilment (not implemented — future phase with a real adapter).

## 14. Admin Integration

Existing Suppliers admin page extended: config form (mock checkbox with warning, API version, account identifier, timeout/retry, masked credential reference — no secret input), MOCK badges, balance with stale/unsupported states, API tools panel (test connection result/capabilities/last success/safe error, balance refresh, sync preview table from mock catalog or pasted JSON, cost/availability sync, mappings table with variant mapping + disable + order-prep draft, API log filters). All endpoints sit under the existing MANAGER+ gate; configuration changes are audited; costs respect existing permissions.

## 15. Mock Supplier

`MockSupplierAdapter` / `createMockSupplierAdapter` in core, plus route-level mock use. Simulates auth success/failure, balance, product list (including price-change scenario), availability, order success/failure/timeout/duplicate/maintenance/server-error/rate-limit. Every response carries `mock: true` and `label: 'MOCK'`; in-memory duplicate-key tracking; zero network. Mock data must never appear as a real connected supplier and is not used in production paths.

## 16. Security

- SSRF: `apiBaseUrl` must be HTTPS; credentials/query/hash in URL rejected; localhost, `.local`/`.internal`, bare hostnames, and private/loopback/link-local/metadata/CGNAT/reserved IPv4+IPv6 (including IPv4-mapped forms and decimal/hex IP encodings) rejected in both core and route layers. `http://localhost` only with explicit test opt-in in core. **Limitation:** literal-host checks cannot stop DNS rebinding — a real HTTP adapter must resolve, re-check, and pin/allowlist egress at fetch time.
- Secrets: env-reference only, masked/redacted everywhere, never in source, `.env.example`, logs, or responses.
- Authorization: supplier management is MANAGER+ admin only; public endpoints expose no supplier data (Phase 6 sentinel leak tests still pass).
- Supplier isolation: credentials, balances, logs, and mappings are scoped per supplier; external IDs are unique only within their supplier.
- Existing auto-delivery stubs (UniPin/Codashop) remain unwired by owner decision.

## 17. Test Results

Actually executed on branch `feat/supplier-api-integration` (base main `29eb9f7`):

- Bot suite `cd artifacts/bot && npm test`: **348/348 pass, 0 fail, 0 cancelled** (320 baseline + 28 new in `supplierApi.test.js`): config validation, secret rejection/redaction/masking, all four auth types + missing-secret failure, SSRF cases, timeout, retry/backoff idempotent-only + createOrder never retried, circuit breaker, rate limiter, failure classification, sync preview duplicate/invalid/missing-price/price+availability change, mapping duplicate/variant/disabled, decimal-safe cost, availability unknown/stale, balance stale/unsupported/never-combined, log sanitization + filters, order draft no-submit + duplicate guard, mock all scenarios.
- Landing `tsc --noEmit`: clean. Landing `vite build`: pass (chunk-size warning only).
- API `node ./build.mjs`: pass; dist rebuilt (source maps excluded from push due to size, rebuild at deploy).
- API `tsc --noEmit`: one pre-existing `health.ts` TS6305 (unbuilt `lib/api-zod` dist), present on baseline main, unrelated to this phase; `suppliers.ts` has no errors.
- NOT TESTED: live endpoints against MongoDB, real Telegram/Admin HTTP session, any real supplier — production/real calls are out of scope for this phase.

## 18. Known Limitations

- No real supplier adapter, documentation, or credentials — framework + mock only.
- Legacy mapping unique index blocks multiple variant mappings per external product+SKU (needs migration).
- Rate limiting and circuit state are in-memory per instance.
- SSRF guard is literal-host only; DNS-rebinding defence belongs to the future HTTP adapter.
- Currencies restricted to existing `MMK/USD/BRL/PHP`; widening is a product decision.
- Core supplier module is loaded defensively by the API route; static wiring of every core helper into routes can be tightened when the first real adapter lands.
- Legacy products without `productClass` still do not appear in Game/Digital lists (Phase 4/5 limitation).

## 19. Real Supplier Integration Requirements

To connect a real supplier later: official API documentation (auth format, endpoints, idempotency, rate limits, error codes), authorized test/sandbox credentials placed in server environment variables (never chat/DB), egress allowlist + resolved-IP re-check, sandbox order test, balance/cost currency confirmation, mapping review in preview before activation, and owner approval before any live order routing or automatic price policy.

## 20. Recommended Phase 8

First real supplier adapter (once documentation + sandbox credentials exist) with sandbox E2E: connection test, catalog sync preview → mapping, cost/availability sync, and order submission behind an explicit owner-approved flag with idempotency + reconciliation. In parallel: legacy product classification, mapping-index migration for variant-per-mapping, and staging/VPS live E2E (Telegram, Mini App, Admin, Mongo replica set) before production deploy.
