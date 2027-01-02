import { AppError } from "../shared/errors.js";
import { logDebug } from "./debug.js";

const seasonCache = new Map();
const CACHE_TTL_MS = 10 * 60 * 1000;

// B 站 PGC 内容类型：1 番剧、2 电影、3 纪录片、4 国创、5 电视剧、7 综艺
export const SEASON_TYPE_LABELS = {
  1: "番剧",
  2: "电影",
  3: "纪录片",
  4: "国创",
  5: "电视剧",
  7: "综艺"
};
export const SUPPORTED_SEASON_TYPES = new Set([1, 2, 3, 4, 5, 7]);

const CN_DIGITS = {
  零: 0,
  〇: 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9
};

export function parseChineseNumber(text) {
  const value = String(text || "").trim();
  if (/^\d+$/.test(value)) return Number(value);
  if (!value) return null;
  if (value === "十") return 10;
  if (value.includes("十")) {
    const parts = value.split("十");
    if (parts.length !== 2) return null;
    const tens = parts[0] ? CN_DIGITS[parts[0]] : 1;
    const ones = parts[1] ? CN_DIGITS[parts[1]] : 0;
    if (tens === undefined || ones === undefined) return null;
    return tens * 10 + ones;
  }
  if (value.length === 1 && value in CN_DIGITS) return CN_DIGITS[value];
  return null;
}

export function extractSeasonOrdinal(text) {
  const value = String(text || "");
  const cn = value.match(/第\s*([一二三四五六七八九十百零两〇\d]+)\s*季/);
  if (cn) return parseChineseNumber(cn[1]);
  const en = value.match(/season\s*(\d+)/i);
  if (en) return Number(en[1]);
  const short = value.match(/^S(\d+)$/i);
  if (short) return Number(short[1]);
  return null;
}

export function parseEpisodeTitle(rawTitle) {
  const value = String(rawTitle ?? "").trim();
  if (!value) return null;
  if (/^\d+$/.test(value)) return Number(value);
  if (value === "正片") return 1;
  // 合并集（如 01-02）按起始集号处理
  const range = value.match(/^(\d+)\s*[-~—至]\s*(\d+)$/);
  if (range) return Number(range[1]);
  // 支持 第1期 / 第1期加长版 / 第一期 / 第2集 / 第3话 / 第4回 等格式
  const m = value.match(
    /^(?:第\s*)?(\d+|[一二三四五六七八九十百零两〇]+)\s*(?:话|集|期|回|课|讲|部)/
  );
  if (m) {
    const num = parseChineseNumber(m[1]);
    if (num !== null) return num;
  }
  return null;
}

export function parseYear(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") {
    const ms = value > 1e12 ? value : value * 1000;
    const year = new Date(ms).getFullYear();
    return Number.isFinite(year) ? year : null;
  }
  const m = String(value).match(/^(\d{4})/);
  return m ? Number(m[1]) : null;
}

export function parseDate(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") {
    const ms = value > 1e12 ? value : value * 1000;
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  const text = String(value).trim();
  if (!text) return null;
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(text)
    ? text.replace(" ", "T") + "+08:00"
    : text;
  const date = new Date(normalized);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function cleanTitle(title) {
  return String(title || "")
    .replace(/第\s*[一二三四五六七八九十百零两〇\d]+\s*季/g, "")
    .replace(/[（(【\[]\s*(中配|粤配|中文配音|粤语|国语|普通话|中文字幕)\s*[)）】\]]/g, "")
    .replace(/(中文配音|中配版|粤配版|国语版)/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function isDubTitle(title) {
  return /(中配|粤配|中文配音|粤语|国语|普通话)/.test(String(title || ""));
}

// B 站页面显示的「YYYY年M月D日上映」来自 PGC 接口 new_ep.desc / seasons[].new_ep.index_show
export function parseReleaseDateFromText(text) {
  const value = String(text || "");
  const cn = value.match(/(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日\s*上映/);
  if (cn) {
    const year = Number(cn[1]);
    const month = Number(cn[2]);
    const day = Number(cn[3]);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return {
        date: `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`,
        year
      };
    }
  }
  const iso = value.match(/(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (iso) {
    const year = Number(iso[1]);
    const month = Number(iso[2]);
    const day = Number(iso[3]);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return {
        date: `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`,
        year
      };
    }
  }
  // 兜底：任意中文日期（如「2006年4月6日开播」）
  const cnAny = value.match(/(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/);
  if (cnAny) {
    const year = Number(cnAny[1]);
    const month = Number(cnAny[2]);
    const day = Number(cnAny[3]);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return {
        date: `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`,
        year
      };
    }
  }
  return null;
}

async function fetchMediaReleaseInfo(mediaId) {
  if (!mediaId) return null;
  try {
    const url = `https://api.bilibili.com/pgc/view/web/media?media_id=${encodeURIComponent(mediaId)}`;
    const res = await fetch(url, { headers: { Accept: "application/json" } });
    if (!res.ok) return null;
    const data = await res.json();
    const publish = data?.result?.publish;
    if (!publish) return null;
    for (const text of [publish.pub_date, publish.pub_date_show, publish.release_date_show]) {
      const parsed = parseReleaseDateFromText(text);
      if (parsed) return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

function extractReleaseInfo(result) {
  const ownSeasonEntries = (result.seasons || []).filter(
    (s) => String(s.season_id) === String(result.season_id)
  );
  const candidates = [
    result.new_ep?.desc,
    result.new_ep?.index_show,
    ...ownSeasonEntries.flatMap((s) => [s.new_ep?.desc, s.new_ep?.index_show])
  ];
  for (const text of candidates) {
    const parsed = parseReleaseDateFromText(text);
    if (parsed) return parsed;
  }
  return null;
}

function inferSeasonNumber(result) {
  const ownSeasonEntries = (result.seasons || []).filter(
    (s) => String(s.season_id) === String(result.season_id)
  );
  const candidates = [
    result.season_title,
    result.title,
    ...ownSeasonEntries.flatMap((s) => [s.season_title, s.title])
  ];
  for (const text of candidates) {
    const ordinal = extractSeasonOrdinal(text);
    if (ordinal != null) return { number: ordinal, inferred: false };
  }

  const explicit = (result.seasons || [])
    .map((s) => {
      const title = s.season_title || s.title || "";
      return { seasonId: String(s.season_id), title, ordinal: extractSeasonOrdinal(title) };
    })
    .filter((s) => s.ordinal != null);
  const hit = explicit.find((s) => s.seasonId === String(result.season_id));
  if (hit) return { number: hit.ordinal, inferred: false };

  // 部分综艺/纪录片用「守护解放西7」「XX2」这类末尾数字表示季号
  if ((result.seasons || []).length > 1) {
    for (const text of candidates) {
      const m = String(text || "").trim().match(/^(.*?[^\d])(\d{1,2})$/);
      if (m && m[1].trim().length >= 2) {
        return { number: Number(m[2]), inferred: true };
      }
    }
  }

  return { number: 1, inferred: true };
}

// B 站部分季的 episodes 列表会混入「预告」条目（section_type=1、badge=预告），需要排除，避免预告片被当成正片同步
function isPreviewEpisode(rawEp) {
  if (Number(rawEp?.section_type) === 1) return true;
  const badge = String(rawEp?.badge || rawEp?.badge_info?.text || "").trim();
  return /^(预告|预告片|PV|花絮|特辑)/i.test(badge);
}

function isPreviewSection(section) {
  const title = String(section?.title || "").trim();
  if (/预告|PV|花絮|特辑/i.test(title)) return true;
  return (Array.isArray(section?.episodes) ? section.episodes : []).some(
    (ep) => isPreviewEpisode(ep) || /预告|PV/i.test(String(ep?.title || ""))
  );
}

function buildPreviewInfo(rawEp, sectionTitle = "") {
  const badge = String(rawEp?.badge || rawEp?.badge_info?.text || "").trim() || "预告";
  const rawTitle = String(rawEp?.title || "").trim();
  const longTitle = String(rawEp?.long_title || "").trim();
  const number = parseEpisodeTitle(rawEp?.title);
  let label;
  if (Number.isInteger(number) && /^\d+$/.test(rawTitle)) {
    // 预告条目自带集号时按「208集 预告 慕兰之战32」格式展示
    label = [`${number}集`, badge, longTitle].filter(Boolean).join(" ");
  } else {
    label =
      String(rawEp?.show_title || "").trim() ||
      [rawTitle, longTitle].filter(Boolean).join(" · ") ||
      sectionTitle ||
      "预告片";
  }
  return {
    epId: String(rawEp?.ep_id ?? rawEp?.id ?? ""),
    title: label,
    badge,
    durationMs: Number(rawEp?.duration) || 0
  };
}

export function parseSeason(result, epId) {
  const allRawEpisodes = Array.isArray(result.episodes) ? result.episodes : [];
  const previewEpisodes = {};
  for (const ep of allRawEpisodes) {
    if (!isPreviewEpisode(ep)) continue;
    const info = buildPreviewInfo(ep);
    if (info.epId) previewEpisodes[info.epId] = info;
  }
  for (const section of Array.isArray(result.section) ? result.section : []) {
    if (!isPreviewSection(section)) continue;
    for (const ep of Array.isArray(section.episodes) ? section.episodes : []) {
      const info = buildPreviewInfo(ep, section.title);
      if (info.epId && !previewEpisodes[info.epId]) previewEpisodes[info.epId] = info;
    }
  }
  const rawEpisodes = allRawEpisodes.filter((ep) => !isPreviewEpisode(ep));
  const episodes = rawEpisodes.map((ep, index) => ({
    epId: String(ep.ep_id ?? ep.id ?? ""),
    index,
    number: parseEpisodeTitle(ep.title),
    rawTitle: ep.title === null || ep.title === undefined ? "" : String(ep.title),
    longTitle: ep.long_title || "",
    durationMs: Number(ep.duration) || 0,
    pubTime: ep.pub_time || null
  }));
  const currentEp = episodes.find((ep) => ep.epId === String(epId)) || null;
  const seasonNumberInfo = inferSeasonNumber(result);
  const uniqueNumbers = new Set(
    episodes.map((ep) => ep.number).filter((n) => Number.isInteger(n))
  );
  const publishYear = parseYear(result.publish?.pub_time);
  const releaseInfo = extractReleaseInfo(result);
  const releaseYear = releaseInfo?.year || null;

  return {
    seasonId: String(result.season_id ?? ""),
    mediaId: result.media_id ?? null,
    seasonType: Number(result.type ?? result.show_season_type ?? 0),
    title: result.title || result.season_title || "",
    seasonTitle: result.season_title || result.title || "",
    seriesTitle: result.series?.series_title || "",
    publishTime: result.publish?.pub_time || null,
    publishYear,
    releaseDate: releaseInfo?.date || null,
    releaseYear,
    // 自动匹配优先使用页面显示的上映年份，没有上映日期时回退到 B 站上线年份
    matchYear: releaseYear || publishYear || null,
    episodes,
    previewEpisodes,
    uniqueEpisodeCount: uniqueNumbers.size,
    currentEp,
    previewEp: previewEpisodes[String(epId)] || null,
    seasonNumber: seasonNumberInfo.number,
    seasonNumberInferred: seasonNumberInfo.inferred,
    seasons: Array.isArray(result.seasons)
      ? result.seasons.map((s) => ({
          seasonId: String(s.season_id),
          title: s.season_title || s.title || ""
        }))
      : []
  };
}

function withCurrentEp(parsed, epId) {
  const key = String(epId);
  return {
    ...parsed,
    currentEp: parsed.episodes.find((ep) => ep.epId === key) || null,
    previewEp: parsed.previewEpisodes?.[key] || null
  };
}

export async function fetchSeasonByEpId(epId) {
  const key = String(epId);
  const cached = seasonCache.get(key);
  if (cached && Date.now() - cached.ts < CACHE_TTL_MS) return withCurrentEp(cached.data, key);

  const url = `https://api.bilibili.com/pgc/view/web/season?ep_id=${encodeURIComponent(key)}`;
  let res;
  try {
    res = await fetch(url, { headers: { Accept: "application/json" } });
  } catch (err) {
    throw new AppError("bilibili_network_error", `无法连接 B 站影视接口：${err?.message || err}`);
  }
  if (!res.ok) {
    throw new AppError("bilibili_error", `B 站影视接口返回 HTTP ${res.status}`);
  }

  let data;
  try {
    data = await res.json();
  } catch {
    throw new AppError("bilibili_error", "B 站影视接口返回了无法解析的数据");
  }

  if (data?.code !== 0 || !data.result) {
    const message = data?.message && data.message !== "0" ? data.message : "未找到对应的 B 站影视内容";
    throw new AppError("bilibili_not_found", message);
  }

  let parsed = parseSeason(data.result, key);
  // 季接口通常没有原片上映日期，从 media 接口的 publish.pub_date 补充（如《银魂》2006-04-06）
  if (!parsed.releaseDate && parsed.mediaId) {
    const releaseInfo = await fetchMediaReleaseInfo(parsed.mediaId);
    if (releaseInfo) {
      parsed = {
        ...parsed,
        releaseDate: releaseInfo.date,
        releaseYear: releaseInfo.year,
        matchYear: releaseInfo.year
      };
    }
  }
  const entry = { data: parsed, ts: Date.now() };
  seasonCache.set(key, entry);
  for (const ep of parsed.episodes) {
    seasonCache.set(ep.epId, entry);
  }

  logDebug("info", "已获取 B 站影视信息", {
    epId: key,
    seasonId: parsed.seasonId,
    title: parsed.title,
    type: parsed.seasonType,
    episodeCount: parsed.episodes.length,
    releaseYear: parsed.releaseYear,
    matchYear: parsed.matchYear
  });

  return withCurrentEp(parsed, key);
}

export function clearSeasonCache() {
  seasonCache.clear();
}
