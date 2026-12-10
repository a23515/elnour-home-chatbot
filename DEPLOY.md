# Elnour Home chatbot — deployment

## Contabo (live, primary from 2026-12-10)

- Host: Contabo Cloud VPS 4, `ubuntu@77.216.221.8`
- Path: `/home/ubuntu/elnour-home-chatbot` (cloned from `a23515/elnour-home-chatbot`)
- Process manager: PM2, app name `elnour-home-chatbot` (fork mode, `pm2 save` done,
  `pm2-ubuntu.service` enabled so it restarts on reboot)
- Port: **3001** (`PORT=3001` in `.env`; website uses 3000, AI team uses 4100)
- URL: `http://77.216.221.8:3001` — health: `GET /` returns `{"ok":true,"service":"elnour-home-chatbot"}`
- Env: `.env` on the server (never committed; `.env` is gitignored). It holds
  `VERIFY_TOKEN` and `MUSE_API_KEY` (copied from the local `.env.deploy`) plus
  `PORT=3001`. `server.js` loads `.env` via `dotenv` (added 2026-12-10 — the bot
  previously read only real environment variables, which is why the first PM2
  start crashed with EADDRINUSE on port 3000).
- Storage: local file fallback (`data/`, gitignored) — no Upstash Redis configured.
  On Contabo the filesystem persists across restarts, unlike Render.

## Render (legacy, still running until the webhook switch)

- Service `srv-dc9uu4uk1f9s7387aag0`, https://elnour-home-chatbot.onrender.com
- Do NOT stop it until the Meta webhook points at Contabo and is verified.

## Still pending (do in order)

1. **Renew the Facebook Page token** — the current `PAGE_ACCESS_TOKEN` is invalid
   (invalidated 2026-12-09 23:35, Graph 190/460). Ahmad wants a fixed/system-user
   token. Until then the bot can queue messages but cannot reply to customers.
   After renewal, set `PAGE_ACCESS_TOKEN` in the Contabo `.env` (and Render's env
   if Render is still the webhook target) and `pm2 restart elnour-home-chatbot`.
   `APP_SECRET` is also unset — set it at the same time to re-enable webhook
   signature verification.
2. **Switch the Meta app «سيستم» webhook** to the Contabo URL. Meta requires
   HTTPS, so the Contabo bot needs an HTTPS front first — e.g. an nginx location
   on `elnourhomes.com` proxying to `127.0.0.1:3001`, or a subdomain with a cert.
   Verify with a test message after the switch.
3. **Decommission Render** only after step 2 is verified healthy.
4. Optional: configure Upstash Redis (`UPSTASH_REDIS_REST_URL` /
   `UPSTASH_REDIS_REST_TOKEN`) so the inbox survives redeploys; not required on
   Contabo since `data/` persists.

## Useful commands (on the server)

```bash
pm2 list                              # status of elnour-homes + elnour-home-chatbot
pm2 logs elnour-home-chatbot --lines 50
curl -s http://127.0.0.1:3001/        # {"ok":true,"service":"elnour-home-chatbot"}
cd ~/elnour-home-chatbot && git pull --ff-only && npm install --omit=dev && pm2 restart elnour-home-chatbot
```
