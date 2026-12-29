import { API_BASE, API_VERSION } from "../shared/constants.js";
import { AppError } from "../shared/errors.js";
import { ensureAccessToken, refreshAccessToken, getClientId } from "./auth.js";
import { logDebug } from "./debug.js";

function buildHeaders(clientId, token, extra, hasBody) {
  const headers = {
    "trakt-api-key": clientId,
    "trakt-api-version": API_VERSION,
    ...extra
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (hasBody) headers["Content-Type"] = "application/json";
  return headers;
}

export async function apiFetch(
  path,
  { method = "GET", body, auth = true, headers = {}, retryOnUnauthorized = true } = {}
) {
  const clientId = await getClientId();
  if (!clientId) {
    throw new AppError("missing_client_id", "未配置 Ducklog 应用的 client_id");
  }

  const url = `${API_BASE}${path}`;
  const hasBody = body !== undefined;

  const request = async (token) => {
    try {
      return await fetch(url, {
        method,
        headers: buildHeaders(clientId, token, headers, hasBody),
        body: hasBody ? JSON.stringify(body) : undefined
      });
    } catch (err) {
      throw new AppError("network_error", `网络请求失败：${err?.message || err}`, { url });
    }
  };

  let token = auth ? await ensureAccessToken() : null;
  let res = await request(token);

  if (auth && res.status === 401 && retryOnUnauthorized) {
    logDebug("info", "API 返回 401，尝试刷新令牌", { path });
    token = await refreshAccessToken();
    res = await request(token);
  }

  return res;
}

export async function toApiError(res, path) {
  let body = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  const requestId = res.headers.get("X-Request-Id");
  const message =
    body?.error_description ||
    body?.error ||
    body?.message ||
    `Ducklog 请求失败（HTTP ${res.status}）`;
  logDebug("error", "Ducklog API 错误", {
    path,
    status: res.status,
    requestId,
    body
  });
  return new AppError("api_error", message, {
    status: res.status,
    requestId,
    body
  });
}

export async function getMe() {
  const path = "/users/me?extended=full";
  const res = await apiFetch(path);
  if (!res.ok) throw await toApiError(res, path);
  return res.json();
}

export async function searchByTmdbId(tmdbId, type = "show") {
  const mediaType = type === "movie" ? "movie" : "show";
  const path = `/search/tmdb/${encodeURIComponent(tmdbId)}?type=${mediaType}&extended=full`;
  const res = await apiFetch(path, { auth: false });
  if (!res.ok) throw await toApiError(res, path);
  const data = await res.json();
  if (!Array.isArray(data) || data.length === 0) return null;
  const item =
    data.find((entry) => entry?.type === mediaType && entry[mediaType]) ||
    data.find((entry) => entry?.[mediaType]) ||
    data[0];
  return item?.[mediaType] || null;
}

export async function searchShowByTmdbId(tmdbId) {
  return searchByTmdbId(tmdbId, "show");
}

export async function getShowSeasons(tmdbId) {
  const path = `/shows/${encodeURIComponent(tmdbId)}/seasons?extended=full`;
  const res = await apiFetch(path, { auth: false });
  if (res.status === 404) return [];
  if (!res.ok) throw await toApiError(res, path);
  const data = await res.json();
  return Array.isArray(data) ? data : [];
}

export async function getShowSeason(tmdbId, seasonNumber) {
  const path = `/shows/${encodeURIComponent(tmdbId)}/seasons/${encodeURIComponent(seasonNumber)}?extended=full`;
  const res = await apiFetch(path, { auth: false });
  if (res.status === 404) return null;
  if (!res.ok) throw await toApiError(res, path);
  const data = await res.json();
  return Array.isArray(data) ? data : [];
}

export async function scrobble(type, payload) {
  const path = `/scrobble/${type}`;
  const res = await apiFetch(path, { method: "POST", body: payload });

  if (res.status === 409) {
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    logDebug("info", "Scrobble 返回 409，视为已记录", { path, data });
    return { status: 409, duplicate: true, data };
  }

  if (res.status === 429) {
    const retryAfter = Number(res.headers.get("Retry-After")) || 5;
    logDebug("warn", "Scrobble 触发限流", { path, retryAfter });
    throw new AppError("rate_limited", "Ducklog 限流，稍后重试", {
      status: 429,
      retryAfter
    });
  }

  if (!res.ok) {
    throw await toApiError(res, path);
  }

  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  return { status: res.status, duplicate: false, data };
}
