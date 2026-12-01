# Security Summary

**Reviewed Files**: 12 (frontend components, server routes, database gateway, and deployment config)
**Issues Resolved**: 4 (plus verified dependency advisories noted for follow-up)

### Issues Resolved
| Area | File | Line | What Was Happening | Impact | Status | How It Was Fixed |
|---|---|---|---|---|---|---|
| Unsafe Link & Media URLs | `src/components/Footer.tsx`, `src/components/StoreBanner.tsx`, `src/components/BundleMarketplace.tsx`, `src/components/Navbar.tsx` | 120–262 / 1195–1205, 2576–2588 / 184–212 / 62–68 | User-configurable URLs (`catalogUrl`, `whatsappGroupLink`, `whatsappChannelLink`, `storeLogoUrl`) were bound directly to `<a href>` and `<img src>` without scheme checks, leaving room for `javascript:` or unsafe HTML/SVG `data:` URIs. | High | Fixed | Added `sanitizeSafeExternalUrl()` and `sanitizeSafeCatalogOrImageUrl()` in `src/lib/securityUtils.ts` so only `http:`, `https:`, and allowlisted PDF/raster-image base64 URLs render. |
| Server-Side Input Validation | `src/server/sqliteGateway.ts`, `src/server/mpesaCore.ts`, `src/server/inputSanitizer.ts` | 1556–1623 / 3935–3953, 4633–4742 / 1–157 | Incoming review comments, display names, store names, bundle names, profile fields, and order text fields lacked centralized server-side rejection of `<script>`, `<img onerror=...>`, `javascript:`, and prototype-pollution keys (`__proto__`, `constructor`, `prototype`). | High | Fixed | Added `sanitizeIncomingPayload()`, `validateSafePlainText()`, and `sanitizeUrlForStorage()` in `src/server/inputSanitizer.ts`, wired across `sqliteGateway.ts` writes/queries and `mpesaCore.ts` API endpoints. |
| Client Form Validation | `src/components/BundleReviewsModal.tsx` | 82–100 | Review `comment` and `userName` were trimmed before submission without rejecting HTML/script tags client-side or clamping control characters. | Medium | Fixed | Added `hasDangerousHtmlOrScript()` and `sanitizePlainText()` checks in `handleSubmitReview` to block markup payloads before sending to the API. |
| Missing HTTP Security Headers | `server.ts`, `src/server/mpesaCore.ts`, `vercel.json` | 16–26 / `sendJson` / `headers` | Responses did not enforce `Content-Security-Policy`, `X-Frame-Options`, `X-Content-Type-Options`, `Referrer-Policy`, and `Permissions-Policy` across Express, serverless API functions, and static Vercel hosting. | Medium | Fixed | Added `buildSecurityHeaders()` in `src/server/inputSanitizer.ts`, disabled `x-powered-by` in `server.ts`, attached headers to all API JSON/preflight responses in `mpesaCore.ts`, and added Vercel header rules in `vercel.json`. |

### Safeguards Verified
| Area | File | How It's Protected |
|---|---|---|
| Output Escaping | `src/components/**`, `src/lib/securityUtils.ts` | React JSX automatically escapes rendered text nodes across all UI views (`{rev.comment}`, `{store.name}`, etc.) with zero instances of `dangerouslySetInnerHTML`, `innerHTML`, `outerHTML`, `document.write`, or `eval`. `escapeHtml()` is also provided for any non-JSX HTML string contexts. |
| Database Queries | `src/server/sqliteDb.ts`, `src/server/sqliteGateway.ts`, `src/server/mpesaCore.ts`, `src/server/authVerifier.ts` | All SQLite `SELECT`, `INSERT`, `UPDATE`, and `DELETE` operations use parameterized `?` prepared statements (`db.prepare(...).run(...)` / `.get(...)` / `.all(...)`) with hardcoded table/column allowlists for schema migrations and index lookups. |
| Query Filter Safety | `src/server/sqliteGateway.ts` | `dbQueryCollection()` caps filters to 20 entries and explicitly rejects `__proto__`, `constructor`, and `prototype` in `filters` and `orderByField` with HTTP 400. |
| Dependency Advisories (Follow-Up) | `package.json`, `bun.lock` | `bun audit` flagged upstream transitive advisories in `express > body-parser@1.20.8` (note: `body-parser` middleware is not mounted in `server.ts`, which uses stream parsing in `mpesaCore.ts`) and `firebase` / `firebase-admin > @grpc/grpc-js`. Consider upgrading `express` and `firebase`/`firebase-admin` in a planned maintenance window. |

## PoC Verification

### Unsanitized Script Payload in Review Submission
#### Summary
| Field | Value |
|---|---|
| Issue Type | Missing server-side input validation for HTML/script markup |
| Impact | High |
| Affected File | `src/server/sqliteGateway.ts:1563`, `src/server/inputSanitizer.ts:137` |
| Test Scenario | `POST /api/v1/db/doc/reviews` with `{"data":{"bundleId":"offer_saf_1gb_daily","rating":5,"comment":"<img src=x onerror=alert(1)>","userName":"Tester"}}` and flat JSON `{"comment":"<script>alert(1)</script>"}` |

#### How It Was Fixed
Every write reaching `sanitizeIncomingDocForCaller()` is recursively checked with `sanitizeIncomingPayload()`, and review `comment` / `userName` / `bundleName` pass through `validateSafePlainText()`, rejecting HTML tags, inline event handlers, and script URLs with HTTP `400`.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | `POST /api/v1/db/doc/reviews` reaches `src/server/mpesaCore.ts:3935` | Extracts request body (`body.data` or root JSON) and calls `dbAddDoc('reviews', ...)` |
| 2 | `dbAddDoc` calls `sanitizeIncomingDocForCaller()` (`src/server/sqliteGateway.ts:1556`) | Passes document to `sanitizeIncomingPayload()` |
| 3 | `containsDangerousMarkup()` in `src/server/inputSanitizer.ts:41` matches `<script>` / `onerror=` | Throws `invalid-argument` error mapped to HTTP `400` (`Field "comment" contains disallowed HTML, script tags, or event handlers.`) |

#### Conclusion
**Fix Verified** - Live `curl` tests confirmed both `<script>alert(1)</script>` and `<img src=x onerror=alert(1)>` review payloads are rejected with HTTP `400` and never stored in SQLite.

### Unsafe Link Scheme in Store Catalog & WhatsApp Links
#### Summary
| Field | Value |
|---|---|
| Issue Type | Unvalidated external and `data:` URLs bound to `href` / `src` |
| Impact | High |
| Affected File | `src/components/Footer.tsx:120`, `src/components/StoreBanner.tsx:1195`, `src/lib/securityUtils.ts:47` |
| Test Scenario | Store record containing `whatsappGroupLink: "javascript:alert(1)"` or `catalogUrl: "data:text/html,<script>alert(1)</script>"` |

#### How It Was Fixed
Both server storage (`sanitizeUrlForStorage`) and UI rendering (`sanitizeSafeExternalUrl` and `sanitizeSafeCatalogOrImageUrl`) block `javascript:`, `vbscript:`, `data:text/html`, and `data:image/svg+xml` schemes.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Payload enters `POST/PUT /api/v1/db/doc/stores` | `sanitizeIncomingPayload()` routes `whatsappGroupLink` and `catalogUrl` to `sanitizeUrlForStorage()` |
| 2 | `sanitizeUrlForStorage()` (`src/server/inputSanitizer.ts:82`) detects disallowed scheme | Throws HTTP `400` (`...uses an unsafe URL scheme.`) |
| 3 | Even if legacy data existed in storage, `Footer.tsx` (`120–160`) and `StoreBanner.tsx` (`1195`) call `sanitizeSafeExternalUrl()` / `sanitizeSafeCatalogOrImageUrl()` | Returns `""`, so the unsafe anchor or image is not rendered |

#### Conclusion
**Fix Verified** - Dangerous URL schemes are blocked both on write and before rendering in the browser.

### Script Injection in Order & Query Endpoints
#### Summary
| Field | Value |
|---|---|
| Issue Type | Unvalidated order fields and prototype-pollution keys in collection query filters |
| Impact | High |
| Affected File | `src/server/mpesaCore.ts:4633`, `src/server/sqliteGateway.ts:1800` |
| Test Scenario | `POST /api/v1/orders` with `recipientPhone: "<img src=x onerror=alert(1)>"` and `POST /api/v1/db/query` with filter field `"__proto__"` |

#### How It Was Fixed
`/api/v1/orders` validates text fields with `validateSafePlainText()`, and `dbQueryCollection()` explicitly rejects `__proto__`, `constructor`, and `prototype` in filters and `orderByField` with HTTP `400`.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | `POST /api/v1/orders` reaches `validateSafePlainText()` (`src/server/mpesaCore.ts:4633`) | Live `curl` returned HTTP `400` (`Recipient phone contains disallowed HTML, script, or event-handler characters.`) |
| 2 | `POST /api/v1/db/query` reaches `dbQueryCollection()` (`src/server/sqliteGateway.ts:1805`) | Live `curl` returned HTTP `400` (`Invalid query filter field name.`) |

#### Conclusion
**Fix Verified** - Injection strings in orders and prototype-manipulation query fields are rejected before touching SQLite queries.

### Server-Level HTTP Security Headers
#### Summary
| Field | Value |
|---|---|
| Issue Type | Missing browser hardening headers on HTML and API responses |
| Impact | Medium |
| Affected File | `server.ts:19`, `src/server/mpesaCore.ts`, `vercel.json` |
| Test Scenario | `curl -sI http://localhost:3000/` and `curl -sI http://localhost:3000/api/v1/health` |

#### How It Was Fixed
`buildSecurityHeaders()` sets `Content-Security-Policy`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, `Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=(), usb=()`, and `X-Frame-Options` (`DENY` on APIs, `SAMEORIGIN` in standalone production & Vercel), while allowing authorized preview hosts during development.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | `HEAD /` hits `server.ts:19` middleware | Emits `Content-Security-Policy`, `X-Content-Type-Options: nosniff`, `Referrer-Policy`, and `Permissions-Policy` |
| 2 | `HEAD /api/v1/health` hits `sendJson()` in `mpesaCore.ts` | Emits strict API `Content-Security-Policy: default-src 'none'; ...`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy`, and `Permissions-Policy` |

#### Conclusion
**Fix Verified** - Live HTTP header checks confirmed all five requested security headers across local Express and Vercel header configuration.
