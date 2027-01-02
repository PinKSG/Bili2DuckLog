import { TAB_STATE_PREFIX } from "../shared/constants.js";
import {
  getSettings,
  getSession,
  setSession,
  removeSession,
  getAllSession
} from "./storage.js";
import { resolveEpisode } from "./resolver.js";
import * as queue from "./queue.js";
import { logDebug } from "./debug.js";

// 防止误触：本次进入播放后累计播放满 30 秒（暂停不计时）才开始向 Ducklog 同步
const START_MIN_PLAY_MS = 30_000;
const START_DEBOUNCE_MS = 1200;
const PAUSE_DEBOUNCE_MS = 1500;
const SEEK_UPDATE_DEBOUNCE_MS = 800;
const PROGRESS_UPDATE_INTERVAL_MS = 30_000;
const HEARTBEAT_TIMEOUT_WATCHING_MS = 45_000;
const HEARTBEAT_TIMEOUT_PAUSED_MS = 150_000;
const RESOLVE_RETRY_DELAY_MS = 5000;

const tabQueues = new Map();
const timers = new Map();

function withTab(tabId, fn) {
  const key = String(tabId);
  const prev = tabQueues.get(key) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  tabQueues.set(key, next.catch(() => {}));
  return next;
}

export function computeProgress(currentTime, duration) {
  if (!Number.isFinite(currentTime) || !Number.isFinite(duration) || duration <= 0) return null;
  const value = Math.min(100, Math.max(0, (currentTime / duration) * 100));
  return Math.round(value * 10) / 10;
}

function createState(tabId, epId = null) {
  const now = Date.now();
  return {
    tabId: Number(tabId),
    epId: epId ? String(epId) : null,
    phase: "idle",
    resolved: null,
    resolveError: null,
    resolveRetryAt: 0,
    resolving: false,
    playing: false,
    seeking: false,
    lastProgress: 0,
    lastCurrentTime: 0,
    lastDuration: 0,
    playAccumulatedMs: 0,
    sessionPlayedMs: 0,
    lastSampleTime: null,
    lastSamplePlaying: false,
    lastSampleSeeking: false,
    playStartedAt: null,
    pendingStartAt: null,
    startCheckAt: null,
    pauseReportAt: null,
    started: false,
    lastSentType: null,
    lastSentAt: null,
    lastSentProgress: null,
    lastHeartbeatAt: now,
    lastEventAt: now,
    updatedAt: now
  };
}

function tabStateKey(tabId) {
  return `${TAB_STATE_PREFIX}${tabId}`;
}

export async function getTabState(tabId) {
  return getSession(tabStateKey(tabId), null);
}

async function saveTabState(state) {
  state.updatedAt = Date.now();
  await setSession(tabStateKey(state.tabId), state);
}

async function deleteTabState(tabId) {
  await removeSession(tabStateKey(tabId));
}

async function getAllTabStates() {
  const all = await getAllSession();
  const states = [];
  for (const [key, value] of Object.entries(all)) {
    if (key.startsWith(TAB_STATE_PREFIX) && value && typeof value === "object") {
      states.push(value);
    }
  }
  return states;
}

function isActive(state) {
  return state.phase === "watching" || state.phase === "paused";
}

function isMappable(resolved) {
  return Boolean(
    resolved &&
      resolved.allowed &&
      resolved.mapped &&
      !resolved.disabled &&
      resolved.target
  );
}

function clearTimer(key) {
  const timer = timers.get(key);
  if (timer) {
    clearTimeout(timer);
    timers.delete(key);
  }
}

function clearTabTimers(tabId) {
  clearTimer(`${tabId}:start`);
  clearTimer(`${tabId}:check`);
  clearTimer(`${tabId}:pause`);
}

function syncTimers(state) {
  const tabId = state.tabId;
  const now = Date.now();

  const startKey = `${tabId}:start`;
  if (state.pendingStartAt) {
    clearTimer(startKey);
    const delay = Math.max(0, state.pendingStartAt - now);
    timers.set(
      startKey,
      setTimeout(() => {
        timers.delete(startKey);
        flushStart(tabId).catch(() => {});
      }, delay)
    );
  } else {
    clearTimer(startKey);
  }

  const checkKey = `${tabId}:check`;
  if (state.startCheckAt) {
    clearTimer(checkKey);
    const delay = Math.max(0, state.startCheckAt - now);
    timers.set(
      checkKey,
      setTimeout(() => {
        timers.delete(checkKey);
        checkStart(tabId).catch(() => {});
      }, delay)
    );
  } else {
    clearTimer(checkKey);
  }

  const pauseKey = `${tabId}:pause`;
  if (state.pauseReportAt) {
    clearTimer(pauseKey);
    const delay = Math.max(0, state.pauseReportAt - now);
    timers.set(
      pauseKey,
      setTimeout(() => {
        timers.delete(pauseKey);
        flushPause(tabId).catch(() => {});
      }, delay)
    );
  } else {
    clearTimer(pauseKey);
  }
}

function toResolvedSummary(res) {
  return {
    allowed: Boolean(res.allowed),
    mapped: Boolean(res.mapped),
    disabled: Boolean(res.disabled),
    reason: res.reason || null,
    seasonId: res.seasonId || null,
    seasonType: res.seasonType ?? null,
    title: res.title || "",
    seasonTitle: res.seasonTitle || "",
    seriesTitle: res.seriesTitle || "",
    seasonNumber: res.seasonNumber ?? null,
    seasonNumberInferred: Boolean(res.seasonNumberInferred),
    episodeCount: res.episodeCount ?? null,
    publishYear: res.publishYear ?? null,
    releaseDate: res.releaseDate ?? null,
    releaseYear: res.releaseYear ?? null,
    matchYear: res.matchYear ?? null,
    preview: res.preview || null,
    episode: res.episode || null,
    mapping: res.mapping || null,
    target: res.target || null
  };
}

function buildPayload(target, progress) {
  const value = Math.round(Math.min(100, Math.max(0, Number(progress) || 0)) * 10) / 10;
  if (target.mediaType === "movie") {
    const movie = { ids: { tmdb: target.tmdbId ?? target.tmdbShowId } };
    if (target.showTitle) movie.title = target.showTitle;
    if (target.year) movie.year = target.year;
    return { movie, progress: value };
  }
  const show = { ids: { tmdb: target.tmdbShowId } };
  if (target.showTitle) show.title = target.showTitle;
  if (target.year) show.year = target.year;
  return {
    show,
    episode: {
      season: target.seasonNumber,
      number: target.episodeNumber
    },
    progress: value
  };
}

function canRetryResolve(state, now) {
  return !state.resolved && !state.resolving && now >= (state.resolveRetryAt || 0);
}

async function resolveState(state, settings) {
  if (!state.epId) {
    state.resolved = null;
    state.resolveError = null;
    return;
  }
  state.resolving = true;
  state.resolveError = null;
  try {
    const res = await resolveEpisode(state.epId);
    state.resolved = toResolvedSummary(res);
    state.resolveRetryAt = 0;
  } catch (err) {
    state.resolved = null;
    state.resolveError = err?.message || String(err);
    state.resolveRetryAt = Date.now() + RESOLVE_RETRY_DELAY_MS;
    logDebug("error", "解析影视内容失败", { epId: state.epId, error: state.resolveError });
  } finally {
    state.resolving = false;
  }
}

// 累计本次会话实际播放的内容时长（跨暂停累计，不把拖动/快进跳过的内容算作已播放）
function accumulateSessionPlayed(state, message, event) {
  const nowTime = Number.isFinite(message.currentTime) ? message.currentTime : state.lastSampleTime;
  const currentSeeking = event === "seeking" || message.seeking === true;
  const currentPaused = message.paused === true;
  const prevTime = state.lastSampleTime;
  const prevPlaying = state.lastSamplePlaying;
  const prevSeeking = state.lastSampleSeeking;

  if (
    prevTime !== null &&
    prevTime !== undefined &&
    prevPlaying &&
    !prevSeeking &&
    !currentSeeking &&
    event !== "playing" &&
    event !== "seeked" &&
    event !== "ended" &&
    event !== "page_leave" &&
    nowTime > prevTime
  ) {
    const deltaMs = (nowTime - prevTime) * 1000;
    // 单次采样间隔内的正常播放才计入；超过 10 秒视为拖动/跳转/挂起，不计入已观看内容
    if (deltaMs <= 10_000) {
      state.sessionPlayedMs = (state.sessionPlayedMs || 0) + deltaMs;
    }
  }

  state.lastSampleTime = nowTime;
  state.lastSamplePlaying =
    !currentPaused && !currentSeeking && event !== "ended" && event !== "page_leave";
  state.lastSampleSeeking = currentSeeking;
}

function maybeStart(state, now) {
  if (!isMappable(state.resolved)) return;
  if (!state.playing || state.seeking) return;
  if (state.phase === "watching") return;
  if (state.pendingStartAt) return;

  if (state.phase === "paused" && state.started) {
    state.startCheckAt = null;
    state.pendingStartAt = now + START_DEBOUNCE_MS;
    return;
  }

  if (state.playStartedAt === null || state.playStartedAt === undefined) {
    state.playStartedAt = now;
  }
  const playingMs = (state.playAccumulatedMs || 0) + Math.max(0, now - state.playStartedAt);
  if (playingMs >= START_MIN_PLAY_MS) {
    state.startCheckAt = null;
    state.pendingStartAt = now + START_DEBOUNCE_MS;
  } else {
    state.startCheckAt = now + Math.max(0, START_MIN_PLAY_MS - playingMs);
  }
}

async function checkStart(tabId) {
  await withTab(tabId, async () => {
    const settings = await getSettings();
    const state = await getTabState(tabId);
    if (!state || !state.startCheckAt) return;

    const now = Date.now();
    if (now < state.startCheckAt - 50) {
      syncTimers(state);
      return;
    }

    state.startCheckAt = null;
    if (settings.enabled && state.playing && !state.seeking && isMappable(state.resolved)) {
      maybeStart(state, now);
    }
    await saveTabState(state);
    syncTimers(state);
  });
}

async function stopEpisode(state, progress, reason) {
  const now = Date.now();
  state.pendingStartAt = null;
  state.startCheckAt = null;
  state.pauseReportAt = null;

  if (state.started || state.phase === "watching" || state.phase === "paused") {
    if (isMappable(state.resolved)) {
      const value = progress === null || progress === undefined ? state.lastProgress || 0 : progress;
      await queue.enqueue({
        tabId: state.tabId,
        epId: state.epId,
        type: "stop",
        payload: buildPayload(state.resolved.target, value)
      });
      logDebug("info", "已加入 stop", {
        tabId: state.tabId,
        epId: state.epId,
        reason,
        progress: value
      });
    }
  }

  state.phase = "stopped";
  state.started = false;
  state.playing = false;
  state.playAccumulatedMs = 0;
  state.sessionPlayedMs = 0;
  state.lastSampleTime = null;
  state.lastSamplePlaying = false;
  state.lastSampleSeeking = false;
  state.playStartedAt = null;
  state.lastSentType = "stop";
  state.lastSentAt = now;
  state.updatedAt = now;
}

async function flushStart(tabId) {
  await withTab(tabId, async () => {
    const settings = await getSettings();
    const state = await getTabState(tabId);
    if (!state || !state.pendingStartAt) return;

    const now = Date.now();
    if (now < state.pendingStartAt - 50) {
      syncTimers(state);
      return;
    }

    if (!settings.enabled || !state.playing || state.seeking || !isMappable(state.resolved)) {
      state.pendingStartAt = null;
      state.startCheckAt = null;
      if (!state.playing && state.phase === "watching" && !state.pauseReportAt) {
        state.pauseReportAt = now + PAUSE_DEBOUNCE_MS;
      }
      await saveTabState(state);
      syncTimers(state);
      return;
    }

    const progress = state.lastProgress || 0;
    if (
      state.phase === "watching" &&
      state.lastSentType === "start" &&
      Math.abs((state.lastSentProgress ?? -1) - progress) < 1
    ) {
      state.pendingStartAt = null;
      await saveTabState(state);
      syncTimers(state);
      return;
    }

    await queue.enqueue({
      tabId,
      epId: state.epId,
      type: "start",
      payload: buildPayload(state.resolved.target, progress)
    });

    state.phase = "watching";
    state.started = true;
    state.pendingStartAt = null;
    state.startCheckAt = null;
    state.pauseReportAt = null;
    state.lastSentType = "start";
    state.lastSentAt = now;
    state.lastSentProgress = progress;
    await saveTabState(state);
    syncTimers(state);

    logDebug("info", "已上报 start", {
      tabId,
      epId: state.epId,
      progress,
      target: state.resolved.target
    });
  });
}

async function flushPause(tabId) {
  await withTab(tabId, async () => {
    const settings = await getSettings();
    const state = await getTabState(tabId);
    if (!state || !state.pauseReportAt) return;

    const now = Date.now();
    if (now < state.pauseReportAt - 50) {
      syncTimers(state);
      return;
    }

    state.pauseReportAt = null;

    if (
      !settings.enabled ||
      state.playing ||
      state.seeking ||
      (state.phase !== "watching" && state.phase !== "paused") ||
      !state.started ||
      !isMappable(state.resolved)
    ) {
      await saveTabState(state);
      syncTimers(state);
      return;
    }

    const progress = state.lastProgress || 0;
    if (
      state.lastSentType === "pause" &&
      Math.abs((state.lastSentProgress ?? -1) - progress) < 0.5
    ) {
      await saveTabState(state);
      syncTimers(state);
      return;
    }

    await queue.enqueue({
      tabId,
      epId: state.epId,
      type: "pause",
      payload: buildPayload(state.resolved.target, progress)
    });

    state.phase = "paused";
    state.lastSentType = "pause";
    state.lastSentAt = now;
    state.lastSentProgress = progress;
    await saveTabState(state);
    syncTimers(state);

    logDebug("info", "已上报 pause", {
      tabId,
      epId: state.epId,
      progress
    });
  });
}

async function applyRoute(tabId, message, state, settings) {
  const now = Date.now();
  const newEpId = message.epId !== null && message.epId !== undefined ? String(message.epId) : null;

  if (newEpId !== state.epId) {
    if (state.epId && isActive(state)) {
      const leaveProgress = computeProgress(message.currentTime, message.duration);
      if (leaveProgress !== null) state.lastProgress = leaveProgress;
      await stopEpisode(state, state.lastProgress, newEpId ? "episode_change" : "page_leave");
      await saveTabState(state);
    }
    clearTabTimers(tabId);
    state = createState(tabId, newEpId);
  }

  state.lastHeartbeatAt = now;
  state.lastEventAt = now;
  if (Number.isFinite(message.currentTime)) state.lastCurrentTime = message.currentTime;
  if (Number.isFinite(message.duration) && message.duration > 0) {
    state.lastDuration = message.duration;
  }
  const progress = computeProgress(message.currentTime, message.duration);
  if (progress !== null) state.lastProgress = progress;
  if (message.paused !== undefined) state.playing = !message.paused;
  state.lastSampleTime = Number.isFinite(message.currentTime) ? message.currentTime : null;
  state.lastSamplePlaying = message.paused === false && !message.seeking;
  state.lastSampleSeeking = Boolean(message.seeking);

  if (newEpId && canRetryResolve(state, now)) {
    await resolveState(state, settings);
  }

  if (state.playing && isMappable(state.resolved)) {
    maybeStart(state, now);
  }

  await saveTabState(state);
  syncTimers(state);
}

export async function handlePlayerEvent(message, tabId) {
  if (!tabId || !message?.event) return;

  await withTab(tabId, async () => {
    const settings = await getSettings();
    let state = (await getTabState(tabId)) || createState(tabId);
    const now = Date.now();
    const event = message.event;

    if (event === "route") {
      await applyRoute(tabId, message, state, settings);
      return;
    }

    const msgEpId = message.epId !== null && message.epId !== undefined ? String(message.epId) : null;
    if (msgEpId && msgEpId !== state.epId) {
      await applyRoute(tabId, { ...message, event: "route" }, state, settings);
      return;
    }
    if (!state.epId) return;

    state.lastHeartbeatAt = now;
    state.lastEventAt = now;
    accumulateSessionPlayed(state, message, event);

    if (event === "page_leave") {
      const leaveProgress = computeProgress(message.currentTime, message.duration);
      if (leaveProgress !== null) state.lastProgress = leaveProgress;
      if (Number.isFinite(message.duration) && message.duration > 0) {
        state.lastDuration = message.duration;
      }
      if (Number.isFinite(message.currentTime)) state.lastCurrentTime = message.currentTime;
      if (isActive(state)) {
        await stopEpisode(state, state.lastProgress, "page_leave");
      }
      clearTabTimers(tabId);
      await saveTabState(state);
      return;
    }

    const progress = computeProgress(message.currentTime, message.duration);
    if (Number.isFinite(message.duration) && message.duration > 0) {
      state.lastDuration = message.duration;
    }
    if (Number.isFinite(message.currentTime)) {
      state.lastCurrentTime = message.currentTime;
    }
    if (progress !== null) state.lastProgress = progress;

    switch (event) {
      case "playing": {
        state.playing = true;
        state.seeking = false;
        state.pauseReportAt = null;
        if (!state.resolved && canRetryResolve(state, now)) {
          await resolveState(state, settings);
        }
        if (isMappable(state.resolved)) maybeStart(state, now);
        break;
      }
      case "pause": {
        state.playing = false;
        if (state.playStartedAt !== null && state.playStartedAt !== undefined) {
          state.playAccumulatedMs =
            (state.playAccumulatedMs || 0) + Math.max(0, now - state.playStartedAt);
          state.playStartedAt = null;
        }
        state.pendingStartAt = null;
        state.startCheckAt = null;
        if (state.phase === "watching" && !state.seeking) {
          state.pauseReportAt = now + PAUSE_DEBOUNCE_MS;
        }
        break;
      }
      case "seeking": {
        state.seeking = true;
        state.pendingStartAt = null;
        state.pauseReportAt = null;
        state.startCheckAt = null;
        break;
      }
      case "seeked": {
        state.seeking = false;
        if (message.paused) {
          state.playing = false;
          state.pendingStartAt = null;
          state.startCheckAt = null;
          if ((state.phase === "watching" || state.phase === "paused") && state.started) {
            state.pauseReportAt = now + PAUSE_DEBOUNCE_MS;
          }
        } else {
          state.playing = true;
          if (!state.resolved && canRetryResolve(state, now)) {
            await resolveState(state, settings);
          }
          if (isMappable(state.resolved)) {
            if (state.phase === "watching") {
              // 播放中拖动/快进：防抖后重新上报 start 以更新正在观看进度
              state.pendingStartAt = now + SEEK_UPDATE_DEBOUNCE_MS;
            } else {
              maybeStart(state, now);
            }
          }
        }
        break;
      }
      case "ended": {
        state.playing = false;
        state.pauseReportAt = null;
        state.pendingStartAt = null;
        state.startCheckAt = null;
        if (isActive(state)) {
          await stopEpisode(state, 100, "ended");
        }
        break;
      }
      case "waiting": {
        break;
      }
      case "heartbeat": {
        const paused = Boolean(message.paused);
        state.playing = !paused;
        if (paused) {
          if (state.playStartedAt !== null && state.playStartedAt !== undefined) {
            state.playAccumulatedMs =
              (state.playAccumulatedMs || 0) + Math.max(0, now - state.playStartedAt);
            state.playStartedAt = null;
          }
          state.pendingStartAt = null;
          state.startCheckAt = null;
          if (state.phase === "watching" && !state.seeking && !state.pauseReportAt) {
            state.pauseReportAt = now + PAUSE_DEBOUNCE_MS;
          }
        } else {
          if (state.playStartedAt === null || state.playStartedAt === undefined) {
            state.playStartedAt = now;
          }
          if (state.phase === "paused" || state.phase === "idle" || state.phase === "stopped") {
            if (!state.resolved && canRetryResolve(state, now)) {
              await resolveState(state, settings);
            }
            if (isMappable(state.resolved)) maybeStart(state, now);
          } else if (
            state.phase === "watching" &&
            settings.enabled &&
            isMappable(state.resolved) &&
            !state.pendingStartAt
          ) {
            const sinceLast = now - (state.lastSentAt || 0);
            const progressDiff = Math.abs(
              (state.lastProgress || 0) - (state.lastSentProgress ?? 0)
            );
            if (sinceLast >= PROGRESS_UPDATE_INTERVAL_MS && progressDiff >= 1) {
              state.pendingStartAt = now + 500;
            }
          }
        }
        break;
      }
      case "snapshot": {
        if (message.paused !== undefined) {
          const wasPlaying = state.playing;
          state.playing = !message.paused;
          if (wasPlaying && !state.playing) {
            if (state.playStartedAt !== null && state.playStartedAt !== undefined) {
              state.playAccumulatedMs =
                (state.playAccumulatedMs || 0) + Math.max(0, now - state.playStartedAt);
              state.playStartedAt = null;
            }
            state.pendingStartAt = null;
            state.startCheckAt = null;
            if (state.phase === "watching" && !state.seeking && !state.pauseReportAt) {
              state.pauseReportAt = now + PAUSE_DEBOUNCE_MS;
            }
          } else if (!wasPlaying && state.playing) {
            if (state.playStartedAt === null || state.playStartedAt === undefined) {
              state.playStartedAt = now;
            }
          }
        }
        if (state.playing && isMappable(state.resolved)) {
          maybeStart(state, now);
        }
        break;
      }
      default:
        break;
    }

    await saveTabState(state);
    syncTimers(state);
  });
}

export async function refreshTab(tabId) {
  await withTab(tabId, async () => {
    const state = await getTabState(tabId);
    if (!state || !state.epId) return;
    const settings = await getSettings();
    state.resolved = null;
    state.resolveError = null;
    state.resolveRetryAt = 0;
    await resolveState(state, settings);
    if (state.playing && isMappable(state.resolved)) {
      maybeStart(state, Date.now());
    }
    await saveTabState(state);
    syncTimers(state);
  });
}

export async function refreshAllTabs() {
  const states = await getAllTabStates();
  for (const state of states) {
    if (state.epId) {
      await refreshTab(state.tabId);
    }
  }
}

export async function handleTabRemoved(tabId) {
  await withTab(tabId, async () => {
    const state = await getTabState(tabId);
    clearTabTimers(tabId);
    if (!state) return;
    if (isActive(state)) {
      await stopEpisode(state, state.lastProgress, "tab_removed");
    }
    await deleteTabState(tabId);
  });
}

export async function handleSyncDisabled() {
  const states = await getAllTabStates();
  for (const state of states) {
    await withTab(state.tabId, async () => {
      const fresh = await getTabState(state.tabId);
      if (!fresh) return;
      clearTabTimers(fresh.tabId);
      if (isActive(fresh)) {
        await stopEpisode(fresh, fresh.lastProgress, "sync_disabled");
      }
      await saveTabState(fresh);
    });
  }
  await queue.dropStartPause();
}

export async function resetAll() {
  const states = await getAllTabStates();
  for (const state of states) {
    clearTabTimers(state.tabId);
  }
  const all = await getAllSession();
  const keys = Object.keys(all).filter((key) => key.startsWith(TAB_STATE_PREFIX));
  if (keys.length > 0) {
    await chrome.storage.session.remove(keys);
  }
}

export async function handleAlarm() {
  const states = await getAllTabStates();
  const now = Date.now();

  for (const state of states) {
    if (state.pendingStartAt && now >= state.pendingStartAt - 50) {
      await flushStart(state.tabId);
      continue;
    }
    if (state.startCheckAt && now >= state.startCheckAt - 50) {
      await checkStart(state.tabId);
      continue;
    }
    if (state.pauseReportAt && now >= state.pauseReportAt - 50) {
      await flushPause(state.tabId);
      continue;
    }

    const timeout =
      state.phase === "paused" ? HEARTBEAT_TIMEOUT_PAUSED_MS : HEARTBEAT_TIMEOUT_WATCHING_MS;
    if (isActive(state) && state.lastHeartbeatAt && now - state.lastHeartbeatAt > timeout) {
      await withTab(state.tabId, async () => {
        const fresh = await getTabState(state.tabId);
        if (!fresh || !isActive(fresh)) return;
        if (Date.now() - (fresh.lastHeartbeatAt || 0) <= timeout) return;
        await stopEpisode(fresh, fresh.lastProgress, "heartbeat_timeout");
        await saveTabState(fresh);
        logDebug("info", "心跳超时，已补发 stop", {
          tabId: fresh.tabId,
          epId: fresh.epId
        });
      });
    }
  }

  await queue.processQueue();
}

export function publicTabState(state) {
  if (!state) return null;
  const res = state.resolved;
  const now = Date.now();
  const playingMs =
    (state.playAccumulatedMs || 0) +
    (state.playing && state.playStartedAt ? Math.max(0, now - state.playStartedAt) : 0);
  return {
    tabId: state.tabId,
    epId: state.epId,
    phase: state.phase,
    playing: state.playing,
    playedSeconds: Math.min(30, Math.max(0, Math.floor(playingMs / 1000))),
    progress: state.lastProgress,
    resolving: Boolean(state.resolving),
    resolveError: state.resolveError || null,
    started: Boolean(state.started),
    lastSentType: state.lastSentType || null,
    lastSentAt: state.lastSentAt || null,
    lastSentProgress: state.lastSentProgress ?? null,
    resolved: res
      ? {
          allowed: res.allowed,
          mapped: res.mapped,
          disabled: res.disabled,
          reason: res.reason,
          seasonId: res.seasonId,
          seasonType: res.seasonType,
          title: res.title,
          seasonTitle: res.seasonTitle,
          seriesTitle: res.seriesTitle,
          seasonNumber: res.seasonNumber,
          seasonNumberInferred: res.seasonNumberInferred,
          episodeCount: res.episodeCount,
          publishYear: res.publishYear,
          releaseDate: res.releaseDate ?? null,
          releaseYear: res.releaseYear ?? null,
          matchYear: res.matchYear ?? null,
          preview: res.preview || null,
          episode: res.episode,
          mapping: res.mapping,
          target: res.target
        }
      : null
  };
}
