/* ============================================================================
   ĐỀ TÀI B115: QUẢN LÝ & SỬ DỤNG HIỆU QUẢ NGUỒN NƯỚC NÔNG NGHIỆP THÔNG MINH
   Kiến trúc 4 trang chuyên biệt (Overview / Control / Analytics / Console)
   Giữ nguyên 100% giao thức EMQX Cloud WSS :8084 + Chế độ Mô phỏng kiểm thử
   ============================================================================ */
'use strict';

const STORAGE_SESSION_KEY = 'farmwater_b115_mqtt_session_v1';
const STORAGE_THEME_KEY   = 'farmwater_b115_theme_v1';
const NODE_STALE_TIMEOUT_MS = 90000;
const AI_CLASS_LABELS = ['AN_TOAN', 'CAN_THEO_DOI', 'CAN_CAP_NUOC', 'NGUY_HIEM_KHOA'];

function inferReservoirProfile(levelMin, tdsMax, turbMax) {
  if (levelMin === 40 && tdsMax === 500  && turbMax === 200) return 'Bể trữ rau màu';
  if (levelMin === 35 && tdsMax === 500  && turbMax === 300) return 'Ao cây ăn trái';
  if (levelMin === 30 && tdsMax === 1000 && turbMax === 400) return 'Ao lúa / hoa màu';
  return 'Ao / Bể chứa nước ngọt';
}

const ROUTE_META = {
  overview: {
    title: 'Tổng quan Ao / Bể nước ngọt',
    sub: 'Theo dõi mực nước, độ mặn, độ đục và biểu đồ thời gian thực.',
  },
  control: {
    title: 'Điều khiển & Khóa an toàn',
    sub: 'Vận hành bơm/van với 5 lớp khóa liên động và cấu hình ngưỡng ESP32-S3.',
  },
  analytics: {
    title: 'Phân tích AI & Lịch sử',
    sub: 'Edge AI ESP32-S3, xu hướng SQL Server 2022 & xuất CSV.',
  },
  console: {
    title: 'Kỹ thuật & Console gói tin JSON',
    sub: 'Giám sát kênh MQTT, Watchdog 90s và lọc nhật ký gói tin thời gian thực.',
  },
};

let currentRoute = 'overview';
let client = null;
let cfg = { host: '', port: 8084, user: '', pass: '', nodeId: 1 };
let activeThresholds = { levelMin: 35, tdsMax: 1000, turbMax: 300 };
let state = {
  pump: 0, valve: 0, auto: 0, gwOnline: false,
  highSalinity: false, highTurbidity: false, aiLock: false,
  waterFull: false, lowBatt: false, actuatorFault: false,
};

let sessionRows = [];
let consoleEntries = [];
let lastRawJson = '';
let lastTelemetryPacket = null;
let manualLogout = false;
let lastTelemetryRxMs = 0;
let gwOnlineSinceMs = 0;
let nodeStale = false;
let nodeWatchdogTimer = null;

let seriesVisible = { water: true, turb: true, tds: true };
let activeInspectIndex = -1;
let consoleFilter = 'all';
let consoleSearch = '';
let consolePaused = false;
let isSimulationMode = false;
let simTimer = null;
let simPaused = false;
let simScenario = 'normal';
let simMsgCounter = 0;
let simWaterLevel = 58;
let thresholdsDirty = false;
let pendingDialogResolve = null;
let lastDialogOpener = null;

const $ = (id) => document.getElementById(id);

const SVG_ICONS = {
  sun: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/></svg>',
  moon: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>',
  safe: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="m9 12 2 2 4-4"/></svg>',
  warn: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>',
  danger: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>',
};

function nowStr() {
  return new Date().toLocaleTimeString('vi-VN', { hour12: false });
}

function escapeCsvCell(val) {
  const s = String(val ?? '');
  if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

// ==================== 1. ĐỊNH TUYẾN 4 TRANG (HASH ROUTER) ====================
function navigateTo(route, updateHash = true) {
  const target = ROUTE_META[route] ? route : 'overview';
  currentRoute = target;

  Object.keys(ROUTE_META).forEach((key) => {
    const panel = $(`page-${key}`);
    if (panel) panel.hidden = key !== target;
  });

  document.querySelectorAll('[data-route]').forEach((btn) => {
    if (btn.dataset.route === target) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  });

  const meta = ROUTE_META[target];
  $('pageHeading').textContent = meta.title;
  $('pageSubheading').textContent = meta.sub;
  $('btnQuickGoControl').hidden = target === 'control';

  if (updateHash && window.location.hash !== `#${target}`) {
    history.pushState(null, '', `#${target}`);
  }

  window.scrollTo({ top: 0, behavior: 'auto' });
  if (target === 'overview') {
    requestAnimationFrame(drawChart);
  }
  if (target === 'console' && !consolePaused) {
    const box = $('consoleBox');
    if (box) box.scrollTop = box.scrollHeight;
  }
}

function syncRouteFromHash() {
  const h = (window.location.hash || '').replace(/^#/, '');
  navigateTo(ROUTE_META[h] ? h : 'overview', false);
}

// ==================== 2. THEME SÁNG / TỐI ====================
function applyTheme(theme) {
  const isLight = theme === 'light';
  document.documentElement.setAttribute('data-theme', isLight ? 'light' : 'dark');
  const metaTheme = $('metaThemeColor');
  if (metaTheme) metaTheme.setAttribute('content', isLight ? '#f4f6fa' : '#0b0f17');
  try { localStorage.setItem(STORAGE_THEME_KEY, isLight ? 'light' : 'dark'); } catch (e) {}

  const nextLabel = isLight ? 'Tối' : 'Sáng';
  const nextAria = isLight ? 'Chuyển sang giao diện Tối' : 'Chuyển sang giao diện Sáng';
  const nextSvg = isLight ? SVG_ICONS.moon : SVG_ICONS.sun;

  ['btnThemeLogin', 'btnThemeApp'].forEach((id) => {
    const btn = $(id);
    if (!btn) return;
    btn.setAttribute('aria-label', nextAria);
    const ico = btn.querySelector('.theme-icon');
    const lbl = btn.querySelector('.theme-label');
    if (ico) ico.innerHTML = nextSvg;
    if (lbl) lbl.textContent = nextLabel;
  });

  drawChart();
}

function toggleTheme() {
  const cur = document.documentElement.getAttribute('data-theme');
  applyTheme(cur === 'light' ? 'dark' : 'light');
}

function initTheme() {
  const cur = document.documentElement.getAttribute('data-theme') || 'dark';
  applyTheme(cur);
}

// ==================== 3. DIALOG XÁC NHẬN & TOAST ====================
function openConfirmDialog({ title, description, confirmLabel, cancelLabel = 'Giữ nguyên', tone = 'warn' }) {
  const dialog = $('confirmDialog');
  if (!dialog || typeof dialog.showModal !== 'function') {
    return Promise.resolve(window.confirm(description));
  }
  lastDialogOpener = document.activeElement;
  $('confirmDialogTitle').textContent = title;
  $('confirmDialogDesc').textContent = description;
  $('btnDialogCancel').textContent = cancelLabel;
  const confirmBtn = $('btnDialogConfirm');
  confirmBtn.textContent = confirmLabel;
  confirmBtn.className = tone === 'danger' ? 'btn btn-red' : 'btn btn-primary';
  $('confirmDialogIcon').className = tone === 'danger' ? 'modal-ico is-danger' : 'modal-ico';

  return new Promise((resolve) => {
    pendingDialogResolve = resolve;
    dialog.showModal();
    $('btnDialogCancel').focus();
  });
}

function closeConfirmDialog(confirmed) {
  const dialog = $('confirmDialog');
  if (dialog && dialog.open) dialog.close();
  const res = pendingDialogResolve;
  pendingDialogResolve = null;
  if (lastDialogOpener && typeof lastDialogOpener.focus === 'function') lastDialogOpener.focus();
  if (res) res(confirmed);
}

function showToast(message, tone = 'ok') {
  const region = $('toastRegion');
  if (!region) return;
  const el = document.createElement('div');
  el.className = `toast toast-${tone}`;
  el.textContent = message;
  region.appendChild(el);
  setTimeout(() => el.remove(), 4000);
}

function showCtrlAlert(message) {
  const box = $('ctrlAlert');
  const msg = $('ctrlAlertMsg');
  if (!box || !msg) return;
  msg.textContent = message;
  box.hidden = false;
}

function hideCtrlAlert() {
  const box = $('ctrlAlert');
  if (box) box.hidden = true;
}

// ==================== 4. PHIÊN ĐĂNG NHẬP ====================
function saveSession(sessionObj, remember) {
  clearSavedSession();
  const str = JSON.stringify(sessionObj);
  try {
    if (remember) localStorage.setItem(STORAGE_SESSION_KEY, str);
    else sessionStorage.setItem(STORAGE_SESSION_KEY, str);
  } catch (e) {}
}

function loadSavedSession() {
  try {
    const raw = localStorage.getItem(STORAGE_SESSION_KEY) || sessionStorage.getItem(STORAGE_SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && parsed.host && parsed.user && parsed.pass) return parsed;
  } catch (e) {
    clearSavedSession();
  }
  return null;
}

function clearSavedSession() {
  try {
    localStorage.removeItem(STORAGE_SESSION_KEY);
    sessionStorage.removeItem(STORAGE_SESSION_KEY);
  } catch (e) {}
}

// ==================== 5. CONSOLE & LỌC ====================
function renderConsole() {
  const box = $('consoleBox');
  if (!box) return;
  const query = consoleSearch.trim().toLowerCase();
  const filtered = consoleEntries.filter((entry) => {
    if (consoleFilter !== 'all' && entry.cls !== consoleFilter) return false;
    if (query && !entry.text.toLowerCase().includes(query)) return false;
    return true;
  });

  box.innerHTML = '';
  if (filtered.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'console-empty';
    empty.textContent = consoleEntries.length === 0
      ? 'Chưa có gói tin kỹ thuật nào được ghi nhận.'
      : 'Không có gói tin nào khớp bộ lọc hiện tại.';
    box.appendChild(empty);
    return;
  }

  const frag = document.createDocumentFragment();
  for (const entry of filtered) {
    const div = document.createElement('div');
    div.className = `console-line ${entry.cls}`;
    div.textContent = `[${entry.time}] ${entry.text}`;
    frag.appendChild(div);
  }
  box.appendChild(frag);
  if (!consolePaused) box.scrollTop = box.scrollHeight;
}

function appendConsole(cls, text) {
  const entry = { cls, text, time: nowStr() };
  consoleEntries.push(entry);
  if (consoleEntries.length > 300) consoleEntries.shift();

  const box = $('consoleBox');
  if (!box) return;
  const query = consoleSearch.trim().toLowerCase();
  const matchesFilter = (consoleFilter === 'all' || cls === consoleFilter)
    && (!query || text.toLowerCase().includes(query));
  if (!matchesFilter) return;

  const empty = box.querySelector('.console-empty');
  if (empty) empty.remove();

  const div = document.createElement('div');
  div.className = `console-line ${cls}`;
  div.textContent = `[${entry.time}] ${entry.text}`;
  box.appendChild(div);
  while (box.children.length > 300) box.removeChild(box.firstChild);
  if (!consolePaused) box.scrollTop = box.scrollHeight;
}

function clearConsole() {
  consoleEntries = [];
  renderConsole();
  showToast('Đã làm sạch nhật ký Console.', 'info');
}

function copyLastJson() {
  if (!lastRawJson) {
    showToast('Chưa có gói tin JSON nào để sao chép.', 'info');
    return;
  }
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(lastRawJson).then(() => {
      appendConsole('log-sys', 'Đã sao chép gói JSON mới nhất vào Clipboard.');
      showToast('Đã sao chép gói JSON mới nhất vào Clipboard.');
    }).catch(() => {
      showToast('Không truy cập được Clipboard tự động — hãy copy trực tiếp từ Console.', 'info');
    });
  }
}

// ==================== 6. TRẠNG THÁI & KHÓA LIÊN ĐỘNG ====================
function setBanner(type, title, text) {
  const el = $('healthBanner');
  if (!el) return;
  el.className = `banner banner-${type}`;
  $('healthBannerIcon').innerHTML = SVG_ICONS[type] || SVG_ICONS.warn;
  $('healthBannerTitle').textContent = title;
  $('healthBannerText').textContent = text;
}

function setBrokerPill(type, text) {
  $('pillBroker').className = `pill pill-${type}`;
  $('pillBrokerText').textContent = text;
}

function setGatewayPill(type, text) {
  $('pillGateway').className = `pill pill-${type}`;
  $('pillGatewayText').textContent = text;
}

function updateInterlockCards() {
  const setTile = (cardId, descId, level, desc) => {
    const card = $(cardId);
    const d = $(descId);
    if (card) card.className = `ilk-tile ilk-${level}`;
    if (d) d.textContent = desc;
  };

  setTile('ilkCardSalinity',  'ilkDescSalinity',  state.highSalinity  ? 'lock' : 'neutral', state.highSalinity  ? 'ĐANG KHÓA: Vượt ngưỡng mặn' : 'Đạt chuẩn nước ngọt');
  setTile('ilkCardTurbidity', 'ilkDescTurbidity', state.highTurbidity ? 'lock' : 'neutral', state.highTurbidity ? 'ĐANG KHÓA: Nước quá đục' : 'Nước trong, cho phép bơm');
  setTile('ilkCardAi',        'ilkDescAi',        state.aiLock        ? 'lock' : 'neutral', state.aiLock        ? 'ĐANG KHÓA: Rủi ro tổ hợp AI' : 'Không có rủi ro tổ hợp');
  setTile('ilkCardOverflow',  'ilkDescOverflow',  state.waterFull     ? 'warn' : 'neutral', state.waterFull     ? 'ĐANG KHÓA: Bể đã đầy tràn' : 'Còn dung tích chứa');
  setTile('ilkCardBattery',   'ilkDescBattery',   state.lowBatt       ? 'warn' : 'neutral', state.lowBatt       ? 'CẢNH BÁO: Pin 3S yếu < 9.9V' : 'Điện áp nguồn ổn định');

  const locked = state.highSalinity || state.highTurbidity || state.aiLock || state.waterFull || state.lowBatt || state.actuatorFault;
  $('navBadgeLock').hidden = !locked;
  const bnavDot = $('bnavBadgeLock');
  if (bnavDot) bnavDot.hidden = !locked;
  const pill = $('interlockOverallPill');
  if (pill) {
    pill.className = locked ? 'pill pill-err' : 'pill pill-ok';
    pill.textContent = locked ? 'Đang kích hoạt khóa bảo vệ' : 'Sẵn sàng vận hành';
  }
}

// ==================== 7. VALIDATION FORM ====================
function setFieldError(inputId, errId, msg) {
  const inp = $(inputId);
  const err = $(errId);
  if (!inp || !err) return;
  if (msg) {
    inp.setAttribute('aria-invalid', 'true');
    err.textContent = msg;
    err.hidden = false;
  } else {
    inp.removeAttribute('aria-invalid');
    err.textContent = '';
    err.hidden = true;
  }
}

function clearLoginErrors() {
  ['inHost', 'inPort', 'inUser', 'inNode', 'inPass'].forEach((id, idx) => {
    setFieldError(id, ['errHost', 'errPort', 'errUser', 'errNode', 'errPass'][idx], '');
  });
  $('loginErrorSummary').hidden = true;
  $('loginErrorList').innerHTML = '';
}

function validateLoginField(id) {
  const val = $(id).value.trim();
  if (id === 'inHost') {
    if (!val) return 'Nhập địa chỉ máy chủ EMQX Cloud Host.';
    if (/\s/.test(val)) return 'Địa chỉ Host không được chứa khoảng trắng.';
  }
  if (id === 'inPort') {
    const n = Number(val);
    if (!val || !Number.isInteger(n) || n < 1 || n > 65535) return 'Cổng WSS phải từ 1 đến 65535 (mặc định 8084).';
  }
  if (id === 'inUser' && !val) return 'Nhập tên tài khoản kỹ thuật (Username).';
  if (id === 'inNode') {
    const n = Number(val);
    if (!val || !Number.isInteger(n) || n < 1 || n > 999) return 'Mã trạm (Node) phải là số nguyên từ 1 đến 999.';
  }
  if (id === 'inPass' && !$(id).value) return 'Nhập mật khẩu Cloud MQTT của tài khoản kỹ thuật.';
  return '';
}

function showLoginSummary(title, errors) {
  const summary = $('loginErrorSummary');
  const list = $('loginErrorList');
  $('loginErrorSummaryTitle').textContent = title;
  list.innerHTML = '';
  for (const item of errors) {
    const li = document.createElement('li');
    if (item.inputId) {
      const a = document.createElement('a');
      a.href = `#${item.inputId}`;
      a.textContent = item.message;
      a.addEventListener('click', (e) => { e.preventDefault(); $(item.inputId).focus(); });
      li.appendChild(a);
    } else {
      li.textContent = item.message;
    }
    list.appendChild(li);
  }
  summary.hidden = false;
  summary.focus();
}

function resetConnectButton() {
  const btn = $('btnConnect');
  if (!btn) return;
  btn.disabled = false;
  btn.removeAttribute('aria-busy');
  $('btnConnectLabel').textContent = 'Kết nối tới trang trại (WSS TLS)';
}

// ==================== 8. WATCHDOG & KẾT NỐI EMQX CLOUD ====================
function checkNodeLinkHealth() {
  if (!state.gwOnline || isSimulationMode) return;
  const refMs = Math.max(lastTelemetryRxMs, gwOnlineSinceMs);
  if (refMs <= 0) return;
  if (Date.now() - refMs > NODE_STALE_TIMEOUT_MS && !nodeStale) {
    nodeStale = true;
    setGatewayPill('warn', 'Node MẤT SÓNG');
    setBanner('danger', 'Mất tín hiệu từ Node ESP32-S3 (>90 giây)', 'Gateway vẫn có Wi-Fi, kiểm tra nguồn Pin 3S hoặc anten sóng LoRa 433 MHz ngoài ao.');
    appendConsole('log-err', 'WATCHDOG: Quá 90s không nhận gói LoRa từ Node ESP32-S3.');
  }
}

function startNodeWatchdog() {
  stopNodeWatchdog();
  nodeWatchdogTimer = setInterval(checkNodeLinkHealth, 5000);
}

function stopNodeWatchdog() {
  if (nodeWatchdogTimer) { clearInterval(nodeWatchdogTimer); nodeWatchdogTimer = null; }
}

function openDashboardView(brokerMeta, nodeId, isSim) {
  isSimulationMode = isSim;
  $('loginView').hidden = true;
  $('appView').hidden = false;
  $('hdrBrokerInfo').textContent = brokerMeta;
  $('sideNodeId').textContent = `Node #${nodeId}`;
  $('techTopicTel').textContent = `farm/node${nodeId}/telemetry`;
  $('techTopicCmd').textContent = `farm/node${nodeId}/command`;
  if ($('techTopicCfg')) $('techTopicCfg').textContent = `farm/node${nodeId}/config`;
  if ($('techTopicTrend')) $('techTopicTrend').textContent = `farm/node${nodeId}/trend`;

  $('btnSimToggleDrawer').hidden = !isSim;
  $('simDrawer').hidden = true;
  $('btnSimToggleDrawer').setAttribute('aria-expanded', 'false');

  document.querySelectorAll('.logout-text').forEach((el) => {
    el.textContent = isSim ? 'Thoát mô phỏng' : 'Đăng xuất';
  });
  const topLogout = $('btnLogoutTop');
  if (topLogout) topLogout.setAttribute('aria-label', isSim ? 'Thoát chế độ mô phỏng' : 'Đăng xuất');

  syncRouteFromHash();
  $('mainContent').focus();
}

function connectCloud(autoCfg = null) {
  if (!autoCfg) {
    const fieldMap = [['inHost', 'errHost'], ['inPort', 'errPort'], ['inUser', 'errUser'], ['inNode', 'errNode'], ['inPass', 'errPass']];
    const errors = [];
    for (const [inId, errId] of fieldMap) {
      const msg = validateLoginField(inId);
      setFieldError(inId, errId, msg);
      if (msg) errors.push({ inputId: inId, message: msg });
    }
    if (errors.length > 0) {
      showLoginSummary('Vui lòng kiểm tra lại thông tin đăng nhập:', errors);
      return;
    }
  }

  if (typeof window.mqtt === 'undefined') {
    showLoginSummary('Thư viện MQTT chưa sẵn sàng', [
      { message: 'Không tải được thư viện MQTT.js từ CDN. Hãy kiểm tra Internet hoặc dùng Chế độ Mô phỏng.' },
    ]);
    return;
  }

  const host   = autoCfg ? autoCfg.host   : $('inHost').value.trim();
  const port   = autoCfg ? autoCfg.port   : (Number($('inPort').value.trim()) || 8084);
  const user   = autoCfg ? autoCfg.user   : $('inUser').value.trim();
  const pass   = autoCfg ? autoCfg.pass   : $('inPass').value;
  const nodeId = autoCfg ? autoCfg.nodeId : Math.max(1, Number($('inNode').value.trim()) || 1);
  const remember = autoCfg ? Boolean(localStorage.getItem(STORAGE_SESSION_KEY)) : $('chkRemember').checked;

  manualLogout = false;
  clearLoginErrors();
  const btn = $('btnConnect');
  btn.disabled = true;
  btn.setAttribute('aria-busy', 'true');
  $('btnConnectLabel').textContent = autoCfg ? 'Đang khôi phục phiên...' : 'Đang kết nối EMQX Cloud...';

  cfg = { host, port, user, pass, nodeId };
  const wsUrl = `wss://${host}:${port}/mqtt`;

  try {
    if (client) { client.end(true); client = null; }
    client = window.mqtt.connect(wsUrl, {
      clientId: 'FarmTechWeb_' + Math.floor(Math.random() * 100000),
      username: user,
      password: pass,
      clean: true,
      connectTimeout: 8000,
      reconnectPeriod: 4000,
    });

    let openedApp = false;
    const topicTelemetry = `farm/node${nodeId}/telemetry`;
    const topicStatus    = 'farm/gateway/status';
    const topicTrend     = `farm/node${nodeId}/trend`;
    const topicConfig    = `farm/node${nodeId}/config`;

    client.on('connect', () => {
      if (manualLogout) return;
      if (!openedApp) {
        openedApp = true;
        saveSession(cfg, remember);
        openDashboardView(`${wsUrl} • User: ${user} • Node #${nodeId}`, nodeId, false);
      }
      setBrokerPill('ok', 'Cloud: Đã nối');
      startNodeWatchdog();
      client.subscribe([topicTelemetry, topicStatus, topicTrend, topicConfig], { qos: 0 });
      appendConsole('log-sys', `CONNECTED ${wsUrl} -> Subscribed ${topicTelemetry}, ${topicStatus}, ${topicTrend}, ${topicConfig}`);
    });

    client.on('error', (err) => {
      appendConsole('log-err', `MQTT ERROR: ${err.message}`);
      if (!openedApp) {
        if (autoCfg) clearSavedSession();
        showLoginSummary('Không kết nối được tới EMQX Cloud', [
          { inputId: 'inPass', message: `Kiểm tra lại mật khẩu tài khoản ${user} hoặc mạng Internet (${err.message}).` },
        ]);
        resetConnectButton();
        if (client) { client.end(true); client = null; }
      }
    });

    client.on('close', () => {
      if (manualLogout) return;
      state.gwOnline = false;
      gwOnlineSinceMs = 0;
      nodeStale = false;
      stopNodeWatchdog();
      setBrokerPill('warn', 'Đang nối lại...');
      setGatewayPill('warn', 'Gateway: Chờ');
    });

    client.on('message', (topic, payload) => {
      const raw = payload.toString('utf8').trim();
      if (topic === topicConfig) {
        try {
          if (!raw) return;
          const c = JSON.parse(raw);
          if (c.node_id !== undefined && Number(c.node_id) !== cfg.nodeId) return;
          if (c.level_min >= 10 && c.level_min <= 75) { activeThresholds.levelMin = Math.round(Number(c.level_min)); $('cfgLevelMin').value = activeThresholds.levelMin; }
          if (c.tds_max >= 200 && c.tds_max <= 5000)  { activeThresholds.tdsMax = Math.round(Number(c.tds_max)); $('cfgTdsMax').value = activeThresholds.tdsMax; }
          if (c.turb_max >= 50 && c.turb_max <= 2000) { activeThresholds.turbMax = Math.round(Number(c.turb_max)); $('cfgTurbMax').value = activeThresholds.turbMax; }
          syncThresholdLabels();
          setThresholdsDirty(false);
          if (lastTelemetryPacket) handleTelemetry(lastTelemetryPacket, false);
          appendConsole('log-sys', `CONFIG SYNC [${topic}] lvlMin=${activeThresholds.levelMin}% | tdsMax=${activeThresholds.tdsMax}ppm | turbMax=${activeThresholds.turbMax}NTU`);
        } catch (e) { appendConsole('log-err', `Lỗi parse Config JSON: ${e.message}`); }
        return;
      }

      if (topic === topicStatus) {
        const online = raw.toLowerCase() === 'online';
        state.gwOnline = online;
        if (online) {
          if (gwOnlineSinceMs === 0) gwOnlineSinceMs = Date.now();
          setGatewayPill(nodeStale ? 'warn' : 'ok', nodeStale ? 'Node MẤT SÓNG' : 'Gateway: ONLINE');
        } else {
          gwOnlineSinceMs = 0;
          nodeStale = false;
          setGatewayPill('err', 'Gateway: OFFLINE');
          setBanner('danger', 'Gateway ESP8266 vừa mất kết nối (OFFLINE)', 'Kiểm tra nguồn USB 5V hoặc kết nối Wi-Fi nhà vườn.');
        }
        appendConsole('log-sys', `LWT [${topic}] -> ${raw.toUpperCase()}`);
        return;
      }

      if (topic === topicTrend) {
        try { handleLongTermTrend(JSON.parse(raw)); }
        catch (e) { appendConsole('log-err', `Lỗi parse Trend JSON: ${e.message}`); }
        return;
      }

      if (topic === topicTelemetry) {
        lastRawJson = raw;
        appendConsole('log-rx', `RX [${topic}] ${raw}`);
        try { handleTelemetry(JSON.parse(raw)); }
        catch (e) { appendConsole('log-err', `Lỗi parse Telemetry JSON: ${e.message}`); }
      }
    });
  } catch (e) {
    showLoginSummary('Lỗi khởi tạo kết nối MQTT', [{ message: e.message }]);
    resetConnectButton();
  }
}

async function logout() {
  if (!isSimulationMode) {
    const ok = await openConfirmDialog({
      title: 'Đăng xuất khỏi Cổng kỹ thuật?',
      description: 'Phiên đăng nhập EMQX Cloud đã lưu trên trình duyệt này sẽ bị xóa và kết nối tới trạm sẽ ngắt.',
      confirmLabel: 'Đăng xuất & Xóa phiên',
      cancelLabel: 'Ở lại bảng điều khiển',
      tone: 'danger',
    });
    if (!ok) return;
  }

  manualLogout = true;
  stopNodeWatchdog();
  stopSimulation();
  if (!isSimulationMode) clearSavedSession();
  if (client) { client.end(true); client = null; }

  resetRuntimeState();
  $('appView').hidden = true;
  $('loginView').hidden = false;
  if (!isSimulationMode) $('inPass').value = '';
  clearLoginErrors();
  resetConnectButton();
  $('inPass').focus();
}

function resetRuntimeState() {
  sessionRows = [];
  consoleEntries = [];
  lastRawJson = '';
  lastTelemetryPacket = null;
  lastTelemetryRxMs = 0;
  gwOnlineSinceMs = 0;
  nodeStale = false;
  activeInspectIndex = -1;
  activeThresholds = { levelMin: 35, tdsMax: 1000, turbMax: 300 };
  $('cfgLevelMin').value = 35;
  $('cfgTdsMax').value = 1000;
  $('cfgTurbMax').value = 300;
  syncThresholdLabels();
  setThresholdsDirty(false);
  hideCtrlAlert();
  state = {
    pump: 0, valve: 0, auto: 0, gwOnline: false,
    highSalinity: false, highTurbidity: false, aiLock: false,
    waterFull: false, lowBatt: false, actuatorFault: false,
  };

  // Xóa sạch dữ liệu KPI / Edge AI / AI Tầng 2 cũ để không bị lưu bóng sau khi thoát Mô phỏng hoặc Đăng xuất
  setBanner('warn', 'Đang chờ tín hiệu từ trạm đo', 'Đã kết nối Cloud MQTT — Đang chờ gói tin đầu tiên từ Gateway ESP8266...');
  $('pillMsg').textContent = 'Gói #0';
  $('navBadgeMsg').textContent = '0';
  $('sideRunMode').textContent = 'Chờ cập nhật';
  $('sideActuator').textContent = 'TẮT / ĐÓNG';
  $('txtLastUpdate').textContent = 'Cập nhật cuối: --:--:--';
  $('txtLastUpdateTop').textContent = 'Cập nhật: --:--:--';
  $('txtSampleCount').textContent = 'Số mẫu phiên này: 0';

  $('vWater').textContent = '--%';
  $('vWater').style.color = '';
  $('mWater').style.width = '0%';
  $('pbWater').setAttribute('aria-valuenow', '0');
  $('sWater').textContent = 'Chờ số liệu siêu âm & xu hướng';
  updateTankGauge(0, '--text-muted');

  $('vTds').textContent = '--‰';
  $('vTds').style.color = '';
  $('badgeTds').className = 'status-tag tag-neutral';
  $('badgeTds').textContent = 'Chờ mẫu';
  $('sTds').textContent = '0 ppm • Chờ tín hiệu cảm biến';

  $('vTurb').textContent = '-- NTU';
  $('vTurb').style.color = '';
  $('badgeTurb').className = 'status-tag tag-neutral';
  $('badgeTurb').textContent = 'Chờ mẫu';
  $('sTurb').textContent = `Ngưỡng khóa đục: ${activeThresholds.turbMax} NTU`;

  $('vBatt').textContent = '-- V';
  $('vBatt').style.color = '';
  $('mBatt').style.width = '0%';
  $('pbBatt').setAttribute('aria-valuenow', '0');
  $('sBatt').textContent = 'Cảnh báo yếu < 9.9V';

  $('vRssi').textContent = '-- dBm';
  updateSignalBars(0);
  $('sRssi').textContent = 'SNR: -- dB • Chưa rõ chất lượng';

  $('tagPump').textContent = 'Bơm: TẮT';
  $('tagValve').textContent = 'Van: ĐÓNG';
  $('tagPump').className = 'act-chip act-off';
  $('tagValve').className = 'act-chip act-off';
  $('sActuator').textContent = 'Chế độ: Chờ cập nhật';

  $('ctxWater').textContent = '--%';
  $('ctxTds').textContent = '-- ppm';
  $('ctxTurb').textContent = '-- NTU';
  $('ctxActuator').textContent = 'Bơm TẮT • Van ĐÓNG';

  const autoBtn = $('btnToggleAuto');
  autoBtn.setAttribute('aria-pressed', 'false');
  autoBtn.textContent = 'Chế độ: TỰ ĐỘNG (Bấm để tắt)';

  $('edgeAiBadge').className = 'status-tag tag-neutral';
  $('edgeAiBadge').textContent = 'Chờ tín hiệu';
  $('edgeAiLabel').textContent = '--';
  $('edgeAiConf').textContent = '--%';
  $('mEdgeAi').style.width = '0%';
  $('pbEdgeAi').setAttribute('aria-valuenow', '0');
  $('edgeAiNote').textContent = 'Đang chờ dữ liệu phân loại từ gói tin Telemetry.';

  $('trendModeBadge').className = 'pill';
  $('trendModeBadge').textContent = 'Chờ máy chủ SQL đồng bộ...';
  $('trendCompareLabel').textContent = 'Chạy node server.js để máy chủ SQL Server 2022 tự phân tích so sánh cùng khung giờ nhiều ngày và đẩy xu hướng lên Cloud.';
  $('tTdsVal').textContent = '--';
  $('tTdsVal').style.color = '';
  $('tTdsSub').textContent = 'So sánh kỳ này vs kỳ đối chiếu';
  $('tTurbVal').textContent = '--';
  $('tTurbVal').style.color = '';
  $('tTurbSub').textContent = 'So sánh kỳ này vs kỳ đối chiếu';
  $('tWaterVal').textContent = '--';
  $('tWaterVal').style.color = '';
  $('tWaterSub').textContent = 'So sánh kỳ này vs kỳ đối chiếu';
  $('trendBestHour').hidden = true;
  $('trendBestHour').textContent = '';
  $('trendRecText').textContent = 'Chờ dữ liệu phân tích xu hướng dài hạn từ SQL Server 2022...';

  updateInterlockCards();
  renderConsole();
  renderDataTablesAndStats();
}

// ==================== 9. CẬP NHẬT DỮ LIỆU CẢM BIẾN & 4 TRANG ====================
function trendDisplay(t) {
  if (t > 0) return 'Đang dâng';
  if (t < 0) return 'Đang hạ';
  return 'Ổn định';
}

function syncThresholdLabels() {
  $('sTdsLimit').textContent = `Khóa ≥ ${activeThresholds.tdsMax} ppm`;
  $('sTurbLimit').textContent = `Khóa ≥ ${activeThresholds.turbMax} NTU`;
  $('legendThreshText').textContent = `Ngưỡng bơm (${activeThresholds.levelMin}%)`;
  updateTankThresholdLine();
  drawChart();
}

function updateTankGauge(waterPct, colorVar) {
  const clamped = Math.max(0, Math.min(100, waterPct));
  const fillH = (48 * clamped) / 100;
  const fillY = 53 - fillH;
  const rect = $('tankWaterRect');
  if (rect) {
    rect.setAttribute('y', fillY.toFixed(1));
    rect.setAttribute('height', fillH.toFixed(1));
    rect.style.fill = `var(${colorVar})`;
  }
  updateTankThresholdLine();
}

function updateTankThresholdLine() {
  const line = $('tankThresholdLine');
  if (!line) return;
  const clamped = Math.max(10, Math.min(95, activeThresholds.levelMin));
  const y = 53 - (48 * clamped) / 100;
  line.setAttribute('y1', y.toFixed(1));
  line.setAttribute('y2', y.toFixed(1));
}

function updateSignalBars(rssi) {
  const bars = $('signalBars').querySelectorAll('.sbar');
  let activeCount = 0;
  let cls = 'active-ok';
  if (rssi !== 0) {
    if (rssi > -75) { activeCount = 4; cls = 'active-ok'; }
    else if (rssi > -88) { activeCount = 3; cls = 'active-ok'; }
    else if (rssi > -105) { activeCount = 2; cls = 'active-warn'; }
    else { activeCount = 1; cls = 'active-err'; }
  }
  bars.forEach((bar, i) => { bar.className = i < activeCount ? `sbar ${cls}` : 'sbar'; });
}

function handleTelemetry(d, recordRow = true) {
  const waterPct = Number(d.water_pct ?? d.soil_pct ?? 0);
  const distCm   = Number(d.distance_cm ?? 0);
  const levelCm  = Number(d.water_level_cm ?? 0);
  const trend    = Number(d.level_trend ?? 0);
  const tds      = Number(d.tds_ppm ?? 0);
  const ppt      = (tds / 1000).toFixed(2);
  const turb     = Number(d.turbidity_ntu ?? 0);
  const batt     = Number(d.batt_v ?? 0);
  const rssi     = Number(d.rssi ?? 0);
  const snr      = Number(d.snr ?? 0);
  const msg      = Number(d.msg ?? 0);
  const labelIdx = d.ai_label !== undefined ? AI_CLASS_LABELS.indexOf(String(d.ai_label)) : -1;
  const aiClass  = d.ai_class !== undefined
    ? Math.max(0, Math.min(3, Math.round(Number(d.ai_class))))
    : (labelIdx >= 0 ? labelIdx : null);
  const aiLabel  = d.ai_label || (aiClass !== null && AI_CLASS_LABELS[aiClass] ? AI_CLASS_LABELS[aiClass] : 'AN_TOAN');
  const aiConf   = Number(d.ai_conf ?? 0);
  const aiTag    = aiLabel ? ` • Edge AI: ${aiLabel} (${aiConf}%)` : '';

  if (recordRow) {
    lastTelemetryPacket = { ...d };
    state.gwOnline = true;
    lastTelemetryRxMs = Date.now();
    if (gwOnlineSinceMs === 0) gwOnlineSinceMs = lastTelemetryRxMs;
    nodeStale = false;
  }
  state.pump = d.pump ? 1 : 0;
  state.valve = d.valve ? 1 : 0;
  state.auto = (d.auto || d.auto_mode) ? 1 : 0;

  const hasUltrasonic = distCm > 0;
  const levelMin  = activeThresholds.levelMin;
  const tdsLimit  = activeThresholds.tdsMax;
  const turbLimit = activeThresholds.turbMax;

  const highSalinity  = (d.high_salinity  !== undefined) ? Boolean(d.high_salinity)  : (tds >= tdsLimit);
  const highTurbidity = (d.high_turbidity !== undefined) ? Boolean(d.high_turbidity) : (turb >= turbLimit);
  const waterLow      = (d.water_low      !== undefined) ? Boolean(d.water_low)      : (hasUltrasonic && waterPct <= 15);
  const waterFull     = (d.water_full     !== undefined) ? Boolean(d.water_full)     : (hasUltrasonic && waterPct >= 95);
  const lowBatt       = (d.low_batt       !== undefined) ? Boolean(d.low_batt)       : (batt >= 5.0 && batt < 9.9);
  const actuatorFault = Boolean(d.actuator_fault);
  const aiLock        = (aiClass === 3 && aiConf >= 80);

  state.highSalinity  = highSalinity;
  state.highTurbidity = highTurbidity;
  state.aiLock        = aiLock;
  state.waterFull     = waterFull;
  state.lowBatt       = lowBatt;
  state.actuatorFault = actuatorFault;

  if (recordRow) {
    setGatewayPill('ok', 'Gateway: ONLINE');
    $('pillMsg').textContent = `Gói #${msg}`;
    $('navBadgeMsg').textContent = String(msg);
  }
  $('sideRunMode').textContent = state.auto ? 'Tự động' : 'Bằng tay';
  $('sideActuator').textContent = `${state.pump ? 'BẬT' : 'TẮT'} / ${state.valve ? 'MỞ' : 'ĐÓNG'}`;
  updateInterlockCards();

  // Trang 1 KPIs (Quiet-when-normal: số sạch trắng/xanh nước, chỉ bật màu cảnh báo khi lệch chuẩn)
  if (hasUltrasonic) {
    const colorVar = waterLow ? '--color-danger' : (waterPct < levelMin ? '--color-warn' : '--color-water');
    $('vWater').textContent = `${waterPct}%`;
    $('vWater').style.color = `var(${colorVar})`;
    const pctClamped = Math.max(0, Math.min(100, waterPct));
    $('mWater').style.width = `${pctClamped}%`;
    $('mWater').style.background = `var(${colorVar})`;
    $('pbWater').setAttribute('aria-valuenow', String(pctClamped));
    $('sWater').textContent = `Sâu ${levelCm.toFixed(1)} cm (KC ${distCm.toFixed(1)} cm) • ${trendDisplay(trend)}`;
    updateTankGauge(pctClamped, colorVar);
  } else {
    $('vWater').textContent = '--%';
    $('vWater').style.color = 'var(--text-muted)';
    $('mWater').style.width = '0%';
    $('pbWater').setAttribute('aria-valuenow', '0');
    $('sWater').textContent = 'Chưa gắn cảm biến siêu âm (chờ tín hiệu)';
    updateTankGauge(0, '--text-muted');
  }

  $('vTds').textContent = `${ppt}‰`;
  $('vTds').style.color = highSalinity ? 'var(--color-danger)' : (tds >= 500 ? 'var(--color-warn)' : 'var(--text-strong)');
  $('badgeTds').className = `status-tag ${highSalinity ? 'tag-err' : (tds >= 500 ? 'tag-warn' : 'tag-ok')}`;
  $('badgeTds').textContent = highSalinity ? 'Nhiễm mặn' : (tds >= 500 ? 'Hơi lợ' : 'Nước ngọt');
  $('sTds').textContent = `${tds} ppm • ${highSalinity ? 'Đã khóa bơm bảo vệ bể' : (tds >= 500 ? 'Theo dõi thủy triều' : 'Đạt chuẩn lấy nước')}`;

  $('vTurb').textContent = `${turb} NTU`;
  $('vTurb').style.color = highTurbidity ? 'var(--color-danger)' : (turb >= 100 ? 'var(--color-warn)' : 'var(--text-strong)');
  $('badgeTurb').className = `status-tag ${highTurbidity ? 'tag-err' : (turb >= 100 ? 'tag-warn' : 'tag-ok')}`;
  $('badgeTurb').textContent = highTurbidity ? 'Quá đục' : (turb >= 100 ? 'Hơi đục' : 'Trong sạch');
  $('sTurb').textContent = highTurbidity
    ? `Vượt ngưỡng ${turbLimit} NTU — Cần lắng lọc`
    : (turb >= 100 ? 'Có cặn lơ lửng trung bình' : 'Nước trong sạch đạt chuẩn');

  const battPct = batt >= 5.0 ? Math.max(0, Math.min(100, Math.round(((batt - 9.6) / 3.0) * 100))) : 0;
  $('vBatt').textContent = batt >= 5.0 ? `${batt.toFixed(2)} V` : 'USB / -- V';
  $('vBatt').style.color = lowBatt ? 'var(--color-danger)' : 'var(--text-strong)';
  $('mBatt').style.width = `${battPct}%`;
  $('mBatt').style.background = lowBatt ? 'var(--color-danger)' : (battPct > 40 ? 'var(--color-brand)' : 'var(--color-warn)');
  $('pbBatt').setAttribute('aria-valuenow', String(battPct));
  $('sBatt').textContent = batt >= 5.0
    ? `Ước lượng ~${battPct}% ${lowBatt ? '(Cần sạc pin ngay)' : '(Nguồn ổn định)'}`
    : 'Đang chạy nguồn USB (chưa cắm pin 3S)';

  $('vRssi').textContent = rssi !== 0 ? `${rssi} dBm` : '-- dBm';
  updateSignalBars(rssi);
  let loraQuality = 'Chưa rõ';
  if (rssi !== 0) {
    if (rssi > -85) loraQuality = 'Sóng rất mạnh';
    else if (rssi > -105) loraQuality = 'Sóng ổn định';
    else loraQuality = 'Sóng yếu — kiểm tra anten';
  }
  $('sRssi').textContent = `SNR: ${snr.toFixed(1)} dB • ${loraQuality}`;

  const tagPump = $('tagPump');
  const tagValve = $('tagValve');
  tagPump.textContent = `Bơm: ${state.pump ? 'BẬT' : 'TẮT'}`;
  tagValve.textContent = `Van: ${state.valve ? 'MỞ' : 'ĐÓNG'}`;
  tagPump.className = `act-chip ${actuatorFault ? 'act-fault' : (state.pump ? 'act-on' : 'act-off')}`;
  tagValve.className = `act-chip ${actuatorFault ? 'act-fault' : (state.valve ? 'act-on' : 'act-off')}`;
  $('sActuator').textContent = actuatorFault
    ? 'Lỗi kẹt van hoặc hỏng bơm — Đã tự ngắt'
    : `Chế độ: ${state.auto ? 'Tự động điều tiết' : 'Điều khiển tay'}`;

  // Trang 2 Context Strip + Auto Button
  $('ctxWater').textContent = hasUltrasonic ? `${waterPct}% (${levelCm.toFixed(0)}cm)` : '--%';
  $('ctxTds').textContent = `${tds} ppm (${ppt}‰)`;
  $('ctxTurb').textContent = `${turb} NTU`;
  $('ctxActuator').textContent = `Bơm ${state.pump ? 'BẬT' : 'TẮT'} • Van ${state.valve ? 'MỞ' : 'ĐÓNG'}`;

  const autoBtn = $('btnToggleAuto');
  autoBtn.setAttribute('aria-pressed', state.auto ? 'true' : 'false');
  autoBtn.textContent = state.auto
    ? 'Chế độ: TỰ ĐỘNG (Bấm để tắt)'
    : 'Chế độ: TAY (Bấm bật TỰ ĐỘNG)';

  // Trang 3 Edge AI Tầng 1 (đồng bộ 4 lớp 1D-CNN từ ai_water_model.h & gateway_esp8266.ino)
  const aiMap = {
    AN_TOAN: {
      tag: 'tag-ok',
      text: 'An toàn',
      note: 'Tất cả thông số cảm biến nằm trong vùng nước ngọt đạt chuẩn.',
    },
    CAN_THEO_DOI: {
      tag: 'tag-warn',
      text: 'Cần theo dõi',
      note: '1D-CNN phát hiện dấu hiệu biến động sớm (hơi lợ/đục hoặc xu hướng tăng) — khuyến nghị theo dõi sát.',
    },
    CAN_CAP_NUOC: {
      tag: 'tag-info',
      text: 'Cần cấp nước',
      note: 'Mực nước ao/bể đang hạ thấp trong khi nguồn nước ngọt & trong đạt chuẩn — ưu tiên bơm bổ sung.',
    },
    NGUY_HIEM_KHOA: aiConf >= 80
      ? {
          tag: 'tag-err',
          text: 'Nguy hiểm — Khóa bơm',
          note: '1D-CNN phát hiện nhiễm mặn, quá đục hoặc rủi ro tổ hợp đa cảm biến — đã khóa liên động bảo vệ bể ngọt.',
        }
      : {
          tag: 'tag-warn',
          text: 'Nguy cơ cao (Đang xác nhận)',
          note: '1D-CNN phát hiện tín hiệu rủi ro nhưng chưa đủ 2 nhịp debounce (tin cậy < 80%) — đang theo dõi chặt.',
        },
  };
  const aiInfo = aiMap[aiLabel] || { tag: 'tag-neutral', text: aiLabel, note: 'Đang theo dõi dữ liệu cảm biến biên.' };
  $('edgeAiBadge').className = `status-tag ${aiInfo.tag}`;
  $('edgeAiBadge').textContent = aiInfo.text;
  $('edgeAiLabel').textContent = aiLabel;
  $('edgeAiConf').textContent = `${aiConf}%`;
  $('mEdgeAi').style.width = `${Math.max(0, Math.min(100, aiConf))}%`;
  $('mEdgeAi').style.background = aiInfo.tag === 'tag-err'
    ? 'var(--color-danger)'
    : (aiInfo.tag === 'tag-warn' ? 'var(--color-warn)' : (aiInfo.tag === 'tag-info' ? 'var(--color-water)' : 'var(--color-brand)'));
  $('pbEdgeAi').setAttribute('aria-valuenow', String(aiConf));
  $('edgeAiNote').textContent = aiInfo.note;

  // Health Banner
  if (actuatorFault) {
    setBanner('danger', 'Lỗi phần cứng: Bơm bật nhưng mực nước không dâng', `Kiểm tra kẹt van điện từ, cháy bơm hoặc nguồn nước đầu vào.${aiTag}`);
  } else if (highSalinity) {
    setBanner('danger', `Cảnh báo xâm nhập mặn (${ppt}‰ • ${tds} ppm)`, `Node ESP32-S3 đã tự khóa bơm bảo vệ bể nước ngọt.${aiTag}`);
  } else if (highTurbidity) {
    setBanner('danger', `Cảnh báo nước quá đục (${turb} NTU ≥ ${turbLimit} NTU)`, `Hệ thống đã khóa bơm — cần lắng lọc trước khi lấy nước.${aiTag}`);
  } else if (aiLock) {
    setBanner('danger', `Edge AI phát hiện rủi ro tổ hợp (Tin cậy ${aiConf}%)`, 'Đã tự khóa bơm bảo vệ ao/bể ngọt trước nguy cơ vừa lợ vừa đục.');
  } else if (waterLow) {
    setBanner('danger', `Ao / bể sắp cạn đáy (${waterPct}% • ${levelCm.toFixed(1)} cm)`, `Cần bổ sung nguồn nước ngọt ngay khi đạt chuẩn chất lượng.${aiTag}`);
  } else if (waterFull) {
    setBanner('warn', `Ao / bể đã đầy (${waterPct}%)`, `Hệ thống tự giữ bơm TẮT để chống tràn bể.${aiTag}`);
  } else if (lowBatt) {
    setBanner('warn', `Pin 3S trạm đo yếu (${batt.toFixed(2)}V < 9.9V)`, `Trạm tạm khóa bơm bảo vệ pin — lên lịch sạc khối pin 12.6V cho Node ngoài ao.${aiTag}`);
  } else if (hasUltrasonic && waterPct < levelMin) {
    setBanner('warn', `Mực nước dưới ngưỡng bơm (${waterPct}% < ${levelMin}%)`, `Nguồn nước ngọt & trong — có thể bơm bổ sung vào ao/bể (${trendDisplay(trend)}).${aiTag}`);
  } else if (aiClass === 1 && aiConf >= 70) {
    setBanner('warn', `Edge AI cảnh báo sớm (Tin cậy ${aiConf}%)`, `Nguồn nước cần theo dõi thêm — Mực ${waterPct}% • Mặn ${ppt}‰ • Đục ${turb} NTU.`);
  } else if (rssi !== 0 && rssi <= -105) {
    setBanner('warn', `Sóng LoRa yếu (${rssi} dBm, SNR ${snr.toFixed(1)} dB)`, 'Kiểm tra anten 433 MHz hoặc vị trí đặt Gateway.');
  } else {
    setBanner('safe', 'Nguồn nước ổn định & Đạt chuẩn', `Mực ${waterPct}% (${trendDisplay(trend)}) • Độ mặn ${ppt}‰ • Độ đục ${turb} NTU.${aiTag}`);
  }

  if (!highSalinity && !highTurbidity && !aiLock && !waterFull && !lowBatt && !actuatorFault) {
    hideCtrlAlert();
  }

  if (!recordRow) {
    drawChart();
    return;
  }

  const tsDate = d._simTimeMs ? new Date(d._simTimeMs) : new Date();
  const shortTs = tsDate.toLocaleTimeString('vi-VN', { hour12: false });

  sessionRows.push({
    time: tsDate.toLocaleString('sv-SE').replace(' ', 'T'),
    shortTime: shortTs,
    waterPct, levelCm, distCm, trend, tds, ppt, turb, batt,
    pump: state.pump, valve: state.valve, auto: state.auto,
    actuatorFault: actuatorFault ? 1 : 0,
    isSimulated: d.is_simulated ? 1 : 0,
    aiLabel, aiConf, rssi, snr,
  });
  if (sessionRows.length > 1000) sessionRows.shift();

  $('txtLastUpdate').textContent = `Cập nhật cuối: ${shortTs}`;
  $('txtLastUpdateTop').textContent = `Cập nhật: ${shortTs}`;
  $('txtSampleCount').textContent = `Số mẫu phiên này: ${sessionRows.length}`;
  drawChart();
  renderDataTablesAndStats();
}

// ==================== 10. XU HƯỚNG DÀI HẠN AI TẦNG 2 ====================
function handleLongTermTrend(r) {
  if (!r || !r.comparison || !r.trends) return;
  const c = r.comparison;
  const t = r.trends;
  const sign = (n) => (Number(n) > 0 ? `+${n}` : `${n}`);
  const dirText = (d) => (d === 'TANG' ? '↗ TĂNG' : (d === 'GIAM' ? '↘ GIẢM' : '━ ỔN ĐỊNH'));
  const dirColor = (d, goodDown = true) => {
    if (d === 'ON_DINH') return 'var(--color-water)';
    return ((d === 'TANG' && goodDown) || (d === 'GIAM' && !goodDown)) ? 'var(--color-danger)' : 'var(--color-safe)';
  };

  const modeMap = {
    same_hour_multi_day: 'Cùng khung giờ nhiều ngày',
    daily_vs_prev_days: 'Hôm nay vs TB nhiều ngày',
    equal_intraday_window: '2 khung bằng nhau trong ngày',
    insufficient_data: 'Đang tích lũy mẫu',
  };

  $('trendModeBadge').className = c.mode === 'insufficient_data' ? 'pill pill-warn' : 'pill pill-ok';
  $('trendModeBadge').textContent = `${modeMap[c.mode] || c.mode} • ${r.days_analyzed || 0} ngày`;
  $('trendCompareLabel').textContent = `${c.label} (Cập nhật: ${nowStr()})`;

  $('tTdsVal').textContent = `${dirText(t.tds.direction)} (${sign(c.delta_tds_ppm)} ppm)`;
  $('tTdsVal').style.color = dirColor(t.tds.direction, true);
  $('tTdsSub').textContent = `Kỳ này ${c.current.tds} vs Kỳ trước ${c.baseline.tds} ppm (${sign(c.delta_tds_pct)}%) • dốc ${sign(t.tds.slope)} ppm${t.unit}`;

  $('tTurbVal').textContent = `${dirText(t.turb.direction)} (${sign(c.delta_turb_ntu)} NTU)`;
  $('tTurbVal').style.color = dirColor(t.turb.direction, true);
  $('tTurbSub').textContent = `Kỳ này ${c.current.turb} vs Kỳ trước ${c.baseline.turb} NTU (${sign(c.delta_turb_pct)}%) • dốc ${sign(t.turb.slope)} NTU${t.unit}`;

  $('tWaterVal').textContent = `${dirText(t.water.direction)} (${sign(c.delta_water_pct)}%)`;
  $('tWaterVal').style.color = dirColor(t.water.direction, false);
  $('tWaterSub').textContent = `Kỳ này ${c.current.water}% vs Kỳ trước ${c.baseline.water}% • dốc ${sign(t.water.slope)}%${t.unit}`;

  const bestEl = $('trendBestHour');
  if (r.best_intake_hour) {
    let bestTxt = `Khung giờ vàng lấy nước ngọt: ${r.best_intake_hour.window} (Mặn TB ${r.best_intake_hour.tds_avg_ppm} ppm • Đục TB ${r.best_intake_hour.turb_avg_ntu} NTU • Đạt chuẩn ${r.best_intake_hour.ok_pct}%)`;
    if (r.worst_intake_hour) {
      bestTxt += `  |  Rủi ro cao nhất: ${r.worst_intake_hour.window} (${r.worst_intake_hour.tds_avg_ppm} ppm)`;
    }
    bestEl.textContent = bestTxt;
    bestEl.hidden = false;
  } else {
    bestEl.hidden = true;
  }

  let recTxt = `Khuyến nghị: ${r.recommendation_vi || ''}`;
  if (t.eta_warning) recTxt += ` • Dự báo: ${t.eta_warning}`;
  $('trendRecText').textContent = recTxt;
}

// ==================== 11. ĐIỀU KHIỂN CHẤP HÀNH & NGƯỠNG ====================
function checkSafeBeforeOpen() {
  if (state.highSalinity)  { showCtrlAlert('Nước đang NHIỄM MẶN — khóa liên động không cho phép mở van hoặc bật bơm vào bể ngọt.'); return false; }
  if (state.highTurbidity) { showCtrlAlert('Nước đang QUÁ ĐỤC — cần lắng lọc trước khi mở van hoặc bật bơm.'); return false; }
  if (state.aiLock)        { showCtrlAlert('Edge AI đang khóa bơm vì RỦI RO TỔ HỢP (vừa lợ vừa đục).'); return false; }
  if (state.waterFull)     { showCtrlAlert('Ao / bể đã ĐẦY TRÀN — hệ thống khóa bơm chống tràn.'); return false; }
  if (state.lowBatt)       { showCtrlAlert('Pin 3S trạm đo đang yếu (< 9.9V) — cần sạc trước khi bơm.'); return false; }
  return true;
}

function sendCmd(cmdType, pump, valve, autoMode, threshOverride = null) {
  hideCtrlAlert();
  if (!isSimulationMode && (!client || !client.connected)) {
    showCtrlAlert('Chưa kết nối tới Cloud MQTT — không thể gửi lệnh.');
    return false;
  }
  if (!state.gwOnline || nodeStale) {
    showCtrlAlert('Gateway ESP8266 đang OFFLINE hoặc Node ngoài ao mất sóng LoRa — không thể gửi lệnh lúc này.');
    return false;
  }
  if (cmdType === 1 && (pump === 1 || valve === 1) && !checkSafeBeforeOpen()) return false;

  const th = threshOverride || activeThresholds;
  const nodeId = cfg.nodeId || 1;
  const payloadObj = {
    node_id: nodeId,
    cmd: cmdType,
    pump,
    valve,
    auto: autoMode,
    level_min: th.levelMin,
    soil_min: th.levelMin,
    tds_max: th.tdsMax,
    turb_max: th.turbMax,
    source: 'tech_web_vercel',
  };
  const topic = `farm/node${nodeId}/command`;
  const str = JSON.stringify(payloadObj);

  if (isSimulationMode) {
    appendConsole('log-tx', `TX [SIM ${topic}] ${str}`);
    if (cmdType === 1) { state.pump = pump; state.valve = valve; state.auto = 0; }
    else if (cmdType === 2) {
      state.auto = autoMode;
      if (autoMode === 0 && (state.pump || state.valve)) {
        state.pump = 0;
        state.valve = 0;
      }
    }
    else if (cmdType === 3) { activeThresholds = { ...th }; }
    emitSimulatedPacket(false);
    return true;
  }

  client.publish(topic, str, { qos: 1 });
  appendConsole('log-tx', `TX [${topic}] ${str}`);

  if (cmdType === 3) {
    const cfgTopic = `farm/node${nodeId}/config`;
    const cfgObj = {
      node_id: nodeId,
      level_min: th.levelMin,
      level_max: Math.min(92, th.levelMin + 50),
      tds_max: th.tdsMax,
      turb_max: th.turbMax,
      profile: inferReservoirProfile(th.levelMin, th.tdsMax, th.turbMax),
      source: 'tech_web_vercel',
      updated_at_ms: Date.now(),
    };
    client.publish(cfgTopic, JSON.stringify(cfgObj), { qos: 1, retain: true });
    appendConsole('log-sys', `CONFIG PUB [${cfgTopic}] lvlMin=${th.levelMin}% | tdsMax=${th.tdsMax}ppm | turbMax=${th.turbMax}NTU`);
  }
  return true;
}

async function togglePumpOnly() {
  const nextPump = state.pump ? 0 : 1;
  if (nextPump === 1) {
    hideCtrlAlert();
    if (!isSimulationMode && (!client || !client.connected)) {
      showCtrlAlert('Chưa kết nối tới Cloud MQTT — không thể gửi lệnh.');
      return;
    }
    if (!state.gwOnline || nodeStale) {
      showCtrlAlert('Gateway ESP8266 đang OFFLINE hoặc Node ngoài ao mất sóng LoRa — không thể gửi lệnh lúc này.');
      return;
    }
    if (!checkSafeBeforeOpen()) return;
  }
  if (nextPump === 1 && !state.valve) {
    const ok = await openConfirmDialog({
      title: 'Kích hoạt khóa liên động Van → Bơm?',
      description: 'Van điện từ đang ĐÓNG. Hệ thống sẽ tự động MỞ VAN trước 300ms rồi mới BẬT BƠM để bảo vệ đường ống khỏi quá áp.',
      confirmLabel: 'Mở van & Bật bơm',
      cancelLabel: 'Hủy thao tác',
      tone: 'warn',
    });
    if (!ok) return;
    if (sendCmd(1, 1, 1, 0)) showToast('Đã gửi lệnh mở van & bật bơm an toàn.');
    return;
  }
  if (nextPump === 0 && state.valve) {
    if (sendCmd(1, 0, 0, 0)) showToast('Đã gửi lệnh tắt bơm và đóng van an toàn.');
    return;
  }
  if (sendCmd(1, nextPump, state.valve, 0)) {
    showToast(nextPump ? 'Đã gửi lệnh bật máy bơm.' : 'Đã gửi lệnh tắt máy bơm.');
  }
}

async function toggleValveOnly() {
  const nextValve = state.valve ? 0 : 1;
  if (nextValve === 0 && state.pump) {
    const ok = await openConfirmDialog({
      title: 'Tắt bơm trước khi đóng van?',
      description: 'Máy bơm đang CHẠY. Khóa liên động sẽ TẮT BƠM trước 300ms rồi mới ĐÓNG VAN để chống hiện tượng búa nước gây vỡ ống.',
      confirmLabel: 'Tắt bơm & Đóng van',
      cancelLabel: 'Giữ nguyên',
      tone: 'danger',
    });
    if (!ok) return;
    if (sendCmd(1, 0, 0, 0)) showToast('Đã gửi lệnh tắt bơm & đóng van an toàn.');
    return;
  }
  if (sendCmd(1, state.pump, nextValve, 0)) {
    showToast(nextValve ? 'Đã gửi lệnh mở van điện từ.' : 'Đã gửi lệnh đóng van điện từ.');
  }
}

function toggleAutoMode() {
  const nextAuto = state.auto ? 0 : 1;
  if (sendCmd(2, state.pump, state.valve, nextAuto)) {
    showToast(nextAuto ? 'Đã chuyển sang chế độ TỰ ĐỘNG điều tiết.' : 'Đã chuyển sang chế độ ĐIỀU KHIỂN TAY.');
  }
}

function setThresholdsDirty(dirty) {
  thresholdsDirty = dirty;
  const badge = $('threshDirtyBadge');
  if (badge) badge.hidden = !dirty;
}

function validateThresholdField(id) {
  const raw = $(id).value.trim();
  const val = Math.round(Number(raw));
  if (id === 'cfgLevelMin' && (!raw || !Number.isFinite(val) || val < 10 || val > 75)) return 'Mực bơm (%) phải từ 10 đến 75%.';
  if (id === 'cfgTdsMax'   && (!raw || !Number.isFinite(val) || val < 200 || val > 5000)) return 'Khóa mặn (ppm) phải từ 200 đến 5000 ppm.';
  if (id === 'cfgTurbMax'  && (!raw || !Number.isFinite(val) || val < 50 || val > 2000)) return 'Khóa đục (NTU) phải từ 50 đến 2000 NTU.';
  return '';
}

function applyThresholds(e) {
  e.preventDefault();
  const checks = [['cfgLevelMin', 'errLevelMin'], ['cfgTdsMax', 'errTdsMax'], ['cfgTurbMax', 'errTurbMax']];
  const errors = [];
  for (const [inId, errId] of checks) {
    const msg = validateThresholdField(inId);
    setFieldError(inId, errId, msg);
    if (msg) errors.push({ inputId: inId, message: msg });
  }

  const summary = $('threshErrorSummary');
  const list = $('threshErrorList');
  if (errors.length > 0) {
    list.innerHTML = '';
    for (const err of errors) {
      const li = document.createElement('li');
      const a = document.createElement('a');
      a.href = `#${err.inputId}`;
      a.textContent = err.message;
      a.addEventListener('click', (ev) => { ev.preventDefault(); $(err.inputId).focus(); });
      li.appendChild(a);
      list.appendChild(li);
    }
    summary.hidden = false;
    summary.focus();
    return;
  }

  summary.hidden = true;
  list.innerHTML = '';
  const lvlMin  = Math.round(Number($('cfgLevelMin').value.trim()));
  const tdsMax  = Math.round(Number($('cfgTdsMax').value.trim()));
  const turbMax = Math.round(Number($('cfgTurbMax').value.trim()));
  const nextThresholds = { levelMin: lvlMin, tdsMax, turbMax };

  if (sendCmd(3, state.pump, state.valve, state.auto, nextThresholds)) {
    activeThresholds = nextThresholds;
    syncThresholdLabels();
    setThresholdsDirty(false);
    if (!isSimulationMode && lastTelemetryPacket) handleTelemetry(lastTelemetryPacket, false);
    showToast(`Đã gửi ngưỡng mới (${lvlMin}% • ${tdsMax} ppm • ${turbMax} NTU) xuống Node ESP32-S3.`);
  } else {
    showToast('Chưa gửi được ngưỡng — kiểm tra kết nối Gateway / Node ngoài ao.', 'err');
  }
}

// ==================== 12. BIỂU ĐỒ HiDPI + BẢNG & THỐNG KÊ ====================
function getChartGeometry(W, H) {
  const padL = 44, padR = 16, padT = 18, padB = 26;
  return { padL, padR, padT, padB, plotW: W - padL - padR, plotH: H - padT - padB };
}

function drawChart() {
  const canvas = $('chartCanvas');
  if (!canvas) return;
  const rect = canvas.getBoundingClientRect();
  if (rect.width < 10 || rect.height < 10) return;

  const dpr = window.devicePixelRatio || 1;
  const W = rect.width;
  const H = rect.height;
  if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) {
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
  }

  const ctx = canvas.getContext('2d');
  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, W, H);

  const cs = getComputedStyle(document.documentElement);
  const gridColor  = cs.getPropertyValue('--chart-grid').trim() || 'rgba(147,176,181,0.16)';
  const mutedColor = cs.getPropertyValue('--text-muted').trim() || '#93b0b5';
  const waterColor = cs.getPropertyValue('--chart-water').trim() || '#38bdf8';
  const waterFill  = cs.getPropertyValue('--chart-water-fill').trim() || 'rgba(56,189,248,0.18)';
  const turbColor  = cs.getPropertyValue('--chart-turb').trim() || '#fbbf24';
  const tdsColor   = cs.getPropertyValue('--chart-tds').trim() || '#fb7185';
  const warnColor  = cs.getPropertyValue('--color-warn').trim() || '#fbbf24';

  const g = getChartGeometry(W, H);

  ctx.strokeStyle = gridColor;
  ctx.lineWidth = 1;
  ctx.fillStyle = mutedColor;
  ctx.font = '11px "JetBrains Mono", monospace';
  ctx.textAlign = 'left';
  for (let i = 0; i <= 4; i++) {
    const y = g.padT + (g.plotH * i) / 4;
    ctx.beginPath();
    ctx.moveTo(g.padL, y);
    ctx.lineTo(W - g.padR, y);
    ctx.stroke();
    ctx.fillText(`${100 - i * 25}%`, 6, y + 4);
  }

  // Ngưỡng bơm level_min
  const thVal = Math.max(0, Math.min(100, activeThresholds.levelMin));
  const thY = g.padT + g.plotH - (g.plotH * thVal) / 100;
  ctx.save();
  ctx.strokeStyle = warnColor;
  ctx.globalAlpha = 0.65;
  ctx.lineWidth = 1.4;
  ctx.setLineDash([5, 4]);
  ctx.beginPath();
  ctx.moveTo(g.padL, thY);
  ctx.lineTo(W - g.padR, thY);
  ctx.stroke();
  ctx.restore();

  const pts = sessionRows.slice(-60);
  if (pts.length < 2) {
    ctx.fillStyle = mutedColor;
    ctx.font = '13px "Be Vietnam Pro", sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('Đang chờ tối thiểu 2 mẫu dữ liệu để vẽ biểu đồ...', W / 2, H / 2);
    ctx.restore();
    hideChartTooltip();
    return;
  }

  const xAt = (idx) => g.padL + (g.plotW * idx) / (pts.length - 1);
  const yAt = (val) => g.padT + g.plotH - (g.plotH * Math.max(0, Math.min(100, val))) / 100;

  ctx.fillStyle = mutedColor;
  ctx.font = '10.5px "JetBrains Mono", monospace';
  [0, Math.floor((pts.length - 1) / 2), pts.length - 1].forEach((idx, pos) => {
    ctx.textAlign = pos === 0 ? 'left' : (pos === 2 ? 'right' : 'center');
    ctx.fillText(pts[idx].shortTime || '', xAt(idx), H - 7);
  });

  const plotSeries = (getter, color, dashPattern, fillColor, shape) => {
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = 2.4;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.setLineDash(dashPattern);
    ctx.beginPath();
    let lastX = g.padL, lastY = g.padT + g.plotH;
    pts.forEach((p, idx) => {
      const x = xAt(idx);
      const y = yAt(getter(p));
      if (idx === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      lastX = x; lastY = y;
    });
    ctx.stroke();

    if (fillColor) {
      ctx.setLineDash([]);
      ctx.lineTo(lastX, g.padT + g.plotH);
      ctx.lineTo(g.padL, g.padT + g.plotH);
      ctx.closePath();
      const grad = ctx.createLinearGradient(0, g.padT, 0, g.padT + g.plotH);
      grad.addColorStop(0, fillColor);
      grad.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = grad;
      ctx.fill();
    }

    ctx.setLineDash([]);
    ctx.fillStyle = color;
    drawMarker(ctx, lastX, lastY, shape, 4.5);
    ctx.restore();
  };

  if (seriesVisible.water) plotSeries((p) => p.waterPct, waterColor, [], waterFill, 'circle');
  if (seriesVisible.turb)  plotSeries((p) => p.turb / 10, turbColor, [7, 4], null, 'square');
  if (seriesVisible.tds)   plotSeries((p) => (p.tds / 1000) * 20, tdsColor, [2, 4], null, 'triangle');

  if (activeInspectIndex >= 0 && activeInspectIndex < pts.length) {
    const p = pts[activeInspectIndex];
    const cx = xAt(activeInspectIndex);
    ctx.save();
    ctx.strokeStyle = mutedColor;
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(cx, g.padT);
    ctx.lineTo(cx, g.padT + g.plotH);
    ctx.stroke();
    ctx.setLineDash([]);
    if (seriesVisible.water) { ctx.fillStyle = waterColor; drawMarker(ctx, cx, yAt(p.waterPct), 'circle', 5.5); }
    if (seriesVisible.turb)  { ctx.fillStyle = turbColor;  drawMarker(ctx, cx, yAt(p.turb / 10), 'square', 5.5); }
    if (seriesVisible.tds)   { ctx.fillStyle = tdsColor;   drawMarker(ctx, cx, yAt((p.tds / 1000) * 20), 'triangle', 5.5); }
    ctx.restore();
    showChartTooltip(p);
  } else {
    hideChartTooltip();
  }
  ctx.restore();
}

function drawMarker(ctx, x, y, shape, r) {
  ctx.beginPath();
  if (shape === 'square') ctx.rect(x - r, y - r, r * 2, r * 2);
  else if (shape === 'triangle') { ctx.moveTo(x, y - r - 1); ctx.lineTo(x + r + 1, y + r); ctx.lineTo(x - r - 1, y + r); ctx.closePath(); }
  else ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.fill();
}

function showChartTooltip(p) {
  const tip = $('chartTooltip');
  if (!tip) return;
  tip.textContent = `${p.shortTime} | Nước: ${p.waterPct}% (${p.levelCm.toFixed(1)}cm) | Mặn: ${p.ppt}‰ (${p.tds}ppm) | Đục: ${p.turb} NTU`;
  tip.hidden = false;
}

function hideChartTooltip() {
  const tip = $('chartTooltip');
  if (tip) tip.hidden = true;
}

function renderDataTablesAndStats() {
  // 1. Bảng A11y nhỏ ở Trang Tổng quan (12 mẫu)
  const tbodyOverview = $('chartTableBody');
  const recent12 = sessionRows.slice(-12).reverse();
  if (tbodyOverview) {
    if (recent12.length === 0) {
      tbodyOverview.innerHTML = '<tr><td colspan="6" class="empty-cell">Chưa có mẫu đo nào trong phiên.</td></tr>';
    } else {
      const frag = document.createDocumentFragment();
      for (const r of recent12) {
        const tr = document.createElement('tr');
        [
          { text: r.shortTime, num: false },
          { text: `${r.waterPct}% (${r.levelCm.toFixed(1)}cm)`, num: true },
          { text: `${r.ppt}‰ (${r.tds} ppm)`, num: true },
          { text: `${r.turb} NTU`, num: true },
          { text: r.batt >= 5 ? `${r.batt.toFixed(2)} V` : 'USB', num: true },
          { text: `Bơm ${r.pump ? 'BẬT' : 'TẮT'} • Van ${r.valve ? 'MỞ' : 'ĐÓNG'}`, num: false },
        ].forEach((c) => {
          const td = document.createElement('td');
          if (c.num) td.className = 'num';
          td.textContent = c.text;
          tr.appendChild(td);
        });
        frag.appendChild(tr);
      }
      tbodyOverview.innerHTML = '';
      tbodyOverview.appendChild(frag);
    }
  }

  // 2. Bảng lịch sử chi tiết ở Trang Phân tích AI (25 mẫu)
  const tbodyHist = $('historyTableBody');
  const recent25 = sessionRows.slice(-25).reverse();
  if (tbodyHist) {
    if (recent25.length === 0) {
      tbodyHist.innerHTML = '<tr><td colspan="8" class="empty-cell">Chưa có mẫu đo nào trong phiên.</td></tr>';
    } else {
      const frag = document.createDocumentFragment();
      for (const r of recent25) {
        const tr = document.createElement('tr');
        [
          { text: r.shortTime, num: false },
          { text: `${r.waterPct}%`, num: true },
          { text: `${r.tds} ppm`, num: true },
          { text: `${r.turb} NTU`, num: true },
          { text: r.batt >= 5 ? `${r.batt.toFixed(2)} V` : 'USB', num: true },
          { text: `${r.rssi} dBm`, num: true },
          { text: `${r.aiLabel} (${r.aiConf}%)`, num: false },
          { text: `Bơm ${r.pump ? 'BẬT' : 'TẮT'} • Van ${r.valve ? 'MỞ' : 'ĐÓNG'}`, num: false },
        ].forEach((c) => {
          const td = document.createElement('td');
          if (c.num) td.className = 'num';
          td.textContent = c.text;
          tr.appendChild(td);
        });
        frag.appendChild(tr);
      }
      tbodyHist.innerHTML = '';
      tbodyHist.appendChild(frag);
    }
  }

  // 3. Thống kê Min/TB/Max phiên đo (1 vòng lặp O(n))
  $('statSampleMeta').textContent = `Tính tự động từ ${sessionRows.length} mẫu đo đã ghi nhận.`;
  if (sessionRows.length === 0) {
    $('statWaterRange').textContent = '--% / --%';
    $('statTdsPeak').textContent = '-- / -- ppm';
    $('statTurbPeak').textContent = '-- / -- NTU';
    $('statBattMin').textContent = '-- V';
    return;
  }

  let wMin = Infinity, wMax = -Infinity;
  let tdsSum = 0, tdsMax = -Infinity;
  let turbSum = 0, turbMax = -Infinity;
  let battMin = Infinity;

  for (const r of sessionRows) {
    if (r.waterPct < wMin) wMin = r.waterPct;
    if (r.waterPct > wMax) wMax = r.waterPct;
    tdsSum += r.tds;
    if (r.tds > tdsMax) tdsMax = r.tds;
    turbSum += r.turb;
    if (r.turb > turbMax) turbMax = r.turb;
    if (r.batt >= 5 && r.batt < battMin) battMin = r.batt;
  }

  const n = sessionRows.length;
  $('statWaterRange').textContent = `${wMin}% / ${wMax}%`;
  $('statTdsPeak').textContent = `${Math.round(tdsSum / n)} / ${tdsMax} ppm`;
  $('statTurbPeak').textContent = `${Math.round(turbSum / n)} / ${turbMax} NTU`;
  $('statBattMin').textContent = Number.isFinite(battMin) ? `${battMin.toFixed(2)} V` : 'USB';
}

// ==================== 13. XUẤT CSV AN TOÀN ====================
function exportSessionCsv() {
  if (sessionRows.length === 0) {
    showToast('Chưa có mẫu đo nào trong phiên này để xuất tệp CSV.', 'info');
    return;
  }
  const header = 'ThoiGian,MucNuoc(%),DoSau(cm),KhoangCach(cm),XuHuong,TDS(ppm),DoMan(‰),DoDuc(NTU),Pin(V),Bom,Van,TuDong,LoiKetBomVan,AI_PhanDoan,AI_TinCay(%),RSSI(dBm),SNR(dB)\n';
  const body = sessionRows.map((r) => [
    r.time, r.waterPct, r.levelCm, r.distCm, r.trend, r.tds, r.ppt, r.turb, r.batt,
    r.pump, r.valve, r.auto, r.actuatorFault ?? 0, r.aiLabel ?? 'AN_TOAN', r.aiConf ?? 100, r.rssi, r.snr,
  ].map(escapeCsvCell).join(',')).join('\n');

  const blob = new Blob(['\uFEFF' + header + body], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `giam_sat_ao_be_B115_${Date.now()}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
  showToast(`Đã xuất ${sessionRows.length} mẫu đo ra tệp CSV.`);
}

// ==================== 14. CHẾ ĐỘ MÔ PHỎNG ====================
function startSimulation() {
  resetRuntimeState();
  cfg.nodeId = 1;
  simMsgCounter = 0;
  simScenario = 'normal';
  simPaused = false;
  simWaterLevel = 59;
  state.auto = 1;
  state.gwOnline = true;

  openDashboardView('Mô phỏng cục bộ • ESP32-S3 Node #1 • SQL AI Tầng 2', 1, true);
  setBrokerPill('ok', 'Mô phỏng: Hoạt động');
  setGatewayPill('ok', 'Gateway: ONLINE');
  syncSimChips();
  $('btnSimPause').setAttribute('aria-pressed', 'false');
  $('btnSimPause').textContent = 'Tạm dừng phát mẫu';

  appendConsole('log-sys', 'SIMULATION STARTED: Phát dữ liệu cảm biến ESP32-S3 mỗi 2.5 giây (không gửi lệnh tới phần cứng thật).');
  const baseMs = Date.now();
  for (let i = 7; i >= 0; i--) {
    emitSimulatedPacket(i > 1, baseMs - i * 15000);
  }
  pushSimulatedLongTermTrend();
  scheduleSimulationLoop();
}

function stopSimulation() {
  if (simTimer) { clearInterval(simTimer); simTimer = null; }
}

function scheduleSimulationLoop() {
  stopSimulation();
  if (!isSimulationMode || simPaused || document.hidden) return;
  simTimer = setInterval(() => {
    if (!simPaused && !document.hidden) emitSimulatedPacket(false);
  }, 2500);
}

function emitSimulatedPacket(silent = false, customTimeMs = null) {
  simMsgCounter += 1;
  const jitter = (amp) => (Math.random() - 0.5) * 2 * amp;

  let tds = Math.round(310 + jitter(26));
  let turb = Math.round(42 + jitter(8));
  let batt = Number((11.82 + jitter(0.05)).toFixed(2));
  let rssi = Math.round(-76 + jitter(4));
  let snr = Number((9.2 + jitter(0.5)).toFixed(1));
  let aiClass = 0, aiLabel = 'AN_TOAN', aiConf = 96, actuatorFault = false, trend = 0;

  if (simScenario === 'salinity') {
    tds = Math.round(1380 + jitter(85));
    turb = Math.round(88 + jitter(10));
    aiClass = 3; aiLabel = 'NGUY_HIEM_KHOA'; aiConf = 94;
    state.pump = 0; state.valve = 0;
  } else if (simScenario === 'turbidity') {
    tds = Math.round(420 + jitter(30));
    turb = Math.round(430 + jitter(30));
    aiClass = 3; aiLabel = 'NGUY_HIEM_KHOA'; aiConf = 91;
    state.pump = 0; state.valve = 0;
  } else if (simScenario === 'low_water') {
    simWaterLevel = Math.max(11, Math.min(15, simWaterLevel - 2));
    trend = -1;
    aiClass = 2; aiLabel = 'CAN_CAP_NUOC'; aiConf = 92;
  } else if (simScenario === 'fault') {
    actuatorFault = true;
    state.pump = 0; state.valve = 0; state.auto = 0;
    aiClass = 0; aiLabel = 'AN_TOAN'; aiConf = 90;
  } else if (simScenario === 'low_batt') {
    batt = Number((9.55 + jitter(0.08)).toFixed(2));
    aiClass = 0; aiLabel = 'AN_TOAN'; aiConf = 95;
    state.pump = 0; state.valve = 0;
  } else {
    if (state.pump && state.valve) { simWaterLevel = Math.min(92, simWaterLevel + 2); trend = 1; }
    else { simWaterLevel = Math.max(40, Math.min(82, simWaterLevel + Math.round(jitter(1.2)))); trend = 0; }
  }

  const waterPct = Math.round(simWaterLevel);
  const levelCm = Number(((waterPct / 100) * 150).toFixed(1));
  const distCm = Number((170 - levelCm).toFixed(1));

  const isHighSal  = tds >= activeThresholds.tdsMax;
  const isHighTurb = turb >= activeThresholds.turbMax;
  const isWaterLow = waterPct <= 15;
  const isWaterFull = waterPct >= 95;
  const isLowBatt  = batt < 9.9;
  if ((isHighSal || isHighTurb || isWaterFull || isLowBatt || actuatorFault) && (state.pump || state.valve)) {
    state.pump = 0;
    state.valve = 0;
  }

  const packet = {
    node_id: 1, msg: simMsgCounter, water_pct: waterPct, water_level_cm: levelCm,
    distance_cm: distCm, level_trend: trend, tds_ppm: tds, turbidity_ntu: turb,
    batt_v: batt, rssi, snr, pump: state.pump, valve: state.valve, auto: state.auto,
    high_salinity: isHighSal ? 1 : 0,
    high_turbidity: isHighTurb ? 1 : 0,
    water_low: isWaterLow ? 1 : 0,
    water_full: isWaterFull ? 1 : 0,
    low_batt: isLowBatt ? 1 : 0,
    actuator_fault: actuatorFault ? 1 : 0,
    is_simulated: 1,
    ai_class: aiClass, ai_label: aiLabel, ai_conf: aiConf,
  };

  lastRawJson = JSON.stringify(packet);
  if (!silent) appendConsole('log-rx', `RX [SIM farm/node1/telemetry] ${lastRawJson}`);
  if (customTimeMs) packet._simTimeMs = customTimeMs;
  handleTelemetry(packet);
}

function pushSimulatedLongTermTrend() {
  handleLongTermTrend({
    days_analyzed: 7,
    comparison: {
      mode: 'same_hour_multi_day',
      label: 'So sánh khung 16:00–18:00 hôm nay với trung bình 7 ngày trước cùng khung giờ (Mô phỏng SQL Server 2022)',
      current: { tds: 318, turb: 44, water: 61 },
      baseline: { tds: 362, turb: 51, water: 56 },
      delta_tds_ppm: -44, delta_tds_pct: -12.2,
      delta_turb_ntu: -7, delta_turb_pct: -13.7,
      delta_water_pct: 5,
    },
    trends: {
      unit: '/ngày',
      tds: { direction: 'GIAM', slope: -6.3 },
      turb: { direction: 'GIAM', slope: -1.1 },
      water: { direction: 'TANG', slope: 0.8 },
      eta_warning: 'Dự kiến duy trì nước ngọt an toàn trong 48 giờ tới.',
    },
    best_intake_hour: { window: '05:00 – 08:00', tds_avg_ppm: 265, turb_avg_ntu: 34, ok_pct: 98 },
    worst_intake_hour: { window: '13:00 – 15:00', tds_avg_ppm: 640 },
    recommendation_vi: 'Ưu tiên bơm tích trữ vào khung giờ sáng sớm (05:00–08:00) khi độ mặn thấp nhất theo chu kỳ thủy triều.',
  });
}

function syncSimChips() {
  document.querySelectorAll('[data-scenario]').forEach((btn) => {
    btn.setAttribute('aria-pressed', btn.dataset.scenario === simScenario ? 'true' : 'false');
  });
}

// ==================== 15. SỰ KIỆN & KHỞI TẠO ====================
function attachEvents() {
  // Navigation across 4 categorized pages (Sidebar + Bottom Nav + quick CTA)
  document.querySelectorAll('[data-route]').forEach((btn) => {
    btn.addEventListener('click', () => navigateTo(btn.dataset.route));
  });
  document.querySelectorAll('[data-goto]').forEach((btn) => {
    btn.addEventListener('click', () => navigateTo(btn.dataset.goto));
  });
  window.addEventListener('popstate', syncRouteFromHash);

  // Theme
  $('btnThemeLogin').addEventListener('click', toggleTheme);
  $('btnThemeApp').addEventListener('click', toggleTheme);

  // Login form (IME-safe + accessible validation)
  $('loginForm').addEventListener('submit', (e) => { e.preventDefault(); connectCloud(null); });
  [['inHost', 'errHost'], ['inPort', 'errPort'], ['inUser', 'errUser'], ['inNode', 'errNode'], ['inPass', 'errPass']].forEach(([inId, errId]) => {
    const inp = $(inId);
    inp.addEventListener('blur', () => { if (inp.value.trim() !== '') setFieldError(inId, errId, validateLoginField(inId)); });
    inp.addEventListener('input', () => { if (inp.getAttribute('aria-invalid') === 'true' && !validateLoginField(inId)) setFieldError(inId, errId, ''); });
    inp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.isComposing || e.keyCode === 229)) e.preventDefault();
    });
  });

  $('btnTogglePass').addEventListener('click', () => {
    const inp = $('inPass');
    const show = inp.type === 'password';
    inp.type = show ? 'text' : 'password';
    const btn = $('btnTogglePass');
    btn.setAttribute('aria-pressed', show ? 'true' : 'false');
    btn.setAttribute('aria-label', show ? 'Ẩn mật khẩu' : 'Hiện mật khẩu');
    btn.querySelector('.ico-eye').hidden = show;
    btn.querySelector('.ico-eye-off').hidden = !show;
  });

  $('btnDemoMode').addEventListener('click', startSimulation);
  $('btnLogoutSide').addEventListener('click', logout);
  $('btnLogoutTop').addEventListener('click', logout);

  // Simulation Drawer toggle
  $('btnSimToggleDrawer').addEventListener('click', () => {
    const drawer = $('simDrawer');
    const open = drawer.hidden;
    drawer.hidden = !open;
    $('btnSimToggleDrawer').setAttribute('aria-expanded', open ? 'true' : 'false');
  });

  // Controls
  $('btnStartBoth').addEventListener('click', () => { if (sendCmd(1, 1, 1, 0)) showToast('Đã gửi lệnh Bật Bơm + Mở Van.'); });
  $('btnStopEmergency').addEventListener('click', () => { if (sendCmd(1, 0, 0, 0)) showToast('Đã gửi lệnh NGẮT KHẨN CẤP (Tắt bơm & Đóng van).', 'info'); });
  $('btnPumpOnly').addEventListener('click', togglePumpOnly);
  $('btnValveOnly').addEventListener('click', toggleValveOnly);
  $('btnToggleAuto').addEventListener('click', toggleAutoMode);
  $('btnDismissCtrlAlert').addEventListener('click', hideCtrlAlert);

  // Thresholds form
  $('thresholdForm').addEventListener('submit', applyThresholds);
  [['cfgLevelMin', 'errLevelMin'], ['cfgTdsMax', 'errTdsMax'], ['cfgTurbMax', 'errTurbMax']].forEach(([inId, errId]) => {
    const inp = $(inId);
    inp.addEventListener('input', () => {
      setThresholdsDirty(true);
      if (inp.getAttribute('aria-invalid') === 'true' && !validateThresholdField(inId)) setFieldError(inId, errId, '');
    });
    inp.addEventListener('blur', () => { if (inp.value.trim() !== '') setFieldError(inId, errId, validateThresholdField(inId)); });
  });

  // Chart legend & table toggle
  document.querySelectorAll('.legend-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.series;
      seriesVisible[key] = !seriesVisible[key];
      btn.setAttribute('aria-pressed', seriesVisible[key] ? 'true' : 'false');
      drawChart();
    });
  });

  $('btnToggleTable').addEventListener('click', () => {
    const tableWrap = $('chartTableWrap');
    const chartWrap = $('chartViewWrap');
    const showTable = tableWrap.hidden;
    tableWrap.hidden = !showTable;
    chartWrap.hidden = showTable;
    $('btnToggleTable').setAttribute('aria-pressed', showTable ? 'true' : 'false');
    if (!showTable) requestAnimationFrame(drawChart);
  });

  const canvas = $('chartCanvas');
  const inspectAtClientX = (clientX) => {
    const pts = sessionRows.slice(-60);
    if (pts.length < 2) return;
    const rect = canvas.getBoundingClientRect();
    const g = getChartGeometry(rect.width, rect.height);
    const relX = Math.max(0, Math.min(g.plotW, clientX - rect.left - g.padL));
    activeInspectIndex = Math.round((relX / g.plotW) * (pts.length - 1));
    drawChart();
  };
  let touchDragging = false;
  canvas.addEventListener('pointerdown', (e) => {
    if (e.pointerType !== 'mouse') touchDragging = true;
    inspectAtClientX(e.clientX);
  });
  canvas.addEventListener('pointermove', (e) => {
    if (e.pointerType === 'mouse' || touchDragging) inspectAtClientX(e.clientX);
  });
  canvas.addEventListener('pointerup', () => { touchDragging = false; });
  canvas.addEventListener('pointercancel', () => { touchDragging = false; activeInspectIndex = -1; drawChart(); });
  canvas.addEventListener('pointerleave', (e) => {
    if (e.pointerType === 'mouse') { activeInspectIndex = -1; drawChart(); }
  });
  canvas.addEventListener('keydown', (e) => {
    const pts = sessionRows.slice(-60);
    if (pts.length < 2) return;
    if (e.key === 'ArrowRight') { e.preventDefault(); activeInspectIndex = activeInspectIndex < 0 ? 0 : Math.min(pts.length - 1, activeInspectIndex + 1); drawChart(); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); activeInspectIndex = activeInspectIndex < 0 ? pts.length - 1 : Math.max(0, activeInspectIndex - 1); drawChart(); }
    else if (e.key === 'Escape') { activeInspectIndex = -1; drawChart(); }
  });

  // Console & CSV actions
  $('btnExportCsv').addEventListener('click', exportSessionCsv);
  $('btnExportCsvAnalytics').addEventListener('click', exportSessionCsv);
  $('btnCopyJson').addEventListener('click', copyLastJson);
  $('btnClearConsole').addEventListener('click', clearConsole);
  $('btnPauseConsole').addEventListener('click', () => {
    consolePaused = !consolePaused;
    $('btnPauseConsole').setAttribute('aria-pressed', consolePaused ? 'true' : 'false');
    $('btnPauseConsole').textContent = consolePaused ? 'Tiếp tục cuộn' : 'Tạm dừng cuộn';
    if (!consolePaused) $('consoleBox').scrollTop = $('consoleBox').scrollHeight;
  });

  document.querySelectorAll('[data-log-filter]').forEach((chip) => {
    chip.addEventListener('click', () => {
      consoleFilter = chip.dataset.logFilter;
      document.querySelectorAll('[data-log-filter]').forEach((c) => c.setAttribute('aria-pressed', c === chip ? 'true' : 'false'));
      renderConsole();
    });
  });

  let searchDebounce = null;
  $('inConsoleSearch').addEventListener('input', (e) => {
    clearTimeout(searchDebounce);
    searchDebounce = setTimeout(() => { consoleSearch = e.target.value; renderConsole(); }, 120);
  });

  // Simulation scenario chips
  document.querySelectorAll('[data-scenario]').forEach((chip) => {
    chip.addEventListener('click', () => {
      simScenario = chip.dataset.scenario;
      syncSimChips();
      if (simScenario === 'low_water') simWaterLevel = 14;
      else if (simScenario === 'normal' && simWaterLevel < 30) simWaterLevel = 59;
      emitSimulatedPacket(false);
    });
  });

  $('btnSimPause').addEventListener('click', () => {
    simPaused = !simPaused;
    $('btnSimPause').setAttribute('aria-pressed', simPaused ? 'true' : 'false');
    $('btnSimPause').textContent = simPaused ? 'Tiếp tục phát mẫu' : 'Tạm dừng phát mẫu';
    if (simPaused) stopSimulation();
    else scheduleSimulationLoop();
  });

  // Dialog
  $('btnDialogCancel').addEventListener('click', () => closeConfirmDialog(false));
  $('btnDialogConfirm').addEventListener('click', () => closeConfirmDialog(true));
  $('confirmDialog').addEventListener('cancel', (e) => { e.preventDefault(); closeConfirmDialog(false); });

  document.addEventListener('visibilitychange', () => {
    if (!isSimulationMode) return;
    if (document.hidden) stopSimulation();
    else scheduleSimulationLoop();
  });

  if (typeof ResizeObserver !== 'undefined') {
    const ro = new ResizeObserver(() => requestAnimationFrame(drawChart));
    ro.observe($('chartViewWrap'));
  } else {
    window.addEventListener('resize', drawChart);
  }
}

window.addEventListener('DOMContentLoaded', () => {
  initTheme();
  attachEvents();
  syncThresholdLabels();
  renderConsole();

  const saved = loadSavedSession();
  if (saved) {
    $('inHost').value = saved.host;
    $('inPort').value = saved.port;
    $('inUser').value = saved.user;
    $('inPass').value = saved.pass;
    $('inNode').value = saved.nodeId;
    connectCloud(saved);
  }
});
