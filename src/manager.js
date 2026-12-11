// PairingManager - one WhatsApp pairing attempt per session, one socket per
// session, torn down cleanly on every exit path.
//
// Workflow notes that matter (verified against the Baileys fork this project
// uses, github:xhclintohn/Baileys#test):
// - requestPairingCode(phone, customCode?) exists; the custom code must be
//   exactly 8 chars. Re-registering the SAME code after a socket rebuild
//   keeps the digits the user already saw valid.
// - The fork throws Boom(400) if a pairing request is already in flight, so
//   a code is requested exactly once per registration attempt (flag-guarded)
//   and only on the 'qr' event - requesting earlier produces codes WhatsApp
//   rejects.
// - After 'open', creds.json needs a moment to be flushed; poll before
//   encoding. Encode = base64(creds.json), the exact format MaloneX's
//   auth/auth.js decoder accepts.
//
// Privacy rules enforced here: the session ID is held in memory only, never
// logged; temp auth folders are deleted the moment the session ID is built;
// QR strings and credentials are never logged.
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import pino from 'pino';
import QRCode from 'qrcode';
import makeWASocket, {
  useMultiFileAuthState,
  makeCacheableSignalKeyStore,
  fetchLatestBaileysVersion,
  Browsers,
  DisconnectReason,
  jidNormalizedUser,
} from '@whiskeysockets/baileys';
import { config } from './config.js';
import { readCredsFromFolder, encodeSessionId, looksRegistered } from './encoder.js';

const silentLogger = pino({ level: 'silent' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const short = (id) => String(id).slice(0, 8);

// Device-level delivery acknowledgement tracker. WhatsApp acknowledges a
// delivered message through 'messages.update' with update.status >= 3
// (DELIVERY_ACK / READ / PLAYED). A resolved sendMessage promise means the
// server ACCEPTED the message - it is NOT proof the user's device received
// it. This tracker records the ack status of every outgoing message key so
// the caller can wait for real delivery evidence.
function makeAckTracker(sock) {
  const acks = new Map(); // message key id -> latest status
  const onUpdates = (updates) => {
    for (const u of updates || []) {
      const id = u?.key?.id;
      const st = u?.update?.status;
      if (id && typeof st === 'number') acks.set(id, st);
    }
  };
  sock.ev.on('messages.update', onUpdates);
  return {
    statusOf: (id) => acks.get(id) ?? null,
    stop: () => { try { sock.ev.off('messages.update', onUpdates); } catch {} },
  };
}

export class PairingManager {
  constructor() {
    this.sessions = new Map();     // id -> session record
    this.numberLocks = new Map();  // digits -> id (one pairing per number at a time)
    this.version = null;
    this.versionAt = 0;
    // Secret-free delivery evidence counters (surfaced on /health): messages
    // accepted by the server, acknowledged by the recipient device, and
    // terminal delivery failures.
    this.deliveryStats = { accepted: 0, acknowledged: 0, failed: 0 };
    // Instance-level rate-overlimit tracking (pairing-code mode only).
    this.codeRateLimitEvents = []; // timestamps of terminal rate-overlimit failures
    this.codeCooldownUntil = 0;
    this.lastCodeError = null;     // { kind, status, message } for /health diagnostics
    this.tickTimer = setInterval(() => this.tick(), 5000);
    this.tickTimer.unref();
    this.sweepTimer = setInterval(() => this.sweepOrphans(), 5 * 60 * 1000);
    this.sweepTimer.unref();
  }

  get activeCount() {
    let n = 0;
    for (const s of this.sessions.values()) {
      if (s.status === 'connecting' || s.status === 'waiting') n++;
    }
    return n;
  }

  async getBaileysVersion() {
    if (this.version && Date.now() - this.versionAt < 60 * 60 * 1000) return this.version;
    try {
      const res = await fetchLatestBaileysVersion();
      if (Array.isArray(res?.version) && res.version.length >= 3) this.version = res.version;
    } catch {
      // network hiccup - the fork's built-in default version is fine
    }
    this.versionAt = Date.now();
    return this.version;
  }

  // Strict validation: digits only after stripping separators, 8-15 digits,
  // must not start with 00 (use the plain international form).
  validateNumber(raw) {
    const digits = String(raw || '').replace(/[\s()\-.]/g, '').replace(/^\+/, '').replace(/^00/, '');
    if (!/^\d{8,15}$/.test(digits)) return null;
    return digits;
  }

  async createPairing({ number, mode }) {
    const digits = this.validateNumber(number);
    if (mode !== 'code' && mode !== 'qr') throw Object.assign(new Error('mode must be "code" or "qr"'), { status: 400 });
    if (mode === 'code' && !digits) throw Object.assign(new Error('invalid phone number - use international format, e.g. 2547XXXXXXXX'), { status: 400 });
    if (this.activeCount >= config.maxConcurrentPairings) throw Object.assign(new Error('too many pairings running right now - try again in a minute'), { status: 429 });
    if (mode === 'code') {
      // Honest throttle guard: during a WhatsApp rate-overlimit window,
      // burning more attempts only extends the throttle. QR stays open.
      const coolLeft = this.codeCooldownRemainingMs();
      if (coolLeft > 0) throw Object.assign(new Error(`pairing codes are temporarily cooling down on this server - try again in about ${Math.ceil(coolLeft / 60000)} minutes, or use the QR method`), { status: 429, kind: 'rate_limited' });
      if (this.numberLocks.has(digits)) throw Object.assign(new Error('a pairing for this number is already running - wait for it to finish'), { status: 429 });
    }

    const id = crypto.randomUUID();
    const authFolder = path.join(config.tmpDir, id);
    fs.mkdirSync(authFolder, { recursive: true });
    const session = {
      id, authFolder,
      number: digits || null,
      mode,
      status: 'connecting',
      error: null,
      code: null,
      codeSocketDone: false,
      registered: false,
      qr: null,
      qrDataUrl: null,
      qrAt: 0,
      sessionId: null,     // held only for WhatsApp delivery; scrubbed on success
      delivered: null,     // null=pending, true, false, 'skipped' (never a secret)
      deliveryNote: null,
      redeliverCount: 0,
      createdAt: Date.now(),
      readyAt: 0,
      reconnects: 0,
      finished: false,
      // Pairing lifecycle guards (see handleConnectionUpdate/handleClose):
      // linked = an 'open' was seen, so the pairing COMPLETED and no rebuilt
      // socket may ever request a pairing code again; finishing = mutex so a
      // post-link rebuild cannot run a second concurrent finalize/delivery;
      // socketOpen = the current socket is actually connected (delivery waits
      // for it instead of racing a dying one); socketOpenAt = when it opened,
      // so sends wait out the post-link 515 settle window.
      linked: false,
      finishing: false,
      socketOpen: false,
      socketOpenAt: 0,
      channelVerified: false, // probe acknowledged at least once on this session
      regenCount: 0,
      sock: null,
      timeout: null,
    };
    this.sessions.set(id, session);
    if (digits) this.numberLocks.set(digits, id);
    session.timeout = setTimeout(() => {
      if (!session.finished) this.fail(session, 'pairing window expired - start again');
    }, config.pairingTimeoutMs);
    session.timeout.unref?.();

    this.log(session, 'created');
    this.startSocket(session).catch((e) => this.fail(session, e?.message || 'failed to start WhatsApp connection'));
    return id;
  }

  async startSocket(session) {
    this.teardownSocket(session);
    const { state, saveCreds } = await useMultiFileAuthState(session.authFolder);
    const version = await this.getBaileysVersion();

    const registered = looksRegistered(state.creds);
    const sock = makeWASocket({
      version: version || undefined,
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, silentLogger),
      },
      printQRInTerminal: false,
      syncFullHistory: false,
      markOnlineOnConnect: false,
      connectTimeoutMs: 120000,
      keepAliveIntervalMs: 10000,
      defaultQueryTimeoutMs: 60000,
      // Fresh pairings present as WhatsApp Web on Ubuntu (required for
      // pairing-code registration); a reconnected registered session uses a
      // plain Android Chrome identity.
      browser: registered ? ['Chrome', 'Android', '15'] : Browsers.ubuntu('Chrome'),
      logger: silentLogger,
    });
    session.sock = sock;
    session.registered = registered;
    session.socketOpen = false; // per-socket state; 'open' sets it, 'close' clears it
    session.socketOpenAt = 0;
    session.codeSocketDone = false; // one code-request burst per socket
    session.saveCreds = saveCreds;  // flush pairing state right after a code is issued

    sock.ev.on('creds.update', saveCreds);
    sock.ev.on('connection.update', (update) => this.handleConnectionUpdate(session, update).catch((e) => {
      this.log(session, `handler error: ${e?.message || e}`);
      this.fail(session, e?.message || 'unexpected pairing error');
    }));
  }

  async handleConnectionUpdate(session, update) {
    if (session.finished) return;

    if (update.qr) {
      session.qr = update.qr;
      session.qrAt = Date.now();
      session.status = 'waiting';
      QRCode.toDataURL(update.qr, {
        margin: 1, width: 512,
        color: { dark: '#0B0F19', light: '#FFFFFF' },
      }).then((url) => { if (!session.finished && session.qr === update.qr) session.qrDataUrl = url; }).catch(() => {});
      this.log(session, 'qr issued');
      // Pairing-code flow: one request burst per socket, on the qr event,
      // after checking the number exists on WhatsApp. On shared hosting
      // IPs (Render etc.) WhatsApp intermittently answers rate-overlimit;
      // the SAME request is retried with backoff a bounded number of times
      // instead of failing at once (max 3 IQ requests per socket, never
      // spammed). After a socket rebuild the SAME code is re-registered
      // (fork's two-arg requestPairingCode) so digits the user already saw
      // stay valid. NEVER requested once linked: an 'open' event means the
      // pairing COMPLETED - a post-link 515 rebuild that finds the creds
      // not yet flushed must connect silently, not ask the phone to link a
      // device again (that was the source of unprompted link notifications).
      if (session.mode === 'code' && !session.registered && !session.codeSocketDone && !session.linked) {
        session.codeSocketDone = true;
        const sockAtStart = session.sock;
        const reuse = typeof session.code === 'string' && session.code.length === 8;
        try {
          if (config.requireNumberCheck && typeof session.sock?.onWhatsApp === 'function') {
            const exists = await Promise.race([
              session.sock.onWhatsApp(session.number),
              sleep(5000).then(() => null),
            ]);
            if (Array.isArray(exists) && exists.length === 0) {
              this.fail(session, 'this number is not registered on WhatsApp');
              return;
            }
          }
          let issued = null;
          // Let the fresh handshake settle before the first pair-device IQ.
          await sleep(config.codeRequestDelayMs);
          if (session.finished || session.sock !== sockAtStart) return;
          for (let attempt = 1; attempt <= config.codeRequestAttempts && !issued; attempt++) {
            try {
              issued = await sockAtStart.requestPairingCode(session.number, reuse ? session.code : undefined);
            } catch (e) {
              const raw = this.describeError(e);
              this.log(session, `code request attempt ${attempt} raw error: ${JSON.stringify(raw)}`);
              const msg = String(e?.message || e);
              if (msg.includes('already in progress')) {
                session.codeSocketDone = false; // retry on the next qr event
                break;
              }
              if (msg.includes('rate-overlimit') && attempt < config.codeRequestAttempts) {
                // Bounded backoff: 5s, then 15s. Never more attempts than
                // configured - hammering extends WhatsApp's throttle.
                const waits = [5000, 15000, 30000];
                const waitMs = waits[Math.min(attempt - 1, waits.length - 1)];
                this.log(session, `rate-overlimit - retry ${attempt}/${config.codeRequestAttempts - 1} in ${waitMs / 1000}s`);
                await sleep(waitMs);
                if (session.finished || session.sock !== sockAtStart) return; // socket moved on; its qr event drives the next request
                continue;
              }
              if (msg.includes('rate-overlimit')) {
                this.noteCodeRateLimit(raw);
                this.fail(session, 'WhatsApp is temporarily limiting pairing-code requests from this server - wait a few minutes and try again, or use the QR method', 'rate_limited', raw);
                return;
              }
              throw e;
            }
          }
          if (issued && !session.finished) {
            session.code = issued;
            session.status = 'waiting';
            try { await session.saveCreds?.(); } catch {} // flush pairing state (reference does this too)
            this.log(session, reuse ? 'pairing code re-registered on new socket' : 'pairing code issued');
          }
        } catch (e) {
          const msg = String(e?.message || e);
          const raw = this.describeError(e);
          this.log(session, `code request burst failed raw error: ${JSON.stringify(raw)}`);
          if (msg.includes('rate-overlimit')) {
            this.noteCodeRateLimit(raw);
            this.fail(session, 'WhatsApp is temporarily limiting pairing-code requests from this server - wait a few minutes and try again, or use the QR method', 'rate_limited', raw);
            return;
          }
          const kind = /connection|closed|timed? ?out|network/i.test(msg) ? 'network' : 'rejected';
          this.fail(session, `pairing code rejected: ${msg}`, kind, raw);
          return;
        }
      }
      return;
    }

    const connection = update.connection;
    if (connection === 'open') {
      session.socketOpen = true;
      session.socketOpenAt = Date.now();
      // 'open' only fires for a fully authenticated link: the pairing has
      // COMPLETED. From here on no socket of this session may ever request
      // a pairing code again, and creds are force-flushed immediately so a
      // post-link 515 rebuild comes up registered instead of anonymous.
      session.linked = true;
      try { await session.saveCreds?.(); } catch {}
      const creds = readCredsFromFolder(session.authFolder);
      if (creds && looksRegistered(creds)) {
        await this.finishSuccess(session);
      }
      return; // open without registered creds: wait for the flush/restart
    }

    if (connection === 'close') {
      session.socketOpen = false;
      const err = update.lastDisconnect?.error;
      const statusCode = err?.output?.statusCode ?? err?.code ?? null;
      this.handleClose(session, statusCode);
    }
  }

  handleClose(session, statusCode) {
    if (session.finished) return;
    const code = Number(statusCode);
    if (code === DisconnectReason.loggedOut || code === 401) {
      this.fail(session, 'WhatsApp logged this attempt out - the number may already be linked elsewhere');
      return;
    }
    if (code === 403) {
      this.fail(session, 'WhatsApp refused the connection (forbidden)');
      return;
    }
    if (code === DisconnectReason.connectionReplaced || code === 440) {
      this.fail(session, 'another device took over this pairing session');
      return;
    }
    if (code === 405) {
      this.fail(session, 'pairing was rejected on the phone');
      return;
    }
    // Reconnectable: restart-required (515) reconnects fast, everything else
    // backs off. A still-unregistered session may request a code again; a
    // registered one re-opens with its creds and lands in finishSuccess().
    // A LINKED session rebuilds too (delivery continues on the fresh socket)
    // but its qr event can no longer request a pairing code - see the
    // session.linked guard above.
    if (session.reconnects >= config.maxReconnects) {
      this.fail(session, 'connection kept dropping - start again');
      return;
    }
    session.reconnects++;
    const delay = code === 515 ? 1000 : Math.min(3000 * Math.pow(1.5, session.reconnects - 1), 15000);
    // A rebuilt socket re-requests the pairing code on its qr event (same
    // code if one was already shown), so nothing to reset here.
    this.log(session, `close (${statusCode}) - reconnect ${session.reconnects}/${config.maxReconnects} in ${delay}ms`);
    setTimeout(() => {
      if (!session.finished) this.startSocket(session).catch((e) => this.fail(session, e?.message || 'reconnect failed'));
    }, delay);
  }

  // Wait until the session's CURRENT socket is actually open AND has been
  // open long enough to be past the post-link 515 restart window (the 515
  // lands seconds after 'open'; a probe sent inside that window is accepted
  // but the device never renders it - production evidence: accepted=1,
  // acknowledged=0). If a close lands during the settle, the wait loops
  // onto the rebuilt socket, which is stable. NOTE: only called from
  // finishSuccess AFTER session.finished was set - the finished flag must
  // not influence the wait here.
  async waitForStableSocket(session, capMs = 30000) {
    const deadline = Date.now() + capMs;
    while (Date.now() < deadline) {
      const openFor = Date.now() - (session.socketOpenAt || 0);
      if (session.socketOpen && session.sock && openFor >= config.postLinkSettleMs) return true;
      await sleep(500);
    }
    return false;
  }

  // Poll creds.json until the pairing handshake has been fully flushed, then
  // encode and deliver the session ID straight to the linked WhatsApp
  // account. The value is NEVER sent to the browser - the page shows a
  // confirmation only. On a confirmed send the value is scrubbed from
  // memory; if delivery failed, the link socket stays open for bounded
  // manual retries (the user has not received the credentials yet, so no
  // bot can collide with this connection) until the TTL drop scrubs it.
  async finishSuccess(session) {
    if (session.finished || session.finishing) return;
    session.finishing = true; // mutex: the post-link 515 rebuild can re-emit 'open'
    try {
      session.status = 'connected';
      this.log(session, 'open - waiting for credentials to flush');
      let creds = readCredsFromFolder(session.authFolder);
      for (let i = 0; i < 10 && !(creds && looksRegistered(creds)); i++) {
        await sleep(2000);
        creds = readCredsFromFolder(session.authFolder);
      }
      if (!creds) {
        this.fail(session, 'could not finalize the session - try again');
        return;
      }
      try {
        session.sessionId = encodeSessionId(creds);
      } catch (e) {
        this.fail(session, 'session encoding failed - try again');
        return;
      }
      this.log(session, `session generated (value length: ${session.sessionId.length} chars - value never logged)`);
      session.status = 'ready';
      session.readyAt = Date.now();
      session.finished = true; // terminal: close events past this point cannot fail or re-enter
      clearTimeout(session.timeout);

      if (!config.autoSendSession) {
        session.delivered = 'skipped';
        session.deliveryNote = 'Automatic WhatsApp delivery is disabled on this server.';
        this.teardownAfterDelivery(session);
        this.log(session, 'session generated; automatic delivery disabled (no exposure anywhere)');
        return;
      }

      // Deliver on a socket that is actually open: the post-link 515 restart
      // may have closed the original one; the rebuild re-opens in seconds.
      const stable = await this.waitForStableSocket(session, 30000);
      if (!stable) {
        session.delivered = false;
        session.deliveryNote = 'The WhatsApp connection did not stabilize after linking - use the retry button.';
        this.deliveryStats.failed += 1;
        this.log(session, 'delivery withheld: connection never stabilized');
        return;
      }
      await this.deliverSessionToSelf(session);
      if (session.delivered === true || session.delivered === 'skipped') {
        this.teardownAfterDelivery(session);
      } // on failure the socket stays open for manual retries until the TTL drop
      this.log(session, 'session generated; delivered via WhatsApp (page shows confirmation only)');
    } finally {
      session.finishing = false;
    }
  }

  // Close the link socket, delete the temp folder and release the number
  // lock once delivery has reached a terminal outcome.
  teardownAfterDelivery(session) {
    this.teardownSocket(session);
    try { fs.rmSync(session.authFolder, { recursive: true, force: true }); } catch {}
    if (session.number) this.numberLocks.delete(session.number);
  }

  // Send one text message to jid and wait for the recipient device's
  // delivery acknowledgement (status >= DELIVERY_ACK). Returns
  // 'acked' | 'no-ack' | 'error'. Server acceptance alone is NOT delivery -
  // success is reported only when WhatsApp's device acknowledgement arrives.
  // A send is never attempted on a socket that is not open (bail fast
  // instead of hanging for the timeout). Never logs or returns the message
  // text.
  async sendAndAwaitAck(session, sock, jid, text, tracker, label) {
    if (!session.socketOpen || session.sock !== sock) {
      this.log(session, `${label}: socket not open (post-link restart in progress) - send deferred`);
      return 'error';
    }
    let send;
    try {
      send = sock.sendMessage(jid, { text });
      send.catch(() => {}); // a raced-out rejection must not raise unhandled
    } catch (e) {
      this.log(session, `${label}: send failed to start: ${String(e?.message || e).slice(0, 120)}`);
      return 'error';
    }
    let result = null;
    try {
      // Bound each attempt so a hung socket cannot stall the cleanup.
      result = await Promise.race([
        send,
        new Promise((_, rej) => setTimeout(() => rej(new Error('send timed out')), 20000)),
      ]);
    } catch (e) {
      this.log(session, `${label}: send error: ${String(e?.message || e).slice(0, 120)}`);
      return 'error';
    }
    const keyId = result?.key?.id;
    if (!keyId) {
      this.log(session, `${label}: send returned no message key - treating as failure`);
      return 'error';
    }
    this.deliveryStats.accepted += 1;
    this.log(session, `${label}: accepted by server (key=${short(keyId)})`);
    const deadline = Date.now() + config.deliveryAckTimeoutMs;
    while (Date.now() < deadline) {
      const st = tracker.statusOf(keyId);
      if (st !== null && st >= 3) { // DELIVERY_ACK / READ / PLAYED
        this.deliveryStats.acknowledged += 1;
        this.log(session, `${label}: delivery acknowledged by device (status=${st}, key=${short(keyId)})`);
        return 'acked';
      }
      await sleep(400);
    }
    this.log(session, `${label}: no delivery acknowledgement within ${Math.round(config.deliveryAckTimeoutMs / 1000)}s (key=${short(keyId)})`);
    return 'no-ack';
  }

  // Send the session ID to the account that actually completed the pairing.
  // The destination is the authenticated WhatsApp identity reported by the
  // socket itself (sock.user.id), passed through jidNormalizedUser FIRST:
  // the raw id carries a device suffix (user:NN@s.whatsapp.net) and messages
  // addressed to it are routed to that single companion device only - the
  // phone never shows them, even though the send resolves. For code mode the
  // identity must match the requested number, otherwise the auto-send is
  // skipped. A harmless probe message must be acknowledged by the user's
  // device BEFORE any credential is sent (once per session); the credential
  // message itself carries the FULL, untruncated session value and counts as
  // delivered only when ITS acknowledgement arrives. References wait several
  // seconds between link and credential send - a stabilization pause here
  // mirrors that, because a freshly linked device can swallow messages sent
  // instantly. The value is never logged (length only) and is scrubbed from
  // memory once delivered.
  async deliverSessionToSelf(session) {
    if (session.delivered !== null) return; // duplicate-delivery guard
    const sock = session.sock;
    if (!sock?.user?.id) {
      session.delivered = false;
      session.deliveryNote = 'The delivery connection was lost - pair again for a fresh session.';
      this.log(session, 'auto-send skipped: socket already closed');
      return;
    }
    const linkedDigits = String(sock.user.id).split('@')[0].split(':')[0].replace(/\D/g, '');
    if (session.number && linkedDigits !== session.number) {
      session.delivered = 'skipped';
      session.deliveryNote = 'Auto-send skipped: the linked account does not match the requested number.';
      this.log(session, 'auto-send skipped: linked identity differs from requested number (masked)');
      return;
    }
    const selfJid = jidNormalizedUser(sock.user.id); // strip the device suffix
    this.log(session, 'delivery destination: authenticated self account, device suffix stripped');
    const tracker = makeAckTracker(sock);
    try {
      // 1. Channel probe: a harmless message with no credential material.
      //    Credentials are withheld until the user's device acknowledges it.
      //    Once the channel is verified for this session, retries skip the
      //    probe (fewer messages, no duplicate notifications).
      if (!session.channelVerified) {
        const probeText = '✅ *MaloneX*: link verified - your session ID will arrive in this chat in a few seconds.';
        const probe = await this.sendAndAwaitAck(session, sock, selfJid, probeText, tracker, 'probe');
        if (probe !== 'acked') {
          session.delivered = false;
          session.deliveryNote = 'The delivery channel test message was not acknowledged by your WhatsApp - no session was sent. Use the retry button.';
          this.deliveryStats.failed += 1;
          this.log(session, `probe not acknowledged (${probe}) - credential delivery withheld`);
          return;
        }
        session.channelVerified = true;
        // Stabilization pause (references wait 5-50s between link and the
        // credential send): give the fresh multidevice session a moment
        // before the credential message follows the probe. No finished/
        // state checks here - finishSuccess marks the session terminal
        // before delivery, and sendAndAwaitAck re-verifies socketOpen per
        // send (a socket dying during the pause is retried there).
        await sleep(config.deliveryStabilizeMs);
      }

      // 2. The credential message: the FULL session value, never a
      //    placeholder, never truncated. Integrity is checked before the
      //    send - a broken value fails honestly instead of going out.
      const value = session.sessionId;
      if (typeof value !== 'string' || value.length < 100) {
        session.delivered = false;
        session.deliveryNote = 'The session value was not generated correctly - pair again for a fresh session.';
        this.deliveryStats.failed += 1;
        this.log(session, 'credential integrity check failed (empty/short value) - nothing was sent');
        return;
      }
      const text = [
        'MALONEX SESSION GENERATED',
        '',
        'Your MaloneX session ID:',
        '',
        value,
        '',
        'Keep this credential private.',
      ].join('\n');
      if (!text.includes(value)) { // defensive: never send without the real value
        session.delivered = false;
        session.deliveryNote = 'The session message could not be built correctly - use the retry button.';
        this.deliveryStats.failed += 1;
        this.log(session, 'credential message build check failed - nothing was sent');
        return;
      }
      this.log(session, `credential message built (value length: ${value.length} chars, never logged)`);
      let verdict = 'no-ack';
      for (let attempt = 1; attempt <= config.deliveryAttempts; attempt++) {
        verdict = await this.sendAndAwaitAck(session, sock, selfJid, text, tracker, `session send ${attempt}/${config.deliveryAttempts}`);
        if (verdict !== 'error') break; // no-ack: never resend (duplicate risk)
        if (attempt < config.deliveryAttempts) await sleep(2000);
      }
      if (verdict === 'acked') {
        session.delivered = true;
        session.sessionId = null; // delivered: scrub from memory - it lives only in WhatsApp now
        this.log(session, 'session delivered AND acknowledged - value scrubbed from memory');
        return;
      }
      session.delivered = false;
      this.deliveryStats.failed += 1;
      session.deliveryNote = verdict === 'no-ack'
        ? 'The session message was sent but its delivery was not acknowledged in time - no success is claimed. Use the retry button.'
        : 'Automatic WhatsApp delivery failed - use the retry button. Your session ID was never shown on this page.';
      this.log(session, `delivery failed (${verdict}) - value kept in memory for bounded retry (never logged, never sent to the browser)`);
    } finally {
      tracker.stop();
    }
  }

  // Manual retry after a failed automatic delivery. The response carries
  // status only - never the session value. Idempotent once delivered;
  // bounded retries; falls through to the TTL drop which scrubs memory.
  async redeliver(id) {
    const session = this.sessions.get(id);
    if (!session) throw Object.assign(new Error('unknown pairing session'), { status: 404 });
    if (session.status !== 'ready') throw Object.assign(new Error('nothing to redeliver for this pairing'), { status: 409 });
    if (session.delivered === true) return { ok: true, delivered: true, deliveryNote: null };
    if (session.delivered === 'skipped') return { ok: true, delivered: 'skipped', deliveryNote: session.deliveryNote };
    if (session.delivered === null) return { ok: true, delivered: null, deliveryNote: 'A delivery attempt is already in progress - wait a few seconds.' };
    if ((session.redeliverCount || 0) >= config.redeliverMax) {
      throw Object.assign(new Error('too many delivery retries - pair again for a fresh session'), { status: 429 });
    }
    session.redeliverCount += 1;
    session.delivered = null; // re-open the delivery guard for this attempt
    this.log(session, `manual delivery retry ${session.redeliverCount}/${config.redeliverMax}`);
    await this.deliverSessionToSelf(session);
    if (session.delivered === true) this.teardownAfterDelivery(session);
    return { ok: true, delivered: session.delivered, deliveryNote: session.deliveryNote };
  }

  fail(session, message, kind = 'error', raw = null) {
    if (session.finished) return;
    session.finished = true;
    session.status = 'failed';
    session.error = String(message || 'pairing failed');
    session.errorKind = kind;
    session.rawError = raw ? `${raw.status || ''} ${raw.message || ''}`.trim() || null : null;
    clearTimeout(session.timeout);
    this.teardownSocket(session);
    try { fs.rmSync(session.authFolder, { recursive: true, force: true }); } catch {}
    if (session.number) this.numberLocks.delete(session.number);
    this.log(session, `failed (${kind}): ${session.error}`);
  }

  // Compact, secret-free view of the underlying library error for logs and
  // diagnostics. Boom errors carry only status/message/payload text.
  describeError(e) {
    return {
      status: e?.output?.statusCode ?? e?.statusCode ?? null,
      payloadError: e?.output?.payload?.error ?? null,
      message: String(e?.message || e).slice(0, 200),
    };
  }

  // Track terminal rate-overlimit failures and open an instance-wide
  // pairing-code cooldown when they pile up inside the window.
  noteCodeRateLimit(raw = null) {
    const now = Date.now();
    this.codeRateLimitEvents.push(now);
    this.codeRateLimitEvents = this.codeRateLimitEvents.filter((t) => now - t < config.codeCooldownWindowMs);
    this.lastCodeError = { kind: 'rate_limited', status: raw?.status ?? null, message: raw?.message ?? null, at: now };
    if (this.codeRateLimitEvents.length >= config.codeCooldownEvents) {
      this.codeCooldownUntil = now + config.codeCooldownMs;
      this.codeRateLimitEvents = [];
      console.log(`[manager] pairing-code mode cooling down until ${new Date(this.codeCooldownUntil).toISOString()} after ${config.codeCooldownEvents} rate-overlimit failures`);
    }
  }

  codeCooldownRemainingMs() {
    return Math.max(0, this.codeCooldownUntil - Date.now());
  }

  // Secret-free engine diagnostics for /health: cooldown state and the last
  // raw code-request error kind. No numbers, codes or credentials.
  healthSummary() {
    const now = Date.now();
    return {
      codeCooldownRemainingMs: this.codeCooldownRemainingMs(),
      rateLimitEventsInWindow: this.codeRateLimitEvents.filter((t) => now - t < config.codeCooldownWindowMs).length,
      lastCodeError: this.lastCodeError,
    };
  }

  teardownSocket(session) {
    const sock = session.sock;
    if (!sock) return;
    session.sock = null;
    session.socketOpen = false;
    try { sock.ev.removeAllListeners('creds.update'); } catch {}
    try { sock.ev.removeAllListeners('connection.update'); } catch {}
    try { sock.ws?.close(); } catch {}
    try { sock.end(new Error('pairing finished')); } catch {}
  }

  // Session ID expires from memory after the TTL; expired pairings stop
  // being polled. The fork auto-rotates QR refs every ~20s on the SAME
  // socket, so no QR-refresh socket rebuilds here: fewer sockets keeps
  // shared hosting IPs (Render) off WhatsApp's rate-overlimit radar.
  tick() {
    const now = Date.now();
    for (const session of [...this.sessions.values()]) {
      if (session.status === 'ready' && now - session.readyAt > config.sessionTtlMs) {
        this.drop(session, 'the delivery window expired - pair again for a fresh session');
        continue;
      }
      if (!session.finished && now - session.createdAt > config.pairingTimeoutMs + 5000) {
        this.fail(session, 'pairing window expired - start again');
      }
    }
  }

  drop(session, reason) {
    session.status = 'expired';
    session.error = reason;
    session.sessionId = null; // scrub from memory
    clearTimeout(session.timeout);
    this.teardownSocket(session);
    try { fs.rmSync(session.authFolder, { recursive: true, force: true }); } catch {}
    if (session.number) this.numberLocks.delete(session.number);
    this.log(session, reason);
  }  // Delete any temp folder not owned by a live session (crash leftovers).
  sweepOrphans() {
    try {
      const live = new Set([...this.sessions.values()].map((s) => s.authFolder));
      for (const name of fs.readdirSync(config.tmpDir)) {
        const full = path.join(config.tmpDir, name);
        if (!live.has(full)) fs.rmSync(full, { recursive: true, force: true });
      }
    } catch {}
  }

  // Request a fresh pairing code for a waiting code-mode session. The old
  // auth state is discarded: tearing down a healthy socket mid-pairing
  // aborts the pending request, and WhatsApp rejects an immediate re-pair
  // from the SAME unregistered identity with loggedOut (verified live). A
  // fresh identity - what any new visitor gets - pairs cleanly. Bounded per
  // session: every regeneration triggers a new device-link notification on
  // the phone, so a visitor hammering the button must not spam the owner's
  // WhatsApp (this is explicit user action, but capped at a few tries).
  async regenerate(id) {
    const session = this.sessions.get(id);
    if (!session) throw Object.assign(new Error('unknown pairing session'), { status: 404 });
    if (session.mode !== 'code') throw Object.assign(new Error('regeneration applies to pairing codes only'), { status: 400 });
    if (session.finished) throw Object.assign(new Error('this pairing is already finished - start a new one'), { status: 409 });
    if ((session.regenCount || 0) >= config.regenerateMax) {
      throw Object.assign(new Error(`a pairing can be regenerated at most ${config.regenerateMax} times - start a new pairing instead`), { status: 429 });
    }
    session.regenCount += 1;
    session.reconnects = 0;
    session.linked = false;    // new identity: pairing starts over
    session.finishing = false;
    session.socketOpen = false;
    session.channelVerified = false;
    session.code = null; // regenerate means a genuinely new code
    session.status = 'connecting';
    this.teardownSocket(session); // stop saveCreds before wiping the folder
    try { fs.rmSync(session.authFolder, { recursive: true, force: true }); } catch {}
    fs.mkdirSync(session.authFolder, { recursive: true });
    await this.startSocket(session); // next qr event issues the new code
  }

  payload(id) {
    const session = this.sessions.get(id);
    if (!session) return null;
    return {
      id: session.id,
      mode: session.mode,
      status: session.status,
      error: session.error,
      errorKind: session.errorKind || null,
      rawError: session.status === 'failed' ? (session.rawError || null) : null,
      code: session.finished ? null : session.code,
      qrDataUrl: session.finished ? null : session.qrDataUrl,
      qrAgeMs: session.qrAt ? Date.now() - session.qrAt : null,
      // NOTE: the session value is deliberately absent - it is delivered
      // only inside the linked account's WhatsApp chat. The page gets
      // delivery status (no secrets) and nothing else.
      delivered: session.status === 'ready' ? session.delivered : null,
      deliveryNote: session.status === 'ready' ? (session.deliveryNote || null) : null,
      numberMasked: session.number ? '*'.repeat(Math.max(0, session.number.length - 3)) + session.number.slice(-3) : null,
      createdAt: session.createdAt,
    };
  }

  dropById(id) {
    const session = this.sessions.get(id);
    if (session) this.drop(session, 'the delivery window expired - pair again for a fresh session');
  }

  log(session, msg) {
    console.log(`[pair ${short(session.id)}] ${msg}`);
  }

  shutdown() {
    for (const session of this.sessions.values()) {
      clearTimeout(session.timeout);
      this.teardownSocket(session);
      try { fs.rmSync(session.authFolder, { recursive: true, force: true }); } catch {}
    }
    this.sessions.clear();
    this.numberLocks.clear();
  }
}

export const manager = new PairingManager();
