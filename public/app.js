// MaloneX Pairing - frontend controller.
// Polls the pairing session every 2s; UI states: idle / connecting / waiting
// (code or QR) / connected / ready / failed / expired. No dependencies.
// The session ID itself never reaches the browser: the page shows delivery
// status and a success confirmation only. Transient network errors are
// tolerated (mobile data) - only several consecutive failures stop polling.
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const els = {
    sys: $('sys-state'),
    status: $('status'), msg: $('msg'),
    tabs: { code: $('tab-code'), qr: $('tab-qr') },
    panels: { code: $('panel-code'), qr: $('panel-qr') },
    phone: $('phone'),
    btnCode: $('btn-code'), btnQr: $('btn-qr'), btnRegen: $('btn-regen'),
    codeBox: $('code-box'), codeText: $('code-text'),
    btnCopyCode: $('btn-copy-code'),
    qrBox: $('qr-box'), qrImg: $('qr-img'),
    successCard: $('success-card'), deliveryCard: $('delivery-card'),
    deliveryNote: $('delivery-note'), deliveryDetail: $('delivery-detail'),
    retryBtn: $('btn-retry-delivery'),
    steps: $('steps'), year: $('year'),
  };

  let sessionId = null;   // pairing session id (not the WhatsApp session)
  let pollTimer = null;
  let pollFailures = 0;
  let mode = 'code';
  let lastStatus = null;
  let readyPolls = 0;     // polls spent waiting for the delivery flag to settle

  els.year.textContent = String(new Date().getFullYear());

  // ---------- API helper: network vs pairing failures ----------
  // A raw "Failed to fetch" is a TRANSPORT failure (the user's connection
  // dropped, or the Render instance is asleep/restarting) - not a WhatsApp
  // pairing failure. It gets its own message and an automatic retry; API
  // failures surface the server's honest error text verbatim.
  const NETWORK_MSG = 'Cannot reach the MaloneX server - your connection dropped, or the server is waking up after being idle. Retrying automatically...';
  const apiFetch = async (url, options = {}, { timeoutMs = 30000, retries = 0 } = {}) => {
    for (let attempt = 0; ; attempt++) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        return await fetch(url, { ...options, signal: ctrl.signal });
      } catch (e) {
        const isNetwork = e && (e.name === 'AbortError' || e instanceof TypeError);
        if (!isNetwork || attempt >= retries) {
          const err = new Error(NETWORK_MSG);
          err.network = true;
          throw err;
        }
        await new Promise((r) => setTimeout(r, 4000)); // give the server time to wake
      } finally {
        clearTimeout(timer);
      }
    }
  };

  // ---------- system online chip ----------
  const setSys = (ok) => {
    els.sys.classList.toggle('online', ok);
    els.sys.classList.toggle('offline', !ok);
    els.sys.querySelector('.sys-text').textContent = ok ? 'System online' : 'Reconnecting...';
  };
  const checkHealth = async () => {
    try {
      const res = await apiFetch('/health', { cache: 'no-store' }, { timeoutMs: 15000 });
      setSys(res.ok);
    } catch { setSys(false); }
  };
  checkHealth();
  setInterval(checkHealth, 30000);

  // ---------- status pill ----------
  const STATUS_LABEL = {
    idle: 'Idle', connecting: 'Connecting', waiting: 'Waiting for you',
    connected: 'Connected', ready: 'Session ready', failed: 'Failed', expired: 'Expired',
  };
  const setStatus = (key) => {
    if (key !== lastStatus) {
      els.status.className = `status-pill status-${key}`;
      els.status.textContent = STATUS_LABEL[key] || key;
      lastStatus = key;
    }
  };

  // ---------- messages ----------
  let msgTimer = null;
  const showMsg = (text, ok = false) => {
    els.msg.textContent = text;
    els.msg.classList.toggle('ok', ok);
    els.msg.classList.remove('hidden');
    clearTimeout(msgTimer);
    if (ok) msgTimer = setTimeout(() => els.msg.classList.add('hidden'), 6000);
  };
  const hideMsg = () => els.msg.classList.add('hidden');

  // ---------- automatic WhatsApp delivery notice ----------
  const showDelivery = (text, kind) => {
    els.deliveryNote.textContent = text;
    els.deliveryNote.className = `delivery-note ${kind}`;
  };
  const showDeliveryDetail = (text) => {
    els.deliveryDetail.textContent = text || '';
  };
  const hideDelivery = () => {
    els.deliveryNote.textContent = '';
    els.deliveryNote.className = 'delivery-note hidden';
    els.deliveryDetail.textContent = '';
  };

  // ---------- tabs ----------
  const selectTab = (next) => {
    mode = next;
    for (const key of ['code', 'qr']) {
      els.tabs[key].classList.toggle('active', key === next);
      els.tabs[key].setAttribute('aria-selected', String(key === next));
      els.panels[key].classList.toggle('hidden', key !== next);
    }
  };
  els.tabs.code.addEventListener('click', () => selectTab('code'));
  els.tabs.qr.addEventListener('click', () => selectTab('qr'));

  // ---------- clipboard ----------
  const copy = async (text, btn, label) => {
    let done = false;
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        done = true;
      }
    } catch { /* fall through */ }
    if (!done) {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try { done = document.execCommand('copy'); } catch { done = false; }
      document.body.removeChild(ta);
    }
    const old = btn.textContent;
    btn.textContent = done ? 'Copied' : 'Select & copy manually';
    btn.disabled = true;
    setTimeout(() => { btn.textContent = old; btn.disabled = false; }, 1600);
  };

  // ---------- phone ----------
  const digitsOf = (v) => String(v || '').replace(/[^\d]/g, '');
  els.phone.addEventListener('input', () => {
    const caretSuffix = els.phone.value.startsWith('+');
    els.phone.value = (caretSuffix ? '+' : '') + digitsOf(els.phone.value).slice(0, 15);
  });

  const setBusy = (busy) => {
    els.btnCode.disabled = busy;
    els.btnQr.disabled = busy;
  };

  const stopPolling = () => { if (pollTimer) { clearInterval(pollTimer); pollTimer = null; } };

  const resetUi = () => {
    stopPolling();
    pollFailures = 0;
    readyPolls = 0;
    els.codeBox.classList.add('hidden');
    els.qrBox.classList.add('hidden');
    els.successCard.classList.add('hidden');
    els.deliveryCard.classList.add('hidden');
    els.retryBtn.classList.add('hidden');
    hideDelivery();
    hideMsg();
    setStatus('idle');
    setBusy(false);
  };

  // ---------- start pairing ----------
  const startPairing = async (pairMode) => {
    if (els.btnCode.disabled) return; // already running
    resetUi();
    const number = pairMode === 'code' ? digitsOf(els.phone.value) : null;
    if (pairMode === 'code') {
      if (!/^\d{8,15}$/.test(number)) {
        showMsg('Enter your WhatsApp number in international format, e.g. 2547XXXXXXXX (country code included, no plus sign).');
        return;
      }
    }
    setBusy(true);
    setStatus('connecting');
    try {
      // Transport failures (idle wake-up, dropped connection) are retried
      // automatically before the user ever sees an error.
      const res = await apiFetch('/api/pair', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(pairMode === 'code' ? { mode: 'code', number } : { mode: 'qr' }),
      }, { timeoutMs: 45000, retries: 2 });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Could not start the pairing session');
      sessionId = data.id;
      // Buttons unlock once the session exists: switching methods (code
      // <-> QR) starts a fresh session instead of blocking for the old one.
      setBusy(false);
      showMsg('Link session created - complete the next step on your phone.', true);
      pollTimer = setInterval(poll, 2000);
      poll();
    } catch (e) {
      setStatus('failed');
      showMsg(e.message || 'Network error - check your connection and try again.');
      setBusy(false);
    }
  };

  els.btnCode.addEventListener('click', () => startPairing('code'));
  els.phone.addEventListener('keydown', (e) => { if (e.key === 'Enter') startPairing('code'); });
  els.btnQr.addEventListener('click', () => startPairing('qr'));

  // ---------- regenerate ----------
  els.btnRegen.addEventListener('click', async () => {
    if (!sessionId || els.btnRegen.disabled) return;
    els.btnRegen.disabled = true;
    try {
      const res = await apiFetch(`/api/pair/${sessionId}/regenerate`, { method: 'POST' }, { timeoutMs: 30000, retries: 1 });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Could not generate a new code');
      els.codeBox.classList.add('hidden');
      setStatus('connecting');
      showMsg('A new code is being generated.', true);
    } catch (e) {
      showMsg(e.message);
    } finally {
      setTimeout(() => { els.btnRegen.disabled = false; }, 2000);
    }
  });

  // ---------- polling ----------
  async function poll() {
    if (!sessionId) return;
    let data;
    try {
      const res = await apiFetch(`/api/pair/${sessionId}`, { cache: 'no-store' }, { timeoutMs: 15000 });
      data = await res.json().catch(() => ({}));
      if (!res.ok) {
        // A server ANSWER (e.g. 404 after a restart) is final for this
        // session; only transport failures are worth tolerating below.
        const err = new Error(
          res.status === 404
            ? 'This pairing is no longer active on the server (the service restarted or it expired) - start a new pairing.'
            : (data.error || 'Session lookup failed')
        );
        err.network = false;
        throw err;
      }
      pollFailures = 0; // one success clears the transient-error counter
    } catch (e) {
      if (!e.network) {
        // Server-side, final answer - stop with the honest reason.
        setStatus('failed');
        showMsg(e.message);
        stopPolling();
        setBusy(false);
        return;
      }
      // Transport failure: mobile networks drop requests and an idle Render
      // instance takes ~20-60s to wake. Tolerate a stretch before giving up.
      pollFailures++;
      if (pollFailures >= 6) {
        setStatus('failed');
        showMsg(e.message || 'Lost contact with the pairing server.');
        stopPolling();
        setBusy(false);
      }
      return;
    }

    switch (data.status) {
      case 'connecting':
        setStatus('connecting');
        break;

      case 'waiting':
        setStatus('waiting');
        if (data.mode === 'code' && data.code) {
          els.codeText.textContent = `${data.code.slice(0, 4)}-${data.code.slice(4)}`;
          els.codeBox.classList.remove('hidden');
          hideMsg();
        }
        if (data.mode === 'qr' && data.qrDataUrl) {
          if (els.qrImg.src !== data.qrDataUrl) els.qrImg.src = data.qrDataUrl;
          els.qrBox.classList.remove('hidden');
          hideMsg();
        }
        break;

      case 'connected':
        setStatus('connected');
        break;

      case 'ready': {
        setStatus('ready');
        setBusy(false);
        els.codeBox.classList.add('hidden');
        els.qrBox.classList.add('hidden');
        // The session ID itself never reaches the browser. Success is shown
        // ONLY after the backend verified the WhatsApp send (Gifted
        // reference semantics: the send resolved and the server accepted
        // the message).
        if (data.delivered === true) {
          els.deliveryCard.classList.add('hidden');
          els.successCard.classList.remove('hidden');
          hideDelivery();
          els.status.textContent = 'Delivered';
          showMsg('Check your WhatsApp for the session ID.', true);
          stopPolling();
        } else if (data.delivered === false || data.delivered === 'skipped') {
          els.successCard.classList.add('hidden');
          els.deliveryCard.classList.remove('hidden');
          els.status.textContent = data.delivered === false ? 'Delivery failed' : 'Sending to WhatsApp';
          els.retryBtn.classList.toggle('hidden', data.delivered === 'skipped');
          if (data.delivered === false) {
            showDelivery('SESSION DELIVERY FAILED — PLEASE TRY AGAIN.', 'warn');
            showDeliveryDetail(data.deliveryNote || 'Automatic WhatsApp delivery failed.');
          } else {
            showDelivery(data.deliveryNote || 'Automatic delivery is not available for this pairing.', 'warn');
            showDeliveryDetail('');
          }
          stopPolling();
        } else {
          readyPolls++;
          els.successCard.classList.add('hidden');
          els.deliveryCard.classList.remove('hidden');
          els.retryBtn.classList.add('hidden');
          els.status.textContent = 'Sending to WhatsApp';
          showDelivery('Sending your session ID to your WhatsApp...', 'pending');
          showDeliveryDetail('');
          if (readyPolls > 75) { // ~150s without a verdict: covers the Gifted
            // post-link window (50s code / 10s QR) + socket settle + send
            // retries before offering the retry path
            els.retryBtn.classList.remove('hidden');
            showDelivery('Delivery is taking unusually long - try again, or pair afresh.', 'warn');
            stopPolling();
          }
        }
        break;
      }

      case 'failed':
        setStatus('failed');
        stopPolling();
        setBusy(false);
        showMsg(data.error || 'Pairing failed - start again.');
        break;

      case 'expired':
        setStatus('expired');
        stopPolling();
        setBusy(false);
        els.successCard.classList.add('hidden');
        els.deliveryCard.classList.add('hidden');
        showMsg(data.error || 'The delivery window expired - pair again for a fresh session.');
        break;

      default:
        break;
    }
  }

  // ---------- manual delivery retry ----------
  // Asks the server to resend the session to the linked account. The
  // response carries status only - the session value is never sent here.
  els.retryBtn.addEventListener('click', async () => {
    if (!sessionId || els.retryBtn.disabled) return;
    els.retryBtn.disabled = true;
    els.retryBtn.textContent = 'Retrying...';
    try {
      const res = await apiFetch(`/api/pair/${sessionId}/redeliver`, { method: 'POST' }, { timeoutMs: 45000, retries: 1 });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Could not retry delivery');
      if (data.delivered === true) {
        els.deliveryCard.classList.add('hidden');
        els.successCard.classList.remove('hidden');
        els.status.textContent = 'Delivered';
        hideDelivery();
        showMsg('Check your WhatsApp for the session ID.', true);
      } else if (data.delivered === false) {
        els.retryBtn.classList.remove('hidden');
        showDelivery('SESSION DELIVERY FAILED — PLEASE TRY AGAIN.', 'warn');
        showDeliveryDetail(data.deliveryNote || '');
      } else if (data.delivered === 'skipped') {
        els.retryBtn.classList.add('hidden');
        showDelivery(data.deliveryNote || 'Automatic delivery is not available for this pairing.', 'warn');
        showDeliveryDetail('');
      } else {
        showDelivery('Still sending - wait a few seconds.', 'pending');
        showDeliveryDetail('');
      }
    } catch (e) {
      showDelivery('SESSION DELIVERY FAILED — PLEASE TRY AGAIN.', 'warn');
      showDeliveryDetail(e.message || 'Could not reach the server.');
    } finally {
      els.retryBtn.disabled = false;
      els.retryBtn.textContent = 'Retry delivery';
    }
  });

  // ---------- copy button ----------
  els.btnCopyCode.addEventListener('click', () => {
    const raw = els.codeText.textContent.replace(/-/g, '').replace(/·/g, '');
    if (raw) copy(raw, els.btnCopyCode);
  });
})();
