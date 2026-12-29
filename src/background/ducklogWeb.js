import { AppError } from "../shared/errors.js";
import { logDebug } from "./debug.js";

const WEB_BASE = "https://ducklog.feifeiduck.cn";
const SEARCH_TIMEOUT_MS = 8000;

export function isDucklogWebUnauthorizedError(err) {
  return err instanceof AppError && err.code === "ducklog_web_unauthorized";
}

// 使用浏览器中已登录的 Ducklog 网页会话调用站内搜索（与 ducklog.feifeiduck.cn/search 页面同源接口）
export async function searchDucklogWeb(query, type = "show", page = 1) {
  const q = String(query || "").trim();
  if (!q) {
    return { items: [], totalResults: 0, page: 1, totalPages: 0 };
  }
  const mediaType = type === "movie" ? "movie" : "show";
  const url = new URL("/api/search", WEB_BASE);
  url.searchParams.set("q", q);
  url.searchParams.set("type", mediaType);
  url.searchParams.set("page", String(page || 1));

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SEARCH_TIMEOUT_MS);
  let res;
  try {
    res = await fetch(url.toString(), {
      method: "GET",
      credentials: "include",
      headers: {
        Accept: "application/json",
        "X-Ducklog-Locale": "zh-CN",
        "X-Ducklog-Media-Language": "zh-CN"
      },
      signal: controller.signal
    });
  } catch (err) {
    if (err?.name === "AbortError") {
      throw new AppError("ducklog_web_timeout", "Ducklog 搜索超时");
    }
    throw new AppError("ducklog_web_network_error", `无法连接 Ducklog 网页：${err?.message || err}`);
  } finally {
    clearTimeout(timer);
  }

  if (res.status === 401 || res.status === 403) {
    throw new AppError("ducklog_web_unauthorized", "请先在浏览器登录 Ducklog 网页");
  }
  if (!res.ok) {
    let body = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    throw new AppError(
      "ducklog_web_error",
      body?.error?.message || `Ducklog 搜索失败（HTTP ${res.status}）`,
      { status: res.status }
    );
  }

  const data = await res.json();
  const rawItems = Array.isArray(data?.items) ? data.items : [];
  const items = rawItems
    .map((item) => ({
      type: item?.type === "movie" ? "movie" : "show",
      id: Number(item?.id),
      title: item?.title || "",
      year: item?.year || null
    }))
    .filter((item) => Number.isInteger(item.id) && item.id > 0);

  logDebug("info", "Ducklog 网页搜索完成", {
    query: q,
    type: mediaType,
    count: items.length
  });

  return {
    items,
    totalResults: Number(data?.total_results) || items.length,
    page: Number(data?.page) || 1,
    totalPages: Number(data?.total_pages) || 1
  };
}
