// MaloneX Pairing - server entry.
// Static frontend + JSON API. Same-origin only (no CORS), strict security
// headers, per-IP rate limiting, bounded request bodies. No credential
// material in any response: the session ID is delivered only inside the
// linked account's WhatsApp chat - the API exposes delivery status only.
import express from 'express';
import path from 'path';
import { config } from './src/config.js';
import { manager } from './src/manager.js';
import { rateLimit } from './src/limiter.js';

const app = express();
if (config.trustProxy) app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(express.json({ limit: '4kb' }));

// Conservative security headers. The frontend ships no inline script/style,
// so the CSP stays strict.
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy',
    "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
  next();
});

const ipOf = (req) => req.ip || 'unknown';
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

app.get('/health', (req, res) => {
  res.json({
    ok: true,
    uptime: process.uptime(),
    activePairings: manager.activeCount,
    codeEngine: manager.healthSummary(), // secret-free diagnostics
    delivery: manager.deliveryStats,     // secret-free delivery evidence counters
  });
});

app.post('/api/pair', wrap(async (req, res) => {
  const limit = rateLimit(`start:${ipOf(req)}`, config.rateLimitStart, config.rateLimitWindowMs);
  if (!limit.ok) return res.status(429).json({ error: `too many pairing attempts - try again in ${limit.retryAfterSec}s` });
  const { number, mode } = req.body || {};
  try {
    const id = await manager.createPairing({ number, mode: mode === 'qr' ? 'qr' : 'code' });
    res.json({ id });
  } catch (e) {
    res.status(e?.status || 500).json({ error: e?.message || 'could not start pairing' });
  }
}));

app.get('/api/pair/:id', wrap(async (req, res) => {
  const limit = rateLimit(`poll:${ipOf(req)}`, 200, 60 * 1000);
  if (!limit.ok) return res.status(429).json({ error: 'slow down' });
  const payload = manager.payload(req.params.id);
  if (!payload) return res.status(404).json({ error: 'unknown pairing session' });
  res.json(payload);
}));

app.post('/api/pair/:id/regenerate', wrap(async (req, res) => {
  const limit = rateLimit(`regen:${ipOf(req)}`, 10, config.rateLimitWindowMs);
  if (!limit.ok) return res.status(429).json({ error: `too many regenerations - try again in ${limit.retryAfterSec}s` });
  try {
    await manager.regenerate(req.params.id);
    res.json({ ok: true });
  } catch (e) {
    res.status(e?.status || 500).json({ error: e?.message || 'could not regenerate' });
  }
}));

app.post('/api/pair/:id/redeliver', wrap(async (req, res) => {
  const limit = rateLimit(`redeliver:${ipOf(req)}`, 10, config.rateLimitWindowMs);
  if (!limit.ok) return res.status(429).json({ error: `too many retries - try again in ${limit.retryAfterSec}s` });
  try {
    // Status-only response: delivered flag + note, never the session value.
    const result = await manager.redeliver(req.params.id);
    res.json(result);
  } catch (e) {
    res.status(e?.status || 500).json({ error: e?.message || 'could not retry delivery' });
  }
}));

app.use(express.static(config.publicPath, { index: 'index.html' }));

app.use((req, res) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'not found' });
  res.status(404).sendFile(path.join(config.publicPath, 'index.html'));
});

// Errors are logged server-side but never leak internals to the client.
app.use((err, req, res, next) => {
  console.log('[server] error:', err?.message || err);
  if (res.headersSent) return next(err);
  res.status(err?.status || 500).json({ error: err?.type === 'entity.too.large' ? 'request too large' : 'server error' });
});

const server = app.listen(config.port, () => {
  console.log(`MaloneX Pairing running on port ${config.port}`);
});

// Render's proxy reuses client connections for longer than Node's default
// 5s keepAliveTimeout. A browser request that lands on a keep-alive
// connection Node just closed dies with TypeError: Failed to fetch - the
// intermittent connectivity failure reported on 2026-12-11. Keep Node's
// keep-alive window LONGER than the proxy's (Render's recommended fix).
server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;

// A stray rejection (Baileys internals, timers) must never kill the
// process mid-pairing: a dead process is what turns every in-flight
// browser request into "Failed to fetch". Log secret-free details and
// keep serving. A genuinely corrupted state (uncaughtException) exits -
// Render restarts it automatically.
process.on('unhandledRejection', (reason) => {
  console.log(`[server] unhandled rejection (service kept alive): ${String(reason?.message || reason).slice(0, 200)}`);
});
process.on('uncaughtException', (err) => {
  console.log(`[server] uncaught exception (restarting): ${String(err?.message || err).slice(0, 200)}`);
  setTimeout(() => process.exit(1), 1000);
});

const shutdown = (signal) => {
  console.log(`[server] ${signal} - shutting down`);
  manager.shutdown();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
