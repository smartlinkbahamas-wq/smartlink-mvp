# Deploying SmartLink

**Server:** `38.49.215.6` · **Repo:** `/var/www/smartlink`
**Processes:** `smartlink-api` (backend) · `smartlink-web` (frontend)

---

## Phase 1 and 2 rollout

For an existing installation with the Business Hub modules installed, back up the database and apply [install_phase_1_2.sql](../backend/sql/install_phase_1_2.sql) in Supabase SQL Editor before restarting the new backend. Deploy the frontend and backend together. This migration can be rerun. It leaves VPS file storage unchanged.

- Confirm the API uses the server-only `SUPABASE_SERVICE_ROLE_KEY`. The migration revokes direct browser access to private tables and appointment functions. Check any independent integrations that rely on anonymous or authenticated table access.
- Review prior actioned reports with the outcome “Customer restricted”. The migration activates those restrictions. It also backfills the work-start history and requires at least two telephone attempts.
- Set `APP_ENCRYPTION_SECRET`, `REVIEW_TOKEN_SECRET`, `FRONTEND_BASE_URL`, SMTP settings and `JOB_MONITORING_ADMIN_EMAIL` privately. Keep the existing signing secrets so outstanding links remain valid.
- Enable `SCHEDULER_ENABLED`. Check `/api/health/scheduler` for `daily_lead_summary`, `appointment_reminders`, `job_monitoring` and the new `job_customer_mail` retry task. Verify mail with a test inbox before inviting customers.
- For model suggestions, configure `GROQ_API_KEY` or set `AI_PROVIDER=gemini` with `GEMINI_API_KEY`. Check `/api/health/ai`. Without a key, the questionnaire and limited keyword suggestions remain available.

For a fresh database, use the SQL files in `backend/sql` in this order. Skip already installed prerequisite modules on an existing database.

    supabase_schema
    install_business_foundations
    install_pipeline_stage_events
    install_lead_trust
    install_quickcost
    install_quotations
    install_invoices
    install_jobs
    install_scheduler
    install_service_menu
    install_customers
    install_calendar
    install_job_monitoring
    install_surveys
    install_support
    install_improvement
    install_phase_1_2

Run `node --test backend/test/*.test.js` from the repository root. Use a disposable PostgreSQL database for `backend/test/phase-1-2.sql`, which rolls back its fixtures. For browser checks, start a production build on port 3629 and run `python3 frontend/test/phase-1-2.py` with Playwright and Chromium installed. The browser checks mock API responses.

## Full deploy — both sides

```bash
ssh root@38.49.215.6 "cd /var/www/smartlink && git pull && \
  cd backend && npm ci && pm2 restart smartlink-api && \
  cd ../frontend && rm -rf .next && npm ci && npm run build && pm2 restart smartlink-web"
```

## Backend only

```bash
ssh root@38.49.215.6 "cd /var/www/smartlink && git pull && \
  cd backend && npm ci && pm2 restart smartlink-api"
```

## Frontend only

```bash
ssh root@38.49.215.6 "cd /var/www/smartlink && git pull && \
  cd frontend && rm -rf .next && npm ci && npm run build && pm2 restart smartlink-web"
```

---

## Verify it worked

```bash
# API alive
curl -s https://api.smartlinkbahamas.com/api/health | head -c 200; echo

# Every stylesheet the page asks for must return 200
curl -s https://smartlinkbahamas.com | grep -oE '/_next/static/css/[a-z0-9]+\.css' | sort -u | \
  while read p; do echo "$p -> $(curl -s -o /dev/null -w '%{http_code}' https://smartlinkbahamas.com$p)"; done
```

A `400` or `404` on a stylesheet means the build did not emit it and the site
will render as unstyled HTML. Rebuild; do not just restart.

Then hard-refresh the browser — the old bundle is cached.

---

## Four things that have bitten us

**Name the process. Never `pm2 restart all`.**
Another project (`fzcraft-api`, `fzcraft-web`) runs on this box. `all`
restarts those too.

**`npm ci`, never `npm install`.**
`install` rewrites `package-lock.json` on the server, and the next `git pull`
then fails with "local changes would be overwritten". If that happens:

```bash
ssh root@38.49.215.6 "cd /var/www/smartlink && git checkout -- frontend/package-lock.json backend/package-lock.json && git pull"
```

**`rm -rf .next` before a frontend build.**
A failed build leaves a half-written `.next` — some files from the old build,
some from the new. Restarting serves that mixture. Only a clean rebuild clears it.

**Build tools must stay in `dependencies`.**
`NODE_ENV=production` is set on this server, so `npm ci` omits
`devDependencies`. `tailwindcss`, `postcss` and `autoprefixer` live in
`dependencies` for exactly this reason (commit `d7f32c9`). Moving any build
input back into `devDependencies` will deploy an unstyled site.

---

## SQL

Schema changes are hand-run, not migrated. Files live in `backend/sql/`
and are written to be safe to re-run. Paste into the Supabase SQL Editor.

## Environment

`.env` files are not in git. To change one value without a redeploy:

```bash
ssh root@38.49.215.6 "cd /var/www/smartlink/backend && \
  sed -i 's/^KEY=.*/KEY=newvalue/' .env && pm2 restart smartlink-api"
```
