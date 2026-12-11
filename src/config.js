// Central configuration. Every knob is an environment variable with a safe
// default so the project runs out of the box on any panel.
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');

const int = (value, fallback) => {
  const n = parseInt(String(value ?? ''), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

export const config = {
  root: ROOT,
  port: int(process.env.PORT, 8000),
  maxConcurrentPairings: int(process.env.MAX_CONCURRENT_PAIRINGS, 5),
  sessionTtlMs: int(process.env.SESSION_TTL_MINUTES, 15) * 60 * 1000,
  // 420s like the reference pairing flow - leaves room for the bounded
  // rate-overlimit retries before giving up.
  pairingTimeoutMs: int(process.env.PAIRING_TIMEOUT_SECONDS, 420) * 1000,
  rateLimitStart: int(process.env.RATE_LIMIT_START, 6),
  rateLimitWindowMs: int(process.env.RATE_LIMIT_WINDOW_MINUTES, 10) * 60 * 1000,
  trustProxy: process.env.TRUST_PROXY === '1',
  // onWhatsApp existence check before issuing a pairing code. Keep this on
  // (default) in production; test deployments can set it to 0.
  requireNumberCheck: process.env.REQUIRE_NUMBER_CHECK !== '0',
  // Temp pairing folders go under DATA_DIR when the host provides a writable
  // data directory (ZCode Sites, read-only-filesystem hosts); otherwise they
  // live next to the project like any classic panel deployment.
  tmpDir: path.join(process.env.DATA_DIR || ROOT, 'sessions_tmp'),
  // Bounded pairing-code request burst per socket: on shared hosting IPs
  // WhatsApp intermittently answers rate-overlimit; retry with backoff up
  // to this many IQ requests (never more - that is spam, and it makes the
  // throttling worse).
  codeRequestAttempts: int(process.env.CODE_REQUEST_ATTEMPTS, 3),
  // Pause after the qr event (and the number check) before the first
  // pairing-code IQ - lets the fresh handshake settle before asking.
  codeRequestDelayMs: int(process.env.CODE_REQUEST_DELAY_MS, 1500),
  // Instance-level cooldown for pairing-code mode: after this many
  // rate-overlimit terminal failures inside the window, new code-mode
  // pairings are rejected for codeCooldownMs. QR mode stays available.
  codeCooldownEvents: int(process.env.CODE_COOLDOWN_EVENTS, 3),
  codeCooldownWindowMs: int(process.env.CODE_COOLDOWN_WINDOW_MINUTES, 10) * 60 * 1000,
  codeCooldownMs: int(process.env.CODE_COOLDOWN_MINUTES, 10) * 60 * 1000,
  // Automatic delivery: after a successful pairing, the session ID is sent
  // as a private WhatsApp message to the linked account's own chat. The
  // destination is always the authenticated identity (sock.user.id), never
  // a third-party number. Set AUTO_SEND_SESSION=0 to disable.
  autoSendSession: process.env.AUTO_SEND_SESSION !== '0',
  deliveryAttempts: int(process.env.SESSION_DELIVERY_ATTEMPTS, 3),
  // Manual retry attempts offered after a failed automatic delivery. The
  // session value stays in server memory (never on the page) until a retry
  // succeeds or the TTL drop scrubs it.
  redeliverMax: int(process.env.SESSION_REDELIVER_MAX, 3),
  // How long to wait for the recipient device's delivery acknowledgement
  // (status >= DELIVERY_ACK) before a send is treated as not delivered.
  deliveryAckTimeoutMs: int(process.env.DELIVERY_ACK_TIMEOUT_MS, 15000),
  // Stabilization pause between the acknowledged channel probe and the
  // credential message. Both reference pairing flows wait several seconds
  // between link and credential send; a freshly linked device can swallow
  // messages sent instantly after the probe.
  deliveryStabilizeMs: int(process.env.DELIVERY_STABILIZE_MS, 3000),
  // Minimum time the CURRENT socket must have been open before any message
  // is sent. WhatsApp fires the 515 restart seconds after a successful
  // link; a probe sent inside that window is accepted but never rendered
  // (production evidence: accepted=1 acknowledged=0). Waiting out the
  // settle window means the send happens either on a socket that survived
  // the restart or on the rebuilt one.
  postLinkSettleMs: int(process.env.POST_LINK_SETTLE_MS, 3000),
  // Regenerations allowed per pairing session (each one triggers a new
  // device-link notification on the phone, so it must not be unbounded).
  regenerateMax: int(process.env.SESSION_REGENERATE_MAX, 3),
  maxReconnects: 6,
  publicPath: path.join(ROOT, 'public'),
};
