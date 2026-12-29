import { AppError } from "../shared/errors.js";
import { getSettings } from "./storage.js";

const TMDB_BASE = "https://api.themoviedb.org/3";
// 国内网络访问 TMDB 可能不稳定，超时后快速降级为手动映射
const TMDB_TIMEOUT_MS = 8000;

function isBearerToken(key) {
  return key.startsWith("eyJ");
}

export function isTmdbUnreachableError(err) {
  return (
    err instanceof AppError &&
    ["tmdb_timeout", "tmdb_network_error", "tmdb_unauthorized"].includes(err.code)
  );
}

async function tmdbGet(path, params = {}) {
  const settings = await getSettings();
  const key = String(settings.tmdbApiKey || "").trim();
  if (!key) return null;

  const url = new URL(`${TMDB_BASE}${path}`);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
  }

  const headers = { Accept: "application/json" };
  if (isBearerToken(key)) {
    headers.Authorization = `Bearer ${key}`;
  } else {
    url.searchParams.set("api_key", key);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TMDB_TIMEOUT_MS);
  let res;
  try {
    res = await fetch(url.toString(), { headers, signal: controller.signal });
  } catch (err) {
    if (err?.name === "AbortError") {
      throw new AppError("tmdb_timeout", "连接 TMDB 超时");
    }
    throw new AppError("tmdb_network_error", `无法连接 TMDB：${err?.message || err}`);
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) {
    if (res.status === 401) {
      throw new AppError("tmdb_unauthorized", "TMDB API Key 无效");
    }
    if (res.status === 404) {
      throw new AppError("tmdb_not_found", "TMDB 中未找到对应资源", { status: 404 });
    }
    throw new AppError("tmdb_error", `TMDB 请求失败（HTTP ${res.status}）`, { status: res.status });
  }

  return res.json();
}

export async function searchTv(query, year) {
  const data = await tmdbGet("/search/tv", {
    query,
    language: "zh-CN",
    include_adult: "false",
    first_air_date_year: year || undefined
  });
  return data?.results || [];
}

export async function searchMovie(query, year) {
  const data = await tmdbGet("/search/movie", {
    query,
    language: "zh-CN",
    include_adult: "false",
    year: year || undefined
  });
  return data?.results || [];
}

export async function getTvSeason(tmdbId, seasonNumber) {
  try {
    return await tmdbGet(`/tv/${tmdbId}/season/${seasonNumber}`, { language: "zh-CN" });
  } catch (err) {
    if (err instanceof AppError && err.code === "tmdb_not_found") return null;
    throw err;
  }
}
