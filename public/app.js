// MaloneX Pairing - frontend controller.
// Polls the pairing session every 2s; UI states: idle / connecting / waiting
// (code or QR) / connected / ready / failed / expired. No dependencies.
// Transient network errors are tolerated (mobile data) - only several
// consecutive failures stop the session.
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
    sessionCard: $('session-card'), sessionId: $('session-id'),
    sessionExpiry: $('session-expiry'), btnCopySession: $('btn-copy-session'),
    deliveryNote: $('delivery-note'),
    steps: $('steps'), year: $('year'),
  };

  let sessionId = null;   // pairing session id (not the WhatsApp session)
  let pollTimer = null;
  let pollFailures = 0;
  let mode = 'code';
  let lastStatus = null;
  let readyPolls = 0;     // polls spent waiting for the delivery flag to settle

  els.year.textContent = String(new Date().getFullYear());

  // ---------- system online chip ----------
  const setSys = (ok) => {
    els.sys.classList.toggle('online', ok);
    els.sys.classList.toggle('offline', !ok);
    els.sys.querySelector('.sys-text').textContent = ok ? 'System online' : 'Reconnecting...';
  };
  const checkHealth = async () => {
    try {
      const res = await fetch('/health', { cache: 'no-store' });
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
  const hideDelivery = () => {
    els.deliveryNote.textContent = '';
    els.deliveryNote.className = 'delivery-note hidden';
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

  // ---------- session countdown ----------
  // Polling stops once the session ID is ready, so the remaining time is
  // tracked locally; when it runs out the UI flips to the expired state.
  let expiryTimer = null;
  const stopCountdown = () => { if (expiryTimer) { clearInterval(expiryTimer); expiryTimer = null; } };
  const formatExpiry = (msLeft) => {
    const min = Math.floor(msLeft / 60000);
    const sec = Math.floor((msLeft % 60000) / 1000);
    return min > 0 ? `${min} min ${String(sec).padStart(2, '0')}s left` : `${sec}s left`;
  };
  const expireSessionUi = () => {
    stopCountdown();
    els.sessionCard.classList.add('hidden');
    els.sessionId.textContent = '';
    setStatus('expired');
    showMsg('The session ID expired from the page - pair again to get a new one.');
  };
  const startCountdown = (expiresAt) => {
    stopCountdown();
    if (!expiresAt) { els.sessionExpiry.textContent = ''; return; }
    const render = () => {
      const left = expiresAt - Date.now();
      if (left <= 0) { expireSessionUi(); return; }
      els.sessionExpiry.textContent = formatExpiry(left);
    };
    render();
    expiryTimer = setInterval(render, 1000);
  };

  const resetUi = () => {
    stopPolling();
    stopCountdown();
    pollFailures = 0;
    readyPolls = 0;
    els.codeBox.classList.add('hidden');
    els.qrBox.classList.add('hidden');
    els.sessionCard.classList.add('hidden');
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
      const res = await fetch('/api/pair', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(pairMode === 'code' ? { mode: 'code', number } : { mode: 'qr' }),
      });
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
      const res = await fetch(`/api/pair/${sessionId}/regenerate`, { method: 'POST' });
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
      const res = await fetch(`/api/pair/${sessionId}`, { cache: 'no-store' });
      data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Session lookup failed');
      pollFailures = 0; // one success clears the transient-error counter
    } catch (e) {
      // Mobile networks drop requests; tolerate a few before giving up.
      pollFailures++;
      if (pollFailures >= 4) {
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
        els.sessionCard.classList.remove('hidden');
        els.sessionId.textContent = data.sessionId || '';
        startCountdown(data.expiresAt);
        showMsg('Session ID generated. Copy it into your MaloneX SESSION environment variable.', true);
        // Delivery verdict arrives a few seconds after the session is ready;
        // keep polling until the flag settles (capped at ~90s).
        if (data.delivered === true) {
          showDelivery('Session ID successfully sent to your WhatsApp.', 'ok');
          stopPolling();
        } else if (data.delivered === false || data.delivered === 'skipped') {
          showDelivery(data.deliveryNote || 'Automatic WhatsApp delivery failed - copy the session ID from this page.', 'warn');
          stopPolling();
        } else {
          readyPolls++;
          showDelivery('Sending the session ID to your WhatsApp...', 'pending');
          if (readyPolls > 45) {
            showDelivery('Delivery status unknown - copy the session ID from this page.', 'warn');
            stopPolling();
          }
        }
        break;
      }

      case 'failed':
        setStatus('failed');
        stopPolling();
        stopCountdown();
        setBusy(false);
        showMsg(data.error || 'Pairing failed - start again.');
        break;

      case 'expired':
        setStatus('expired');
        stopPolling();
        stopCountdown();
        setBusy(false);
        els.sessionCard.classList.add('hidden');
        els.sessionId.textContent = '';
        showMsg(data.error || 'The session ID expired from the page - pair again.');
        break;

      default:
        break;
    }
  }

  // ---------- copy buttons ----------
  els.btnCopyCode.addEventListener('click', () => {
    const raw = els.codeText.textContent.replace(/-/g, '').replace(/·/g, '');
    if (raw) copy(raw, els.btnCopyCode);
  });
  els.btnCopySession.addEventListener('click', () => {
    if (els.sessionId.textContent) copy(els.sessionId.textContent, els.btnCopySession);
  });
})();
