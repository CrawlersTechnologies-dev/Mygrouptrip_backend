# Audit — Private R2 Storage Implementation (`mgt-private`)

Date: 2026-09-23
Scope: KYC / personal-data storage, private-bucket routing, signed-URL handling,
admin vs agency access, chat/voice private media, cleanup, tests.

Legend: **Critical** / **High** / **Medium** / **Minor**. Each finding lists
(1) file:line, (2) current behavior, (3) why it is an issue, (4) recommended fix,
(5) whether fixing it could affect existing functionality.

---

## Status (post-fix, 2026-09-23)

| Finding | Status | Notes |
| --- | --- | --- |
| C1 legacy public exposure | **Script added — run manually** | `scripts/migrate-legacy-r2-objects.ts` (dry-run default; run with `--apply` after reviewing the listing). Requires the operator, not code. |
| H1 voice clips expired URLs | **Fixed** | `voiceService.ts` re-signs from `storage_key` on every read; `VoiceClip.url` now stores the key. |
| H2 private bucket prod guard | **Fixed** | `env.ts` production block now exits at boot when `R2_PRIVATE_BUCKET_NAME` is unset. |
| H3 deletion cleanup | **Fixed** | `admin-agencies.routes.ts` (both delete routes) and `admin-users.routes.ts` DELETE purge referenced objects via `extractKeysFromValues` + `deleteObjects`. Worker & anonymize paths intentionally skip (host/agency business integrity is preserved by policy). |
| M1 chat persisted signed URLs | **Fixed** | `chat.service.ts` stores `image`/`audio_url` as object keys; `serializeMsgAsync` re-signs. |
| M2 ensurePrivateBucket cached failure | **Fixed** | `storage.ts` resets `_privateBucketEnsured` before rethrowing. |
| M3 KYC size cap | **Fixed** | `agency-profile.service.ts` rejects buffers > 10 MB (400). |
| M4 magic-byte sniffing | **Fixed** | `agency-profile.service.ts` validates PDF/JPEG/PNG/WebP magic bytes for KYC docs. |
| M5 orphaned replaced docs | **Fixed** | `saveAgencyDraft` purges old KYC keys no longer referenced after a successful save. |
| m1 raw key in doc-sign response | **Fixed** | `getAgencyDocumentUrl` no longer returns `key`. |
| m2 chat raw image/audio keys | **Deferred** | Key fields may be consumed by the frontend; no PII. |
| m3 owner-id logging | **Fixed** | `resolveSecureUrl`/`getSecureDocumentUrl` no longer log `allowedOwnerIds`. |
| m4 dead `getSecureDocumentUrl` | **Deferred** | Kept as the canonical ownership-checked signing API. |
| m5 legacy substring ownership check | **Deferred** | Tightening is coupled to the C1 migration; revisit after migration. |
| m6 docstring drift | **Fixed** | `storage.ts` docstring now describes verify-only production behavior. |
| m7 audio container sniffing | **Deferred** | Adding it risks rejecting valid webm/ogg streams from varied encoders; M4 covers documents. |

---

## Critical

### C1 — Existing KYC / chat / voice objects still live in the public bucket
1. `src/utils/storage.ts:98` (`PRIVATE_PREFIXES`) + `generateKycStorageKey` (new uploads only); no migration exists.
2. Public/private routing (`getBucketForKey`, storage.ts:113) only affects **new** uploads/deletes. All historical objects under `kyc/`, `agency/pancard`, `agency/gstdoc`, `agency/businessdoc`, `chat/`, `voice/` were written to `mygrouptrip-media` before this change (previously `uploadBytes` always used the single `R2_BUCKET_NAME`). Those objects remain in the **public** bucket and are directly fetchable via `R2_PUBLIC_URL` — real PAN/GST/identity documents are publicly exposed if the key is known.
3. This defeats the entire purpose of the private bucket; legacy PII is still public.
4. Write a one-time migration: list objects with those prefixes in `mygrouptrip-media`  `CopyObject` into `mgt-private` (same key)  verify ownership/read on the private side  `DeleteObject` from the public bucket. Run after new signing paths (`resolveSecureUrl`) are confirmed working.
5. **Yes** — but it is additive and enables reads of legacy docs to keep working; must be sequenced carefully (copy  verify  delete) and re-run the full suite. High blast radius — this is the top priority.

---

## High

### H1 — Voice clips persist & serve expired signed URLs
1. `src/services/voiceService.ts:117-129` stores the **signed URL** (`data.url`) into `VoiceClip.url`; `listClips`/`getClip` (136-153) return that stored URL unchanged.
2. The signed URL expires after 900 s (storage default). Any clip listed after that returns a dead URL — playback breaks 15 min after upload. It also violates "signed URLs never persisted".
3. Broken feature + design non-compliance.
4. Sign on read from `storage_key` (like `chat.service.ts:serializeMsgAsync` does); do not store `url` (or regenerate in `serialize`). Consider migrating the `url` column meaning to "key-only".
5. **Minor** — improves current broken behavior; clients already hold short-lived URLs, so no format change needed.

### H2 — `R2_PRIVATE_BUCKET_NAME` is not required at boot in production
1. `src/config/env.ts:70` (`z.string().optional()`); no production block like the Razorpay one (`env.ts:110-137`).
2. Review feedback (#5) asked for the private bucket var to be production-required/fatal. Today a missing/misspelled var fails only at the first upload (502 at runtime), while reads silently degrade.
3. Adds a runtime failure mode and makes config drift hard to catch.
4. In `env.ts`, add a production guard (mirroring Razorpay): exit with a clear message if `R2_PRIVATE_BUCKET_NAME` is unset in production.
5. **None** — `.env.production` already sets it; boot-time check only.

### H3 — Private R2 objects are never cleaned up on account / agency deletion
1. `src/jobs/accountDeletionWorker.ts:47-74`, `src/modules/admin/routes/admin-users.routes.ts:141-150` & `300-331`, `src/modules/admin/routes/admin-agencies.routes.ts:231-338`.
2. These paths delete DB rows (KYC, documents, bank accounts, sessions, profile) but never call `deletePrefix`/`deleteObjects` against `mgt-private`. Orphaned PAN/GST/business/identity objects remain stored indefinitely.
3. Privacy/GDPR: "delete my data" leaves the sensitive files (and their bytes) on R2; KYC deletion requests imply permanent file deletion.
4. Before deleting host/user rows: `await deletePrefix(kypc)`/`deletePrefix(`kyc/agencies/${host_id}/`)`, plus `chat/`/`voice/` keys for that user's trips (deterministic prefixes exist), then delete rows.
5. **None for users** — data is already being removed from the app; only storage hygiene/privacy improves.

---

## Medium

### M1 — Chat persists signed URLs in DB (stale, never cleaned)
1. `src/modules/chat/chat.service.ts:194-228` — `prisma.chatMessage.create` stores `image: up.url` and `audio_url: up.url` (signed URLs). Reads re-sign from `image_key`/`audio_key` (135-150), so the feature works, but the signed URLs remain stored forever.
2. Violates "signed URLs never persisted"; stale URLs leak into backups/exports/logs.
3. Replace stored `image`/`audio_url` columns' source with key-only; keep signing at read time. Columns can keep serving legacy rows.
4. **Minor** — read path already uses keys; only stored payload changes for new messages.

### M2 — `ensurePrivateBucket` caches a failed promise permanently
1. `src/utils/storage.ts:124-158`.
2. `_privateBucketEnsured` is assigned once; on `HeadBucket`/`CreateBucket` rejection the **rejected** promise is cached, so every subsequent private upload/read fails for the process lifetime until restart.
3. Transient R2 hiccup (or one bad dev bucket-creation attempt) kills private storage for the whole process.
4. Reset `_privateBucketEnsured = null` in the catch; optionally backoff retry.
5. **None** — behavior only improves.

### M3 — No server-side size cap for KYC document uploads
1. `src/modules/agency/agency-profile.service.ts:94-131` (base64  `Buffer.from` with no length check).
2. A 50 MB base64 doc is accepted and stored raw (docs are not re-encoded, unlike chat images). Client caps at ~10 MB, global body limit at ~50 MB — server has no explicit guard.
3. Storage abuse / cost from oversized documents.
4. Reject with 400 when `buffer.length > ~10 MB` for KYC docs.
5. **None** for legitimate users (client already enforces 10 MB).

### M4 — No magic-byte validation for KYC files
1. `src/modules/agency/agency-profile.service.ts:101-113` — MIME allowlist on `data:` content-type only (jpeg/png/webp/pdf).
2. Content-type is client-supplied; a polyglot/HTML payload labeled `application/pdf` is stored as-is and later handed to the admin viewer.
3. Lower risk than public uploads (objects are private, only admin/owner views), but still the classic "HTML that renders in a PDF viewer" attack class; AGENTS.md mandates container sniffing (`assertVideoContainer`).
4. Sniff magic bytes before upload (`%PDF-`, `FFD8`, `8950 4E47`, `RIFF....WEBP`) and reject mismatches.
5. **Minor** — could reject mislabeled-but-valid files (rare; client sends real types).

### M5 — Orphaned objects on KYC document replacement
1. `src/modules/agency/agency-profile.service.ts:115-131` — every save mints a brand-new key; the previous PAN/GST/biz/identity object is never deleted (no record of the prior key at save time).
2. Re-uploads accumulate dead, un-referenced private objects in `mgt-private`.
3. On successful save, capture each previous key (from `hostKyc` / `draft_data`) and `deleteObject` it after the new write commits.
4. **None** (best-effort delete, tolerated failure).

---

## Minor

### m1 — Raw object key returned by document-sign endpoint
`src/modules/agency/agency-profile.service.ts:1331` (`getAgencyDocumentUrl` returns `key`). Contains agency id + doc type — no PII, but unnecessary surface. Drop from response or omit.

### m2 — Chat returns raw `image_key` / `audio_key`
`src/modules/chat/chat.service.ts:160,163`. Leaks the `trip_id` inside keys to clients who already know trip_id — cosmetic.

### m3 — `resolveSecureUrl` logs `allowedOwnerIds` on denial
`src/utils/storage.ts:414-417`. Logs user/host ids of the requester; drop from the warn payload (log `key` and tenant match outcome only).

### m4 — `getSecureDocumentUrl` is dead code outside tests
`src/utils/storage.ts:438-451` — only referenced by `tests/audit_s07_kyc_storage_idor.test.ts:96`. Either document it as the canonical API and route `getAgencyKyc`/admin through it, or delete it.

### m5 — Legacy substring fallback in `verifyKeyOwnership`
`src/utils/storage.ts:393` (`key.includes(owner)`). Substring match can theoretically match a partial id. Low risk today because private-KYC reads hit the nested `kyc/{typeFolder}` branch first (`tour_operators` + legacy `agencies`); tighten by requiring the full owner segment or drop the legacy branch once migration (C1) is done.

### m6 — Docstring drift in storage.ts
`src/utils/storage.ts:20-22` still says the private bucket is "created lazily on first use"; production is verify-only. Update the docstring to match `ensurePrivateBucket` behavior.

### m7 — Chat audio / voice clips are mime-allowlisted but not container-sniffed
`src/modules/chat/chat.service.ts:16-25`, `src/services/voiceService.ts:12-31`. Same theme as M4 for audio. Acceptable given privacy, but AGENTS.md would prefer sniffing.

---

## Areas verified (no issue found)

- **Public vs private separation** — `getBucketForKey` (storage.ts:113) fails closed; `getPublicUrl` refuses private keys (324); `uploadPrivateBytes` rejects non-private keys and unconfigured private bucket (170-175); `uploadBytes` routes private prefixes to the private bucket (201-204). Covered by `tests/storage_security.test.ts`.
- **No private  public fallback** — same as above; none found anywhere in upload/read/delete paths.
- **PII in object keys** — `generateKycStorageKey` (57) produces `kyc/tour_operators/{operatorId}/{docType}/{rand}.{ext}` with zero PII; new chat/voice keys use trip/random ids only. `docType` is one of `pan | gst | business-registration | verification`. Legacy pre-layout-change objects (`kyc/agencies/...`) still resolve via `verifyKeyOwnership`'s retained `agencies` type folder.
- **Authorization / tenant ownership** — `verifyKeyOwnership` is always evaluated **before** signing (`resolveSecureUrl` storage.ts:412-419, `getSecureDocumentUrl` 443-449, `getAgencyKyc` 1224-1253, `getAgencyDocumentUrl` 1319-1327). `getAgencyDocumentUrl` resolves strictly from DB — client-supplied identifiers can't inject foreign keys (IDOR).
- **Admin vs agency access** — admin routes gated by `requireAdminUser`; admin KYC listing signs via `getUrl` (admin-agencies.routes.ts:52-95) with no tenant restriction (intended). `draft_data` private fields are scrubbed on the partner read path (agency-profile.service.ts).
- **Cache headers** — private objects `private, no-cache, no-store` (storage.ts:186, 212); public objects `public, max-age=31536000, immutable`.
- **Chat/voice read authorization** — trip chat is gated by `assertCanAccessTripChat` in the controller (chat.controller.ts:11,30,39,47); delete paths re-check message/clip ownership (chat.service.ts:276,301; voiceService.ts:158). No unsigned access to private media found.
- **Signed URLs in DB (new KYC flow)** — KYC doc uploads persist plain keys only (agency-profile.service.ts:115-131); exceptions are H1/M1 (legacy chat/voice), tracked above.
- **Duplicate-identity handling** — `generateShortId` is 48-bit CSPRNG; collision probability negligible (storage.ts:29-31). Residual growth is the M5 orphan issue.

## Tests missing

- No test covering voice `listClips`/`getClip` re-signing (would catch H1).
- No test / script for the legacy publicprivate migration (C1).
- No test / script for the private `kyc/agencies/...`  `kyc/tour_operators/...` refolder (`scripts/refolder-private-kyc.ts`; dry-run default, `--apply` moves + verifies). Dry-run found 2 legacy `kyc/agencies/...` objects in `mgt-private`.
- No test asserting private-object cleanup on admin/worker deletion (H3).
- No test asserting a size cap for KYC uploads (M3) or magic-byte rejection (M4).
- Existing chat trip-gate coverage: `tests/chat.test.ts`, `tests/departure_group_chat_auth.test.ts` (verified present).