/* MediPad 데스크 — 실시간 접수 팝업 (정적 웹)
 * 태블릿(MediPad 앱)과 병원 접속 코드 + 4자리 PIN으로 키를 유도(PBKDF2-SHA256 150,000회)하고
 * AES-256-GCM 종단간 암호화한 접수표만 공용 MQTT(WSS)로 중계받아 이 브라우저 메모리에서만 복호화합니다.
 * 접수 이미지·인적사항은 어떤 서버·저장소(localStorage/IndexedDB)에도 저장하지 않습니다.
 */
(() => {
  'use strict';

  /* ───────────────── 설정 ───────────────── */
  const PBKDF2_ITERATIONS = 150000;
  const SALT_PREFIX = 'MediPad-v1|';
  const TOPIC_PREFIX = 'medipad/v1/';
  const TOPIC_HASH_PREFIX = 'medipad-topic-v1|';
  const TOPIC_SUFFIX_INTAKE = '/intake';
  const TOPIC_SUFFIX_ACK = '/ack';
  const WIRE_VERSION = 1;
  const LS_KEY = 'medipad.v1.creds';
  const MAX_ITEMS = 100;

  // 공용 MQTT 브로커 (WSS). 태블릿은 연결된 모든 브로커로 같은 암호문을 보내고, 데스크는 모두 구독해
  // 먼저 도착한 것 하나만 처리(id 중복 제거)합니다. retain=false · QoS 0 → 브로커에 저장되지 않음.
  const BROKERS = [
    { id: 'emqx', label: 'EMQX', url: 'wss://broker.emqx.io:8084/mqtt' },
    { id: 'hivemq', label: 'HiveMQ', url: 'wss://broker.hivemq.com:8884/mqtt' },
    { id: 'eclipse', label: 'Eclipse', url: 'wss://mqtt.eclipseprojects.io/mqtt' },
    { id: 'tbmq', label: 'TBMQ', url: 'wss://demo.tbmq.io/mqtt', username: 'demo' },
  ];

  const enc = new TextEncoder();
  const dec = new TextDecoder('utf-8', { fatal: true });

  /* ───────────────── DOM ───────────────── */
  const $ = (id) => document.getElementById(id);
  const els = {
    loginView: $('loginView'), deskView: $('deskView'),
    loginForm: $('loginForm'), code: $('code'), pin: $('pin'), remember: $('remember'),
    startBtn: $('startBtn'), loginMsg: $('loginMsg'),
    clinicTitle: $('clinicTitle'), codeLabel: $('codeLabel'), brokers: $('brokers'),
    soundBtn: $('soundBtn'), notifyBtn: $('notifyBtn'), testBtn: $('testBtn'), logoutBtn: $('logoutBtn'),
    banner: $('banner'),
    pendingCount: $('pendingCount'), totalCount: $('totalCount'), lastRecvAt: $('lastRecvAt'),
    emptyState: $('emptyState'), list: $('list'),
    modal: $('modal'), modalTitle: $('modalTitle'), modalSub: $('modalSub'), modalImg: $('modalImg'),
    btnClose: $('btnClose'), btnClose2: $('btnClose2'), btnZoom: $('btnZoom'), btnPrint: $('btnPrint'), btnDone: $('btnDone'),
    viewer: $('viewer'), viewerStage: $('viewerStage'), viewerImg: $('viewerImg'),
    zoomIn: $('zoomIn'), zoomOut: $('zoomOut'), zoomReset: $('zoomReset'), zoomLabel: $('zoomLabel'), viewerClose: $('viewerClose'),
    toasts: $('toasts'), printFrame: $('printFrame'),
  };

  /* ───────────────── 상태 (모두 메모리) ───────────────── */
  const state = {
    code: '', pin: '', codeNorm: '', key: null,
    topicIntake: '', topicAck: '',
    brokers: new Map(),       // id -> { cfg, client, status, lastError }
    items: [],                // { id, queueNo, ts, clinicName, visitType, agree, imageUrl, imageDataUrl, receivedAt, unseen }
    seen: new Set(),          // 처리 끝난 wire.id
    processing: new Set(),
    modalId: null,
    viewerItemId: null,
    soundOn: true,
    decryptFails: 0,
    totalReceived: 0,
    selftest: null,
    audioCtx: null,
    viewer: { scale: 1, tx: 0, ty: 0, drag: null },
  };

  /* ───────────────── 유틸 ───────────────── */
  const bytesToB64 = (bytes) => {
    let s = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      s += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(s);
  };
  const b64ToBytes = (b64) => {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  };
  const bytesToHex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  const randomHex = (nBytes) => bytesToHex(crypto.getRandomValues(new Uint8Array(nBytes)));
  const normCode = (c) => String(c || '').trim().toLowerCase();
  const pad2 = (n) => String(n).padStart(2, '0');
  const fmtTime = (ts) => { const d = new Date(ts); return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`; };
  const fmtClock = (ts) => { const d = new Date(ts); return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`; };
  const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  /* ───────────────── 암호 (태블릿 앱과 동일 규격) ───────────────── */
  async function deriveKey(codeNorm, pin) {
    const base = await crypto.subtle.importKey(
      'raw', enc.encode(codeNorm + '|' + pin), 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt: enc.encode(SALT_PREFIX + codeNorm), iterations: PBKDF2_ITERATIONS, hash: 'SHA-256' },
      base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  }
  async function topicBaseFor(codeNorm) {
    const digest = await crypto.subtle.digest('SHA-256', enc.encode(TOPIC_HASH_PREFIX + codeNorm));
    return TOPIC_PREFIX + bytesToHex(new Uint8Array(digest)).slice(0, 20);
  }
  async function encryptPacket(topic, obj, fixedId) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: enc.encode(topic), tagLength: 128 },
      state.key, enc.encode(JSON.stringify(obj)));
    return JSON.stringify({
      v: WIRE_VERSION,
      id: fixedId || randomHex(16),
      ts: Date.now(),
      iv: bytesToB64(iv),
      ct: bytesToB64(new Uint8Array(ct)),
    });
  }
  async function decryptPacket(wire) {
    const pt = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: b64ToBytes(wire.iv), additionalData: enc.encode(state.topicIntake), tagLength: 128 },
      state.key, b64ToBytes(wire.ct));
    return JSON.parse(dec.decode(pt));
  }

  /* ───────────────── 저장된 코드·PIN (선택) ───────────────── */
  function loadCreds() {
    try { const raw = localStorage.getItem(LS_KEY); return raw ? JSON.parse(raw) : null; } catch { return null; }
  }
  function saveCreds(code, pin) {
    try { localStorage.setItem(LS_KEY, JSON.stringify({ code, pin })); } catch { /* ignore */ }
  }
  function clearCreds() { try { localStorage.removeItem(LS_KEY); } catch { /* ignore */ } }

  /* ───────────────── 화면 전환 ───────────────── */
  function showLogin(message) {
    els.deskView.hidden = true;
    els.loginView.hidden = false;
    els.loginMsg.textContent = message || '';
    els.loginMsg.classList.remove('ok');
    els.code.focus();
  }
  function showDesk() {
    els.loginView.hidden = true;
    els.deskView.hidden = false;
    els.clinicTitle.textContent = 'MediPad 데스크';
    els.codeLabel.textContent = state.codeNorm;
  }

  /* ───────────────── 브로커 연결 ───────────────── */
  function connectBrokers() {
    disconnectBrokers();
    for (const cfg of BROKERS) {
      const entry = { cfg, client: null, status: 'connecting', lastError: '' };
      state.brokers.set(cfg.id, entry);
      try {
        if (typeof mqtt === 'undefined' || !mqtt.connect) {
          entry.status = 'offline'; entry.lastError = 'mqtt library missing'; continue;
        }
        const opts = {
          clientId: 'medipad-desk-' + randomHex(6),
          clean: true, keepalive: 30, reconnectPeriod: 4000, connectTimeout: 8000,
          protocolVersion: 4, resubscribe: true, queueQoSZero: true,
        };
        if (cfg.username) opts.username = cfg.username;
        const client = mqtt.connect(cfg.url, opts);
        entry.client = client;
        client.on('connect', () => {
          entry.status = 'connected'; entry.lastError = '';
          renderBrokers();
          client.subscribe(state.topicIntake, { qos: 0 }, (err) => {
            if (err) { entry.lastError = String(err.message || err); renderBrokers(); }
          });
        });
        client.on('reconnect', () => { entry.status = 'connecting'; renderBrokers(); });
        client.on('close', () => { if (entry.status === 'connected') entry.status = 'connecting'; renderBrokers(); });
        client.on('offline', () => { entry.status = 'offline'; renderBrokers(); });
        client.on('error', (e) => {
          entry.lastError = (e && e.message) || String(e);
          if (entry.status !== 'connected') { entry.status = 'offline'; renderBrokers(); }
        });
        client.on('message', (topic, payload) => {
          if (topic === state.topicIntake) onWire(new Uint8Array(payload));
        });
      } catch (e) {
        entry.status = 'offline'; entry.lastError = String(e && e.message || e);
      }
    }
    renderBrokers();
  }
  function disconnectBrokers() {
    for (const entry of state.brokers.values()) {
      try { if (entry.client) entry.client.end(true); } catch { /* ignore */ }
    }
    state.brokers.clear();
  }
  function connectedEntries() {
    return [...state.brokers.values()].filter((e) => e.status === 'connected' && e.client);
  }
  function renderBrokers() {
    if (!els.brokers) return;
    els.brokers.textContent = '';
    for (const cfg of BROKERS) {
      const e = state.brokers.get(cfg.id);
      const chip = document.createElement('span');
      const st = e ? e.status : 'offline';
      chip.className = 'broker-chip ' + st;
      const label = st === 'connected' ? '연결됨' : st === 'connecting' ? '연결 중' : '오프라인';
      chip.textContent = `${cfg.label} ${label}`;
      chip.title = e && e.lastError ? e.lastError : cfg.url;
      chip.dataset.broker = cfg.id;
      chip.dataset.status = st;
      els.brokers.appendChild(chip);
    }
    const n = connectedEntries().length;
    if (n === 0 && state.codeNorm) {
      // 모두 끊겼을 때만 안내 (재연결은 라이브러리가 계속 시도)
      setBanner('중계 서버에 연결 중입니다… 인터넷 연결을 확인해 주세요. (자동으로 계속 재연결합니다)', 'warn', 'brokerWarn');
    } else {
      hideBanner('brokerWarn');
    }
  }

  /* ───────────────── 배너/토스트 ───────────────── */
  const banners = new Map();
  function setBanner(text, kind, key) {
    const k = key || 'default';
    banners.set(k, { text, kind: kind || '' });
    paintBanner();
  }
  function hideBanner(key) {
    const k = key || 'default';
    if (banners.delete(k)) paintBanner();
  }
  function paintBanner() {
    const first = banners.values().next().value;
    if (!first) { els.banner.hidden = true; els.banner.textContent = ''; return; }
    els.banner.hidden = false;
    els.banner.textContent = first.text;
    els.banner.className = 'banner ' + (first.kind || '');
  }
  function toast(text, kind) {
    const el = document.createElement('div');
    el.className = 'toast ' + (kind || '');
    el.textContent = text;
    els.toasts.appendChild(el);
    setTimeout(() => { el.remove(); }, 3400);
  }

  /* ───────────────── 수신 처리 ───────────────── */
  async function onWire(bytes) {
    let wire;
    try { wire = JSON.parse(dec.decode(bytes)); } catch { return; }
    if (!wire || wire.v !== WIRE_VERSION || typeof wire.iv !== 'string' || typeof wire.ct !== 'string') return;
    if (state.seen.has(wire.id) || state.processing.has(wire.id)) return;
    state.processing.add(wire.id);
    try {
      const msg = await decryptPacket(wire);
      state.processing.delete(wire.id);
      if (state.seen.has(wire.id)) return;
      state.seen.add(wire.id);
      state.decryptFails = 0;
      hideBanner('decrypt');
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'ping') { onSelfTestOk(); return; }
      if (msg.type !== 'intake') return;
      addIntake(wire, msg);
    } catch (e) {
      state.processing.delete(wire.id);
      state.decryptFails++;
      if (state.decryptFails === 1) {
        setBanner('복호화할 수 없는 접수가 도착했습니다. 병원 접속 코드와 PIN이 태블릿 설정과 같은지 확인해 주세요.', 'warn', 'decrypt');
      }
    }
  }

  function dataUrlToBlob(dataUrl) {
    const comma = dataUrl.indexOf(',');
    const header = dataUrl.slice(0, comma);
    const mime = (header.match(/data:([^;]+)/) || [])[1] || 'image/png';
    const bin = atob(dataUrl.slice(comma + 1));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: mime });
  }

  function addIntake(wire, msg) {
    if (typeof msg.image !== 'string' || !msg.image.startsWith('data:image/')) return;
    let imageUrl;
    try { imageUrl = URL.createObjectURL(dataUrlToBlob(msg.image)); } catch { return; }
    const item = {
      id: wire.id,
      queueNo: Number(msg.queueNo) || 0,
      ts: Number(msg.ts) || Number(wire.ts) || Date.now(),
      clinicName: String(msg.clinicName || ''),
      visitType: String(msg.visitType || ''),
      agree: !!msg.agree,
      imageUrl,
      imageDataUrl: msg.image,
      receivedAt: Date.now(),
      unseen: true,
    };
    state.items.push(item);
    while (state.items.length > MAX_ITEMS) {
      const old = state.items.shift();
      try { URL.revokeObjectURL(old.imageUrl); } catch { /* ignore */ }
    }
    state.totalReceived++;
    if (item.clinicName) els.clinicTitle.textContent = item.clinicName;
    renderAll();
    playChime();
    notifyItem(item);
    openModal(item.id, true);
    publishAck(item.id);
  }

  async function publishAck(refId) {
    const entries = connectedEntries();
    if (!entries.length) return;
    try {
      const wire = await encryptPacket(state.topicAck, { type: 'ack', ref: refId, ts: Date.now() });
      for (const e of entries) {
        try { e.client.publish(state.topicAck, wire, { qos: 0, retain: false }); } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
  }

  async function publishSelfTest() {
    const entries = connectedEntries();
    if (!entries.length) {
      setBanner('아직 중계 서버에 연결되지 않았습니다. 잠시 후 다시 시도해 주세요.', 'warn', 'selftest');
      return;
    }
    hideBanner('selftest');
    const id = 'ping-' + randomHex(8);
    state.selftest = { id, at: Date.now(), done: false };
    try {
      const wire = await encryptPacket(state.topicIntake, { type: 'ping', id, ts: Date.now() }, id);
      for (const e of entries) {
        try { e.client.publish(state.topicIntake, wire, { qos: 0, retain: false }); } catch { /* ignore */ }
      }
      toast('연결·암호 테스트 전송 중…', '');
      setTimeout(() => {
        if (state.selftest && state.selftest.id === id && !state.selftest.done) {
          state.selftest.done = true;
          els.testBtn.textContent = '🔐 연결·암호 테스트';
          setBanner('중계 서버로 보내는 데는 성공했지만 되돌림 확인을 못 했습니다. 태블릿에서 실제 접수로 한 번 확인해 주세요.', 'warn', 'selftest');
        }
      }, 6000);
    } catch (e) {
      setBanner('테스트 메시지를 만들지 못했습니다: ' + (e && e.message || e), 'warn', 'selftest');
    }
  }
  function onSelfTestOk() {
    if (!state.selftest || state.selftest.done) return;
    state.selftest.done = true;
    els.testBtn.textContent = '🔐 연결·암호 테스트';
    setBanner('연결·암호 테스트 정상 ✓ — 중계 서버 왕복과 AES-256-GCM 암복호화가 이 컴퓨터에서 정상 작동합니다.', 'ok', 'selftest');
    toast('연결·암호 테스트 정상 ✓', 'ok');
    setTimeout(() => hideBanner('selftest'), 7000);
  }

  /* ───────────────── 알림음 · PC 알림 ───────────────── */
  function ensureAudio() {
    try {
      if (!state.audioCtx) {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (AC) state.audioCtx = new AC();
      }
      if (state.audioCtx && state.audioCtx.state === 'suspended') state.audioCtx.resume();
    } catch { /* ignore */ }
  }
  function tone(freq, start, dur, peak) {
    const ac = state.audioCtx;
    const osc = ac.createOscillator();
    const gain = ac.createGain();
    osc.type = 'sine';
    osc.frequency.value = freq;
    osc.connect(gain); gain.connect(ac.destination);
    const t0 = ac.currentTime + start;
    gain.gain.setValueAtTime(0.0001, t0);
    gain.gain.exponentialRampToValueAtTime(peak, t0 + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    osc.start(t0);
    osc.stop(t0 + dur + 0.03);
  }
  function playChime() {
    if (!state.soundOn) return;
    try {
      ensureAudio();
      if (!state.audioCtx) return;
      tone(880.0, 0.00, 0.16, 0.22);
      tone(1174.66, 0.16, 0.20, 0.22);
      tone(880.0, 0.40, 0.16, 0.22);
      tone(1174.66, 0.56, 0.32, 0.24);
      window.__medipad.lastSoundAt = Date.now();
    } catch { /* ignore */ }
  }
  function notifyItem(item) {
    try {
      window.__medipad.notifyAttempts = (window.__medipad.notifyAttempts || 0) + 1;
      if (!('Notification' in window) || Notification.permission !== 'granted') return;
      const n = new Notification('새 환자 접수 · 대기번호 ' + item.queueNo + '번', {
        body: [item.clinicName, item.visitType].filter(Boolean).join(' · ') + ' — 접수표를 확인해 주세요.',
        tag: item.id,
      });
      window.__medipad.lastNotificationAt = Date.now();
      n.onclick = () => { try { window.focus(); openModal(item.id, false); n.close(); } catch { /* ignore */ } };
    } catch (e) {
      window.__medipad.lastNotifyError = String((e && e.message) || e);
    }
  }

  /* ───────────────── 목록 · 모달 ───────────────── */
  function renderAll() {
    els.pendingCount.textContent = String(state.items.length);
    els.totalCount.textContent = String(state.totalReceived);
    els.lastRecvAt.textContent = state.items.length ? '마지막 접수 ' + fmtTime(state.items[state.items.length - 1].receivedAt) : '아직 없음';
    els.emptyState.hidden = state.items.length > 0;
    els.list.hidden = state.items.length === 0;
    els.list.textContent = '';
    for (const item of state.items) {
      const card = document.createElement('article');
      card.className = 'card' + (item.unseen ? ' unseen' : '');
      card.dataset.id = item.id;

      const thumb = document.createElement('div');
      thumb.className = 'thumb';
      thumb.dataset.act = 'view';
      const timg = document.createElement('img');
      timg.src = item.imageUrl; timg.alt = `${item.queueNo}번 접수표 미리보기`; timg.draggable = false;
      thumb.appendChild(timg);

      const main = document.createElement('div');
      main.className = 'card-main';

      const top = document.createElement('div');
      top.className = 'card-top';
      const qno = document.createElement('span'); qno.className = 'qno'; qno.textContent = `${item.queueNo}번`;
      const badge = document.createElement('span'); badge.className = 'badge' + (item.unseen ? ' unseen' : ''); badge.textContent = item.visitType || '접수';
      const time = document.createElement('span'); time.className = 'time'; time.textContent = fmtClock(item.ts);
      top.append(qno, badge);
      if (item.unseen) {
        const nb = document.createElement('span'); nb.className = 'badge unseen'; nb.textContent = 'NEW';
        top.appendChild(nb);
      }
      top.appendChild(time);

      const sub = document.createElement('div');
      sub.className = 'card-sub';
      sub.textContent = item.clinicName ? `${item.clinicName} · 접수 ${fmtTime(item.receivedAt)}` : `접수 ${fmtTime(item.receivedAt)}`;

      const actions = document.createElement('div');
      actions.className = 'card-actions';
      actions.append(
        mkBtn('view', '🔍 보기', 'btn ghost'),
        mkBtn('print', '🖨 인쇄', 'btn ghost'),
        mkBtn('done', '✅ 차트 입력 완료 · 삭제', 'btn danger'),
      );

      main.append(top, sub, actions);
      card.append(thumb, main);
      els.list.appendChild(card);
    }
  }
  function mkBtn(act, text, cls) {
    const b = document.createElement('button');
    b.type = 'button'; b.className = cls; b.dataset.act = act; b.textContent = text;
    return b;
  }

  function findItem(id) { return state.items.find((i) => i.id === id) || null; }

  function openModal(id, fresh) {
    const item = findItem(id);
    if (!item) return;
    state.modalId = id;
    item.unseen = false;
    els.modalTitle.textContent = (fresh ? '🔔 새 환자 접수' : '접수표') + ` · 대기번호 ${item.queueNo}번`;
    els.modalSub.textContent = [item.clinicName, item.visitType, '접수 ' + fmtTime(item.receivedAt)].filter(Boolean).join(' · ');
    els.modalImg.src = item.imageUrl;
    els.modal.hidden = false;
    renderAll();
    try { els.btnDone.focus({ preventScroll: true }); } catch { /* ignore */ }
  }
  function closeModal() {
    state.modalId = null;
    els.modal.hidden = true;
    els.modalImg.removeAttribute('src');
  }
  function deleteItem(id) {
    const idx = state.items.findIndex((i) => i.id === id);
    if (idx < 0) return;
    const [item] = state.items.splice(idx, 1);
    try { URL.revokeObjectURL(item.imageUrl); } catch { /* ignore */ }
    if (state.modalId === id) closeModal();
    if (state.viewerItemId === id) closeViewer();
    renderAll();
    toast(`대기번호 ${item.queueNo}번 접수표를 화면과 메모리에서 삭제했습니다.`, 'ok');
  }

  /* ───────────────── 확대 보기 ───────────────── */
  function openViewer(dataUrl, itemId) {
    state.viewerItemId = itemId || null;
    els.viewerImg.src = dataUrl;
    state.viewer.scale = 1; state.viewer.tx = 0; state.viewer.ty = 0; state.viewer.drag = null;
    applyViewer();
    els.viewer.hidden = false;
  }
  function closeViewer() {
    state.viewerItemId = null;
    els.viewer.hidden = true;
    els.viewerImg.removeAttribute('src');
    state.viewer.drag = null;
  }
  function applyViewer() {
    const v = state.viewer;
    els.viewerImg.style.transform = `translate(${v.tx}px, ${v.ty}px) scale(${v.scale})`;
    els.zoomLabel.textContent = Math.round(v.scale * 100) + '%';
  }
  function setZoom(next, originEvent) {
    const v = state.viewer;
    const prev = v.scale;
    const clamped = Math.min(6, Math.max(0.5, next));
    if (clamped === prev) return;
    if (originEvent && clamped > prev) {
      // 휠 위치 기준 확대 느낌: 약간의 보정
      v.tx -= (originEvent.clientX - window.innerWidth / 2) * (clamped - prev) * 0.25;
      v.ty -= (originEvent.clientY - window.innerHeight / 2) * (clamped - prev) * 0.25;
    }
    v.scale = clamped;
    if (v.scale <= 1) { v.tx = 0; v.ty = 0; }
    applyViewer();
  }
  function bindViewer() {
    els.zoomIn.addEventListener('click', () => setZoom(state.viewer.scale * 1.25));
    els.zoomOut.addEventListener('click', () => setZoom(state.viewer.scale / 1.25));
    els.zoomReset.addEventListener('click', () => { state.viewer.scale = 1; state.viewer.tx = 0; state.viewer.ty = 0; applyViewer(); });
    els.viewerClose.addEventListener('click', closeViewer);
    els.viewerStage.addEventListener('wheel', (e) => {
      e.preventDefault();
      setZoom(state.viewer.scale * (e.deltaY < 0 ? 1.15 : 1 / 1.15), e);
    }, { passive: false });
    els.viewerStage.addEventListener('pointerdown', (e) => {
      if (state.viewer.scale <= 1) return;
      state.viewer.drag = { x: e.clientX, y: e.clientY, tx: state.viewer.tx, ty: state.viewer.ty };
      els.viewerStage.classList.add('dragging');
      try { els.viewerStage.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    });
    els.viewerStage.addEventListener('pointermove', (e) => {
      const d = state.viewer.drag;
      if (!d) return;
      state.viewer.tx = d.tx + (e.clientX - d.x);
      state.viewer.ty = d.ty + (e.clientY - d.y);
      applyViewer();
    });
    const endDrag = () => { state.viewer.drag = null; els.viewerStage.classList.remove('dragging'); };
    els.viewerStage.addEventListener('pointerup', endDrag);
    els.viewerStage.addEventListener('pointercancel', endDrag);
    els.viewerImg.addEventListener('dblclick', () => setZoom(state.viewer.scale > 1 ? 1 : 2));
  }

  /* ───────────────── 일반 프린터 인쇄 ───────────────── */
  function printImage(dataUrl, title) {
    const frame = els.printFrame;
    try {
      const doc = frame.contentWindow.document;
      doc.open();
      doc.write('<!DOCTYPE html><html lang="ko"><head><meta charset="utf-8"><title>' + escapeHtml(title) + '</title>' +
        '<style>@page{margin:6mm}html,body{margin:0;padding:0;background:#fff}#pimg{display:block;width:100%;max-width:100%;height:auto}</style>' +
        '</head><body><img id="pimg" alt="접수표"></body></html>');
      doc.close();
      const img = doc.getElementById('pimg');
      img.onload = () => {
        setTimeout(() => {
          try {
            frame.contentWindow.focus();
            frame.contentWindow.print();
            window.__medipad.printCalls = (window.__medipad.printCalls || 0) + 1;
          } catch (e) { toast('인쇄 창을 열지 못했습니다: ' + (e && e.message || e), 'warn'); }
        }, 60);
      };
      img.src = dataUrl;
    } catch (e) {
      toast('인쇄를 준비하지 못했습니다: ' + (e && e.message || e), 'warn');
    }
  }

  /* ───────────────── 이벤트 바인딩 ───────────────── */
  function bindUi() {
    els.loginForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const code = els.code.value.trim();
      const pin = els.pin.value.trim();
      if (code.length < 4) { els.loginMsg.textContent = '병원 접속 코드를 확인해 주세요. (예: clinic-1234)'; els.code.focus(); return; }
      if (!/^[0-9]{4}$/.test(pin)) { els.loginMsg.textContent = '보안 PIN은 숫자 4자리입니다.'; els.pin.focus(); return; }
      els.startBtn.disabled = true;
      els.loginMsg.textContent = '암호 키를 준비하는 중…';
      els.loginMsg.classList.add('ok');
      try {
        ensureAudio();
        const codeNorm = normCode(code);
        const key = await deriveKey(codeNorm, pin);
        const base = await topicBaseFor(codeNorm);
        state.code = code; state.pin = pin; state.codeNorm = codeNorm; state.key = key;
        state.topicIntake = base + TOPIC_SUFFIX_INTAKE;
        state.topicAck = base + TOPIC_SUFFIX_ACK;
        state.items = []; state.seen = new Set(); state.processing = new Set(); state.decryptFails = 0; state.totalReceived = 0;
        if (els.remember.checked) saveCreds(code, pin); else clearCreds();
        showDesk();
        renderAll();
        connectBrokers();
        renderNotifyBtn();
        els.loginMsg.textContent = '';
        // 첫 입력에서 오디오 잠금 해제용 무음 재생
        try { if (state.audioCtx && state.audioCtx.state === 'suspended') state.audioCtx.resume(); } catch { /* ignore */ }
      } catch (err) {
        els.loginMsg.textContent = '시작하지 못했습니다: ' + (err && err.message || err);
      } finally {
        els.startBtn.disabled = false;
      }
    });

    els.soundBtn.addEventListener('click', () => {
      state.soundOn = !state.soundOn;
      els.soundBtn.textContent = state.soundOn ? '🔔 소리 켜짐' : '🔕 소리 꺼짐';
      els.soundBtn.classList.toggle('off', !state.soundOn);
      if (state.soundOn) playChime();
    });
    els.soundBtn.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); els.soundBtn.click(); } });

    els.notifyBtn.addEventListener('click', async () => {
      if (!('Notification' in window)) { toast('이 브라우저는 PC 알림을 지원하지 않습니다.', 'warn'); return; }
      try {
        const p = await Notification.requestPermission();
        renderNotifyBtn();
        if (p === 'granted') toast('PC 알림이 허용되었습니다.', 'ok');
        else toast('PC 알림이 허용되지 않았습니다. 브라우저 주소창의 알림 설정에서 허용할 수 있습니다.', 'warn');
      } catch (e) { toast('알림 권한 요청 실패: ' + (e && e.message || e), 'warn'); }
    });

    els.testBtn.addEventListener('click', () => { els.testBtn.textContent = '🔐 테스트 중…'; publishSelfTest(); });

    els.logoutBtn.addEventListener('click', () => {
      const ok = window.confirm('연결을 끊고 이 화면의 모든 접수 정보를 메모리에서 지웁니다.\n저장된 코드·PIN도 함께 삭제됩니다. 계속할까요?');
      if (!ok) return;
      teardownToLogin();
    });

    // 목록 카드 클릭 (위임)
    els.list.addEventListener('click', (e) => {
      const actEl = e.target.closest('[data-act]');
      const card = e.target.closest('.card');
      if (!card) return;
      const id = card.dataset.id;
      const item = findItem(id);
      if (!item) return;
      const act = actEl ? actEl.dataset.act : 'view';
      if (act === 'view') openModal(id, false);
      else if (act === 'print') printImage(item.imageDataUrl, `MediPad 접수표 ${item.queueNo}번`);
      else if (act === 'done') {
        const ok = window.confirm(`대기번호 ${item.queueNo}번 접수를 차트에 입력하셨습니까?\n확인을 누르면 이 화면과 메모리에서 즉시 삭제됩니다.`);
        if (ok) deleteItem(id);
      }
    });

    // 모달 버튼
    els.btnClose.addEventListener('click', closeModal);
    els.btnClose2.addEventListener('click', closeModal);
    els.modal.addEventListener('click', (e) => { if (e.target === els.modal) closeModal(); });
    els.btnZoom.addEventListener('click', () => {
      const item = findItem(state.modalId);
      if (item) openViewer(item.imageDataUrl, item.id);
    });
    els.btnPrint.addEventListener('click', () => {
      const item = findItem(state.modalId);
      if (item) printImage(item.imageDataUrl, `MediPad 접수표 ${item.queueNo}번`);
    });
    els.btnDone.addEventListener('click', () => {
      const item = findItem(state.modalId);
      if (!item) return;
      const ok = window.confirm(`대기번호 ${item.queueNo}번 접수를 차트에 입력하셨습니까?\n확인을 누르면 이 화면과 메모리에서 즉시 삭제됩니다.`);
      if (ok) deleteItem(item.id);
    });

    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (!els.viewer.hidden) closeViewer();
      else if (!els.modal.hidden) closeModal();
    });
  }

  function renderNotifyBtn() {
    try {
      if (!('Notification' in window)) { els.notifyBtn.textContent = '🔕 PC 알림 미지원'; els.notifyBtn.disabled = true; return; }
      const p = Notification.permission;
      els.notifyBtn.textContent = p === 'granted' ? '🔔 PC 알림 켜짐' : '🔕 알림 허용';
      els.notifyBtn.disabled = p === 'granted';
    } catch { /* ignore */ }
  }

  function teardownToLogin() {
    disconnectBrokers();
    closeModal();
    closeViewer();
    for (const item of state.items) { try { URL.revokeObjectURL(item.imageUrl); } catch { /* ignore */ } }
    state.items = []; state.seen = new Set(); state.processing = new Set();
    state.key = null; state.code = ''; state.pin = ''; state.codeNorm = ''; state.totalReceived = 0; state.decryptFails = 0;
    banners.clear(); paintBanner();
    clearCreds();
    els.code.value = ''; els.pin.value = ''; els.remember.checked = false;
    showLogin('로그아웃했습니다. 이 화면에 있던 접수 정보는 모두 삭제되었습니다.');
  }

  /* ───────────────── 시작 ───────────────── */
  function init() {
    bindUi();
    bindViewer();
    // QR/링크의 ?c=clinic-xxxx 로 코드 미리 채우기 (PIN은 절대 URL에 넣지 않음)
    try {
      const q = new URLSearchParams(location.search);
      const c = q.get('c');
      if (c && c.length <= 64) els.code.value = c;
    } catch { /* ignore */ }
    const saved = loadCreds();
    if (saved && typeof saved.code === 'string' && typeof saved.pin === 'string') {
      if (!els.code.value) els.code.value = saved.code;
      els.pin.value = saved.pin;
      els.remember.checked = true;
    }
    renderNotifyBtn();
    renderBrokers();
    // 테스트/디버깅용 읽기 전용 핸들 (환자 정보는 담지 않음)
    window.__medipad = {
      lastSoundAt: 0, lastNotificationAt: 0, printCalls: 0, notifyAttempts: 0, lastNotifyError: '',
      get ready() { return !!state.key; },
      get modalOpen() { return !els.modal.hidden; },
      get viewerOpen() { return !els.viewer.hidden; },
      get items() {
        return state.items.map((i) => ({
          id: i.id, queueNo: i.queueNo, clinicName: i.clinicName, visitType: i.visitType,
          ts: i.ts, receivedAt: i.receivedAt, unseen: i.unseen, imageUrl: i.imageUrl,
        }));
      },
      get brokers() {
        return Object.fromEntries([...state.brokers.entries()].map(([k, v]) => [k, v.status]));
      },
      get decryptFails() { return state.decryptFails; },
      get totalReceived() { return state.totalReceived; },
      get modalId() { return state.modalId; },
      get topicIntake() { return state.topicIntake; },
      version: '1.0.0',
    };
    els.code.focus();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
