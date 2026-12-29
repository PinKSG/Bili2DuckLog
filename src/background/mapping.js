import { STORAGE_KEYS } from "../shared/constants.js";
import { getSettings } from "./storage.js";
import * as ducklog from "./ducklog.js";
import * as ducklogWeb from "./ducklogWeb.js";
import * as tmdb from "./tmdb.js";
import { isTmdbUnreachableError } from "./tmdb.js";
import { cleanTitle, parseDate } from "./bilibili.js";
import { logDebug } from "./debug.js";

function normalizeTitle(text) {
  return String(text || "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, "");
}

function bigrams(text) {
  const map = new Map();
  for (let i = 0; i < text.length - 1; i++) {
    const bg = text.slice(i, i + 2);
    map.set(bg, (map.get(bg) || 0) + 1);
  }
  return map;
}

function diceSimilarity(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return a.includes(b) || b.includes(a) ? 0.7 : 0;
  const ba = bigrams(a);
  const bb = bigrams(b);
  let overlap = 0;
  for (const [bg, count] of ba) {
    overlap += Math.min(count, bb.get(bg) || 0);
  }
  return (2 * overlap) / (a.length - 1 + b.length - 1);
}

function scoreNames(queryNorms, rawNames) {
  const names = rawNames.map(normalizeTitle).filter(Boolean);
  let best = 0;
  for (const q of queryNorms) {
    for (const name of names) {
      if (!q || !name) continue;
      if (q === name) best = Math.max(best, 100);
      else if (q.includes(name) || name.includes(q)) best = Math.max(best, 70);
      else best = Math.max(best, Math.round(diceSimilarity(q, name) * 70));
    }
  }
  return best;
}

function yearOfDate(value) {
  const m = String(value || "").match(/^(\d{4})/);
  return m ? Number(m[1]) : null;
}

function buildQueries(season) {
  const queries = [];
  const push = (value) => {
    const text = String(value || "").trim();
    if (text && !queries.includes(text)) queries.push(text);
  };
  push(cleanTitle(season.title));
  push(cleanTitle(season.seriesTitle));
  push(season.seriesTitle);
  push(season.title);
  return queries.slice(0, 3);
}

async function searchDucklogCandidates(queries, mediaType) {
  const candidates = new Map();
  for (const query of queries) {
    let result;
    try {
      result = await ducklogWeb.searchDucklogWeb(query, mediaType);
    } catch (err) {
      logDebug("info", "Ducklog 网页搜索不可用", {
        query,
        type: mediaType,
        error: err?.message || String(err)
      });
      break;
    }
    for (const item of result.items) {
      if (item.type !== mediaType) continue;
      if (!candidates.has(item.id)) {
        candidates.set(item.id, {
          id: item.id,
          title: item.title || "",
          originalTitle: item.title || "",
          year: item.year || null
        });
      }
    }
    if (candidates.size >= 8) break;
  }
  return [...candidates.values()];
}

function seasonMatchYear(season) {
  return season.matchYear ?? season.releaseYear ?? season.publishYear ?? null;
}

async function searchTmdbCandidates(queries, season, mediaType) {
  const candidates = new Map();
  const year = seasonMatchYear(season);
  for (const query of queries) {
    let results = [];
    try {
      results =
        mediaType === "movie"
          ? await tmdb.searchMovie(query, year)
          : await tmdb.searchTv(query, year);
      if ((!results || results.length === 0) && year) {
        results =
          mediaType === "movie"
            ? await tmdb.searchMovie(query, null)
            : await tmdb.searchTv(query, null);
      }
    } catch (err) {
      logDebug("error", mediaType === "movie" ? "TMDB 电影搜索失败" : "TMDB 搜索失败", {
        query,
        error: err?.message || String(err)
      });
      if (isTmdbUnreachableError(err)) break;
      continue;
    }
    for (const item of results || []) {
      if (!item || !item.id || candidates.has(item.id)) continue;
      candidates.set(
        item.id,
        mediaType === "movie"
          ? {
              id: item.id,
              title: item.title || "",
              originalTitle: item.original_title || "",
              year: yearOfDate(item.release_date)
            }
          : {
              id: item.id,
              title: item.name || "",
              originalTitle: item.original_name || "",
              year: yearOfDate(item.first_air_date)
            }
      );
    }
    if (candidates.size >= 8) break;
  }
  return [...candidates.values()];
}

async function gatherCandidates(queries, season, mediaType) {
  // 优先使用 Ducklog 网页登录态搜索（国内可访问，不依赖 TMDB）
  const ducklogCandidates = await searchDucklogCandidates(queries, mediaType);
  if (ducklogCandidates.length > 0) {
    return { source: "ducklog", candidates: ducklogCandidates };
  }

  const settings = await getSettings();
  if (!String(settings.tmdbApiKey || "").trim()) {
    return { source: null, candidates: [] };
  }
  const tmdbCandidates = await searchTmdbCandidates(queries, season, mediaType);
  return { source: "tmdb", candidates: tmdbCandidates };
}

function findSeasonRange(seasons, targetCount, preferredStart) {
  const list = (seasons || [])
    .filter((s) => Number(s?.number) > 0)
    .map((s) => ({
      seasonNumber: Number(s.number),
      episodeCount: Number(s.aired_episodes || s.episode_count || 0),
      firstAired: s.first_aired || null
    }))
    .filter((s) => Number.isInteger(s.seasonNumber) && s.episodeCount > 0)
    .sort((a, b) => a.seasonNumber - b.seasonNumber);
  if (list.length === 0 || targetCount <= 0) return null;

  const tolerance = Math.max(1, Math.round(targetCount * 0.05));
  const ranges = [];
  for (let i = 0; i < list.length; i++) {
    let sum = 0;
    for (let j = i; j < list.length; j++) {
      sum += list[j].episodeCount;
      const diff = Math.abs(sum - targetCount);
      if (diff <= tolerance) {
        ranges.push({ seasons: list.slice(i, j + 1), total: sum, diff });
        break;
      }
      if (sum > targetCount + tolerance) break;
    }
  }
  if (ranges.length === 0) return null;

  const preferred = ranges.find((r) => r.seasons[0].seasonNumber === preferredStart);
  if (preferred) return preferred;
  ranges.sort((a, b) => a.diff - b.diff || a.seasons.length - b.seasons.length);
  return ranges[0];
}

export async function autoMatchSeason(season) {
  const queries = buildQueries(season);
  if (queries.length === 0) return null;

  const { source, candidates } = await gatherCandidates(queries, season, "show");
  if (candidates.length === 0) return null;

  const queryNorms = queries.map(normalizeTitle).filter(Boolean);
  const year = seasonMatchYear(season);
  const preScored = [];
  for (const candidate of candidates) {
    const titleScore = scoreNames(queryNorms, [candidate.title, candidate.originalTitle]);
    if (titleScore < 55) continue;
    let yearScore = 0;
    if (year && candidate.year) {
      const diff = Math.abs(year - candidate.year);
      yearScore = diff === 0 ? 30 : diff === 1 ? 15 : -20;
    }
    preScored.push({ candidate, titleScore, yearScore, preScore: titleScore + yearScore });
  }
  preScored.sort((a, b) => b.preScore - a.preScore);
  const top = preScored.slice(0, 3);

  const seasonNumber = Number.isInteger(season.seasonNumber) ? season.seasonNumber : 1;
  const biliDate = parseDate(season.releaseDate || season.publishTime);
  const validNumbers = season.episodes
    .map((ep) => ep.number)
    .filter((n) => Number.isInteger(n));
  const uniqueNumbers = new Set(validNumbers);
  const biliCount = uniqueNumbers.size || season.episodes.length;
  const biliMax = validNumbers.length > 0 ? Math.max(...validNumbers) : season.episodes.length;
  let best = null;

  for (const item of top) {
    let mappedSeasonNumber = seasonNumber;
    let episodes;
    try {
      episodes = await ducklog.getShowSeason(item.candidate.id, seasonNumber);
    } catch (err) {
      logDebug("error", "自动匹配校验季失败", {
        tmdbId: item.candidate.id,
        seasonNumber,
        error: err?.message || String(err)
      });
      continue;
    }

    // 部分衍生纪录片/特别篇在 TMDB 中只有特别篇（第 0 季），标题年份完全匹配时回退到特别篇
    let usedSpecialsFallback = false;
    if (
      (!episodes || episodes.length === 0) &&
      seasonNumber !== 0 &&
      season.seasonNumberInferred &&
      item.titleScore >= 90 &&
      item.yearScore >= 15
    ) {
      try {
        const specials = await ducklog.getShowSeason(item.candidate.id, 0);
        if (specials && specials.length > 0) {
          episodes = specials;
          mappedSeasonNumber = 0;
          usedSpecialsFallback = true;
        }
      } catch (err) {
        logDebug("error", "自动匹配校验特别篇失败", {
          tmdbId: item.candidate.id,
          error: err?.message || String(err)
        });
      }
    }
    if (!episodes || episodes.length === 0) continue;

    let diff = Math.abs(episodes.length - biliCount);
    let relativeDiff = biliCount > 0 ? diff / biliCount : 1;
    let countScore =
      diff === 0 ? 40 : diff <= 1 ? 30 : relativeDiff <= 0.05 ? 15 : relativeDiff <= 0.15 ? -10 : -30;
    // 允许 B 站与 TMDB 存在少量集数差异（如 B 站有重制/重复条目或 TMDB 已录入未来集）
    // 片名完全匹配且年份一致时，放宽集数差异（如 TMDB 将多季合并到同一季，或 B 站拆季）
    const strongTitleYear = item.titleScore >= 90 && item.yearScore >= 30;
    const singleSeasonMatches = usedSpecialsFallback || diff <= 1 || relativeDiff <= 0.05;
    let episodeCountMatches = singleSeasonMatches || strongTitleYear;

    // 有些 B 站一季对应 TMDB 多季（如《银魂》第一季 201 话 = TMDB S1-S4）
    // 单季集数不匹配时优先尝试多季范围，即使片名年份完全匹配也避免把跨季集号截断在单季内
    let seasonMap = null;
    let tmdbDateSource = episodes[0]?.first_aired || null;
    if (!singleSeasonMatches && item.titleScore >= 90 && !usedSpecialsFallback) {
      try {
        const showSeasons = await ducklog.getShowSeasons(item.candidate.id);
        const range = findSeasonRange(showSeasons, biliMax, seasonNumber);
        if (range) {
          seasonMap = range.seasons.map((s) => ({
            seasonNumber: s.seasonNumber,
            episodeCount: s.episodeCount
          }));
          mappedSeasonNumber = range.seasons[0].seasonNumber;
          tmdbDateSource = range.seasons[0].firstAired || tmdbDateSource;
          diff = Math.abs(range.total - biliMax);
          relativeDiff = biliMax > 0 ? diff / biliMax : 1;
          countScore =
            diff === 0 ? 40 : diff <= 1 ? 30 : relativeDiff <= 0.05 ? 15 : 0;
          episodeCountMatches = true;
        } else {
          episodeCountMatches = strongTitleYear;
        }
      } catch (err) {
        episodeCountMatches = strongTitleYear;
        logDebug("error", "多季范围校验失败", {
          tmdbId: item.candidate.id,
          error: err?.message || String(err)
        });
      }
    }

    let dateScore = 0;
    const tmdbDate = parseDate(tmdbDateSource);
    if (biliDate && tmdbDate) {
      const days = Math.abs(biliDate.getTime() - tmdbDate.getTime()) / 86400000;
      if (days <= 21) dateScore = 20;
      else if (days <= 60) dateScore = 10;
    }

    const total = item.titleScore + item.yearScore + countScore + dateScore;
    logDebug("info", source === "ducklog" ? "Ducklog 自动匹配候选" : "TMDB 自动匹配候选", {
      tmdbId: item.candidate.id,
      title: item.candidate.title,
      originalTitle: item.candidate.originalTitle,
      seasonNumber,
      mappedSeasonNumber,
      specialsFallback: usedSpecialsFallback,
      seasonMap: seasonMap ? seasonMap.map((s) => `${s.seasonNumber}:${s.episodeCount}`) : null,
      titleScore: item.titleScore,
      yearScore: item.yearScore,
      strongTitleYear,
      countScore,
      dateScore,
      total,
      biliCount,
      biliMax,
      tmdbCount: episodes.length,
      relativeDiff: Math.round(relativeDiff * 1000) / 1000
    });

    if (!episodeCountMatches) continue;
    if (item.titleScore < 60 || total < 85) continue;
    if (!best || total > best.total) {
      best = {
        total,
        candidate: item.candidate,
        episodeCount: episodes.length,
        seasonNumber: mappedSeasonNumber,
        seasonMap
      };
    }
  }

  if (!best) return null;

  const mapping = {
    mediaType: "show",
    tmdbShowId: Number(best.candidate.id),
    showTitle: best.candidate.title || best.candidate.originalTitle || "",
    year: best.candidate.year,
    seasonNumber: best.seasonNumber,
    ...(best.seasonMap ? { seasonMap: best.seasonMap } : {}),
    episodeOffset: 0,
    episodeNumberMode: "biliTitle",
    source: source === "ducklog" ? "ducklog" : "auto",
    confidence: Math.min(1, Math.round((best.total / 190) * 100) / 100)
  };

  logDebug("info", source === "ducklog" ? "Ducklog 自动匹配成功" : "TMDB 自动匹配成功", {
    seasonId: season.seasonId,
    mapping
  });
  return mapping;
}

export async function autoMatchMovie(season) {
  const queries = buildQueries(season);
  if (queries.length === 0) return null;

  const { source, candidates } = await gatherCandidates(queries, season, "movie");
  if (candidates.length === 0) return null;

  const queryNorms = queries.map(normalizeTitle).filter(Boolean);
  const year = seasonMatchYear(season);
  let best = null;
  for (const candidate of candidates) {
    const titleScore = scoreNames(queryNorms, [candidate.title, candidate.originalTitle]);
    if (titleScore < 60) continue;
    let yearScore = 0;
    if (year && candidate.year) {
      const diff = Math.abs(year - candidate.year);
      if (diff === 0) yearScore = 30;
      else if (diff === 1) yearScore = 15;
      // 没有上映日期时仍可能出现 B 站上线年份与上映年份相差很多，片名完全匹配时不再扣分
      else if (titleScore >= 90) yearScore = 0;
      else yearScore = -20;
    }
    const total = titleScore + yearScore;
    if (total < 85) continue;

    let movie;
    try {
      movie = await ducklog.searchByTmdbId(candidate.id, "movie");
    } catch (err) {
      logDebug("error", "电影自动匹配校验失败", {
        tmdbId: candidate.id,
        error: err?.message || String(err)
      });
      continue;
    }
    if (!movie) continue;

    logDebug("info", source === "ducklog" ? "Ducklog 电影自动匹配候选" : "TMDB 电影自动匹配候选", {
      tmdbId: candidate.id,
      title: candidate.title,
      originalTitle: candidate.originalTitle,
      titleScore,
      yearScore,
      total
    });

    if (!best || total > best.total) {
      best = { total, candidate, movie };
    }
  }

  if (!best) return null;

  const mapping = {
    mediaType: "movie",
    tmdbShowId: Number(best.movie.ids?.tmdb ?? best.candidate.id),
    showTitle: best.candidate.title || best.movie.title || best.candidate.originalTitle || "",
    year: best.candidate.year || best.movie.year || null,
    seasonNumber: 1,
    episodeOffset: 0,
    episodeNumberMode: "index",
    source: source === "ducklog" ? "ducklog" : "auto",
    confidence: Math.min(1, Math.round((best.total / 130) * 100) / 100)
  };

  logDebug("info", source === "ducklog" ? "Ducklog 电影自动匹配成功" : "TMDB 电影自动匹配成功", {
    seasonId: season.seasonId,
    mapping
  });
  return mapping;
}
