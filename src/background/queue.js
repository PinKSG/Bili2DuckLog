import { STORAGE_KEYS } from "../shared/constants.js";
import { getLocal, setLocal, getAuth } from "./storage.js";
import * as ducklog from "./ducklog.js";
import { logDebug } from "./debug.js";

const MIN_WRITE_INTERVAL_MS = 1100;

let lastWriteAt = 0;
let processTimer = null;
let processPromise = null;
let queueLock = Promise.resolve();

function withQueue(fn) {
  const next = queueLock.catch(() => {}).then(fn);
  queueLock = next.catch(() => {});
  return next;
}

async function readQueue() {
  const raw = await getLocal(STORAGE_KEYS.PENDING_QUEUE, []);
  return Array.isArray(raw) ? raw : [];
}

async function writeQueue(queue) {
  const sorted = [...queue].sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  await setLocal(STORAGE_KEYS.PENDING_QUEUE, sorted);
}

export async function enqueue({ tabId, epId, type, payload }) {
  const item = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    tabId: tabId ?? null,
    epId: epId != null ? String(epId) : null,
    type,
    payload,
    createdAt: Date.now(),
    attempts: 0,
    nextAt: 0
  };

  await withQueue(async () => {
    let queue = await readQueue();
    const same = (q) => q.tabId === item.tabId && q.epId === item.epId;

    if (type === "stop") {
      queue = queue.filter((q) => !same(q));
      queue.push(item);
    } else {
      const idx = queue.findIndex((q) => same(q) && q.type !== "stop");
      if (idx >= 0) queue[idx] = item;
      else queue.push(item);
    }
    await writeQueue(queue);
  });

  logDebug("info", "写入上报队列", {
    type,
    tabId,
    epId,
    progress: payload?.progress
  });
  scheduleProcess(0);
}

export function scheduleProcess(delayMs = 0) {
  if (processTimer) clearTimeout(processTimer);
  processTimer = setTimeout(() => {
    processTimer = null;
    processQueue().catch(() => {});
  }, Math.max(0, delayMs));
}

export function processQueue() {
  if (processPromise) return processPromise;
  processPromise = runProcess()
    .catch((err) => {
      logDebug("error", "上报队列处理异常", { error: err?.message || String(err) });
    })
    .finally(() => {
      processPromise = null;
    });
  return processPromise;
}

async function removeItem(id) {
  await withQueue(async () => {
    const queue = await readQueue();
    const next = queue.filter((q) => q.id !== id);
    await writeQueue(next);
  });
}

async function updateItem(id, updater) {
  await withQueue(async () => {
    const queue = await readQueue();
    const idx = queue.findIndex((q) => q.id === id);
    if (idx < 0) return;
    queue[idx] = updater(queue[idx]);
    await writeQueue(queue);
  });
}

async function handleError(item, err) {
  const status = err?.details?.status;

  if (err?.code === "rate_limited") {
    const retryAfter = Number(err.details?.retryAfter) || 5;
    const delay = retryAfter * 1000;
    await updateItem(item.id, (q) => ({
      ...q,
      attempts: (q.attempts || 0) + 1,
      nextAt: Date.now() + delay
    }));
    logDebug("warn", "上报被限流，等待重试", { type: item.type, retryAfter });
    return { action: "retry", delayMs: delay };
  }

  if (["session_expired", "not_connected", "missing_client_id"].includes(err?.code)) {
    await updateItem(item.id, (q) => ({
      ...q,
      attempts: (q.attempts || 0) + 1,
      nextAt: Date.now() + 60_000
    }));
    logDebug("error", "上报因授权问题暂缓", { type: item.type, code: err.code });
    return { action: "retry", delayMs: 60_000 };
  }

  if (err?.code === "network_error" || (status && status >= 500)) {
    const attempts = (item.attempts || 0) + 1;
    if (item.type !== "stop" && attempts > 2) {
      await removeItem(item.id);
      logDebug("error", "上报重试多次失败，丢弃", { type: item.type, attempts });
      return { action: "drop" };
    }
    const delay = Math.min(60_000, 1000 * Math.pow(2, Math.min(attempts - 1, 6)));
    await updateItem(item.id, (q) => ({
      ...q,
      attempts,
      nextAt: Date.now() + delay
    }));
    logDebug("warn", "上报网络错误，稍后重试", {
      type: item.type,
      attempts,
      delay,
      message: err?.message
    });
    return { action: "retry", delayMs: delay };
  }

  await removeItem(item.id);
  logDebug("error", "上报失败且不重试", {
    type: item.type,
    code: err?.code,
    message: err?.message,
    details: err?.details
  });
  return { action: "drop" };
}

async function runProcess() {
  const auth = await getAuth();
  if (!auth?.accessToken) return;

  while (true) {
    const queue = await readQueue();
    if (queue.length === 0) return;

    const now = Date.now();
    const item = queue.find((q) => (q.nextAt || 0) <= now);
    if (!item) {
      const nextAt = Math.min(...queue.map((q) => q.nextAt || 0));
      scheduleProcess(Math.max(100, nextAt - now));
      return;
    }

    const wait = MIN_WRITE_INTERVAL_MS - (Date.now() - lastWriteAt);
    if (wait > 0) {
      scheduleProcess(wait);
      return;
    }

    lastWriteAt = Date.now();
    try {
      await ducklog.scrobble(item.type, item.payload);
      await removeItem(item.id);
      logDebug("info", "上报成功", {
        type: item.type,
        epId: item.epId,
        progress: item.payload?.progress
      });
    } catch (err) {
      const result = await handleError(item, err);
      if (result.action === "retry") {
        scheduleProcess(result.delayMs);
        return;
      }
    }
  }
}

export async function getPendingCount() {
  return (await readQueue()).length;
}

export async function clearQueue() {
  if (processTimer) {
    clearTimeout(processTimer);
    processTimer = null;
  }
  await withQueue(async () => {
    await writeQueue([]);
  });
}

export async function dropStartPause() {
  await withQueue(async () => {
    const queue = await readQueue();
    const next = queue.filter((q) => q.type === "stop");
    await writeQueue(next);
  });
}
