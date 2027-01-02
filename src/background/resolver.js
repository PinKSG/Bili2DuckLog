import { fetchSeasonByEpId, SUPPORTED_SEASON_TYPES } from "./bilibili.js";
import * as mappingStore from "./mapping.js";
import { logDebug } from "./debug.js";

export function computeTarget(season, ep, mapping) {
  const mediaType = mapping.mediaType === "movie" ? "movie" : "show";
  const tmdbId = Number(mapping.tmdbShowId);
  if (mediaType === "movie") {
    if (!Number.isInteger(tmdbId) || tmdbId <= 0) {
      return { error: "invalid_tmdb_id" };
    }
    return {
      mediaType: "movie",
      tmdbId,
      tmdbShowId: tmdbId,
      showTitle: mapping.showTitle || season.title || "",
      year: mapping.year || season.releaseYear || season.publishYear || null,
      epTitle: ep.longTitle || ep.rawTitle || ""
    };
  }

  let episodeNumber;
  if (mapping.episodeNumberMode === "index") {
    episodeNumber = ep.index + 1;
  } else {
    episodeNumber = ep.number;
  }
  if (episodeNumber === null || episodeNumber === undefined || !Number.isInteger(episodeNumber)) {
    return { error: "invalid_episode_number" };
  }
  episodeNumber += Number(mapping.episodeOffset) || 0;
  if (episodeNumber < 1) return { error: "invalid_episode_number" };

  let seasonNumber = Number(mapping.seasonNumber);
  let finalEpisodeNumber = episodeNumber;
  const seasonMap = Array.isArray(mapping.seasonMap)
    ? mapping.seasonMap
        .map((part) => ({
          seasonNumber: Number(part?.seasonNumber),
          episodeCount: Number(part?.episodeCount) || 0
        }))
        .filter((part) => Number.isInteger(part.seasonNumber) && part.seasonNumber >= 0 && part.episodeCount > 0)
    : [];
  if (seasonMap.length > 0) {
    let remaining = episodeNumber;
    let found = null;
    for (const part of seasonMap) {
      if (remaining <= part.episodeCount) {
        found = { seasonNumber: part.seasonNumber, episodeNumber: remaining };
        break;
      }
      remaining -= part.episodeCount;
    }
    if (!found) return { error: "invalid_episode_number" };
    seasonNumber = found.seasonNumber;
    finalEpisodeNumber = found.episodeNumber;
  }
  if (!Number.isInteger(seasonNumber) || seasonNumber < 0) {
    return { error: "invalid_season_number" };
  }

  return {
    mediaType: "show",
    tmdbShowId: Number(mapping.tmdbShowId),
    seasonNumber,
    episodeNumber: finalEpisodeNumber,
    showTitle: mapping.showTitle || season.title || "",
    year: mapping.year || season.releaseYear || season.publishYear || null,
    epTitle: ep.longTitle || ep.rawTitle || ""
  };
}

export function publicMapping(mapping) {
  if (!mapping) return null;
  return {
    mediaType: mapping.mediaType === "movie" ? "movie" : "show",
    tmdbShowId: mapping.tmdbShowId,
    showTitle: mapping.showTitle || "",
    year: mapping.year || null,
    seasonNumber: mapping.seasonNumber,
    episodeOffset: mapping.episodeOffset || 0,
    episodeNumberMode: mapping.episodeNumberMode || "biliTitle",
    source: mapping.source || "manual",
    confidence: mapping.confidence ?? null,
    disabled: Boolean(mapping.disabled)
  };
}

export async function resolveEpisode(epId) {
  const season = await fetchSeasonByEpId(epId);
  const allowedType = SUPPORTED_SEASON_TYPES.has(season.seasonType);

  const currentEp = season.currentEp;
  const base = {
    epId: String(epId),
    seasonId: season.seasonId,
    seasonType: season.seasonType,
    title: season.title,
    seasonTitle: season.seasonTitle,
    seriesTitle: season.seriesTitle,
    seasonNumber: season.seasonNumber,
    seasonNumberInferred: season.seasonNumberInferred,
    episodeCount: season.episodes.length,
    uniqueEpisodeCount: season.uniqueEpisodeCount ?? season.episodes.length,
    publishYear: season.publishYear,
    releaseDate: season.releaseDate || null,
    releaseYear: season.releaseYear ?? null,
    matchYear: season.matchYear ?? season.publishYear ?? null,
    preview: season.previewEp || null,
    episode: currentEp
      ? {
          epId: currentEp.epId,
          index: currentEp.index,
          number: currentEp.number,
          rawTitle: currentEp.rawTitle,
          longTitle: currentEp.longTitle
        }
      : null
  };

  if (!allowedType) {
    return { allowed: false, reason: "not_bangumi", ...base };
  }

  if (!currentEp) {
    return {
      allowed: true,
      mapped: false,
      reason: season.previewEp ? "preview" : "episode_not_found",
      ...base
    };
  }

  let mapping = null;
  try {
    mapping =
      season.seasonType === 2
        ? await mappingStore.autoMatchMovie(season)
        : await mappingStore.autoMatchSeason(season);
  } catch (err) {
    logDebug("error", "自动匹配异常", {
      seasonId: season.seasonId,
      seasonType: season.seasonType,
      error: err?.message || String(err)
    });
  }

  if (!mapping) {
    return { allowed: true, mapped: false, reason: "needs_mapping", ...base };
  }

  const target = computeTarget(season, currentEp, mapping);
  if (target.error) {
    return {
      allowed: true,
      mapped: false,
      reason: target.error,
      mapping: publicMapping(mapping),
      ...base
    };
  }

  return {
    allowed: true,
    mapped: true,
    disabled: false,
    mapping: publicMapping(mapping),
    target,
    ...base
  };
}
