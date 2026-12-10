# Deploying MaloneX Pairing

The service is a single Node.js process with no database and no persistent
state: pairing data lives in memory and in `sessions_tmp/` (deleted after
every pairing). You can deploy it anywhere that runs Node.js 22 and allows
outbound HTTPS to WhatsApp.

## 1. Get the code

```bash
git clone https://github.com/<your-account>/MaloneX-Pairing.git
cd MaloneX-Pairing
npm install
npm start
```

`git` must be present during `npm install` because the Baileys dependency is
a GitHub fork.

## 2. GuruTech Host / JHP / Pterodactyl

1. Upload the project files (excluding `node_modules/`).
2. Set the startup command to `node server.js` (or `npm start`).
3. Environment variables: none are required - `PORT` is injected by the
   panel; optionally set the variables from `.env.example`.
4. If the panel builds first, keep the build command empty or
   `npm install --no-audit --no-fund`.
5. Health check path: `/health`.
6. Pterodactyl: set the Node egg to 22, startup `node server.js`, and allow
   the primary port allocation.

No persistent volume is needed - everything pairing-related is temporary.

## 3. Railway / Render / Koyeb / Heroku-style

- Build command: `npm install`
- Start command: `node server.js` (the `Procfile` is included)
- The Node version comes from `engines` (22.x) and `.nvmrc`.
- `/health` is a plain 200 JSON endpoint for platform probes.

## 4. PM2 / VPS

```bash
pm2 start ecosystem.config.cjs
pm2 save
```

## 5. Reverse proxy notes

- The frontend uses plain polling (no websockets/SSE), so no special proxy
  buffering settings are required.
- Set `TRUST_PROXY=1` so rate limiting sees real client IPs behind the proxy.
- Terminate HTTPS at the proxy; the copy button uses the async clipboard on
  secure contexts (a fallback exists for non-HTTPS use).

## 6. Post-deploy checklist

1. `GET /health` returns `{"ok":true,...}`.
2. Open the site, generate a pairing code, and link your phone.
3. Copy the session ID and set it as `SESSION` on your MaloneX deployment.
4. Restart the bot - the logs should show `Session Successfully loaded` and
   then a registered session.

## 7. Housekeeping

- `sessions_tmp/` is auto-created and swept; add it to panel ignore lists.
- Never commit `.env` or anything from `sessions_tmp/` (already gitignored).
