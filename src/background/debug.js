import { MAX_DEBUG_LOGS, STORAGE_KEYS } from "../shared/constants.js";
import { getLocal, setLocal, removeLocal, getSettings } from "./storage.js";

let writeChain = Promise.resolve();

function normalizeData(data) {
  if (data === undefined) return undefined;
  try {
    return JSON.parse(JSON.stringify(data));
  } catch {
    return String(data);
  }
}

export function logDebug(level, message, data) {
  writeChain = writeChain
    .then(async () => {
      try {
        const settings = await getSettings();
        if (!settings.debug && level !== "error") return;
        const logs = await getLocal(STORAGE_KEYS.DEBUG_LOGS, []);
        const entry = {
          ts: new Date().toISOString(),
          level,
          message
        };
        const normalized = normalizeData(data);
        if (normalized !== undefined) entry.data = normalized;
        logs.push(entry);
        if (logs.length > MAX_DEBUG_LOGS) logs.splice(0, logs.length - MAX_DEBUG_LOGS);
        await setLocal(STORAGE_KEYS.DEBUG_LOGS, logs);
      } catch {
        // 调试日志写入失败不影响主流程
      }
    })
    .catch(() => {});
  return writeChain;
}

export async function getDebugLogs() {
  return getLocal(STORAGE_KEYS.DEBUG_LOGS, []);
}

export async function clearDebugLogs() {
  await removeLocal(STORAGE_KEYS.DEBUG_LOGS);
}
