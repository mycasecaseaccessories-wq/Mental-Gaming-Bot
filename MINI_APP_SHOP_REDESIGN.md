# Mini App Shop Redesign (Phase 4)

Branch: `feat/miniapp-shop-redesign` (base `main` @ `d39d41c`, Phase 3 merge).
Status: draft PR only — **not merged, not deployed**. Live Mini App / Telegram /
production behaviour is **NOT VERIFIED**; everything below is code + local
typecheck/build/test evidence.

## 1. Architecture

- Three layers, no new framework: public API shaping/query logic in
  `lib/product-core/public.js` (pure CommonJS, no DB access), thin routes in
  `artifacts/api-server/src/routes/store.ts`, and the shop UI in
  `artifacts/landing` (React + wouter + TanStack Query, existing stack).
- Shared shop UI primitives live in one new file,
  `artifacts/landing/src/components/shop.tsx` (product card/image/price,
  availability pill, flag badges, catalog tile, chips, section header,
  skeleton, `ErrorRetry`, debounce hook, section labels). Pages compose these
  instead of re-implementing cards per page.
- `artifacts/landing/src/lib/api.ts` gained typed Phase 4 shapes
  (`ProductClass`, `Availability`, `ProductVariant`, `ProductDetail`,
  `ProductFacets`, `SectionsResponse`, `ProductQuery`) and a typed
  `productsPath()` query builder. All new product fields are optional so
  older API responses still type-check.
- Backend changes are additive: every pre-Phase-4 public field keeps its name
  and meaning; new fields are added alongside. Legacy routes and deep links
  keep working (see §2).

## 2. Navigation

- Bottom nav (mobile) is now six tabs: **Home / Game / Digital / Search /
  Orders / Account** (`components/BottomNav.tsx`), with per-tab active
  matching (e.g. Wallet/TopUp/Settings/Play/VPN light up Account; `/shop`
  lights up Search) and `aria-current` on the active tab.
- Desktop header nav (`components/Layout.tsx`) mirrors it:
  Home / Game / Digital / Search / Orders + Account button.
- New routes in `App.tsx`: `/game`, `/digital`, `/search` (all served by the
  catalog page in different modes), `/products/:id` (alias of
  `/product/:id`), `/account` (alias of `/profile`).
- Old destinations keep their routes and stay reachable from Home/Account:
  `/shop` (all-products catalog, old `?category=` / `?categoryId=` deep links
  still work), `/wallet`, `/topup`, `/play`, `/vpn`, `/profile`, etc. Nothing
  was removed; Shop/Wallet/Play/VPN just no longer own a bottom-nav slot.

## 3. Home

- Branding + real wallet balance card (from `GET /wallet`; error state with
  retry instead of a blank/zero balance), quick links to Wallet/Top Up.
- Search box with debounced live preview (top 6 via `GET /products?search=`);
  Enter / submit goes to full results on `/search?q=…`. Preview failure shows
  a retry row, not an empty list.
- Admin banners render only when real banners are live (`GET /banners`) —
  nothing renders when none are active; no placeholder/fake banners.
- GAME and DIGITAL entry cards with real product counts summed from
  `GET /catalogs?productClass=GAME|DIGITAL` (`totalProductCount`).
- Flag-backed sections from `GET /sections?limit=10`, in fixed order
  (Flash Sale → Featured → Popular → Best Sellers → New Arrivals → Special
  Offers); a section renders only when it actually has products. Section
  headers link into the filtered catalog (`?section=…`).

## 4. Game catalog

- `/game` is the catalog page scoped to `productClass=GAME`: root catalogs
  filtered to GAME, subcategory tiles/chips, then the product grid.
- Selecting a catalog filters by `catalogId` + `includeChildren=1`, so
  products in sub-catalogs are included even if individual legacy rows have
  no `productClass` set yet (class filter is dropped once a catalog is
  chosen, deliberately).

## 5. Digital catalog

- `/digital` is the same catalog page scoped to `productClass=DIGITAL`, with
  the same catalog/subcategory browsing, search, filters and sorting as Game.
- Game and Digital share one implementation (`pages/Shop.tsx` modes:
  game / digital / search / all), so behaviour cannot drift between them.

## 6. Product cards

- One `ProductCard` used everywhere (home rows, catalogs, search, related):
  image (with emoji/initial fallback tile when no safe image), name,
  brand/category line, `PriceBlock`, availability pill, flag badges.
- Prices are real only: effective price (flash price only when
  `0 < flash < final` inside its window), compare-at `originalPrice` shown
  only when genuinely above price, `discountPct` only when a real discount
  exists. No invented "was" prices or percentages.
- Badges come from real flags (`isFeatured`, `isPopular`, `isBestSeller`,
  `isNewArrival`, `isSpecialOffer`, flash sale) — a badge never renders
  without the underlying flag/data.
- Availability pill: In stock / Out of stock / Coming soon, derived from
  status + internal stock only.

## 7. Search / filter / sort

- Server-side everything: `GET /products` accepts `search` (name, category,
  brand, tags, region, catalog names), `productClass`, `catalogId`,
  `subcategoryId`, `includeChildren`, `category`, `brand`, `region`,
  `productType`, `minPrice`, `maxPrice`, `availability`, `section`/`flag`,
  `sort`, `page`, `limit` (clamped, max 200).
- Sorts: default (catalogue order, out-of-stock last), `sortOrder`,
  `newest`, `price_asc`, `price_desc`, `name`. Invalid sort/filter values
  fall back to defaults instead of erroring the page.
- Filter UI is a bottom sheet (brand, region, availability, price range,
  section, sort) driven by server facets (`facets.brands/regions/
  productClasses/priceRange` in the response) — filter options are real
  values present in the data, with counts.
- URL is the source of truth for filters: deep links, back button and
  section/catalog links all round-trip through query params. Active filters
  show as removable chips with a clear-all; results paginate with
  load-more (`total`/`page`/`limit`/`hasMore` in the response).

## 8. Product detail

- `/product/:id` (alias `/products/:id`): swipeable gallery with thumbnails
  (`imageUrl` + sanitized `galleryImages`, de-duplicated), price block,
  availability, description, warranty note/days when set, catalog breadcrumb,
  related products row (`related` from `GET /products/:id`).
- Variants section is **display-only** with an honest note (English +
  Burmese): variants are shown for reference, variant selection at checkout
  is not available yet, Buy orders the main product at the main price, and
  customers needing a specific variant should message Support before
  ordering. See §18 for the gap.
- Error state with retry when the product fails to load; out-of-stock /
  coming-soon products cannot be bought from the detail page.

## 9. Game checkout fields

- Checkout fields are config-driven, not hard-coded per product: resolved
  from the product's own `checkoutFields`, falling back to its catalog's
  (then parent catalog's) fields (`GET /products/:id` returns the resolved
  config; `publicCheckoutFields` copies only known keys:
  key/label/fieldType/required/placeholder/helpText/sortOrder).
- Game products therefore collect whatever the admin configured (e.g. game
  ID / server ID style fields) with required validation, placeholders and
  help text, rendered in `sortOrder`.

## 10. Digital checkout fields

- Same config-driven mechanism for Digital products (e.g. account email /
  region style fields as configured), including `email`/`number`/`textarea`
  field types. No digital-specific form code — the difference is data, not
  code paths, so admin changes apply without a release.

## 11. Cart / checkout

- There is no multi-item cart; checkout is the existing single-product order
  flow (`/order/:id` → `POST /orders`), kept intact and restyled to match
  the shop. Quantity respects product `maxQuantity` (default cap 10).
- Duplicate-submit guard: one `Idempotency-Key` per checkout attempt
  (`crypto.randomUUID()` in a ref), reused on retry, so a timed-out submit
  retried by the customer does not double-order/double-charge. Submit is
  disabled while in flight.
- Promo preview, tier discount and totals use the existing server-priced
  flow; the client never invents a price — totals shown are computed from
  server-returned unit price/discount values.

## 12. Account / orders

- Account (`/profile`, alias `/account`): profile, wallet entry, links to
  the older destinations (Wallet, Top Up, Play, VPN, Settings, Addresses,
  FAQ, Support…) that left the bottom nav.
- Orders (`/orders`, `/orders/:id`): order list + detail with product image,
  status, and checkout data as submitted.
- Account, Orders, Wallet, Home wallet card and catalog/detail all have
  explicit loading skeletons and `ErrorRetry` error states — a failed fetch
  shows "couldn't load + retry", never a fake empty/zero state.

## 13. Shared API

- Public shop endpoints (all shaped through the allow-list in
  `lib/product-core/public.js`): `GET /catalogs` (optional
  `productClass`, root catalogs with sub-catalogs + `totalProductCount`),
  `GET /catalogs/:id` (detail + paginated products), `GET /products`
  (search/filter/sort/paginate + facets), `GET /products/:id` (product +
  display variants + resolved checkout fields + catalog/parent + related),
  `GET /sections` (flag-backed home sections), plus existing
  `GET /banners`, `GET /wallet`, `GET /orders`, `POST /orders`.
- `publicProductView` / `publicCatalogView` / `publicVariantViews` /
  `publicCheckoutFields` / `publicAvailability` are allow-lists: only named
  customer-facing fields are copied out. Cost, supplier, mapping and
  product-source fields can never appear because they are never copied —
  this is covered by tests, not by convention.
- Image URLs are sanitized (`defaultSanitizeImageUrl` + API-side rules):
  https only, no credentials, Telegram Bot API file URLs (which embed the
  bot token) are dropped.

## 14. Performance

- Server-side filtering/sorting/pagination (default limit 200, clamped) so
  the client never downloads the whole catalogue to filter locally.
- Debounced search input (350 ms) for home preview and catalog search;
  TanStack Query caching per query key (catalogs, sections, facets ride
  along with the first products page).
- Skeletons instead of layout-shifting spinners; gallery capped at 20
  images server-side.
- Known weight: landing production bundle is ~944 kB minified
  (~263 kB gzip) with Vite's >500 kB chunk warning — pre-existing app-wide
  bundle, not introduced by Phase 4, but code-splitting is a Phase 5
  candidate (§20).

## 15. Responsive / Telegram

- Mobile-first: bottom nav below `md`, header nav on `md+`, grids widen on
  larger screens, `min-h-dvh`, safe-area insets top (`env(safe-area-inset-
  top)`) and bottom nav (`max(12px, env(safe-area-inset-bottom))`).
- Touch targets ≥ 44 px (`min-h-11`) on nav, filter and header controls;
  `aria-label`/`aria-current` on navigation.
- Telegram Mini App integration is the existing one (boot, haptics on nav /
  filter actions, theme) — reused, not rewritten. Behaviour inside the real
  Telegram client is **NOT VERIFIED** in this phase.

## 16. Security

- Allow-list shaping (§13) is the main boundary: no cost/supplier/source/
  mapping data in any public response; supplier-side availability is never
  consulted for customer-facing availability (internal stock + status only).
- Search input is regex-escaped before building queries; filter values are
  validated against known enums (class, type, availability, section, sort)
  with safe fallbacks; pagination is clamped.
- Image URL sanitization drops token-bearing Telegram file URLs and
  credentialed/non-https URLs (§13).
- Checkout keeps the existing authenticated order flow + idempotency key
  (§11); Phase 4 adds no new write endpoints and no new auth surface.
- The legacy `accountSource` field still exists in the API type for
  compatibility but the shop UI deliberately does not render it.

## 17. Tests

- New `artifacts/bot/test/publicShopApi.test.js` (11 tests): allow-list
  no-leak (cost/source/supplier), legacy field meaning preserved + Phase 4
  fields real, variant display fields/sort/hidden exclusion, catalog +
  checkout-field allow-list, availability derivation, search coverage
  (name/category/brand/tags/region/catalog names), class/category/
  subcategory/brand/region/type/price filters, availability + section
  filters, sorting + pagination with legacy defaults, flag-backed section
  definitions in contract order, static route check (sections public,
  shaped via allow-list).
- `artifacts/bot/test/miniappOrderNotify.test.js` updated for the new shape.
- Results on this branch (2027-01-02, local): **bot test suite 279/279
  pass** (0 fail/cancelled/skipped); **landing typecheck pass** (one fix:
  missing `ErrorRetry` import in `Wallet.tsx`); **landing production build
  pass** (2404 modules, ~944 kB JS / ~263 kB gzip, chunk-size warning);
  **api-server typecheck pass** (after `tsc --build` for libs);
  **api-server dist + Vercel bundle rebuilt** per repo convention
  (`artifacts/api-server/dist/index.mjs`, `api/[...path].js`).
- No UI/E2E tests exist for the landing app; UI correctness beyond
  typecheck/build is **NOT VERIFIED** against a live backend.

## 18. Limitations

- **Variant checkout gap (main one):** variants are display-only. The order
  API takes no `variantId`, so a customer cannot buy a specific variant;
  checkout always orders the main product at the main price. The UI says so
  plainly instead of faking selection. Closing this needs order-API +
  stock/pricing routing work (Phase 5 candidate).
- No multi-item cart — single-product checkout only, as before.
- Legacy products without `productClass` appear in `/shop` (all) and inside
  their catalogs, but not in Game/Digital class listings until classified
  (Phase 2/3 data, admin-side).
- Home sections/banners are only as good as admin data: unflagged products
  and no live banners mean those blocks simply don't render.
- Bundle size warning (§14); no code-splitting yet.
- Live behaviour (Telegram client, production API, real catalogue data,
  payments) is **NOT VERIFIED** — draft PR only, no deploy.

## 19. Remaining work

- Review + merge decision on the draft PR (user's call; not done here).
- Deploy + live verification in Telegram with real data (wallet, banners,
  sections, checkout, idempotency retry) after merge.
- Classify legacy products into GAME/DIGITAL so class catalogs are complete.
- Confirm admin checkout-field config exists for game/digital catalogs that
  need it; empty config = no extra fields collected.
- Rebuild note: `dist/index.mjs` embeds a build-machine path in the pino
  bundler helper (pre-existing convention from earlier phases); pino worker
  files/maps were left untouched to match the Phase 3 commit shape.

## 20. Phase 5 recommendation

- **Variant checkout first:** accept `variantId` in `POST /orders`, price/
  stock from the variant, record it on the order, then turn the detail-page
  variant list into a real selector and remove the display-only note. This
  is the one place the new UI currently has to apologise.
- Then, in order: order-routing/supplier fulfilment wiring (Phase 2/3
  leftovers), landing code-splitting to clear the chunk warning, and a
  lightweight UI smoke test (render home/catalog/detail against fixture API
  responses) so shop UI regressions are caught without a live backend.
- Do not start Phase 5 until Phase 4 is reviewed/merged and live-verified.
