import { MSG } from "../shared/messages.js";

let state = null;
let busy = false;
let saveInFlight = false;
let pendingAutoSave = false;
let autoSaveTimer = null;
let saveStatusTimer = null;

const els = {
  banner: document.getElementById("banner"),
  version: document.getElementById("version"),
  statusDot: document.getElementById("statusDot"),
  statusLabel: document.getElementById("statusLabel"),
  statusHint: document.getElementById("statusHint"),
  connectBtn: document.getElementById("connectBtn"),
  testBtn: document.getElementById("testBtn"),
  disconnectBtn: document.getElementById("disconnectBtn"),
  enabled: document.getElementById("enabled"),
  tmdbApiKey: document.getElementById("tmdbApiKey"),
  debug: document.getElementById("debug"),
  saveBtn: document.getElementById("saveBtn"),
  saveStatus: document.getElementById("saveStatus"),
  refreshLogsBtn: document.getElementById("refreshLogsBtn"),
  exportLogsBtn: document.getElementById("exportLogsBtn"),
  clearLogsBtn: document.getElementById("clearLogsBtn"),
  logs: document.getElementById("logs")
};

async function send(message) {
  const res = await chrome.runtime.sendMessage(message);
  if (!res) throw new Error("后台没有响应，请刷新页面重试");
  if (!res.ok) {
    const err = new Error(res.error?.message || "请求失败");
    err.code = res.error?.code;
    throw err;
  }
  return res.data;
}

function showBanner(message, type = "error") {
  els.banner.textContent = message;
  els.banner.className = `banner ${type}`;
}

function hideBanner() {
  els.banner.className = "banner hidden";
  els.banner.textContent = "";
}

function createProBadge() {
  const badge = document.createElement("span");
  badge.className = "pro-badge";
  badge.title = "Ducklog Pro";
  badge.innerHTML =
    '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11.017 2.814a1 1 0 0 1 1.966 0l1.051 5.558a2 2 0 0 0 1.594 1.594l5.558 1.051a2 2 0 0 1 0 1.966l-5.558 1.051a2 2 0 0 0-1.594 1.594l-1.051 5.558a2 2 0 0 1-1.966 0l-1.051-5.558a2 2 0 0 0-1.594-1.594l-5.558-1.051a2 2 0 0 1 0-1.966l5.558-1.051a2 2 0 0 0 1.594-1.594z"></path><path d="M20 2v4"></path><path d="M22 4h-4"></path><circle cx="4" cy="20" r="2"></circle></svg>Pro';
  return badge;
}

function renderConnection() {
  if (!state) return;
  const connected = state.connected;

  els.statusDot.className = `dot${connected ? " ok" : ""}`;
  els.statusLabel.replaceChildren();
  if (connected) {
    const nameRow = document.createElement("div");
    nameRow.className = "name-line";
    const nameText = document.createElement("span");
    nameText.className = "name-text";
    nameText.textContent = state.user?.name || state.user?.username || "已连接 Ducklog";
    nameRow.appendChild(nameText);
    if (state.isPro) nameRow.appendChild(createProBadge());
    els.statusLabel.appendChild(nameRow);
  } else {
    els.statusLabel.textContent = "尚未连接 Ducklog";
  }
  els.statusHint.textContent = connected
    ? state.user?.username
      ? `@${state.user.username}`
      : "已连接"
    : "点击右侧按钮完成授权";

  els.connectBtn.hidden = connected;
  els.testBtn.hidden = !connected;
  els.disconnectBtn.hidden = !connected;

  els.connectBtn.disabled = busy;
  els.testBtn.disabled = busy;
  els.disconnectBtn.disabled = busy;
}

function fillForm() {
  if (!state) return;
  els.version.textContent = `v${state.version}`;
  els.enabled.checked = Boolean(state.settings.enabled);
  if (document.activeElement !== els.tmdbApiKey) {
    els.tmdbApiKey.value = state.settings.tmdbApiKey || "";
  }
  els.debug.checked = Boolean(state.settings.debug);
}

async function load() {
  try {
    state = await send({ type: MSG.GET_STATE });
    fillForm();
    renderConnection();
  } catch (err) {
    showBanner(err.message || "加载状态失败");
  }
}

async function saveSettings({ auto = false } = {}) {
  if (busy || saveInFlight) {
    if (auto) pendingAutoSave = true;
    return;
  }
  saveInFlight = true;
  els.saveBtn.disabled = true;
  els.saveStatus.textContent = "";
  if (!auto) hideBanner();
  try {
    const data = await send({
      type: MSG.UPDATE_SETTINGS,
      patch: {
        enabled: els.enabled.checked,
        tmdbApiKey: els.tmdbApiKey.value,
        debug: els.debug.checked
      }
    });
    state.settings = data.settings;
    if (!auto) {
      els.tmdbApiKey.value = data.settings.tmdbApiKey || "";
      els.saveStatus.textContent = "已保存";
      clearTimeout(saveStatusTimer);
      saveStatusTimer = setTimeout(() => {
        if (els.saveStatus.textContent === "已保存") els.saveStatus.textContent = "";
      }, 2500);
    }
    renderConnection();
  } catch (err) {
    showBanner(err.message || "保存失败");
  } finally {
    saveInFlight = false;
    els.saveBtn.disabled = false;
    if (pendingAutoSave && !busy) {
      pendingAutoSave = false;
      saveSettings({ auto: true });
    }
  }
}

function scheduleAutoSave(delay = 0) {
  clearTimeout(autoSaveTimer);
  autoSaveTimer = setTimeout(() => {
    autoSaveTimer = null;
    saveSettings({ auto: true });
  }, delay);
}

async function onConnect() {
  if (busy) return;
  busy = true;
  hideBanner();
  renderConnection();
  try {
    const data = await send({ type: MSG.CONNECT });
    state = data.state;
    fillForm();
    if (data.warning) {
      showBanner(`已授权，但获取用户信息失败：${data.warning}`, "warn");
    } else {
      showBanner("已连接 Ducklog", "success");
    }
  } catch (err) {
    showBanner(err.message || "连接失败");
  } finally {
    busy = false;
    renderConnection();
  }
}

async function onDisconnect() {
  if (busy) return;
  if (!window.confirm("确定断开 Ducklog 连接？")) return;
  busy = true;
  hideBanner();
  renderConnection();
  try {
    state = await send({ type: MSG.DISCONNECT });
    fillForm();
    showBanner("已断开连接", "success");
  } catch (err) {
    showBanner(err.message || "断开失败");
  } finally {
    busy = false;
    renderConnection();
  }
}

async function onTest() {
  if (busy) return;
  busy = true;
  hideBanner();
  renderConnection();
  try {
    const data = await send({ type: MSG.TEST_CONNECTION });
    state = await send({ type: MSG.GET_STATE });
    renderConnection();
    showBanner(`连接正常，耗时 ${data.latencyMs} ms`, "success");
  } catch (err) {
    showBanner(err.message || "连接测试失败");
  } finally {
    busy = false;
    renderConnection();
  }
}

function formatLog(entry) {
  const ts = entry.ts ? entry.ts.replace("T", " ").replace(/\.\d+Z$/, "Z") : "";
  const level = String(entry.level || "info").toUpperCase();
  let line = `[${ts}] ${level} ${entry.message || ""}`;
  if (entry.data !== undefined) {
    let dataText;
    try {
      dataText = JSON.stringify(entry.data);
    } catch {
      dataText = String(entry.data);
    }
    line += ` ${dataText}`;
  }
  return line;
}

async function loadLogs() {
  try {
    const logs = await send({ type: MSG.GET_DEBUG_LOGS });
    if (!Array.isArray(logs) || logs.length === 0) {
      els.logs.textContent = "暂无日志";
      return;
    }
    els.logs.textContent = logs.map(formatLog).join("\n");
    els.logs.scrollTop = els.logs.scrollHeight;
  } catch (err) {
    els.logs.textContent = `加载日志失败：${err.message}`;
  }
}

async function onClearLogs() {
  try {
    await send({ type: MSG.CLEAR_DEBUG_LOGS });
    els.logs.textContent = "暂无日志";
  } catch (err) {
    showBanner(err.message || "清空日志失败");
  }
}

async function onExportLogs() {
  try {
    const logs = await send({ type: MSG.GET_DEBUG_LOGS });
    if (!Array.isArray(logs) || logs.length === 0) {
      showBanner("暂无可导出的日志");
      return;
    }
    const version = state?.version || "";
    const exportedAt = new Date().toISOString();
    const header = [
      `Bili2DuckLog Debug Log`,
      `version: ${version}`,
      `exportedAt: ${exportedAt}`,
      `entries: ${logs.length}`,
      ""
    ];
    const content = header.concat(logs.map(formatLog)).join("\n") + "\n";
    const blob = new Blob([content], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const stamp = exportedAt.replace(/[:.]/g, "-");
    const link = document.createElement("a");
    link.href = url;
    link.download = `bili2ducklog-debug-${stamp}.log`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showBanner(`已导出 ${logs.length} 条日志`, "success");
  } catch (err) {
    showBanner(err.message || "导出日志失败");
  }
}

els.saveBtn.addEventListener("click", () => {
  clearTimeout(autoSaveTimer);
  autoSaveTimer = null;
  saveSettings({ auto: false });
});
els.enabled.addEventListener("change", () => scheduleAutoSave(0));
els.debug.addEventListener("change", () => scheduleAutoSave(0));
els.tmdbApiKey.addEventListener("input", () => scheduleAutoSave(600));
els.connectBtn.addEventListener("click", onConnect);
els.disconnectBtn.addEventListener("click", onDisconnect);
els.testBtn.addEventListener("click", onTest);
els.refreshLogsBtn.addEventListener("click", loadLogs);
els.exportLogsBtn.addEventListener("click", onExportLogs);
els.clearLogsBtn.addEventListener("click", onClearLogs);

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "local") return;
  if (changes.auth || changes.settings) {
    load();
  }
  if (changes.debugLogs) {
    loadLogs();
  }
});

load();
loadLogs();
