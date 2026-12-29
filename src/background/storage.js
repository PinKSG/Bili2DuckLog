import { DEFAULT_SETTINGS, STORAGE_KEYS } from "../shared/constants.js";

export async function getLocal(key, fallback = null) {
  const result = await chrome.storage.local.get(key);
  return result[key] === undefined ? fallback : result[key];
}

export async function setLocal(key, value) {
  await chrome.storage.local.set({ [key]: value });
}

export async function removeLocal(key) {
  await chrome.storage.local.remove(key);
}

export async function getSession(key, fallback = null) {
  const result = await chrome.storage.session.get(key);
  return result[key] === undefined ? fallback : result[key];
}

export async function setSession(key, value) {
  await chrome.storage.session.set({ [key]: value });
}

export async function removeSession(key) {
  await chrome.storage.session.remove(key);
}

export async function getAllSession() {
  return (await chrome.storage.session.get(null)) || {};
}

export async function getSettings() {
  const saved = await getLocal(STORAGE_KEYS.SETTINGS, {});
  return { ...DEFAULT_SETTINGS, ...(saved || {}) };
}

export async function updateSettings(patch) {
  const current = await getSettings();
  const next = { ...current, ...patch };
  await setLocal(STORAGE_KEYS.SETTINGS, next);
  return next;
}

export async function getAuth() {
  return getLocal(STORAGE_KEYS.AUTH, null);
}

export async function setAuth(auth) {
  await setLocal(STORAGE_KEYS.AUTH, auth);
}

export async function updateAuth(patch) {
  const current = await getAuth();
  if (!current) return null;
  const next = { ...current, ...patch };
  await setAuth(next);
  return next;
}

export async function clearAuth() {
  await removeLocal(STORAGE_KEYS.AUTH);
}
