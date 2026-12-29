export const API_BASE = "https://ducklog-api.feifeiduck.cn";
export const AUTH_BASE = "https://ducklog.feifeiduck.cn";
export const API_VERSION = "2";

// 登记 Ducklog 公开客户端后得到的 client_id（非机密，固定使用，不向用户开放自定义）
export const DEFAULT_CLIENT_ID = "a39b7767b57551bbc97b90985c58985f1a06b915830f8a76";

export const REDIRECT_PATH = "callback";
export const OAUTH_SCOPE = "public offline_access";

export const STORAGE_KEYS = {
  AUTH: "auth",
  SETTINGS: "settings",
  DEBUG_LOGS: "debugLogs",
  OAUTH_STATE: "oauthState",
  PENDING_QUEUE: "pendingQueue"
};

export const TAB_STATE_PREFIX = "tabState:";

export const DEFAULT_SETTINGS = {
  enabled: true,
  tmdbApiKey: "",
  debug: false
};

export const MAX_DEBUG_LOGS = 100;
