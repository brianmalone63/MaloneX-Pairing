# MaloneX Pairing

A production-ready WhatsApp session ID generator for **MaloneX**. Enter your
phone number (or scan a QR), link the device, and copy a `SESSION` value that
drops straight into your MaloneX deployment.

- Real pairing-code and QR flows through a live Baileys link session
- The session ID is held in memory only and shown once - nothing is written
  to a database, and temporary pairing files are deleted the moment your ID
  is created
- No credentials in logs, rate limiting and concurrency caps built in

## Session format (compatibility contract)

The generated session ID is `base64(creds.json)` - no gzip, no prefix.

MaloneX (`auth/auth.js`) accepts exactly this shape: plain JSON,
base64-of-JSON, or base64-of-gzip(JSON), validated structurally, then written
to `Session/creds.json` and migrated into its SQLite auth store on first
boot. Do not change the encoder (`src/encoder.js`) without re-checking
MaloneX's decoder.

## Project structure

```
MaloneX-Pairing/
├── server.js            # Express app: static frontend + JSON API + health
├── src/
│   ├── config.js        # Env config with safe defaults
│   ├── limiter.js       # In-memory sliding-window rate limiter
│   ├── encoder.js       # creds validation + base64 session encoding
│   └── manager.js       # Baileys socket lifecycle per pairing session
├── public/
│   ├── index.html       # Single page, dark MaloneX identity
│   ├── style.css
│   └── app.js           # Polling state machine, copy buttons
├── Procfile             # web: node server.js
├── app.json             # Heroku/GuruTech-style panel manifest
├── ecosystem.config.cjs # PM2
├── .env.example
└── DEPLOYMENT.md
```

## Install

Requires Node.js 22 (`.nvmrc` included). The Baileys dependency is a GitHub
fork, so `git` must be available during install.

```bash
npm install
npm start            # listens on PORT (default 8000)
```

Health check: `GET /health` → `{"ok":true,...}`

## Environment variables

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `8000` | Server port (panels usually inject this) |
| `MAX_CONCURRENT_PAIRINGS` | `5` | Live pairing sessions at once |
| `SESSION_TTL_MINUTES` | `15` | How long a ready session ID stays on the page |
| `PAIRING_TIMEOUT_SECONDS` | `420` | Total window for one pairing attempt |
| `CODE_REQUEST_ATTEMPTS` | `1` | Fixed at 1: one pairing-code IQ per socket (Gifted Session reference; retries ring the owner's phone) |
| `POST_LINK_SEND_DELAY_CODE_MS` | `50000` | Post-link wait before sending the session (code links; Gifted reference timing) |
| `POST_LINK_SEND_DELAY_QR_MS` | `10000` | Post-link wait before sending the session (QR links; Gifted reference timing) |
| `POST_LINK_SETTLE_MS` | `3000` | Minimum open-time of the current socket before any send |
| `CODE_REQUEST_DELAY_MS` | `1500` | Pause after the QR event before the first pairing-code request |
| `CODE_COOLDOWN_EVENTS` | `3` | Terminal rate-overlimit failures that trigger a code-mode cooldown |
| `CODE_COOLDOWN_WINDOW_MINUTES` | `10` | Window the failures are counted in |
| `CODE_COOLDOWN_MINUTES` | `10` | Cooldown length for pairing-code mode (QR stays available) |
| `RATE_LIMIT_START` | `6` | Pairing starts allowed per IP per window |
| `RATE_LIMIT_WINDOW_MINUTES` | `10` | Rate-limit window |
| `TRUST_PROXY` | `0` | Set `1` behind a reverse proxy (correct client IP) |
| `REQUIRE_NUMBER_CHECK` | `1` | Verify the number exists on WhatsApp before issuing a code (`0` for test deploys only) |

## API

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/api/pair` | Start pairing: `{"mode":"code","number":"2547XXXXXXXX"}` or `{"mode":"qr"}` → `{id}` |
| `GET` | `/api/pair/:id` | Status payload: `status`, `code`, `qrDataUrl`, `sessionId` (only when ready), `error` |
| `POST` | `/api/pair/:id/regenerate` | New pairing code on a waiting session |
| `GET` | `/health` | Health check |

Statuses: `connecting` → `waiting` → `connected` → `ready`, or `failed` /
`expired`. Terminal states never reconnect.

## Automatic WhatsApp delivery (confirmation-only website)

After a successful pairing the backend sends the session ID as a private
WhatsApp message to the **linked account itself** (its "Message yourself"
chat). The destination is the authenticated identity reported by the socket,
passed through `jidNormalizedUser` first - the raw id carries a device
suffix (`user:NN@s.whatsapp.net`) and messages addressed to it are routed to
that single companion device only, so the phone never shows them even though
the send resolves. For pairing-code mode the identity must match the
requested number; on mismatch the auto-send is skipped.

**Success requires proof, not optimism (Gifted Session reference semantics):**

1. The delivery waits out the post-link window FIRST (Gifted Session's
   proven timing, `routes/pair.js` / `routes/qr.js`): 50s for pairing-code
   links (`POST_LINK_SEND_DELAY_CODE_MS`), 10s for QR links
   (`POST_LINK_SEND_DELAY_QR_MS`). The freshly linked multidevice session
   needs this window to finish initializing, and WhatsApp's mandatory 515
   restart lands inside it - messages sent instantly after linking are
   accepted by the server but never rendered (production evidence:
   accepted=1, acknowledged=0).
2. Then it waits for a stable, open socket (up to 30s): if the 515 restart
   closed the original socket, the rebuild re-opens and the send uses it.
3. ONE credential message: `MALONEX SESSION GENERATED / Your MaloneX session
   ID: / <full value> / Keep this credential private.` The full, untruncated
   value is integrity-checked before the send (never a placeholder; an
   empty/short value fails honestly instead of sending).
4. Success = the send is verified: the `sendMessage` promise resolved and
   WhatsApp's server accepted the message (message key returned). This is
   exactly how the Gifted Session reference ships sessions (send, retry on
   errors only, up to 5 attempts 3s apart). Device acknowledgements are
   recorded passively as evidence (`delivery.acknowledged` on `/health`)
   but never gate success: messages sent to the account's OWN chat do not
   generate device receipts, so the earlier acknowledgement gate withheld
   every delivery while the sends actually succeeded.
5. Send errors are retried automatically (`SESSION_DELIVERY_ATTEMPTS`,
   default 3, 3s apart - Gifted cadence); a confirmed send is never resent
   (duplicate risk). Everything else is honest failure + the manual Retry
   button (`SESSION_REDELIVER_MAX`, default 3).

**Pairing requests only happen on explicit user action, once per socket.**
Each `requestPairingCode` rings the owner's phone with an "Enter code to
link new device" notification - the earlier retry burst (up to 3 IQ
requests per click on rate-overlimit) was the source of duplicate
notifications, so it was removed: one request per socket, honest failure +
instance cooldown instead (Gifted Session requests exactly once, too). An
`open` event means the pairing COMPLETED (`session.linked`): from that
moment no socket of the session may ever request a pairing code again - the
post-link 515 rebuild reconnects silently. Regeneration is capped per
pairing (`SESSION_REGENERATE_MAX`, default 3) and blocked entirely once the
session is ready.

**The session value never reaches the browser.** The API payload carries no
session field in any state; once the send is verified the value is scrubbed
from server memory. The website shows a confirmation only:

- Verified delivery: "SESSION DELIVERED SUCCESSFULLY - Your MaloneX session
  ID has been sent to your WhatsApp. Check your messages."
- Pending: a neutral "Sending your session ID to your WhatsApp..." status.
- Failed: "SESSION DELIVERY FAILED - PLEASE TRY AGAIN." plus the specific
  backend note and a bounded "Retry delivery" button
  (`POST /api/pair/:id/redeliver`, status-only response, max 3 manual
  retries). No success message is ever faked, and no session text or copy
  button exists on the page.
- `/health` exposes secret-free evidence counters:
  `delivery.accepted` (server acceptance), `delivery.acknowledged` (device
  acknowledgements), `delivery.failed`.
- The session value is never logged, and an undelivered value expires from
  memory (TTL drop).
- `AUTO_SEND_SESSION=0` disables the feature (page reports it honestly,
  still without exposure); `SESSION_DELIVERY_ATTEMPTS` and
  `SESSION_REDELIVER_MAX` bound the automatic and manual retries.

## How pairing works

1. The page starts a pairing session; the backend opens a Baileys link
   session (WhatsApp Web on Ubuntu for fresh pairings).
2. Pairing code: requested only on the `qr` event (the socket's pairing-ready
   point), after an `onWhatsApp` existence check. Reconnects re-register the
   **same** code so digits stay valid. QR: rendered server-side, refreshed
   automatically when stale.
3. On `open`, credentials are polled until fully flushed, validated, and
   encoded to base64 in server memory.
4. The session ID is sent to the linked account's own chat while the link
   socket is still open; the page is updated with delivery status only.
5. On confirmed delivery the value is scrubbed from memory, the link socket
   is closed and the temp folder deleted - your bot can connect with the
   credentials without connection conflicts.

## Security notes

- Session IDs are never logged, never sent to the browser (WhatsApp is the
  only delivery channel), scrubbed from memory on confirmed delivery, and
  expire from memory if never delivered (default 15 min).
- Per-IP rate limits on starting/regenerating/retrying; a per-number lock
  prevents duplicate pairing for the same WhatsApp account.
- Strict CSP and security headers; JSON body capped at 4 KB.
- Keep the deployment behind HTTPS.

## Technical reference study (Gifted-Session)

Studied end to end (pairing-code flow, QR flow, session encode/decode, long/
short formats, DB store, API, lifecycle, error handling). Workflow-level
reference only - no code, branding or formats were copied.

**Adopted (already reflected in this engine):**

- A short stabilization pause after the socket's QR event before the first
  pairing-code request (reference uses ~2s; this engine: 1.5s, env-tunable).
- Explicit `connectTimeoutMs` / `keepAliveIntervalMs` and history/presence
  disabled on pairing sockets (this engine goes further: 120s/10s vs the
  reference's 60s/30s).
- Listeners attached before any async work; no reconnect after `open`;
  flag-guarded cleanup so folders are removed exactly once.

**Deliberately not adopted, and why:**

- `GIFTED~` gzip+base64 session format: MaloneX's loader decodes
  `base64 -> JSON` directly and would reject gzip data; the plain
  `base64(creds.json)` contract above stays. A `MaloneX~` prefix would also
  be tolerated by the loader but adds nothing, so none is emitted.
- Short-session store (MongoDB/PostgreSQL short ID -> session string): not
  needed for compatibility. Requirements if it were ever wanted: a database
  URL (`DATABASE_URL`), TLS against a managed DB, the short ID treated as a
  bearer credential (fetch endpoint rate-limited and ideally behind the
  same auth as the pairing page), an expiry/TTL job, and the acceptance
  that MaloneX's bot loader needs no DB at all - so this would add an
  infrastructure dependency purely for shorter strings.
- Public `GET /session/:id` endpoint: returns full credentials to anyone
  holding the ID; this project keeps delivery on the pairing page only.
- Session delivery as a WhatsApp message to the paired account, and the
  reference's promo group auto-join: out of scope for a session tool.
- The reference's QR page renders one QR without rotation and reconnects
  unbounded on close (10s loop); this engine auto-rotates refs on one
  socket and caps reconnects with backoff.

## Attribution and license

Original implementation for MaloneX. The pairing workflow was studied from
the open-source Toxic-Pairing-XD and Gifted-Session projects (workflow-level
references only; no code, formats or branding reused). MIT - see `LICENSE`.
