# Staging  Production Deploy Separation Audit & Safe Deployment Plan

Audit date: 2026-09-23
Scope: `mygrouptrip_backend`, `mygrouptrip_web`, `partner`
Status: **PLAN ONLY — no changes implemented yet. Awaiting approval.**
Secret policy: no secret values are reproduced anywhere in this document; only variable names and non-secret host identifiers.

---

## Target flow

```
Local development
   push to staging branch
   deploy staging (EC2 / Cloudflare)
   test Web + Partner + API + SEO/noindex
   approve
   merge staging into main
   deploy production
```

## Environment map

| | Production | Staging |
| --- | --- | --- |
| Branch | `main` | `staging` |
| Web | https://www.mygrouptrip.in | https://staging.mygrouptrip.in |
| Partner | https://partners.mygrouptrip.in | https://staging-partners.mygrouptrip.in |
| API | https://api.mygrouptrip.in | https://staging-api.mygrouptrip.in |
| Env file (backend) | `.env.production` | `.env.staging` |
| Backend runtime | Docker + Nginx + Prisma + PostgreSQL/Supabase + Redis | same stack, separate instances |

---

## 1. Current findings

### 1.1 API URL selection (web + partner)

- **Build-time env, no runtime switching.** Both apps read `import.meta.env.VITE_BACKEND_URL` only (`mygrouptrip_web/src/lib/api.js:4`, `partner/src/lib/api.ts:5`). Deliberate comment: *"DO NOT HARDCODE THE URL, OR ADD ANY FALLBACKS OR REDIRECT URLS, THIS BREAKS THE AUTH"* — each build is locked to one API.
- **Cross-link URLs fall back to PROD** if staging vars are not set:
  - Web `src/constants/index.js`, `src/App.jsx:89`, `LandingFooter.jsx`, `BecomeTourOperatorButton.jsx`  fallback `https://partner.mygrouptrip.in` unless `VITE_PARTNER_URL`.
  - Partner `src/lib/api.ts:14,23`  `getPartnerUrl()` / `getConsumerUrl()` fall back to `https://partner.mygrouptrip.in` / `https://mygrouptrip.in` unless `VITE_PARTNER_URL` / `VITE_TRAVELER_URL` / `VITE_CONSUMER_URL`.
- Web `.env.production` contains only build-time public values: `VITE_BACKEND_URL`, `VITE_GOOGLE_CLIENT_ID`, `VITE_PARTNER_URL`, `VITE_SUPPORT_EMAIL` (not server secrets).
- **Staging builds must set:** `VITE_BACKEND_URL=https://staging-api.mygrouptrip.in`, `VITE_PARTNER_URL=https://staging-partners.mygrouptrip.in`, plus traveler/consumer URLs in partner.

### 1.2 Docker env loading (backend)

- `docker-compose.yml:34` — `env_file: ${ENV_FILE:-.env.production}`  **already supports staging** via `ENV_FILE=.env.staging`.
- `Dockerfile` — runtime stage copies **no `.env` files** (env comes only from compose `env_file`); `NODE_ENV=production` and `PORT=8001` are baked into the image.
- `src/config/env.ts:5-9` loads `.env`  `.env.local`  `.env.production` (only when `NODE_ENV=production`, with `override: true`). **There is no `.env.staging` loader.** Irrelevant inside Docker (no env files in the container), but any non-Docker run would silently load the wrong file.
- Production-mode **boot gates** (`env.ts:110-148`): `ALLOW_DEV_MOCK_OTP` forbidden, `R2_PRIVATE_BUCKET_NAME` required, and **Razorpay must be LIVE keys — `rzp_test_*` is rejected** (`env.ts:132-136`). Because `NODE_ENV=production` is baked into the image, **staging cannot boot with Razorpay test keys today.**

### 1.3 Backend services / DB — what must be separated

- **Database (Supabase):** `DATABASE_URL`  Supabase pooler host `aws-1-ap-south-1.pooler.supabase.com:6543` (`?pgbouncer=true&sslmode=require`), `DIRECT_URL`  direct connection (migrations), `SUPABASE_URL`  `arbxcwzudshjajkcljbz.supabase.co`. Since `.env.staging` was copied from `.env.production`, **staging currently points at the SAME prod Supabase project.**
- **Redis:** `REDIS_URL`. Must be staging's own Redis. BullMQ hardcodes queue name `mygrouptrip-jobs`, plus WS pub/sub (`redisPubSub.ts`) and the rate limiter (`rateLimiter.ts`) share Redis — sharing prod Redis causes queue/scheduler collisions, cross-env rate-limit buckets, and WebSocket fanout bleed.
- **`server.ts` runs `seedAdmin()` on every boot** (`server.ts:86`) — it **upserts the admin user and resets the password hash from `ADMIN_PASSWORD`** on whatever DB it connects to. If staging ever points at the prod DB, a staging boot alone silently changes the prod admin password. **Highest-severity landmine.**
- **Must-differ variables:**
  - `DATABASE_URL`, `DIRECT_URL` (separate staging DB)
  - `REDIS_URL` (staging Redis)
  - `JWT_SECRET` (cross-env token forgery if shared)
  - `ADMIN_EMAIL`, `ADMIN_PASSWORD` (distinct staging admin)
  - Razorpay `KEY_ID`/`KEY_SECRET`/`WEBHOOK_SECRET`/`ACCOUNT_NUMBER` (separate **test** account)
  - `R2_BUCKET_NAME`, `R2_PRIVATE_BUCKET_NAME` (separate staging buckets; `R2_PRIVATE_BUCKET_NAME` is boot-required in production mode)
  - `RESEND_API_KEY`, `RESEND_FROM_EMAIL`
  - `MSG91_AUTH_KEY`, `MSG91_WIDGET_ID`
  - `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`
  - `CORS_ORIGINS`, `TRUSTED_PROXIES`, `AUTH_COOKIE_SAME_SITE`
  - `FRONTEND_URL`, `GOOGLE_SEARCH_CONSOLE_SITE_URL`
  - `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` (add staging redirect URIs)
  - `PAYMENT_GATEWAY_PROVIDER`
- **Hardcoded prod URLs needing staging overrides:**
  - `src/modules/payments/providers/cashfree.provider.ts:73-74` — `return_url`  `https://www.mygrouptrip.in/user/bookings`, `notify_url`  `https://api.mygrouptrip.in/api/payments/cashfree-webhook` (both hardcoded; Cashfree sandbox would post to prod webhook).
  - `src/services/emailService.ts:497`, `src/modules/agency/agency-email.service.ts:5`, `src/services/searchConsole.service.ts:41` — fall back to `https://www.mygrouptrip.in` unless `FRONTEND_URL` / `GOOGLE_SEARCH_CONSOLE_SITE_URL` set.

### 1.4 Prisma / migration safety

- **No auto-migrate at boot** — server only runs `SELECT 1` and exits with "did you run `prisma migrate deploy`?" (`server.ts:66-74`). Migrations are manual: `npm run prisma:migrate` = `prisma migrate deploy`, must run against `DIRECT_URL` (direct connection — README troubleshooting:350-379).
- `prisma generate` at image build touches no DB.
- Recent migrations present (`20260916120000_tour_payment_binding`, `20260919110000_add_pending_registrations_phone`). Migrations are forward-only — rollback requires a DB restore.
- Because staging `.env.staging` shares prod `DIRECT_URL`, **`prisma migrate deploy` on staging would modify the production schema.**

### 1.5 Gitignore / env-file safety

- **Backend** `.gitignore` ignores `.env`, `.env.local`, `.env.production`, `.*.local`, `.*.production` — but **`.env.staging` is NOT ignored** (currently absent from the repo, so nothing leaked yet). `.dockerignore` omits `.env.production`/`.env.staging`  they would be baked into Docker build-stage layers if present.
- **Web** `.gitignore` is missing `.env.production` AND `.env.staging`; **`.env.production` is currently TRACKED in git** (values are public VITE build-time vars, not a credential leak, but should be untracked).
- **Partner** `.gitignore` is fully covered: `.env`, `.env.*`, `!.env.example` (best of the three).
- `runtime-verification.md:336` already flags that `.env.production` was committed in older backend commits  **production Razorpay key rotation is a pending ops action**; do not skip it when introducing staging envs.

### 1.6 CORS / allowed origins (backend `env.ts:150-181`)

- `isAllowedOrigin()` explicitly allows prod origins + **any `*.mygrouptrip.in` subdomain** (`endsWith('.mygrouptrip.in')`) and `localhost`. So `staging.mygrouptrip.in`, `staging-partners.mygrouptrip.in`, `staging-api.mygrouptrip.in` **already pass CORS/CSRF** — no code change required. Set explicit `CORS_ORIGINS` in `.env.staging` anyway for defense in depth. Production behavior untouched.

### 1.7 Staging noindex / production SEO

- Already implemented and **verified in both modes** (production output unchanged):
  - Web `nginx.conf` — second hostname-scoped server block for `staging.mygrouptrip.in` with `X-Robots-Tag: noindex, nofollow, noarchive, nosnippet` (prod block untouched).
  - Web `index.html` + partner `index.html` — runtime hostname guards (strict noindex on staging hostnames).
  - Web `src/lib/seo/stagingEnv.ts` (new) and `src/components/SEOHead.jsx` — staging short-circuit drops canonical/hreflang/og:url/twitter:url/schema.
  - Web `scripts/prerender-seo-routes.js` + `scripts/verify-seo-output.js` — gated on `DEPLOY_ENV=staging`: robots `Disallow: /`, sitemap removal, strict noindex on all 34 HTML files; prod suite unchanged and passing.
  - Partner `scripts/build-staging-artifacts.mjs` (new) + `public/_headers.staging` — staging robots.txt/`_headers`/sitemap cleanup; no-op unless `DEPLOY_ENV=staging`.
  - Partner prod `noindex, follow` is deliberate pre-existing production SEO (commit `6c7ee4d fix(seo,a11y)`) — unchanged.
- **Note:** the nginx staging server block is included in every web image (prod and staging). Harmless today because DNS splits traffic, but a DNS slip would serve the prod build on the staging domain.
- **⚠ All of this SEO work is currently UNCOMMITTED on the `staging` branch working trees of web + partner.**

### 1.8 Deployment / merge / rollback surface

- **Backend has GitHub Actions** (`.github/workflows/deploy.yml`, backend only): push to `main`  CI (build/lint/test)  SSH to EC2  `git reset --hard origin/main`  `ENV_FILE=.env.production docker compose build`  `up -d`. **No staging job exists**  staging deploys are manual. Web and partner have no CI.
- Prod web Dockerfile defaults (`ARG VITE_BACKEND_URL=https://api.mygrouptrip.in`, `ARG DEPLOY_ENV=`) rebuild prod output identically when staging args are not passed.

---

## 2. Risks (ranked)

1. **Staging DB = production Supabase.** Running `migrate deploy` or merely booting staging (`seedAdmin`) writes to prod data.
2. **Redis sharing** — BullMQ, WS pub/sub, rate-limit collisions between environments.
3. **Backend prod-mode gates reject `rzp_test_*`** — staging payments can't boot until `env.ts` is changed to allow test keys when `DEPLOY_ENV=staging`.
4. **`JWT_SECRET` shared** — tokens minted on staging validate in prod (DB-hashed sessions mitigate, signing-key reuse is still a forgery risk).
5. **Uncommitted SEO work** on staging branches — must be committed before any merge/deploy.
6. **`.env.staging` not gitignored** (backend/web) + **web `.env.production` tracked** — accidental secret commits.
7. **Frontend cross-link fallbacks** — missing `VITE_PARTNER_URL`/`VITE_TRAVELER_URL` on staging builds silently link to production sites.
8. **No staging CI/CD** — manual SSH deploy steps are error-prone (copy the prod workflow's `git reset --hard` pattern responsibly).
9. **Hardcoded prod callback URLs** (Cashfree; email fallbacks) — staging traffic could hit prod webhooks/links unless env overrides are set; Cashfree `notify_url` would post to prod even in sandbox.
10. **Prod-image nginx contains the staging `server_name` block** — harmless today; a DNS slip would serve the prod build on the staging domain.

---

## 3. Required changes

### Code (minimal; production behavior byte-identical)

1. **Backend `src/config/env.ts`**
   - Add `.env.staging` loading when `DEPLOY_ENV=staging`.
   - Relax only the `rzp_live`/`rzp_test` boot gate when `DEPLOY_ENV=staging` (test keys OK for staging; webhook signature verification stays enforced in all environments per AGENTS.md). All other prod gates unchanged.
2. **Backend `.gitignore`** — add `.env.staging`, `.env.*.staging`.
3. **Backend `.dockerignore`** — add `.env.production`, `.env.staging`.
4. **Web `.gitignore`** — add `.env.production`, `.env.staging`; run `git rm --cached .env.production` (values are public VITE build-time vars — confirmed no secrets — untrack the file).
5. **Commit** the already-verified SEO work on `staging` (web + partner).
6. *(Optional)* Make `cashfree.provider.ts` notify/return URLs env-driven — only if Cashfree sandbox is chosen over Razorpay test keys.

### Environment / infrastructure (one-time, staging only)

7. Create a **separate Supabase project** for staging (or a dedicated `postgres:16` via the existing compose `db` service); set staging `DATABASE_URL` (pooler-style) + `DIRECT_URL` to it.
8. Staging Redis — its own instance/box or the compose `redis` service.
9. Separate values in staging `.env.staging`: `JWT_SECRET`, `ADMIN_EMAIL`/`ADMIN_PASSWORD`, `R2_BUCKET_NAME`/`R2_PRIVATE_BUCKET_NAME`, `RESEND_API_KEY`/`RESEND_FROM_EMAIL`, `MSG91_*`, `SUPABASE_URL` + keys, `CORS_ORIGINS`, `TRUSTED_PROXIES`, `FRONTEND_URL`, `PAYMENT_GATEWAY_PROVIDER`.
10. Razorpay **test account** + webhook URL  `https://staging-api.mygrouptrip.in/api/payments/events/razorpay-webhook`; add staging redirect URIs in the Google OAuth console.

---

## 4. Deployment plan

### 4.1 Staging backend (manual SSH — no CI job exists)

```bash
ssh <staging-ec2>
cd ~/mygrouptrip_backend
git fetch origin && git checkout staging && git reset --hard origin/staging
# one-time prep (NOT in git): cp .env.example .env.staging, then hand-edit ONLY the separated values

# SAFETY CHECK before any migration — prints ONLY the host of each file (no creds):
node -e 'import("fs").then(f=>{for(const n of ["DATABASE_URL","DIRECT_URL"]){try{const m=f.readFileSync(".env.staging","utf8").match(new RegExp("^"+n+"=\"?[^\\n\"]+","m"));const v=m[0].split("=").slice(1).join("=").replace(/^"|"$/g,"");console.log(n,new URL(v).host)}catch{console.log(n,"(missing)")}}});'

ENV_FILE=.env.staging docker compose build api
ENV_FILE=.env.staging docker compose stop api || true
ENV_FILE=.env.staging docker compose up -d

# ONLY after confirming the hosts above are STAGING (not prod Supabase):
ENV_FILE=.env.staging docker compose run --rm api npm run prisma:migrate
docker image prune -f
```

### 4.2 Staging web (manual docker)

```bash
docker build --build-arg VITE_BACKEND_URL=https://staging-api.mygrouptrip.in \
             --build-arg VITE_PARTNER_URL=https://staging-partners.mygrouptrip.in \
             --build-arg DEPLOY_ENV=staging -t mygrouptrip-web:staging .
docker run -d --name mygrouptrip-web-staging -p 127.0.0.1:8080:80 mygrouptrip-web:staging
# staging host nginx: server_name staging.mygrouptrip.in -> proxy_pass 127.0.0.1:8080 (+ TLS)
```

### 4.3 Staging partner (Cloudflare)

- Build with `VITE_BACKEND_URL=https://staging-api.mygrouptrip.in`, `VITE_PARTNER_URL=https://staging-partners.mygrouptrip.in`, `VITE_TRAVELER_URL=https://staging.mygrouptrip.in`, `DEPLOY_ENV=staging`.
- Deploy to the staging Workers/Pages environment, e.g. `wrangler pages deploy --branch staging`.

### 4.4 Verify staging (all three)

```bash
curl -I https://staging-api.mygrouptrip.in/health        # or /api/docs
curl -I https://staging.mygrouptrip.in/                  # 200 + X-Robots-Tag: noindex, nofollow, noarchive, nosnippet
curl -I https://staging-partners.mygrouptrip.in/         # same (partner prod noindex,follow preserved)
curl https://staging.mygrouptrip.in/robots.txt           # User-agent: * / Disallow: /
curl -I https://staging.mygrouptrip.in/sitemap.xml       # 404 — no staging sitemap
```

- Functional smoke: log in, create a trip, upload media (must land in the STAGING R2 bucket), execute a test payment.
- Fail-closed check: confirm the running DB name belongs to the staging Supabase project (`select current_database();`) and `REDIS_URL` points at the staging Redis host.

### 4.5 Production (after approval)

- Backend: merge `staging`  `main`  GitHub Actions runs CI + auto-deploys prod EC2 (`git reset --hard origin/main`, `ENV_FILE=.env.production`). **No changes to `.env.production` on the prod box.**
- Web: rebuild with defaults (no `DEPLOY_ENV`, default `VITE_BACKEND_URL`)  byte-identical prod output; swap container.
- Partner: deploy to the Cloudflare production environment.
- Verify prod: same curl set against prod URLs; expect **no** `X-Robots-Tag` on pages, robots `Allow: /`, sitemap present, `npm run test:seo` green, health endpoint green.

### 4.6 Rollback

- **Web / partner (stateless):** swap back to the previous image / Cloudflare previous deployment (`wrangler pages deployment list` + rollback) — seconds, zero data risk.
- **Backend app:** rebuild from the previous `main` commit (`git reset --hard origin/main@prev && ENV_FILE=.env.production docker compose build api && docker compose up -d`); keep the previous image tag before swapping.
- **Database (Prisma is forward-only):** before every prod `migrate deploy`, take a `pg_dump` of the production Supabase DB (or rely on Supabase PITR). On failure: stop API, restore from backup, restart the old image.
- **Data-destructive migrations** have no code downgrade — rollback = restore from backup only. Run the pending destructive R2 steps (`C1 --apply`, refolder `--apply`, orphan cleanup) **sequentially after deploy**, keeping the dry-run listings as the rollback reference.

---

## 5. Exact implementation order (approved steps)

1. **Commit SEO work** on `staging` (web + partner) — already verified, currently uncommitted.
2. **Backend env/git hygiene:** `.env.staging` loader + `rzp_test` staging gate in `env.ts`; `.gitignore` + `.dockerignore` updates; untrack web `.env.production`.
3. **Create staging infrastructure:** separate Supabase project + Redis + Razorpay test account + Google redirects + Resend from — and hand-author `.env.staging` on the staging EC2 (values only, never committed).
4. **Apply the host-safety check** (the `node -e` command above) against `.env.staging`  confirm DB/Redis hosts are NOT prod before anything boots against them.
5. **Deploy staging** (backend  web  partner), run the full verify set incl. noindex/SEO + functional smoke.
6. **Merge `staging`  `main`** in all three repos  backend auto-deploys prod; manually rebuild/deploy web + partner prod; re-verify prod URLs + `test:seo`.
7. **Backup + migrate** prod DB at the deploy moment (`pg_dump`/PITR) and keep rollback images/deployments pinned until verified.
8. When approved: run the pending destructive R2 steps (`C1 --apply`, refolder `--apply`, orphan cleanup) one at a time on the live system.

---

## Open decisions (blocking implementation)

1. **Staging database:** a brand-new separate Supabase project, or the local `postgres:16` container already defined in `docker-compose.yml` (simplest, fully isolated, zero cost)?
2. **Staging payments:** Razorpay test account (requires the small `env.ts` staging gate) or leave payments unconfigured on staging?
3. 
