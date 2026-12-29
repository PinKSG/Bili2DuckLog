import { MSG } from "../shared/messages.js";

let state = null;
let busy = false;

const bannerEl = document.getElementById("banner");
const pageCardEl = document.getElementById("pageCard");
const accountCardEl = document.getElementById("accountCard");
const enabledToggleEl = document.getElementById("enabledToggle");
const versionEl = document.getElementById("version");
const openOptionsEl = document.getElementById("openOptions");

async function send(message) {
  const res = await chrome.runtime.sendMessage(message);
  if (!res) throw new Error("后台没有响应，请重新打开扩展");
  if (!res.ok) {
    const err = new Error(res.error?.message || "请求失败");
    err.code = res.error?.code;
    throw err;
  }
  return res.data;
}

function showBanner(message, type = "error") {
  bannerEl.textContent = message;
  bannerEl.className = `banner ${type}`;
}

function hideBanner() {
  bannerEl.className = "banner hidden";
  bannerEl.textContent = "";
}

function createButton(label, className, onClick) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = className;
  btn.textContent = label;
  btn.addEventListener("click", onClick);
  return btn;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

function createProBadge() {
  const badge = document.createElement("span");
  badge.className = "pro-badge";
  badge.title = "Ducklog Pro";
  badge.innerHTML =
    '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11.017 2.814a1 1 0 0 1 1.966 0l1.051 5.558a2 2 0 0 0 1.594 1.594l5.558 1.051a2 2 0 0 1 0 1.966l-5.558 1.051a2 2 0 0 0-1.594 1.594l-1.051 5.558a2 2 0 0 1-1.966 0l-1.051-5.558a2 2 0 0 0-1.594-1.594l-5.558-1.051a2 2 0 0 1 0-1.966l5.558-1.051a2 2 0 0 0 1.594-1.594z"></path><path d="M20 2v4"></path><path d="M22 4h-4"></path><circle cx="4" cy="20" r="2"></circle></svg>Pro';
  return badge;
}

const REASON_TEXT = {
  needs_mapping: "尚未自动匹配到对应影视，无法同步",
  invalid_episode_number: "当前集号无法解析",
  invalid_season_number: "季号配置无效",
  invalid_tmdb_id: "影视匹配无效",
  episode_not_found: "未在 B 站剧集列表中找到当前集",
  not_bangumi: "当前内容不是 B 站官方影视资源"
};

const PHASE_TEXT = {
  watching: "正在观看 · 已同步",
  paused: "已暂停 · 续播进度已保存",
  stopped: "已停止 · 已上报",
  idle: "等待播放"
};

function openDucklogLogin() {
  chrome.tabs.create({ url: "https://ducklog.feifeiduck.cn/login" });
}

function openOptions() {
  chrome.runtime.openOptionsPage();
}

function renderPageCard() {
  pageCardEl.replaceChildren();
  const tab = state.tab;

  if (!tab || !tab.epId) {
    pageCardEl.appendChild(el("div", "page-title", "未检测到影视内容"));
    pageCardEl.appendChild(el("div", "hint", "仅同步 B 站官方影视"));
    return;
  }

  const res = tab.resolved;

  if (tab.resolving || (!res && !tab.resolveError)) {
    pageCardEl.appendChild(el("div", "page-title", "正在识别影视内容…"));
    pageCardEl.appendChild(el("div", "hint", "正在读取 B 站剧集信息"));
    return;
  }

  if (tab.resolveError) {
    pageCardEl.appendChild(el("div", "page-title", "识别失败"));
    pageCardEl.appendChild(el("div", "hint", tab.resolveError));
    const actions = el("div", "page-actions");
    actions.appendChild(createButton("重试识别", "btn btn-secondary btn-small", onRefreshTab));
    pageCardEl.appendChild(actions);
    return;
  }

  const episode = res.episode || {};
  const isMovie = res.seasonType === 2;
  let epNumberText;
  if (isMovie) {
    epNumberText = episode.longTitle || episode.rawTitle || "正片";
  } else if (res.seasonType === 7) {
    epNumberText =
      episode.rawTitle || (episode.number != null ? `第 ${episode.number} 期` : "当前期");
  } else if (episode.number !== null && episode.number !== undefined) {
    const unit = res.seasonType === 3 || res.seasonType === 5 ? "集" : "话";
    epNumberText = `第 ${episode.number} ${unit}`;
  } else {
    epNumberText = episode.rawTitle || "当前集";
  }
  const epTitleText =
    episode.longTitle && episode.longTitle !== epNumberText ? ` · ${episode.longTitle}` : "";

  pageCardEl.appendChild(
    el("div", "page-title", res.seasonTitle || res.title || "未知影视内容")
  );
  pageCardEl.appendChild(el("div", "page-ep", `${epNumberText}${epTitleText}`));

  if (!res.allowed) {
    pageCardEl.appendChild(
      el("div", "mapping-line", "当前内容不是 B 站官方影视资源，不同步")
    );
    return;
  }

  if (res.mapped && res.target) {
    if (!state.settings.enabled) {
      pageCardEl.appendChild(el("div", "status-line muted", "同步已关闭"));
      return;
    }
    let statusText = PHASE_TEXT[tab.phase] || "等待播放";
    const progressSuffix = ` · ${(Number(tab.progress) || 0).toFixed(1)}%`;
    if (tab.phase === "idle") {
      const playedSeconds = Math.max(0, Math.min(30, Number(tab.playedSeconds) || 0));
      if (tab.playing) {
        statusText = `播放满 30 秒开始同步 · ${playedSeconds} s${progressSuffix}`;
      } else if (playedSeconds > 0) {
        statusText = `已暂停 · ${playedSeconds} s${progressSuffix}`;
      } else {
        statusText = `等待播放${progressSuffix}`;
      }
    } else {
      if (state.pendingCount > 0 && (tab.phase === "watching" || tab.phase === "paused")) {
        statusText = tab.phase === "watching" ? "正在观看 · 等待上报" : "已暂停 · 等待上报";
      }
      statusText += progressSuffix;
    }
    const statusLine = el("div", "status-line");
    const dot = el("span", `phase-dot ${tab.phase}`);
    statusLine.append(dot, document.createTextNode(statusText));
    pageCardEl.appendChild(statusLine);
    return;
  }

  const reason = REASON_TEXT[res.reason] || "尚未自动匹配到对应影视，无法同步";
  let reasonText = reason;
  if (res.reason === "invalid_episode_number" && episode.rawTitle) {
    reasonText = `${reason}「${episode.rawTitle}」`;
  }
  pageCardEl.appendChild(el("div", "mapping-line warning", reasonText));
  let hintText;
  if (res.reason === "needs_mapping") {
    hintText = "请登录 Ducklog 网页后点击「重试识别」；也可在设置中填写 TMDB API Key";
  } else if (res.reason === "episode_not_found") {
    hintText = "花絮、预告等非正片内容不同步；切回正片后会自动重新识别";
  } else {
    hintText = "请点击「重试识别」或刷新播放页后重试";
  }
  pageCardEl.appendChild(el("div", "hint", hintText));

  const actions = el("div", "page-actions");
  actions.appendChild(createButton("重试识别", "btn btn-primary btn-small", onRefreshTab));
  if (res.reason === "needs_mapping") {
    actions.appendChild(
      createButton("登录 Ducklog 网页", "btn btn-secondary btn-small", openDucklogLogin)
    );
  } else {
    actions.appendChild(createButton("打开设置", "btn btn-secondary btn-small", openOptions));
  }
  pageCardEl.appendChild(actions);
}

function renderAccount() {
  accountCardEl.replaceChildren();

  const row = el("div", "row");
  const status = el("div", "status");
  const dot = el("span", `dot${state.connected ? " ok" : ""}`);
  status.appendChild(dot);

  const info = document.createElement("div");
  const label = el("div", "label");
  const hint = el("div", "hint");

  if (state.connected) {
    const nameRow = el("div", "name-line");
    nameRow.appendChild(
      el("span", "name-text", state.user?.name || state.user?.username || "已连接 Ducklog")
    );
    if (state.isPro) nameRow.appendChild(createProBadge());
    info.appendChild(nameRow);
    hint.textContent = state.user?.username ? `@${state.user.username}` : "已连接";
    info.appendChild(hint);
  } else {
    label.textContent = "尚未连接 Ducklog";
    hint.textContent = "连接后播放官方影视会自动同步";
    info.append(label, hint);
  }

  status.appendChild(info);
  row.appendChild(status);

  if (state.connected) {
    const disconnectBtn = createButton("断开", "btn btn-ghost", onDisconnect);
    disconnectBtn.disabled = busy;
    row.appendChild(disconnectBtn);
  }
  accountCardEl.appendChild(row);

  if (state.connected) {
    const actions = el("div", "actions");
    const refreshBtn = createButton(
      busy ? "刷新中…" : "刷新账号",
      "btn btn-secondary",
      onRefreshUser
    );
    refreshBtn.disabled = busy;
    actions.appendChild(refreshBtn);
    accountCardEl.appendChild(actions);
    return;
  }

  const connectBtn = createButton(
    busy ? "等待授权…" : "连接 Ducklog",
    "btn btn-primary full",
    onConnect
  );
  connectBtn.disabled = busy;
  accountCardEl.appendChild(connectBtn);
}

function render() {
  if (!state) return;
  versionEl.textContent = `v${state.version}`;
  enabledToggleEl.checked = Boolean(state.settings.enabled);
  renderPageCard();
  renderAccount();
}

async function load() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    state = await send({ type: MSG.GET_POPUP_STATE, tabId: tab?.id });
    render();
  } catch (err) {
    showBanner(err.message || "加载状态失败");
  }
}

async function onConnect() {
  if (busy) return;
  busy = true;
  hideBanner();
  render();
  try {
    const data = await send({ type: MSG.CONNECT });
    await load();
    if (data.warning) {
      showBanner(`已授权，但获取用户信息失败：${data.warning}`, "warn");
    } else {
      showBanner("已连接 Ducklog", "success");
    }
  } catch (err) {
    showBanner(err.message || "连接失败");
  } finally {
    busy = false;
    render();
  }
}

async function onDisconnect() {
  if (busy) return;
  if (!window.confirm("确定断开 Ducklog 连接？")) return;
  busy = true;
  hideBanner();
  render();
  try {
    await send({ type: MSG.DISCONNECT });
    await load();
    showBanner("已断开连接", "success");
  } catch (err) {
    showBanner(err.message || "断开失败");
  } finally {
    busy = false;
    render();
  }
}

async function onRefreshUser() {
  if (busy) return;
  busy = true;
  hideBanner();
  render();
  try {
    await send({ type: MSG.REFRESH_USER });
    await load();
    showBanner("账号信息已刷新", "success");
  } catch (err) {
    showBanner(err.message || "刷新失败");
  } finally {
    busy = false;
    render();
  }
}

async function onToggleEnabled() {
  const next = enabledToggleEl.checked;
  enabledToggleEl.disabled = true;
  try {
    const data = await send({ type: MSG.UPDATE_SETTINGS, patch: { enabled: next } });
    state.settings = data.settings;
    showBanner(next ? "已开启同步" : "已暂停同步", "success");
    await load();
  } catch (err) {
    enabledToggleEl.checked = !next;
    showBanner(err.message || "保存设置失败");
  } finally {
    enabledToggleEl.disabled = false;
  }
}

async function onRefreshTab() {
  try {
    state = await send({ type: MSG.REFRESH_TAB, tabId: state.activeTabId });
    render();
  } catch (err) {
    showBanner(err.message || "重新识别失败");
  }
}

enabledToggleEl.addEventListener("change", onToggleEnabled);
openOptionsEl.addEventListener("click", openOptions);

setInterval(() => {
  if (state?.tab?.epId && state.tab.phase === "idle" && state.tab.playing) {
    load();
  }
}, 1000);

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === "session") {
    const relevant = Object.keys(changes).some((key) => key.startsWith("tabState:"));
    if (relevant) load();
    return;
  }
  if (areaName === "local") {
    if (changes.auth || changes.settings || changes.mappingCache || changes.pendingQueue) {
      load();
    }
  }
});

load();
