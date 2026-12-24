/* ============================================================================
   ĐỀ TÀI B115: PHÁT TRIỂN GIẢI PHÁP QUẢN LÝ VÀ SỬ DỤNG HIỆU QUẢ NGUỒN NƯỚC
   TRONG NÔNG NGHIỆP THÔNG MINH — LOGIC KẾT NỐI EMQX CLOUD WSS :8084
   ============================================================================ */

const STORAGE_SESSION_KEY = 'farmwater_b115_mqtt_session_v1';
const STORAGE_THEME_KEY   = 'farmwater_b115_theme_v1';
const NODE_STALE_TIMEOUT_MS = 90000; // Đồng bộ NODE_LINK_TIMEOUT_MS (90s) trên Gateway ESP8266

let client = null;
let cfg = { host: '', port: 8084, user: '', pass: '', nodeId: 1 };
let state = { pump: 0, valve: 0, auto: 0, gwOnline: false };
let sessionRows = [];
let lastRawJson = '';
let manualLogout = false;
let lastTelemetryRxMs = 0;
let gwOnlineSinceMs = 0;
let nodeStale = false;
let nodeWatchdogTimer = null;

const $ = (id) => document.getElementById(id);

function nowStr() {
  return new Date().toLocaleTimeString('vi-VN', { hour12: false });
}

// ==================== 1. GIAO DIỆN SÁNG / TỐI (THEME) ====================
function applyTheme(theme) {
  const isLight = theme === 'light';
  document.documentElement.setAttribute('data-theme', isLight ? 'light' : 'dark');
  localStorage.setItem(STORAGE_THEME_KEY, isLight ? 'light' : 'dark');
  const icon = isLight ? '🌙 Tối' : '☀️ Sáng';
  if ($('btnThemeLogin')) $('btnThemeLogin').textContent = icon;
  if ($('btnThemeApp'))   $('btnThemeApp').textContent = icon;
  drawChart();
}

function toggleTheme() {
  const cur = document.documentElement.getAttribute('data-theme');
  applyTheme(cur === 'light' ? 'dark' : 'light');
}

function initTheme() {
  const saved = localStorage.getItem(STORAGE_THEME_KEY) || 'dark';
  applyTheme(saved);
}

// ==================== 2. LƯU / KHÔI PHỤC PHIÊN ĐĂNG NHẬP ====================
function saveSession(sessionObj, remember) {
  clearSavedSession();
  const str = JSON.stringify(sessionObj);
  if (remember) {
    localStorage.setItem(STORAGE_SESSION_KEY, str);
  } else {
    sessionStorage.setItem(STORAGE_SESSION_KEY, str);
  }
}

function loadSavedSession() {
  const raw = localStorage.getItem(STORAGE_SESSION_KEY) || sessionStorage.getItem(STORAGE_SESSION_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && parsed.host && parsed.user && parsed.pass) {
      return parsed;
    }
  } catch (e) {
    clearSavedSession();
  }
  return null;
}

function clearSavedSession() {
  localStorage.removeItem(STORAGE_SESSION_KEY);
  sessionStorage.removeItem(STORAGE_SESSION_KEY);
}

// ==================== 3. CONSOLE & THÔNG BÁO ====================
function appendConsole(cls, text) {
  const box = $('consoleBox');
  if (!box) return;
  const div = document.createElement('div');
  div.className = cls;
  div.textContent = `[${nowStr()}] ${text}`;
  box.appendChild(div);
  while (box.children.length > 250) box.removeChild(box.firstChild);
  box.scrollTop = box.scrollHeight;
}

function clearConsole() {
  $('consoleBox').innerHTML = '';
}

function copyLastJson() {
  if (!lastRawJson) {
    alert('Chưa có gói tin JSON nào để sao chép!');
    return;
  }
  navigator.clipboard.writeText(lastRawJson).then(() => {
    appendConsole('log-sys', 'Đã sao chép gói JSON mới nhất vào Clipboard.');
  }).catch(() => {
    alert(lastRawJson);
  });
}

function showLoginError(msg) {
  const el = $('loginErr');
  el.textContent = msg;
  el.style.display = 'block';
}

function setBanner(type, text) {
  const el = $('healthBanner');
  el.className = 'banner ' + type;
  el.textContent = text;
}

function resetConnectButton() {
  $('btnConnect').disabled = false;
  $('btnConnect').textContent = 'KẾT NỐI TỚI TRANG TRẠI (WSS TLS)';
}

function checkNodeLinkHealth() {
  if (!state.gwOnline) return;
  const refMs = lastTelemetryRxMs > 0 ? lastTelemetryRxMs : gwOnlineSinceMs;
  if (refMs <= 0) return;
  if (Date.now() - refMs > NODE_STALE_TIMEOUT_MS) {
    if (!nodeStale) {
      nodeStale = true;
      $('pillGateway').className = 'pill warn';
      $('pillGateway').textContent = 'Gateway: ONLINE • Node MẤT SÓNG!';
      setBanner('danger', '⚠ MẤT TÍN HIỆU TỪ NODE ESP32-S3 (>90 giây) — Gateway vẫn có Wi-Fi, kiểm tra Pin 3S hoặc sóng LoRa 433MHz ngoài ao!');
      appendConsole('log-err', 'WATCHDOG: Quá 90s không nhận gói LoRa từ Node ESP32-S3 (kiểm tra Pin 3S / sóng LoRa)!');
    }
  }
}

function startNodeWatchdog() {
  if (nodeWatchdogTimer) clearInterval(nodeWatchdogTimer);
  nodeWatchdogTimer = setInterval(checkNodeLinkHealth, 5000);
}

function stopNodeWatchdog() {
  if (nodeWatchdogTimer) {
    clearInterval(nodeWatchdogTimer);
    nodeWatchdogTimer = null;
  }
}

// ==================== 4. KẾT NỐI & ĐĂNG XUẤT EMQX CLOUD ====================
function connectCloud(autoCfg = null) {
  const host   = autoCfg ? autoCfg.host   : $('inHost').value.trim();
  const port   = autoCfg ? autoCfg.port   : (Number($('inPort').value) || 8084);
  const user   = autoCfg ? autoCfg.user   : $('inUser').value.trim();
  const pass   = autoCfg ? autoCfg.pass   : $('inPass').value;
  const nodeId = autoCfg ? autoCfg.nodeId : Math.max(1, Number($('inNode').value) || 1);
  const remember = autoCfg ? Boolean(localStorage.getItem(STORAGE_SESSION_KEY)) : $('chkRemember').checked;

  if (!host || !user || !pass) {
    showLoginError('Vui lòng nhập đầy đủ Host, Username và Password!');
    return;
  }

  manualLogout = false;
  $('loginErr').style.display = 'none';
  $('btnConnect').disabled = true;
  $('btnConnect').textContent = autoCfg ? 'Đang khôi phục phiên đăng nhập...' : 'Đang kết nối tới EMQX Cloud...';

  cfg = { host, port, user, pass, nodeId };
  const wsUrl = `wss://${host}:${port}/mqtt`;

  try {
    if (client) {
      client.end(true);
      client = null;
    }
    client = mqtt.connect(wsUrl, {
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

    client.on('connect', () => {
      if (manualLogout) return;
      if (!openedApp) {
        openedApp = true;
        saveSession(cfg, remember);
        $('loginView').style.display = 'none';
        $('appView').style.display = 'block';
        $('hdrBrokerInfo').textContent = `${wsUrl} • User: ${user} • Node #${nodeId}`;
        requestAnimationFrame(drawChart);
      }
      $('pillBroker').className = 'pill ok';
      $('pillBroker').textContent = '● Cloud WSS: Đã kết nối';
      startNodeWatchdog();
      client.subscribe([topicTelemetry, topicStatus, topicTrend], { qos: 0 });
      appendConsole('log-sys', `CONNECTED ${wsUrl} -> Subscribed ${topicTelemetry}, ${topicStatus}, ${topicTrend}`);
    });

    client.on('error', (err) => {
      appendConsole('log-err', `MQTT ERROR: ${err.message}`);
      if (!openedApp) {
        if (autoCfg) {
          clearSavedSession();
        }
        showLoginError('Không kết nối được: kiểm tra lại mật khẩu ' + user + ' hoặc mạng Internet! (' + err.message + ')');
        resetConnectButton();
        if (client) {
          client.end(true);
          client = null;
        }
      }
    });

    client.on('close', () => {
      if (manualLogout) return;
      $('pillBroker').className = 'pill warn';
      $('pillBroker').textContent = '● Mất kết nối — Đang nối lại...';
    });

    client.on('message', (topic, payload) => {
      const raw = payload.toString('utf8').trim();
      if (topic === topicStatus) {
        const online = raw.toLowerCase() === 'online';
        state.gwOnline = online;
        if (online) {
          if (gwOnlineSinceMs === 0) gwOnlineSinceMs = Date.now();
          $('pillGateway').className = nodeStale ? 'pill warn' : 'pill ok';
          $('pillGateway').textContent = nodeStale ? 'Gateway: ONLINE • Node MẤT SÓNG!' : 'Gateway ESP8266: ONLINE';
        } else {
          gwOnlineSinceMs = 0;
          nodeStale = false;
          $('pillGateway').className = 'pill err';
          $('pillGateway').textContent = 'Gateway ESP8266: OFFLINE';
          setBanner('danger', '⚠ Gateway ESP8266 vừa mất kết nối (OFFLINE) — Kiểm tra nguồn USB 5V hoặc Wi-Fi nhà vườn!');
        }
        appendConsole('log-sys', `LWT [${topic}] -> ${raw.toUpperCase()}`);
        return;
      }

      if (topic === topicTrend) {
        try {
          handleLongTermTrend(JSON.parse(raw));
        } catch (e) {
          appendConsole('log-err', 'Lỗi parse Trend JSON: ' + e.message);
        }
        return;
      }

      if (topic === topicTelemetry) {
        lastRawJson = raw;
        appendConsole('log-rx', `RX [${topic}] ${raw}`);
        try {
          handleTelemetry(JSON.parse(raw));
        } catch (e) {
          appendConsole('log-err', 'Lỗi parse JSON: ' + e.message);
        }
      }
    });
  } catch (e) {
    showLoginError('Lỗi khởi tạo kết nối: ' + e.message);
    resetConnectButton();
  }
}

function logout() {
  if (!confirm('Bạn muốn đăng xuất và xóa phiên đăng nhập đã lưu trên trình duyệt này?')) {
    return;
  }
  manualLogout = true;
  stopNodeWatchdog();
  clearSavedSession();
  if (client) {
    client.end(true);
    client = null;
  }
  sessionRows = [];
  lastRawJson = '';
  lastTelemetryRxMs = 0;
  gwOnlineSinceMs = 0;
  nodeStale = false;
  state = { pump: 0, valve: 0, auto: 0, gwOnline: false };

  $('appView').style.display = 'none';
  $('loginView').style.display = 'flex';
  $('inPass').value = '';
  $('loginErr').style.display = 'none';
  resetConnectButton();
  $('inPass').focus();
}

// ==================== 5. CẬP NHẬT DỮ LIỆU AO / BỂ CHỨA & BIỂU ĐỒ ====================
function trendDisplay(t) {
  if (t > 0) return '↗ Đang dâng';
  if (t < 0) return '↘ Đang hạ';
  return '━ Ổn định';
}

function handleTelemetry(d) {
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
  const aiClass  = d.ai_class !== undefined ? Number(d.ai_class) : null;
  const aiLabel  = d.ai_label || '';
  const aiConf   = Number(d.ai_conf ?? 0);
  const aiTag    = aiLabel ? ` • 🤖 AI: ${aiLabel} (${aiConf}%)` : '';

  state.pump = d.pump ? 1 : 0;
  state.valve = d.valve ? 1 : 0;
  state.auto = (d.auto || d.auto_mode) ? 1 : 0;
  state.gwOnline = true;
  lastTelemetryRxMs = Date.now();
  if (gwOnlineSinceMs === 0) gwOnlineSinceMs = lastTelemetryRxMs;
  nodeStale = false;

  const hasUltrasonic = distCm > 0;
  const levelMin = Number($('cfgLevelMin').value) || 35;
  const tdsLimit = Number($('cfgTdsMax').value) || 1000;
  const turbLimit = Number($('cfgTurbMax').value) || 300;
  // Ưu tiên cờ đã lọc debounce từ Node ESP32-S3 để xung nhiễu gai 1 mẫu không gây báo động đỏ giả trên Web!
  const highSalinity  = (d.high_salinity  !== undefined) ? Boolean(d.high_salinity)  : (tds >= tdsLimit);
  const highTurbidity = (d.high_turbidity !== undefined) ? Boolean(d.high_turbidity) : (turb >= turbLimit);
  const waterLow      = (d.water_low      !== undefined) ? Boolean(d.water_low)      : (hasUltrasonic && waterPct <= 15);
  const waterFull     = (d.water_full     !== undefined) ? Boolean(d.water_full)     : (hasUltrasonic && waterPct >= 95);
  const lowBatt       = (d.low_batt       !== undefined) ? Boolean(d.low_batt)       : (batt >= 5.0 && batt < 9.9);
  const actuatorFault = Boolean(d.actuator_fault);

  $('pillGateway').className = 'pill ok';
  $('pillGateway').textContent = 'Gateway ESP8266: ONLINE';
  $('pillMsg').textContent = `Gói #${msg}`;

  // KPI 1: Mực nước ao/bể + khoảng cách siêu âm + xu hướng dâng/hạ
  if (hasUltrasonic) {
    $('vWater').textContent = `${waterPct}%`;
    $('vWater').style.color = waterLow ? 'var(--red)' : (waterPct < levelMin ? 'var(--amber)' : 'var(--blue)');
    $('mWater').style.width = `${Math.max(0, Math.min(100, waterPct))}%`;
    $('mWater').style.background = waterLow ? 'var(--red)' : (waterPct < levelMin ? 'var(--amber)' : 'var(--blue)');
    $('sWater').textContent = `${levelCm.toFixed(1)} cm (KC ${distCm.toFixed(1)} cm) • ${trendDisplay(trend)}`;
  } else {
    $('vWater').textContent = '--%';
    $('vWater').style.color = 'var(--muted)';
    $('mWater').style.width = '0%';
    $('sWater').textContent = 'Chưa gắn cảm biến siêu âm (chờ tín hiệu)';
  }

  // KPI 2: Độ mặn TDS
  $('vTds').textContent = `${ppt}‰`;
  $('vTds').style.color = highSalinity ? 'var(--red)' : (tds >= 500 ? 'var(--amber)' : 'var(--green)');
  $('sTds').textContent = `${tds} ppm • ${highSalinity ? 'NHIỄM MẶN (KHÓA BƠM)' : (tds >= 500 ? 'Nước hơi lợ' : 'Nước ngọt an toàn')}`;

  // KPI 3: Độ đục nước (NTU)
  $('vTurb').textContent = `${turb} NTU`;
  $('vTurb').style.color = highTurbidity ? 'var(--red)' : (turb >= 100 ? 'var(--amber)' : 'var(--green)');
  $('sTurb').textContent = highTurbidity
    ? `QUÁ ĐỤC (>= ${turbLimit} NTU — KHÓA BƠM)`
    : (turb >= 100 ? 'Nước hơi đục / có cặn lơ lửng' : 'Nước trong sạch đạt chuẩn');

  // KPI 4: Pin 3S + thanh tiến trình (thang 9.6V - 12.6V đồng bộ App Android; < 5.0V là test USB chưa cắm pin 3S)
  const battPct = batt >= 5.0 ? Math.max(0, Math.min(100, Math.round(((batt - 9.6) / 3.0) * 100))) : 0;
  $('vBatt').textContent = batt >= 5.0 ? `${batt.toFixed(2)} V` : 'USB / -- V';
  $('vBatt').style.color = lowBatt ? 'var(--red)' : 'var(--text-strong)';
  $('mBatt').style.width = `${battPct}%`;
  $('mBatt').style.background = lowBatt ? 'var(--red)' : (battPct > 40 ? 'var(--green)' : 'var(--amber)');
  $('sBatt').textContent = batt >= 5.0 ? `Ước lượng ~${battPct}% ${lowBatt ? '(CẦN SẠC PIN!)' : '(Ổn định)'}` : 'Chưa cắm pin 3S (chạy nguồn USB)';

  // KPI 5: LoRa RSSI / SNR
  $('vRssi').textContent = rssi !== 0 ? `${rssi} dBm` : '-- dBm';
  let loraQuality = 'Chưa rõ';
  if (rssi !== 0) {
    if (rssi > -85) loraQuality = 'Sóng rất mạnh';
    else if (rssi > -105) loraQuality = 'Sóng ổn định';
    else loraQuality = 'Sóng yếu — kiểm tra anten!';
  }
  $('sRssi').textContent = `SNR: ${snr.toFixed(1)} dB • ${loraQuality}`;

  // KPI 6: Chấp hành
  $('vActuator').textContent = `BƠM: ${state.pump ? 'BẬT' : 'TẮT'} • VAN: ${state.valve ? 'MỞ' : 'ĐÓNG'}`;
  $('vActuator').style.color = actuatorFault ? 'var(--red)' : (state.pump ? 'var(--green)' : 'var(--text-strong)');
  $('sActuator').textContent = actuatorFault
    ? '🚨 LỖI KẸT VAN / HỎNG BƠM (ĐÃ NGẮT)'
    : `Chế độ: ${state.auto ? 'TỰ ĐỘNG ĐIỀU TIẾT' : 'ĐIỀU KHIỂN TAY'}`;
  $('btnToggleAuto').textContent = state.auto ? 'Đang ở chế độ TỰ ĐỘNG (Bấm để tắt)' : 'Đang ở chế độ TAY (Bấm bật TỰ ĐỘNG)';

  // Banner chẩn đoán tổng quan (kết hợp ngưỡng an toàn + bảo vệ phần cứng + Edge AI trên ESP32-S3)
  if (actuatorFault) {
    setBanner('danger', `🚨 LỖI PHẦN CỨNG: BƠM BẬT NHƯNG MỰC NƯỚC KHÔNG DÂNG — Kiểm tra kẹt Van điện từ, cháy Bơm hoặc nguồn nước đầu vào!${aiTag}`);
  } else if (highSalinity) {
    setBanner('danger', `🚨 CẢNH BÁO NƯỚC MẶN (${ppt}‰ = ${tds} ppm) — Node ESP32-S3 đã tự khóa bơm!${aiTag}`);
  } else if (highTurbidity) {
    setBanner('danger', `🚨 CẢNH BÁO NƯỚC QUÁ ĐỤC (${turb} NTU >= ${turbLimit} NTU) — Đã khóa bơm, cần lắng lọc!${aiTag}`);
  } else if (aiClass === 3 && aiConf >= 80) {
    setBanner('danger', `🤖 EDGE AI PHÁT HIỆN RỦI RO TỔ HỢP (Tin cậy ${aiConf}%) — Đã tự khóa bơm bảo vệ ao/bể ngọt!`);
  } else if (waterLow) {
    setBanner('danger', `🚨 AO / BỂ SẮP CẠN ĐÁY (${waterPct}% • ${levelCm.toFixed(1)} cm) — Cần bổ sung nguồn nước ngọt ngay!${aiTag}`);
  } else if (waterFull) {
    setBanner('warn', `🌊 AO / BỂ ĐÃ ĐẦY TRÀN (${waterPct}%) — Hệ thống tự giữ bơm TẮT để chống tràn!${aiTag}`);
  } else if (aiClass === 1 && aiConf >= 70) {
    setBanner('warn', `🤖 EDGE AI CẢNH BÁO SỚM: NGUỒN NƯỚC CẦN THEO DÕI (Tin cậy ${aiConf}%) — Mực ${waterPct}% • Mặn ${ppt}‰ • Đục ${turb} NTU`);
  } else if (lowBatt) {
    setBanner('warn', `🔋 PIN 3S TRẠM ĐO YẾU (${batt.toFixed(2)}V < 9.9V) — Lên lịch sạc/thay pin 12.6V cho Node!${aiTag}`);
  } else if (rssi !== 0 && rssi <= -105) {
    setBanner('warn', `📡 SÓNG LORA YẾU (${rssi} dBm, SNR ${snr.toFixed(1)} dB) — Kiểm tra anten 433 MHz hoặc vị trí đặt Gateway!`);
  } else {
    setBanner('safe', `✔ NGUỒN NƯỚC ỔN ĐỊNH — Mực ${waterPct}% (${trendDisplay(trend)}) • Ngọt ${ppt}‰ • Đục ${turb} NTU${aiTag}`);
  }

  sessionRows.push({
    time: new Date().toISOString(),
    waterPct, levelCm, distCm, trend, tds, ppt, turb, batt,
    pump: state.pump, valve: state.valve, auto: state.auto, actuatorFault: actuatorFault ? 1 : 0, rssi, snr
  });
  if (sessionRows.length > 1000) sessionRows.shift();

  $('txtLastUpdate').textContent = `Cập nhật cuối: ${nowStr()}`;
  $('txtSampleCount').textContent = `Số mẫu phiên này: ${sessionRows.length}`;
  drawChart();
}

// ==================== 5B. HIỂN THỊ XU HƯỚNG DÀI HẠN & SO SÁNH CÙNG KHUNG GIỜ (AI TẦNG 2) ====================
function handleLongTermTrend(r) {
  if (!r || !r.comparison || !r.trends) return;
  const c = r.comparison;
  const t = r.trends;
  const sign = (n) => (Number(n) > 0 ? `+${n}` : `${n}`);
  const dirText = (d) => d === 'TANG' ? '↗ TĂNG' : (d === 'GIAM' ? '↘ GIẢM' : '━ ỔN ĐỊNH');
  const dirColor = (d, goodDown = true) => {
    if (d === 'ON_DINH') return 'var(--blue)';
    return ((d === 'TANG' && goodDown) || (d === 'GIAM' && !goodDown)) ? 'var(--red)' : 'var(--green)';
  };

  const modeMap = {
    same_hour_multi_day: 'Cùng khung giờ nhiều ngày',
    daily_vs_prev_days: 'Hôm nay vs TB nhiều ngày',
    equal_intraday_window: '2 khung bằng nhau trong ngày',
    insufficient_data: 'Đang tích lũy mẫu',
  };
  $('trendModeBadge').className = 'pill ok';
  $('trendModeBadge').textContent = `${modeMap[c.mode] || c.mode} • ${r.days_analyzed || 0} ngày`;
  $('trendCompareLabel').textContent = `${c.label} (Cập nhật: ${nowStr()})`;

  $('tTdsVal').textContent = `${dirText(t.tds.direction)} (${sign(c.delta_tds_ppm)} ppm)`;
  $('tTdsVal').style.color = dirColor(t.tds.direction, true);
  $('tTdsSub').textContent = `Kỳ này ${c.current.tds} vs Kỳ trước ${c.baseline.tds} ppm (${sign(c.delta_tds_pct)}%) • dốc ${sign(t.tds.slope)}${t.unit}`;

  $('tTurbVal').textContent = `${dirText(t.turb.direction)} (${sign(c.delta_turb_ntu)} NTU)`;
  $('tTurbVal').style.color = dirColor(t.turb.direction, true);
  $('tTurbSub').textContent = `Kỳ này ${c.current.turb} vs Kỳ trước ${c.baseline.turb} NTU (${sign(c.delta_turb_pct)}%) • dốc ${sign(t.turb.slope)}${t.unit}`;

  $('tWaterVal').textContent = `${dirText(t.water.direction)} (${sign(c.delta_water_pct)}%)`;
  $('tWaterVal').style.color = dirColor(t.water.direction, false);
  $('tWaterSub').textContent = `Kỳ này ${c.current.water}% vs Kỳ trước ${c.baseline.water}% • dốc ${sign(t.water.slope)}%${t.unit}`;

  const bestEl = $('trendBestHour');
  if (r.best_intake_hour) {
    let bestTxt = `⭐ Khung giờ vàng lấy nước ngọt: ${r.best_intake_hour.window} (Mặn TB ${r.best_intake_hour.tds_avg_ppm} ppm • Đục TB ${r.best_intake_hour.turb_avg_ntu} NTU • Đạt chuẩn ${r.best_intake_hour.ok_pct}%)`;
    if (r.worst_intake_hour) {
      bestTxt += `  |  ⚠ Rủi ro cao nhất: ${r.worst_intake_hour.window} (${r.worst_intake_hour.tds_avg_ppm} ppm)`;
    }
    bestEl.textContent = bestTxt;
    bestEl.style.display = 'block';
  } else {
    bestEl.style.display = 'none';
  }

  let recTxt = `💡 Khuyến nghị: ${r.recommendation_vi || ''}`;
  if (t.eta_warning) recTxt += `  •  ⏳ ${t.eta_warning}`;
  $('trendRec').textContent = recTxt;
}

// ==================== 6. GỬI LỆNH ĐIỀU KHIỂN ====================
function sendCmd(cmdType, pump, valve, autoMode) {
  if (!client || !client.connected) {
    alert('Chưa kết nối tới Cloud MQTT!');
    return;
  }
  const lvlMin = Number($('cfgLevelMin').value) || 35;
  const payloadObj = {
    node_id: cfg.nodeId,
    cmd: cmdType,
    pump: pump,
    valve: valve,
    auto: autoMode,
    level_min: lvlMin,
    soil_min: lvlMin,
    tds_max: Number($('cfgTdsMax').value) || 1000,
    turb_max: Number($('cfgTurbMax').value) || 300,
    source: 'tech_web_vercel',
  };
  const topic = `farm/node${cfg.nodeId}/command`;
  const str = JSON.stringify(payloadObj);
  client.publish(topic, str, { qos: 1 });
  appendConsole('log-tx', `TX [${topic}] ${str}`);
}

function togglePumpOnly() {
  const nextPump = state.pump ? 0 : 1;
  if (nextPump === 1 && !state.valve) {
    if (!confirm('Van điện đang ĐÓNG! Khóa liên động sẽ tự MỞ VAN trước 300ms rồi mới BẬT BƠM để bảo vệ đường ống. Tiếp tục?')) return;
    sendCmd(1, 1, 1, 0);
    return;
  }
  sendCmd(1, nextPump, state.valve, 0);
}

function toggleValveOnly() {
  const nextValve = state.valve ? 0 : 1;
  if (nextValve === 0 && state.pump) {
    if (!confirm('Máy bơm đang CHẠY! Khóa liên động sẽ TẮT BƠM trước 300ms rồi mới ĐÓNG VAN để chống búa nước. Tiếp tục?')) return;
    sendCmd(1, 0, 0, 0);
    return;
  }
  sendCmd(1, state.pump, nextValve, 0);
}

function toggleAutoMode() {
  sendCmd(2, state.pump, state.valve, state.auto ? 0 : 1);
}

function applyThresholds() {
  sendCmd(3, state.pump, state.valve, state.auto);
  alert('Đã gửi ngưỡng mực nước, khóa mặn & khóa đục mới xuống Node ESP32-S3!');
}

// ==================== 7. BIỂU ĐỒ CANVAS SẮC NÉT (HiDPI) ====================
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
  const gridColor = cs.getPropertyValue('--chart-grid').trim() || 'rgba(148,163,184,0.16)';
  const mutedColor = cs.getPropertyValue('--muted').trim() || '#94a3b8';

  // Lưới ngang
  ctx.strokeStyle = gridColor;
  ctx.lineWidth = 1;
  ctx.fillStyle = mutedColor;
  ctx.font = '11px -apple-system, BlinkMacSystemFont, sans-serif';
  for (let i = 0; i <= 4; i++) {
    const y = 18 + ((H - 36) * i) / 4;
    ctx.beginPath();
    ctx.moveTo(40, y);
    ctx.lineTo(W - 14, y);
    ctx.stroke();
    ctx.fillText((100 - i * 25) + '%', 6, y + 4);
  }

  const pts = sessionRows.slice(-60);
  if (pts.length < 2) {
    ctx.fillStyle = mutedColor;
    ctx.font = '13px -apple-system, BlinkMacSystemFont, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('Đang chờ tối thiểu 2 mẫu dữ liệu để vẽ biểu đồ...', W / 2, H / 2);
    ctx.restore();
    return;
  }

  const plot = (getter, color, dashed, fillAlpha) => {
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = 2.4;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    if (dashed) ctx.setLineDash([6, 4]);
    ctx.beginPath();
    let lastX = 40, lastY = H - 18;
    pts.forEach((p, idx) => {
      const x = 40 + ((W - 54) * idx) / (pts.length - 1);
      const v = Math.max(0, Math.min(100, getter(p)));
      const y = H - 18 - ((H - 36) * v) / 100;
      if (idx === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
      lastX = x;
      lastY = y;
    });
    ctx.stroke();

    if (fillAlpha) {
      ctx.setLineDash([]);
      ctx.lineTo(lastX, H - 18);
      ctx.lineTo(40, H - 18);
      ctx.closePath();
      const grad = ctx.createLinearGradient(0, 18, 0, H - 18);
      grad.addColorStop(0, fillAlpha);
      grad.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = grad;
      ctx.fill();
    }

    // Chấm tròn đầu mút mới nhất
    ctx.setLineDash([]);
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(lastX, lastY, 4, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  };

  plot(p => p.waterPct, '#38bdf8', false, 'rgba(56, 189, 248, 0.16)');
  plot(p => p.turb / 10, '#f59e0b', true, null);
  plot(p => (p.tds / 1000) * 20, '#ef4444', false, null);

  ctx.restore();
}

// ==================== 8. XUẤT EXCEL (.CSV) ====================
function exportSessionCsv() {
  if (sessionRows.length === 0) {
    alert('Chưa có mẫu đo nào trong phiên này để xuất!');
    return;
  }
  const header = 'ThoiGian,MucNuoc(%),DoSau(cm),KhoangCach(cm),XuHuong,TDS(ppm),DoMan(‰),DoDuc(NTU),Pin(V),Bom,Van,TuDong,LoiKetBomVan,RSSI(dBm),SNR(dB)\n';
  const body = sessionRows.map(r => [
    r.time, r.waterPct, r.levelCm, r.distCm, r.trend, r.tds, r.ppt, r.turb, r.batt, r.pump, r.valve, r.auto, r.actuatorFault ?? 0, r.rssi, r.snr
  ].join(',')).join('\n');
  const blob = new Blob(['\uFEFF' + header + body], { type: 'text/csv;charset=utf-8;' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `giam_sat_ao_be_B115_${Date.now()}.csv`;
  a.click();
}

// ==================== 9. KHỞI TẠO & GẮN SỰ KIỆN ====================
window.addEventListener('DOMContentLoaded', () => {
  initTheme();

  $('btnConnect').addEventListener('click', () => connectCloud(null));
  $('inPass').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') connectCloud(null);
  });
  $('btnLogout').addEventListener('click', logout);
  $('btnThemeLogin').addEventListener('click', toggleTheme);
  $('btnThemeApp').addEventListener('click', toggleTheme);

  $('btnTogglePass').addEventListener('click', () => {
    const inp = $('inPass');
    const isPass = inp.type === 'password';
    inp.type = isPass ? 'text' : 'password';
    $('btnTogglePass').textContent = isPass ? '🙈' : '👁';
  });

  window.addEventListener('resize', drawChart);

  // Tự động đăng nhập lại nếu còn phiên đã lưu (không cần nhập lại mật khẩu khi F5!)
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
