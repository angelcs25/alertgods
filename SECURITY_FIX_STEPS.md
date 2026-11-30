# Admin security fix: deploy steps

## What changed

| File | Change |
|---|---|
| `scanner/admin_auth.js` (new) | Server-side admin login: password check, signed session tokens (12 h), 5-attempt lockout per IP, `requireAdmin` middleware |
| `scanner/scanner.js` | New routes `POST /api/admin/login`, `GET /api/admin/check`, `GET /api/admin/export-signals`. `requireAdmin` now protects add-pro, pause, resume and **`/api/scan`** (was open to anyone). Every signal is also appended to `signals_history.jsonl`, which is never trimmed |
| `src/services/adminAuth.js` (new) | Frontend login helpers; keeps only the session token |
| `src/components/AdminGate.jsx` | Sends the password to the server instead of comparing it in the browser |
| `src/pages/AdminPanel.jsx` | Uses the session token; no `VITE_ADMIN` anymore |

## 1. Make three new secrets

The old password was public, so **don't reuse it**. In any terminal:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Run it twice. Use one result for `ADMIN_SESSION_SECRET` and one for `ADMIN_KEY`.
Pick a new, strong `ADMIN_PASSWORD` yourself (this is what you type on /admin).

## 2. Railway (scanner) environment variables

- `ADMIN_PASSWORD` = your new password
- `ADMIN_SESSION_SECRET` = random value #1
- `ADMIN_KEY` = random value #2 (replaces the old one, which matched the public password)
- `FRONTEND_URL` = your Vercel site's address, e.g. `https://alertgods.vercel.app` (limits which sites can call the API from a browser)

## 3. Ship the code

Copy these files into your repo on a branch, commit, open a pull request, check **Files changed**, merge.
Railway and Vercel redeploy from GitHub.

## 4. Vercel (frontend)

- **Delete** the `VITE_ADMIN` environment variable.
- Redeploy (Deployments → latest → Redeploy) so the new bundle is live.
- Old deployments still contain the old password at their own URLs. That's why step 1 rotates everything: the leaked password no longer opens anything.

## 5. Test

1. Open `/admin`, log in with the new password: the panel loads.
2. Log out, try a wrong password 6 times: you get "Too many attempts".
3. From a terminal, these must return `{"error":"Forbidden"}`:

```bash
curl -X POST https://<your-railway-app>/api/scan
curl -X POST https://<your-railway-app>/api/admin/pause
```

## 6. Clean up and export

- Check your Pro members (Discord Pro role, dashboard) for anyone you didn't add or who didn't pay through Stripe.
- Download your signals:

```bash
curl -H "x-admin-key: <new ADMIN_KEY>" https://<your-railway-app>/api/admin/export-signals -o signals.jsonl
```

## Still open (separate fix)

`VITE_ADMIN_DISCORD` (your admin Discord webhook URL) is also in the public bundle, used by the signup pages.
Anyone can post into that channel with it. Fix: send those signup notifications from the scanner (server) instead,
and delete the webhook in Discord (Channel settings → Integrations → Webhooks) and create a new one only the server knows.
