import { MSG } from "../shared/messages.js";
import { AppError, serializeError } from "../shared/errors.js";
import * as auth from "./auth.js";
import * as ducklog from "./ducklog.js";
import * as storage from "./storage.js";
import * as scrobble from "./scrobble.js";
import * as queue from "./queue.js";
import { logDebug, getDebugLogs, clearDebugLogs } from "./debug.js";

const TICK_ALARM = "biliducklog-tick";

function publicSettings(settings) {
  return {
    enabled: settings.enabled,
    tmdbApiKey: settings.tmdbApiKey,
    debug: settings.debug
  };
}

async function getActiveTabId(explicitTabId) {
  if (Number.isInteger(explicitTabId)) return explicitTabId;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab?.id ?? null;
}

async function buildState() {
  const [authData, settings] = await Promise.all([storage.getAuth(), storage.getSettings()]);

  const connected = Boolean(authData?.accessToken);
  const user = connected ? authData.user || null : null;
  return {
    connected,
    user,
    isPro: Boolean(user?.vip === true),
    tokenExpiresAt: connected ? authData.expiresAt || null : null,
    settings: publicSettings(settings),
    version: chrome.runtime.getManifest().version
  };
}

async function refreshStoredUser() {
  const authData = await storage.getAuth();
  if (!authData?.accessToken) return;
  try {
    const user = await ducklog.getMe();
    await storage.updateAuth({ user });
  } catch (err) {
    logDebug("warn", "刷新用户会员状态失败", serializeError(err));
  }
}

async function buildPopupState(explicitTabId) {
  const base = await buildState();
  const tabId = await getActiveTabId(explicitTabId);
  const tabState = tabId ? await scrobble.getTabState(tabId) : null;
  return {
    ...base,
    activeTabId: tabId,
    tab: scrobble.publicTabState(tabState),
    pendingCount: await queue.getPendingCount()
  };
}

async function getPageEpInfo(tabId) {
  if (!tabId) return null;
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      func: () => {
        try {
          const ssr =
            (typeof playurlSSRData !== "undefined" && playurlSSRData) ||
            window.playurlSSRData ||
            null;
          const result = ssr?.data?.result;
          const ssrEpId =
            result?.supplement?.ogv_episode_info?.episode_id ??
            result?.play_view_business_info?.episode_info?.ep_id ??
            result?.episode_info?.ep_id;
          const ssrSeasonId =
            result?.supplement?.ogv_season_info?.season_id ??
            result?.play_view_business_info?.season_info?.season_id;
          if (ssrEpId) {
            return {
              epId: String(ssrEpId),
              seasonId: ssrSeasonId ? String(ssrSeasonId) : null
            };
          }

          const state = window.__INITIAL_STATE__;
          const epInfo = state?.epInfo || state?.mediaInfo?.epInfo || null;
          if (!epInfo) return null;
          const epId = epInfo.id ?? epInfo.ep_id ?? epInfo.epId;
          if (!epId) return null;
          return {
            epId: String(epId),
            seasonId: epInfo.season_id ? String(epInfo.season_id) : null
          };
        } catch {
          return null;
        }
      }
    });
    return results?.[0]?.result || null;
  } catch (err) {
    logDebug("error", "读取页面 epInfo 失败", { tabId, error: err?.message || String(err) });
    return null;
  }
}

async function handleMessage(message, sender) {
  switch (message?.type) {
    case MSG.GET_STATE:
      return { ok: true, data: await buildState() };

    case MSG.GET_POPUP_STATE:
      return { ok: true, data: await buildPopupState(message.tabId) };

    case MSG.UPDATE_SETTINGS: {
      const previous = await storage.getSettings();
      const patch = message.patch || {};
      const allowed = ["enabled", "tmdbApiKey", "debug"];
      const clean = {};
      for (const key of allowed) {
        if (!(key in patch)) continue;
        if (key === "tmdbApiKey") {
          clean[key] = String(patch[key] || "").trim();
        } else {
          clean[key] = Boolean(patch[key]);
        }
      }
      const settings = await storage.updateSettings(clean);
      logDebug("info", "设置已更新", clean);

      if (previous.enabled && !settings.enabled) {
        await scrobble.handleSyncDisabled();
      }

      const mappingRelevantChanged = previous.tmdbApiKey !== settings.tmdbApiKey;
      if (settings.enabled && mappingRelevantChanged) {
        scrobble.refreshAllTabs().catch((err) => {
          logDebug("error", "刷新所有标签页解析失败", serializeError(err));
        });
      }

      return {
        ok: true,
        data: {
          settings: publicSettings(settings)
        }
      };
    }

    case MSG.CONNECT: {
      await auth.connect();
      let warning = null;
      try {
        const user = await ducklog.getMe();
        await storage.updateAuth({ user });
      } catch (err) {
        warning = serializeError(err).message;
        logDebug("error", "授权成功但获取用户信息失败", serializeError(err));
      }
      queue.processQueue().catch(() => {});
      return { ok: true, data: { state: await buildState(), warning } };
    }

    case MSG.DISCONNECT:
      await auth.disconnect();
      await queue.clearQueue();
      await scrobble.resetAll();
      return { ok: true, data: await buildState() };

    case MSG.REFRESH_USER: {
      const user = await ducklog.getMe();
      await storage.updateAuth({ user });
      return { ok: true, data: await buildState() };
    }

    case MSG.TEST_CONNECTION: {
      const started = Date.now();
      const user = await ducklog.getMe();
      await storage.updateAuth({ user });
      return {
        ok: true,
        data: {
          user,
          latencyMs: Date.now() - started
        }
      };
    }

    case MSG.PLAYER_EVENT: {
      const tabId = sender?.tab?.id;
      if (tabId) {
        await scrobble.handlePlayerEvent(message, tabId);
      }
      return { ok: true, data: null };
    }

    case MSG.PAGE_EP_INFO: {
      const info = await getPageEpInfo(sender?.tab?.id);
      return { ok: true, data: info };
    }

    case MSG.REFRESH_TAB: {
      const tabId = await getActiveTabId(message.tabId);
      if (tabId) await scrobble.refreshTab(tabId);
      return { ok: true, data: await buildPopupState(tabId) };
    }

    case MSG.GET_DEBUG_LOGS:
      return { ok: true, data: await getDebugLogs() };

    case MSG.CLEAR_DEBUG_LOGS:
      await clearDebugLogs();
      return { ok: true, data: true };

    default:
      throw new AppError("unknown_message", `未知消息类型：${message?.type}`);
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  handleMessage(message, sender)
    .then(sendResponse)
    .catch((err) => {
      const error = serializeError(err);
      logDebug("error", "消息处理失败", { type: message?.type, error });
      sendResponse({ ok: false, error });
    });
  return true;
});

async function ensureTickAlarm() {
  try {
    const existing = await chrome.alarms.get(TICK_ALARM);
    if (!existing) {
      chrome.alarms.create(TICK_ALARM, { periodInMinutes: 1 });
    }
  } catch {
    // 忽略 alarms 初始化错误
  }
}

chrome.runtime.onInstalled.addListener(() => {
  ensureTickAlarm();
});

chrome.runtime.onStartup.addListener(() => {
  ensureTickAlarm();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === TICK_ALARM) {
    scrobble
      .handleAlarm()
      .catch((err) => logDebug("error", "定时任务执行失败", serializeError(err)));
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  scrobble
    .handleTabRemoved(tabId)
    .catch((err) => logDebug("error", "清理关闭标签页失败", serializeError(err)));
});

ensureTickAlarm();
storage.removeLocal("mappingCache").catch(() => {});
storage.removeLocal("mappings").catch(() => {});
refreshStoredUser().catch(() => {});
queue.processQueue().catch(() => {});
