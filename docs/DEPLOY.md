# Deploying SmartLink

**Server:** `38.49.215.6` · **Repo:** `/var/www/smartlink`
**Processes:** `smartlink-api` (backend) · `smartlink-web` (frontend)

---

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
