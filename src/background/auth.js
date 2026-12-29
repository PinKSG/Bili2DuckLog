import {
  AUTH_BASE,
  DEFAULT_CLIENT_ID,
  OAUTH_SCOPE,
  REDIRECT_PATH,
  STORAGE_KEYS
} from "../shared/constants.js";
import { AppError } from "../shared/errors.js";
import { getAuth, setAuth, clearAuth, setSession, removeSession } from "./storage.js";
import { logDebug } from "./debug.js";

let refreshPromise = null;

function base64UrlEncode(bytes) {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function randomBytes(length) {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return bytes;
}

export async function getClientId() {
  return String(DEFAULT_CLIENT_ID || "").trim();
}

export function getRedirectUri() {
  return chrome.identity.getRedirectURL(REDIRECT_PATH);
}

async function createPkce() {
  const verifier = base64UrlEncode(randomBytes(64));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const challenge = base64UrlEncode(new Uint8Array(digest));
  return { verifier, challenge };
}

function tokenExpiresAt(tokenResponse) {
  const createdAt = Number(tokenResponse.created_at) || Math.floor(Date.now() / 1000);
  const expiresIn = Number(tokenResponse.expires_in) || 0;
  return (createdAt + expiresIn) * 1000;
}

function normalizeTokenResponse(tokenResponse, previous = null) {
  return {
    clientId: previous?.clientId || "",
    accessToken: tokenResponse.access_token,
    refreshToken: tokenResponse.refresh_token || previous?.refreshToken || "",
    tokenType: tokenResponse.token_type || "bearer",
    scope: tokenResponse.scope || previous?.scope || "",
    createdAt: Number(tokenResponse.created_at) || Math.floor(Date.now() / 1000),
    expiresAt: tokenExpiresAt(tokenResponse),
    user: previous?.user || null
  };
}

async function requestToken(payload) {
  let res;
  try {
    res = await fetch(`${AUTH_BASE}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
  } catch (err) {
    throw new AppError("network_error", `无法连接授权服务：${err?.message || err}`);
  }

  if (!res.ok) {
    let body = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    const error = body?.error || null;
    const message = body?.error_description || error || `授权请求失败（HTTP ${res.status}）`;
    logDebug("error", "OAuth token 请求失败", {
      status: res.status,
      grantType: payload.grant_type,
      error
    });
    throw new AppError("oauth_error", message, {
      status: res.status,
      error,
      requestId: res.headers.get("X-Request-Id")
    });
  }

  return res.json();
}

export async function connect() {
  const clientId = await getClientId();
  if (!clientId) {
    throw new AppError("missing_client_id", "请先在设置页填写 Ducklog 应用的 client_id");
  }

  const redirectUri = getRedirectUri();
  const { verifier, challenge } = await createPkce();
  const state = base64UrlEncode(randomBytes(24));
  await setSession(STORAGE_KEYS.OAUTH_STATE, {
    verifier,
    state,
    createdAt: Date.now()
  });

  const authorizeUrl = new URL(`${AUTH_BASE}/oauth/authorize`);
  authorizeUrl.searchParams.set("response_type", "code");
  authorizeUrl.searchParams.set("client_id", clientId);
  authorizeUrl.searchParams.set("redirect_uri", redirectUri);
  authorizeUrl.searchParams.set("code_challenge", challenge);
  authorizeUrl.searchParams.set("code_challenge_method", "S256");
  authorizeUrl.searchParams.set("scope", OAUTH_SCOPE);
  authorizeUrl.searchParams.set("state", state);

  logDebug("info", "开始 OAuth 授权", { redirectUri });

  let callbackUrl;
  try {
    callbackUrl = await chrome.identity.launchWebAuthFlow({
      url: authorizeUrl.toString(),
      interactive: true
    });
  } catch (err) {
    await removeSession(STORAGE_KEYS.OAUTH_STATE);
    const message = err?.message || String(err);
    logDebug("error", "launchWebAuthFlow 失败", { message });
    if (/did not approve|cancel/i.test(message)) {
      throw new AppError("auth_cancelled", "授权已取消");
    }
    throw new AppError("auth_flow_failed", `无法完成授权：${message}`);
  }

  if (!callbackUrl) {
    await removeSession(STORAGE_KEYS.OAUTH_STATE);
    throw new AppError("auth_cancelled", "授权已取消");
  }

  const callback = new URL(callbackUrl);
  const returnedState = callback.searchParams.get("state");
  const error = callback.searchParams.get("error");
  const code = callback.searchParams.get("code");
  await removeSession(STORAGE_KEYS.OAUTH_STATE);

  if (error) {
    if (error === "access_denied") {
      throw new AppError("access_denied", "你拒绝了授权");
    }
    throw new AppError("oauth_error", `授权失败：${error}`, { error });
  }

  if (returnedState !== state) {
    throw new AppError("state_mismatch", "授权回调校验失败，请重试");
  }

  if (!code) {
    throw new AppError("missing_code", "授权回调中没有 code");
  }

  const tokenResponse = await requestToken({
    code,
    client_id: clientId,
    code_verifier: verifier,
    redirect_uri: redirectUri,
    grant_type: "authorization_code"
  });

  const auth = normalizeTokenResponse(tokenResponse);
  auth.clientId = clientId;
  await setAuth(auth);
  logDebug("info", "OAuth 换取令牌成功");
  return auth;
}

export async function refreshAccessToken() {
  if (refreshPromise) return refreshPromise;

  refreshPromise = (async () => {
    const auth = await getAuth();
    if (!auth?.refreshToken) {
      throw new AppError("not_connected", "尚未连接 Ducklog");
    }

    const clientId = await getClientId();
    if (!clientId) {
      throw new AppError("missing_client_id", "未配置 Ducklog 应用的 client_id");
    }

    let tokenResponse;
    try {
      tokenResponse = await requestToken({
        refresh_token: auth.refreshToken,
        client_id: clientId,
        grant_type: "refresh_token"
      });
    } catch (err) {
      if (err instanceof AppError && err.details?.error === "invalid_grant") {
        await clearAuth();
        throw new AppError("session_expired", "登录已失效，请重新连接 Ducklog", err.details);
      }
      throw err;
    }

    const next = normalizeTokenResponse(tokenResponse, auth);
    next.clientId = clientId;
    await setAuth(next);
    logDebug("info", "访问令牌已刷新");
    return next.accessToken;
  })();

  try {
    return await refreshPromise;
  } finally {
    refreshPromise = null;
  }
}

export async function ensureAccessToken() {
  const auth = await getAuth();
  if (!auth?.accessToken) {
    throw new AppError("not_connected", "尚未连接 Ducklog");
  }
  const expiresAt = Number(auth.expiresAt) || 0;
  if (expiresAt && Date.now() < expiresAt - 60_000) {
    return auth.accessToken;
  }
  return refreshAccessToken();
}

export async function disconnect() {
  const auth = await getAuth();
  const clientId = await getClientId();

  if (auth?.accessToken && clientId) {
    try {
      const res = await fetch(`${AUTH_BASE}/oauth/revoke`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          token: auth.accessToken,
          client_id: clientId
        })
      });
      if (!res.ok) {
        logDebug("error", "撤销令牌失败", { status: res.status });
      }
    } catch (err) {
      logDebug("error", "撤销令牌请求异常", { message: err?.message || String(err) });
    }
  }

  await clearAuth();
  await removeSession(STORAGE_KEYS.OAUTH_STATE);
  logDebug("info", "已断开 Ducklog 连接");
}
