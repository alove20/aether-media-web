import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  MediaDownloadCandidate,
  MediaDownloadQueueAllResponse,
  MediaItem,
  MediaMonitorsResponse,
  MediaReliabilityMetrics,
  MediaSeriesSeasonsResponse,
  MediaSourceHealthResponse,
  StreamingProvider,
} from "./types";
import {
  fetchComingSoonMovies,
  fetchMediaDetail,
  fetchMediaMonitors,
  fetchQueueAll,
  fetchRecentTvLibrary,
  fetchReliabilityMetrics,
  fetchSeriesSeasons,
  fetchSourceHealth,
  monitorMedia,
  searchMovies,
  searchDownloadsForMedia,
  searchDownloadsForMovie,
  setCandidateReady,
  startCandidateFromSelection,
  resetCompletedMedia,
  startCandidate,
  unmonitorMedia,
} from "./lib/api";
import {
  postProcessingProgressLabel,
  postProcessingStatusLabel,
  queueDisplayStatus,
  statusLabel,
  statusTone,
  verificationState,
} from "./lib/queueUi";

type ViewMode = "discover" | "search" | "operations" | "detail";
type MovieCarousel = {
  id: string;
  title: string;
  movies: MediaItem[];
  emptyText: string;
};

function parseViewMode(raw: string | null): ViewMode | null {
  const value = (raw ?? "").trim().toLowerCase();
  if (value === "discover") return "discover";
  if (value === "search") return "search";
  if (value === "detail") return "detail";
  if (value === "queue" || value === "operations") return "operations";
  return null;
}

function readDetailDeepLinkImdb(): string {
  const params = new URLSearchParams(window.location.search);
  if (parseViewMode(params.get("view")) !== "detail") return "";
  return params.get("imdb")?.trim().toLowerCase() || "";
}

const DISCOVER_BOOTSTRAP_CACHE_KEY = "aether-media-discover-bootstrap-v1";
const DISCOVER_BOOTSTRAP_CACHE_TTL_MS = 6 * 60 * 60 * 1000;

type DiscoverBootstrapCache = {
  savedAtMs: number;
  movies: MediaItem[];
  tvLibrary: MediaItem[];
};

function readDiscoverBootstrapCache(): DiscoverBootstrapCache | null {
  try {
    const raw = sessionStorage.getItem(DISCOVER_BOOTSTRAP_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as DiscoverBootstrapCache;
    if (!Array.isArray(parsed.movies) || !Array.isArray(parsed.tvLibrary)) return null;
    if (Date.now() - parsed.savedAtMs > DISCOVER_BOOTSTRAP_CACHE_TTL_MS) return null;
    return parsed;
  } catch {
    return null;
  }
}

function writeDiscoverBootstrapCache(movies: MediaItem[], tvLibrary: MediaItem[]) {
  try {
    const payload: DiscoverBootstrapCache = {
      savedAtMs: Date.now(),
      movies,
      tvLibrary,
    };
    sessionStorage.setItem(DISCOVER_BOOTSTRAP_CACHE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore quota or private-mode storage failures.
  }
}

function hasDisplayMetadata(item: MediaItem): boolean {
  return Boolean(
    item.poster_url?.trim() &&
      item.overview?.trim() &&
      (item.theatrical_release_date || item.digital_release_date || item.year),
  );
}

function viewModeToParam(mode: ViewMode): string {
  if (mode === "operations") return "queue";
  return mode;
}

// TEMP: show all scored candidates during scoring calibration.
const WORTHY_SCORE_MIN = 0;

const POSTER_PLACEHOLDER = `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" width="340" height="500" viewBox="0 0 340 500">
    <defs>
      <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="#1b1b24"/>
        <stop offset="100%" stop-color="#121219"/>
      </linearGradient>
    </defs>
    <rect width="340" height="500" fill="url(#g)"/>
    <rect x="20" y="20" width="300" height="460" rx="14" fill="#1f1f2a" stroke="#343447" stroke-width="2"/>
    <text x="170" y="255" font-family="Inter,Segoe UI,Arial,sans-serif" font-size="18" fill="#9d9db0" text-anchor="middle">POSTER UNAVAILABLE</text>
  </svg>`,
)}`;

function posterSrc(movie?: MediaItem | null): string {
  const url = movie?.poster_url?.trim();
  return url || POSTER_PLACEHOLDER;
}

function prettyReleaseDate(value?: string | null): string {
  if (!value) return "n/a";
  const dateOnly = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (dateOnly) {
    const [, y, m, d] = dateOnly;
    const parsedLocal = new Date(Number(y), Number(m) - 1, Number(d));
    return parsedLocal.toLocaleDateString();
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  return parsed.toLocaleDateString();
}

function releaseLabel(movie: MediaItem): string {
  if (movie.digital_release_date) {
    return `Digital: ${prettyReleaseDate(movie.digital_release_date)}`;
  }
  if (movie.theatrical_release_date) {
    return `Theatrical: ${prettyReleaseDate(movie.theatrical_release_date)}`;
  }
  return "Release: n/a";
}

function toIsoDate(value: Date): string {
  const y = value.getFullYear();
  const m = String(value.getMonth() + 1).padStart(2, "0");
  const d = String(value.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function releaseAnchorIso(movie: MediaItem): string | null {
  const raw = movie.digital_release_date || movie.theatrical_release_date;
  if (!raw) return null;
  const match = raw.match(/^(\d{4}-\d{2}-\d{2})/);
  if (match) return match[1];
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return null;
  return toIsoDate(parsed);
}

function uniqueByImdb(items: MediaItem[]): MediaItem[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const key = item.imdb_id?.trim()
      ? `imdb:${item.imdb_id.toLowerCase()}`
      : `fallback:${item.media_type.toLowerCase()}:${item.title.toLowerCase()}:${item.year || ""}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function movieSelectionKey(movie: MediaItem): string {
  if (movie.imdb_id?.trim()) return `imdb:${movie.imdb_id.toLowerCase()}`;
  if (movie.tmdb_id?.trim()) return `tmdb:${movie.tmdb_id.toLowerCase()}`;
  return `fallback:${movie.media_type.toLowerCase()}:${movie.title.toLowerCase()}:${movie.year || ""}`;
}

function mediaItemFromQueueCandidate(row: MediaDownloadCandidate): MediaItem {
  const yearMatch = row.title.match(/\((\d{4})\)\s*$/);
  const normalizedTitle = yearMatch ? row.title.replace(/\s*\(\d{4}\)\s*$/, "") : row.title;
  const series = isSeriesMedia(row.media_type);
  const year = row.year?.trim() || yearMatch?.[1] || "";
  return {
    title: normalizedTitle,
    media_type: series ? "series" : "movie",
    year,
    series_status: null,
    overview: row.overview?.trim() || "",
    poster_url: row.poster_url?.trim() || "",
    tvdb_id: row.tvdb_id ?? "",
    imdb_id: row.imdb_id,
    tmdb_id: row.tmdb_id?.trim() || undefined,
    theatrical_release_date: row.theatrical_release_date ?? null,
    digital_release_date: row.digital_release_date ?? null,
    cast: [],
  };
}

function seriesRailKey(item: MediaItem): string {
  if (item.imdb_id?.trim()) return `imdb:${item.imdb_id.toLowerCase()}`;
  return `title:${normalizedMovieTitle(item.title)}:${item.year || ""}`;
}

function pickRicherMediaItem(existing: MediaItem, candidate: MediaItem): MediaItem {
  const score = (item: MediaItem) =>
    (item.poster_url?.trim() ? 4 : 0) +
    (item.imdb_id?.trim() ? 2 : 0) +
    (item.year?.trim() ? 1 : 0) +
    (item.overview?.trim() ? 1 : 0);
  const existingScore = score(existing);
  const candidateScore = score(candidate);
  if (candidateScore !== existingScore) {
    return candidateScore > existingScore ? candidate : existing;
  }
  if (candidate.imdb_id?.trim() && !existing.imdb_id?.trim()) return candidate;
  if (existing.imdb_id?.trim() && !candidate.imdb_id?.trim()) return existing;
  return candidate.poster_url?.trim() ? candidate : existing;
}

function seriesHydrationKey(item: MediaItem): string {
  return normalizedMovieTitle(item.title);
}

function displayQueueMovieItem(
  row: MediaDownloadCandidate,
  cachedByImdb: Record<string, MediaItem>,
): MediaItem {
  const embedded = mediaItemFromQueueCandidate(row);
  const cached = cachedByImdb[row.imdb_id];
  if (!cached) return embedded;
  return pickRicherMediaItem(cached, embedded);
}

function mergeSeriesRailItems(items: MediaItem[]): MediaItem[] {
  const merged = new Map<string, MediaItem>();
  for (const item of items) {
    const titleKey = normalizedMovieTitle(item.title);
    let existingKey: string | null = null;
    for (const [key, existing] of merged) {
      if (normalizedMovieTitle(existing.title) === titleKey) {
        existingKey = key;
        break;
      }
    }
    if (existingKey) {
      merged.set(existingKey, pickRicherMediaItem(merged.get(existingKey)!, item));
      continue;
    }
    merged.set(seriesRailKey(item), item);
  }
  return [...merged.values()];
}

function queueDetailNeedsHydration(item?: MediaItem | null): boolean {
  if (!item) return true;
  return !item.poster_url?.trim() || !item.overview?.trim();
}

function normalizedMovieTitle(value: string): string {
  return value
    .replace(/\s*\(\d{4}\)\s*$/, "")
    .trim()
    .toLowerCase();
}

function isSeriesMedia(value?: string | null): boolean {
  const kind = (value || "").trim().toLowerCase();
  return kind === "series" || kind === "tv" || kind === "show";
}

function queueRowMatchesMovie(row: MediaDownloadCandidate, movie: MediaItem): boolean {
  const rowImdb = row.imdb_id?.trim().toLowerCase() || "";
  const movieImdb = movie.imdb_id?.trim().toLowerCase() || "";
  if (rowImdb && movieImdb && rowImdb === movieImdb) {
    return true;
  }
  const rowTitle = normalizedMovieTitle(row.title || row.file_name || "");
  const movieTitle = normalizedMovieTitle(movie.title || "");
  if (!rowTitle || !movieTitle || rowTitle !== movieTitle) {
    return false;
  }
  const rowYearMatch = row.title.match(/\((\d{4})\)\s*$/);
  const rowYear = rowYearMatch?.[1] || "";
  const movieYear = (movie.year || "").trim();
  if (!rowYear || !movieYear) {
    return true;
  }
  return rowYear === movieYear;
}

function queueRowMatchesSeries(row: MediaDownloadCandidate, series: MediaItem): boolean {
  const rowImdb = row.imdb_id?.trim().toLowerCase() || "";
  const seriesImdb = series.imdb_id?.trim().toLowerCase() || "";
  if (rowImdb && seriesImdb && rowImdb === seriesImdb) {
    return true;
  }
  const rowTitle = normalizedMovieTitle(row.title || row.file_name || "");
  const seriesTitle = normalizedMovieTitle(series.title || "");
  return rowTitle.length > 0 && rowTitle === seriesTitle;
}

function isSyntheticImdb(imdbId?: string | null): boolean {
  const value = (imdbId ?? "").trim().toLowerCase();
  return !value || value.startsWith("tx");
}

function hasThinDetail(item: MediaItem): boolean {
  const noPoster = !item.poster_url?.trim();
  const noOverview = !item.overview?.trim();
  return noPoster && noOverview;
}

function releaseGateIso(movie: MediaItem): string | null {
  const raw = movie.digital_release_date || movie.theatrical_release_date;
  if (!raw) return null;
  const match = raw.match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : null;
}

function qualityLabel(candidate: MediaDownloadCandidate): "4k" | "1080p" | "720p" | null {
  const haystack = [
    candidate.file_name ?? "",
    candidate.title ?? "",
    candidate.torrent_url ?? "",
    candidate.magnet_url ?? "",
  ]
    .join(" ")
    .toLowerCase();
  if (/(2160p|4k|uhd)/i.test(haystack)) return "4k";
  if (/(1080p|fhd)/i.test(haystack)) return "1080p";
  if (/(720p|hd)/i.test(haystack)) return "720p";
  return null;
}

function isBelow720pQuality(candidate: MediaDownloadCandidate): boolean {
  const haystack = [
    candidate.file_name ?? "",
    candidate.title ?? "",
    candidate.torrent_url ?? "",
    candidate.magnet_url ?? "",
  ]
    .join(" ")
    .toLowerCase();
  return /(\b(240|360|480|540|576|640)x\b|\b(240p|360p|480p|540p|576p)\b|\bsd\b|\bdvdrip\b)/i.test(
    haystack,
  );
}

function isLowQualityRip(candidate: MediaDownloadCandidate): boolean {
  const haystack = [
    candidate.file_name ?? "",
    candidate.title ?? "",
    candidate.torrent_url ?? "",
    candidate.magnet_url ?? "",
  ]
    .join(" ")
    .toLowerCase();
  return /(camrip|hdcam| cam |telesync|tele sync|\bts\b|tc|telecine|screener|dvdscr|workprint|wp\b)/i.test(
    haystack,
  );
}

function extractReleaseGroup(candidate: MediaDownloadCandidate): string | null {
  const text = [candidate.file_name ?? "", candidate.title ?? ""].join(" ").trim();
  if (!text) return null;
  const cleaned = text.replace(/\.[a-z0-9]{2,4}$/i, "");
  const dashMatch = cleaned.match(/-([a-z0-9][a-z0-9._-]{1,30})$/i);
  if (dashMatch?.[1]) return dashMatch[1].toLowerCase();
  const bracketMatch = cleaned.match(/\[([a-z0-9][a-z0-9._-]{1,30})\]$/i);
  if (bracketMatch?.[1]) return bracketMatch[1].toLowerCase();
  return null;
}

function formatTorrentSize(bytes?: number | null): string {
  if (!bytes || bytes <= 0) return "n/a";
  const kib = 1024;
  const mib = kib * 1024;
  const gib = mib * 1024;
  if (bytes >= gib) return `${(bytes / gib).toFixed(2)} GB`;
  return `${(bytes / mib).toFixed(0)} MB`;
}

function formatTransferRate(bytesPerSecond?: number | null): string {
  if (!bytesPerSecond || bytesPerSecond <= 0) return "n/a";
  const mibPerSec = bytesPerSecond / (1024 * 1024);
  if (mibPerSec >= 1) return `${mibPerSec.toFixed(2)} MB/s`;
  const kibPerSec = bytesPerSecond / 1024;
  return `${kibPerSec.toFixed(1)} KB/s`;
}

function formatEta(seconds?: number | null): string {
  if (!seconds || seconds <= 0) return "n/a";
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${Math.max(1, minutes)}m`;
}

function formatConnectedPeers(count?: number | null): string {
  return count === null || count === undefined ? "--" : String(Math.max(0, count));
}

function verificationResultLabel(candidate: MediaDownloadCandidate): string {
  const state = verificationState(candidate);
  if (state === "failed") {
    const diagnostic = (candidate.download_diagnostic ?? "").trim();
    const lastError = (candidate.last_error ?? "").trim();
    const detail = diagnostic || lastError;
    const reason = detail.replace(/^completion verification failed:\s*/i, "").trim() || "verification check failed";
    const compactReason = reason.length > 90 ? `${reason.slice(0, 87)}...` : reason;
    return `Failed: ${compactReason}`;
  }
  return state === "pass" ? "Pass" : "Pending";
}

function isStaleQueueCandidate(candidate: MediaDownloadCandidate): boolean {
  const diagnostic = candidate.download_diagnostic?.toLowerCase() ?? "";
  return diagnostic.includes("stale") || diagnostic.includes("auto-failover");
}

function queueCandidatePriority(candidate: MediaDownloadCandidate): number {
  switch (candidate.status) {
    case "downloading":
      return 0;
    case "finalizing":
      return 1;
    case "queued_ready":
      return 2;
    case "queued_not_ready":
      return 3;
    case "completed":
      return 4;
    default:
      return 5;
  }
}

function TorrentStatusSummary({
  row,
  showSource = false,
}: {
  row: MediaDownloadCandidate;
  showSource?: boolean;
}) {
  const display = queueDisplayStatus(row);
  return (
    <>
      <div className="torrent-status-head">
        <span className={`torrent-status-pill torrent-status-pill--${display.tone}`}>{display.label}</span>
        <span className="torrent-status-meta">{display.stageLabel}</span>
        {showSource ? <span className="torrent-status-meta">Source: {row.source}</span> : null}
      </div>
      <div
        className="torrent-progress-track"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(display.progressPct)}
        aria-valuetext={display.progressCaption ?? display.label}
      >
        <div
          className={`torrent-progress-fill${display.progressIndeterminate ? " torrent-progress-fill--indeterminate" : ""}`}
          style={{ width: `${display.progressPct}%` }}
        />
      </div>
      {display.progressCaption ? <p className="torrent-status-caption subtle">{display.progressCaption}</p> : null}
      <div className="torrent-status-grid">
        {display.showDownloadStats ? (
          <>
            <p>Progress: {Math.round(row.progress_pct || 0)}%</p>
            <p>Rate: {formatTransferRate(row.download_rate_bps)}</p>
            <p>ETA: {formatEta(row.eta_seconds)}</p>
            <p>Connected Peers: {formatConnectedPeers(row.connected_peers)}</p>
          </>
        ) : display.stageLabel === "Post-processing" || display.stageLabel === "Library" ? (
          <p>Download: Complete</p>
        ) : null}
        <p>Size: {formatTorrentSize(row.torrent_size_bytes)}</p>
        {display.showPostProcessingDetails ? (
          <>
            <p>Verification: {verificationResultLabel(row)}</p>
            <p>Post-processing: {postProcessingStatusLabel(row)}</p>
            <p>Transcode: {postProcessingProgressLabel(row)}</p>
          </>
        ) : display.stageLabel === "Post-processing" ? (
          <p>Step: {postProcessingStatusLabel(row)}</p>
        ) : (
          <p>Verification: {verificationResultLabel(row)}</p>
        )}
        {row.last_error?.trim() ? <p className="error">Error: {row.last_error.trim()}</p> : null}
      </div>
    </>
  );
}

function reliabilityEventLabels(candidate: MediaDownloadCandidate): string[] {
  const events: string[] = [];
  const diagnostic = (candidate.download_diagnostic ?? "").toLowerCase();
  const lastError = (candidate.last_error ?? "").toLowerCase();

  if (diagnostic.includes("stall")) events.push("Demoted due to stall");
  if (diagnostic.includes("reannounce") || candidate.last_reannounce_at) {
    events.push("Reannounce attempted");
  }
  if (diagnostic.includes("tracker")) events.push("Tracker add attempted");
  if (diagnostic.includes("auto-paused") || diagnostic.includes("auto paused")) {
    events.push("Auto-paused candidate");
  }
  if (diagnostic.includes("auto-failover") || diagnostic.includes("failover")) {
    events.push("Auto-failover triggered");
  }
  if (candidate.cooldown_failures && candidate.cooldown_failures > 0) {
    events.push(`Cooldown retries: ${candidate.cooldown_failures}`);
  }
  if (candidate.warmup_retry_count && candidate.warmup_retry_count > 0) {
    events.push(`Warmup retries: ${candidate.warmup_retry_count}`);
  }
  if (candidate.status === "blocked_vpn" || lastError.includes("vpn")) {
    events.push("Blocked by VPN path");
  }
  if (candidate.status === "failed") {
    const err = (candidate.last_error ?? "").trim();
    if (err) {
      events.push(err.length > 96 ? `${err.slice(0, 93)}...` : err);
    } else if (!events.includes("Auto-failover triggered")) {
      events.push("Candidate failed");
    }
  }
  return [...new Set(events)];
}

function torrentSizeScore(candidate: MediaDownloadCandidate, quality: "4k" | "1080p" | "720p" | null): number {
  const bytes = candidate.torrent_size_bytes ?? 0;
  if (bytes <= 0) return 0;
  const gib = bytes / (1024 ** 3);
  if (quality === "4k") {
    // Bias toward "good enough small files fast" over very large 4k assets.
    if (gib <= 8) return 6;
    if (gib <= 15) return 3;
    if (gib <= 25) return 0;
    if (gib <= 40) return -4;
    return -10;
  }
  if (gib <= 2) return 14;
  if (gib <= 4) return 10;
  if (gib <= 8) return 6;
  if (gib <= 16) return 2;
  return -4;
}

type ScoreSignal = {
  code: string;
  tone: "up" | "down";
  title: string;
};

function seedScore(seeds: number): number {
  if (seeds >= 80) return 30;
  if (seeds >= 50) return 24;
  if (seeds >= 30) return 19;
  if (seeds >= 15) return 12;
  if (seeds >= 8) return 5;
  if (seeds >= 4) return -6;
  return -15;
}

function scoreDetails(
  candidate: MediaDownloadCandidate,
  sourceReliabilityBySource: Map<string, number>,
  successfulReleaseGroups: Map<string, number>,
): { score: number; signals: ScoreSignal[] } {
  const mediaType = candidate.media_type.toLowerCase();
  const isMovie = mediaType === "movie";
  const isSeries = mediaType === "series" || mediaType === "tv" || mediaType === "show";
  if (!isMovie && !isSeries) {
    return { score: -100, signals: [{ code: "TYPE-", tone: "down", title: "Non-movie candidate" }] };
  }
  if (isLowQualityRip(candidate)) {
    return { score: -120, signals: [{ code: "RIP-", tone: "down", title: "Low-quality rip detected" }] };
  }

  const signals: ScoreSignal[] = [];
  const quality = qualityLabel(candidate);
  let score = 0;

  const qualityScore = isMovie
    ? (quality === "4k" || quality === "1080p" ? 55 : 0)
    : (quality === "1080p" ? 55 : quality === "720p" ? 45 : 0);
  score += qualityScore;
  if (qualityScore > 0) {
    signals.push({
      code: quality === "4k" ? "Q4K+" : quality === "1080p" ? "Q1080+" : "Q720+",
      tone: "up",
      title:
        quality === "4k"
          ? "4k quality bonus"
          : quality === "1080p"
            ? "1080p quality bonus"
            : "720p quality bonus",
    });
  }
  if (!quality && isBelow720pQuality(candidate)) {
    score -= 35;
    signals.push({
      code: "Q<720-",
      tone: "down",
      title: "Below 720p quality penalty",
    });
  }

  const sizeScore = torrentSizeScore(candidate, quality);
  score += sizeScore;
  if (sizeScore !== 0) {
    signals.push({
      code: sizeScore > 0 ? "SIZE+" : "SIZE-",
      tone: sizeScore > 0 ? "up" : "down",
      title: `Torrent size adjustment (${sizeScore > 0 ? "+" : ""}${sizeScore})`,
    });
  }

  const seeds = Math.max(0, candidate.seeds || 0);
  const seedsAdjustment = seedScore(seeds);
  score += seedsAdjustment;
  if (seedsAdjustment !== 0) {
    signals.push({
      code: seedsAdjustment > 0 ? "SEED+" : "SEED-",
      tone: seedsAdjustment > 0 ? "up" : "down",
      title: `Seeder viability adjustment (${seedsAdjustment > 0 ? "+" : ""}${seedsAdjustment})`,
    });
  }

  const sourceRel = sourceReliabilityBySource.get(candidate.source.toLowerCase()) ?? 0.5;
  const sourceAdjustment = Math.round((sourceRel - 0.5) * 40);
  score += sourceAdjustment;
  if (sourceAdjustment !== 0) {
    signals.push({
      code: sourceAdjustment > 0 ? "SRC+" : "SRC-",
      tone: sourceAdjustment > 0 ? "up" : "down",
      title: `Source reliability adjustment (${sourceAdjustment > 0 ? "+" : ""}${sourceAdjustment})`,
    });
  }

  const group = extractReleaseGroup(candidate);
  if (group) {
    const wins = successfulReleaseGroups.get(group) ?? 0;
    const groupAdjustment = Math.min(20, wins * 4);
    score += groupAdjustment;
    if (groupAdjustment > 0) {
      signals.push({
        code: "GRP+",
        tone: "up",
        title: `Release group history bonus (+${groupAdjustment})`,
      });
    }
  }

  if (candidate.status === "failed" || candidate.status === "blocked_vpn") {
    score -= 25;
    signals.push({
      code: "STAT-",
      tone: "down",
      title: "Candidate currently failed or blocked",
    });
  }

  return { score, signals };
}

function torrentQualityScore(
  candidate: MediaDownloadCandidate,
  sourceReliabilityBySource: Map<string, number>,
  successfulReleaseGroups: Map<string, number>,
): number {
  return scoreDetails(candidate, sourceReliabilityBySource, successfulReleaseGroups).score;
}

function isWorthyCandidate(
  candidate: MediaDownloadCandidate,
  sourceReliabilityBySource: Map<string, number>,
  successfulReleaseGroups: Map<string, number>,
): boolean {
  if (candidate.media_type.toLowerCase() !== "movie") return false;
  return torrentQualityScore(candidate, sourceReliabilityBySource, successfulReleaseGroups) >= WORTHY_SCORE_MIN;
}

function pickBestMovieCandidate(
  candidates: MediaDownloadCandidate[],
  sourceReliabilityBySource: Map<string, number>,
  successfulReleaseGroups: Map<string, number>,
): MediaDownloadCandidate | null {
  const qualityCandidates = candidates
    .filter((row) => row.media_type.toLowerCase() === "movie")
    .filter((row) => !isLowQualityRip(row))
    .filter((row) => qualityLabel(row) !== null);
  if (!qualityCandidates.length) return null;
  return [...qualityCandidates].sort((a, b) => {
    const scoreA = torrentQualityScore(a, sourceReliabilityBySource, successfulReleaseGroups);
    const scoreB = torrentQualityScore(b, sourceReliabilityBySource, successfulReleaseGroups);
    return scoreB - scoreA || b.seeds - a.seeds || a.title.localeCompare(b.title);
  })[0] ?? null;
}

function MovieCarouselSection({
  title,
  movies,
  selectedMovieKey,
  onSelectMovie,
  emptyText,
  showMeta = true,
  extraMetaLine,
}: {
  title: string;
  movies: MediaItem[];
  selectedMovieKey?: string;
  onSelectMovie: (movie: MediaItem) => void;
  emptyText: string;
  showMeta?: boolean;
  extraMetaLine?: (movie: MediaItem) => string | null;
}) {
  const pageSize = 7;
  const [pageIndex, setPageIndex] = useState(0);
  const hasOverflow = movies.length > pageSize;
  const maxPageIndex = Math.max(0, Math.ceil(movies.length / pageSize) - 1);
  const start = pageIndex * pageSize;
  const visibleMovies = hasOverflow ? movies.slice(start, start + pageSize) : movies;
  const placeholderCount = hasOverflow ? Math.max(0, pageSize - visibleMovies.length) : 0;

  useEffect(() => {
    setPageIndex(0);
  }, [movies.length, title]);

  const scrollRightByPage = () => setPageIndex((idx) => Math.min(idx + 1, maxPageIndex));
  const scrollLeftByPage = () => setPageIndex((idx) => Math.max(0, idx - 1));
  return (
    <div className="rail">
      <div className="rail-head">
        <h2>{title}</h2>
      </div>
      {movies.length ? (
        <div className={`rail-carousel${hasOverflow ? " rail-carousel--paged" : ""}`}>
          {hasOverflow && pageIndex > 0 ? (
            <button
              type="button"
              className="rail-arrow rail-arrow--overlay rail-arrow--left"
              onClick={scrollLeftByPage}
              aria-label={`Scroll ${title} left`}
              title="Previous"
            >
              ←
            </button>
          ) : null}
          {hasOverflow && pageIndex < maxPageIndex ? (
            <button
              type="button"
              className="rail-arrow rail-arrow--overlay"
              onClick={scrollRightByPage}
              aria-label={`Scroll ${title} right`}
              title="Next"
            >
              →
            </button>
          ) : null}
          <div className={`rail-grid${hasOverflow ? " rail-grid--paged" : ""}`}>
            {visibleMovies.map((movie) => {
              const key = movieSelectionKey(movie);
              return (
                <button
                  key={key}
                  className={`poster-card${selectedMovieKey === key ? " selected" : ""}`}
                  onClick={() => onSelectMovie(movie)}
                >
                  <img src={posterSrc(movie)} alt={`${movie.title} poster`} />
                  <strong>{movie.title}</strong>
                  {showMeta ? (
                    <>
                      <small>{movie.year || "n/a"}</small>
                      <small>{releaseLabel(movie)}</small>
                    </>
                  ) : null}
                  {extraMetaLine ? <small>{extraMetaLine(movie)}</small> : null}
                </button>
              );
            })}
            {Array.from({ length: placeholderCount }).map((_, idx) => (
              <div key={`placeholder-${idx}`} className="poster-card poster-card--placeholder" aria-hidden="true" />
            ))}
          </div>
        </div>
      ) : (
        <p className="rail-empty">{emptyText}</p>
      )}
    </div>
  );
}

type WatchPhase = "idle" | "preparing" | "loading" | "playing" | "error";

export function App() {
  const [mode, setMode] = useState<ViewMode>("discover");
  const [searchError, setSearchError] = useState<string | null>(null);
  const [results, setResults] = useState<MediaItem[]>([]);
  const [selectedMovie, setSelectedMovie] = useState<MediaItem | null>(null);
  const [selectedMovieDetail, setSelectedMovieDetail] = useState<MediaItem | null>(null);
  const [detailProviders, setDetailProviders] = useState<StreamingProvider[]>([]);
  const [detailMessage, setDetailMessage] = useState<string | null>(null);
  const [resetBusy, setResetBusy] = useState(false);
  const [detailBusy, setDetailBusy] = useState(false);
  const [candidateSearchBusy, setCandidateSearchBusy] = useState(false);
  const [detailEnrichmentBusy, setDetailEnrichmentBusy] = useState(false);
  const [searchedCandidatesByImdb, setSearchedCandidatesByImdb] = useState<
    Record<string, MediaDownloadCandidate[]>
  >({});
  const [monitors, setMonitors] = useState<MediaMonitorsResponse | null>(null);

  const [queueAll, setQueueAll] = useState<MediaDownloadQueueAllResponse | null>(null);
  const [queueError, setQueueError] = useState<string | null>(null);

  const [sourceHealth, setSourceHealth] = useState<MediaSourceHealthResponse | null>(null);
  const [reliability, setReliability] = useState<MediaReliabilityMetrics | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchResults, setSearchResults] = useState<MediaItem[]>([]);
  const [searchBusy, setSearchBusy] = useState(false);
  const [searchMessage, setSearchMessage] = useState<string | null>(null);
  const [queueMovieDetailsByImdb, setQueueMovieDetailsByImdb] = useState<Record<string, MediaItem>>({});
  const queueMovieDetailsRef = useRef<Record<string, MediaItem>>({});
  queueMovieDetailsRef.current = queueMovieDetailsByImdb;
  const [recentTvDetailsByKey, setRecentTvDetailsByKey] = useState<Record<string, MediaItem>>({});
  const recentTvDetailsRef = useRef<Record<string, MediaItem>>({});
  recentTvDetailsRef.current = recentTvDetailsByKey;
  const [libraryRecentTv, setLibraryRecentTv] = useState<MediaItem[]>([]);
  const [seriesSeasons, setSeriesSeasons] = useState<MediaSeriesSeasonsResponse | null>(null);
  const [seriesSeasonsBusy, setSeriesSeasonsBusy] = useState(false);
  const [selectedSeasonNumber, setSelectedSeasonNumber] = useState<number | "all">("all");
  const [expandedSeasonNumbers, setExpandedSeasonNumbers] = useState<number[]>([]);
  const [episodeBusyKey, setEpisodeBusyKey] = useState<string | null>(null);
  const [deepLinkHydrated, setDeepLinkHydrated] = useState(false);
  const [pendingDetailImdb, setPendingDetailImdb] = useState<string | null>(null);
  const [autoSearchFromLinkDone, setAutoSearchFromLinkDone] = useState(false);
  const [watchPhase, setWatchPhase] = useState<WatchPhase>("idle");
  const [watchPlaybackUrl, setWatchPlaybackUrl] = useState<string | null>(null);
  const [watchPrepareMessage, setWatchPrepareMessage] = useState<string | null>(null);
  const [watchProgressPct, setWatchProgressPct] = useState<number | null>(null);
  const watchOverlayRef = useRef<HTMLDivElement | null>(null);
  const watchVideoRef = useRef<HTMLVideoElement | null>(null);
  const watchHadElementFullscreenRef = useRef(false);
  const watchPlaybackStartedRef = useRef(false);

  const selectedMovieKey = selectedMovie ? movieSelectionKey(selectedMovie) : undefined;
  const activeDetailMovie = selectedMovieDetail ?? selectedMovie;
  const activeDetailIsSeries = isSeriesMedia(activeDetailMovie?.media_type);
  const activeDetailIsEndedSeries =
    activeDetailIsSeries &&
    (activeDetailMovie?.series_status ?? "").trim().toLowerCase().includes("ended");
  const selectedMovieReleaseEntries = useMemo(() => {
    if (!activeDetailMovie) return [];
    const entries: Array<{ label: string; value: string }> = [];
    if (activeDetailMovie.digital_release_date) {
      entries.push({ label: "Digital", value: prettyReleaseDate(activeDetailMovie.digital_release_date) });
    }
    if (activeDetailMovie.theatrical_release_date) {
      entries.push({ label: "Theatrical", value: prettyReleaseDate(activeDetailMovie.theatrical_release_date) });
    }
    return entries;
  }, [activeDetailMovie]);
  const selectedMovieIds = useMemo(() => {
    if (!activeDetailMovie) return [];
    const rows = [
      activeDetailMovie.imdb_id ? { label: "IMDb", value: activeDetailMovie.imdb_id } : null,
      activeDetailMovie.tmdb_id ? { label: "TMDB", value: activeDetailMovie.tmdb_id } : null,
      activeDetailMovie.tvdb_id ? { label: "TVDB", value: activeDetailMovie.tvdb_id } : null,
      isSeriesMedia(activeDetailMovie.media_type) && activeDetailMovie.series_status
        ? { label: "Series Status", value: activeDetailMovie.series_status }
        : null,
    ];
    return rows.filter((entry): entry is { label: string; value: string } => Boolean(entry));
  }, [activeDetailMovie]);
  const selectedMovieSearchedRows = useMemo(() => {
    if (!activeDetailMovie?.imdb_id) return [];
    return searchedCandidatesByImdb[activeDetailMovie.imdb_id] ?? [];
  }, [searchedCandidatesByImdb, activeDetailMovie]);
  const isSelectedMovieMonitored = useMemo(() => {
    if (!activeDetailMovie?.imdb_id) return false;
    return (monitors?.monitors ?? []).some(
      (row) =>
        row.enabled &&
        row.imdb_id === activeDetailMovie.imdb_id &&
        (isSeriesMedia(activeDetailMovie.media_type)
          ? isSeriesMedia(row.media_type)
          : row.media_type.toLowerCase() === "movie"),
    );
  }, [monitors, activeDetailMovie]);
  const selectedMovieQueueRows = useMemo(() => {
    if (!activeDetailMovie) return [];
    return (queueAll?.candidates ?? []).filter(
      (row) =>
        (isSeriesMedia(activeDetailMovie.media_type)
          ? isSeriesMedia(row.media_type) && queueRowMatchesSeries(row, activeDetailMovie)
          : row.media_type.toLowerCase() === "movie" && queueRowMatchesMovie(row, activeDetailMovie)),
    );
  }, [queueAll, activeDetailMovie]);
  const selectedMovieActiveQueueRow = useMemo(() => {
    const nonStale = selectedMovieQueueRows.filter((row) => !isStaleQueueCandidate(row));
    if (!nonStale.length) return null;
    return [...nonStale].sort((a, b) => {
      const p = queueCandidatePriority(a) - queueCandidatePriority(b);
      if (p !== 0) return p;
      return b.seeds - a.seeds;
    })[0] ?? null;
  }, [selectedMovieQueueRows]);
  const selectedMovieHasActiveQueue = Boolean(selectedMovieActiveQueueRow);
  const selectedMoviePostProcessingState = (selectedMovieActiveQueueRow?.post_processing_status ?? "").toLowerCase();
  const selectedMoviePostProcessingBlocked =
    selectedMoviePostProcessingState === "queued" ||
    selectedMoviePostProcessingState === "running" ||
    selectedMoviePostProcessingState === "failed";
  const selectedMovieCanWatch = Boolean(
    selectedMovieActiveQueueRow &&
      !activeDetailIsSeries &&
      selectedMovieActiveQueueRow.status === "completed" &&
      !selectedMoviePostProcessingBlocked &&
      selectedMovieActiveQueueRow.content_key,
  );
  const selectedMovieHasCompletedDownload = useMemo(
    () =>
      !activeDetailIsSeries &&
      selectedMovieQueueRows.some((row) => row.status === "completed"),
    [activeDetailIsSeries, selectedMovieQueueRows],
  );
  const allSeriesSeasons = useMemo(() => seriesSeasons?.seasons ?? [], [seriesSeasons]);
  const selectedSeriesSeasons = useMemo(() => {
    if (!allSeriesSeasons.length) return [];
    if (selectedSeasonNumber === "all") return allSeriesSeasons;
    return allSeriesSeasons.filter((season) => season.season_number === selectedSeasonNumber);
  }, [allSeriesSeasons, selectedSeasonNumber]);
  const seriesQueueRowsByEpisode = useMemo(() => {
    const map = new Map<string, MediaDownloadCandidate>();
    for (const row of selectedMovieQueueRows) {
      if (!isSeriesMedia(row.media_type)) continue;
      const season = row.season_number;
      const episode = row.episode_number;
      if (!season || !episode) continue;
      map.set(`s${season}e${episode}`, row);
    }
    return map;
  }, [selectedMovieQueueRows]);
  const selectedSeasonSummaries = useMemo(() => {
    return selectedSeriesSeasons.map((season) => {
      let queued = 0;
      let downloaded = 0;
      let missing = 0;
      let needsAttention = 0;
      for (const episode of season.episodes) {
        const key = `s${season.season_number}e${episode.episode_number}`;
        const row = seriesQueueRowsByEpisode.get(key);
        if (!row) {
          missing += 1;
          continue;
        }
        const verification = verificationState(row);
        if (["failed", "stalled", "blocked_vpn"].includes(row.status) || verification === "failed") {
          needsAttention += 1;
        }
        if (row.status === "completed" && verification !== "failed") {
          downloaded += 1;
        } else {
          queued += 1;
        }
      }
      return {
        season_number: season.season_number,
        total: season.episodes.length,
        queued,
        downloaded,
        missing,
        needsAttention,
      };
    });
  }, [selectedSeriesSeasons, seriesQueueRowsByEpisode]);
  const seriesNeedsAttentionRows = useMemo(() => {
    return selectedMovieQueueRows
      .filter((row) => isSeriesMedia(row.media_type))
      .filter((row) => row.season_number && row.episode_number)
      .filter((row) => {
        const verification = verificationState(row);
        return ["failed", "stalled", "blocked_vpn"].includes(row.status) || verification === "failed";
      })
      .sort((a, b) => {
        const sa = a.season_number ?? 0;
        const sb = b.season_number ?? 0;
        if (sa !== sb) return sa - sb;
        return (a.episode_number ?? 0) - (b.episode_number ?? 0);
      });
  }, [selectedMovieQueueRows]);

  const queueMovies = useMemo(() => {
    const map = new Map<string, MediaDownloadCandidate>();
    for (const row of queueAll?.candidates ?? []) {
      if (row.media_type.toLowerCase() !== "movie") continue;
      if (!map.has(row.imdb_id)) map.set(row.imdb_id, row);
    }
    return [...map.values()];
  }, [queueAll]);
  const queueSeries = useMemo(() => {
    const map = new Map<string, MediaDownloadCandidate>();
    for (const row of queueAll?.candidates ?? []) {
      if (!isSeriesMedia(row.media_type)) continue;
      const key = row.imdb_id?.trim() || normalizedMovieTitle(row.title);
      const existing = map.get(key);
      const rowCompleted = row.completed_at ?? "";
      const existingCompleted = existing?.completed_at ?? "";
      if (!existing || rowCompleted.localeCompare(existingCompleted) > 0) {
        map.set(key, row);
      }
    }
    return [...map.values()];
  }, [queueAll]);
  const queueSnapshotRows = useMemo(() => {
    return [...(queueAll?.candidates ?? [])]
      .filter((row) => row.status !== "completed")
      .sort((a, b) => {
        const byPriority = queueCandidatePriority(a) - queueCandidatePriority(b);
        if (byPriority !== 0) return byPriority;
        const byProgress = (b.progress_pct || 0) - (a.progress_pct || 0);
        if (byProgress !== 0) return byProgress;
        return a.title.localeCompare(b.title);
      })
      .slice(0, 12);
  }, [queueAll]);

  const completedRail = useMemo(
    () => queueMovies.filter((row) => row.status === "completed" && verificationState(row) === "pass").slice(0, 8),
    [queueMovies],
  );
  const completedRailSeries = useMemo(
    () =>
      queueSeries
        .filter((row) => row.status === "completed" && verificationState(row) === "pass")
        .sort((a, b) => (b.completed_at ?? "").localeCompare(a.completed_at ?? ""))
        .slice(0, 8),
    [queueSeries],
  );
  const needsAttentionRail = useMemo(
    () =>
      queueMovies
        .filter((row) => row.status === "completed" && verificationState(row) === "failed")
        .slice(0, 8),
    [queueMovies],
  );

  const activeRail = useMemo(
    () =>
      queueMovies
        .filter((row) => ["downloading", "finalizing", "queued_ready"].includes(row.status))
        .slice(0, 8),
    [queueMovies],
  );
  const activeRailMovies = useMemo(
    () => activeRail.map((row) => displayQueueMovieItem(row, queueMovieDetailsByImdb)),
    [activeRail, queueMovieDetailsByImdb],
  );
  const completedRailImdbKey = useMemo(
    () => completedRail.map((row) => row.imdb_id).sort().join("|"),
    [completedRail],
  );
  const activeRailImdbKey = useMemo(
    () => activeRail.map((row) => row.imdb_id).sort().join("|"),
    [activeRail],
  );
  const completedRailMovies = useMemo(
    () => completedRail.map((row) => displayQueueMovieItem(row, queueMovieDetailsByImdb)),
    [completedRail, queueMovieDetailsByImdb],
  );
  const recentlyAddedTvBase = useMemo(() => {
    const items: MediaItem[] = [];
    for (const row of completedRailSeries) {
      items.push(mediaItemFromQueueCandidate(row));
    }
    for (const item of libraryRecentTv) {
      if (isSeriesMedia(item.media_type)) items.push(item);
    }
    return mergeSeriesRailItems(items);
  }, [completedRailSeries, libraryRecentTv]);
  const recentTvTitleKey = useMemo(() => {
    const titles = [
      ...completedRailSeries.map((row) => normalizedMovieTitle(row.title)),
      ...libraryRecentTv.map((item) => normalizedMovieTitle(item.title)),
    ];
    return [...new Set(titles.filter(Boolean))].sort().join("|");
  }, [
    completedRailSeries.map((row) => normalizedMovieTitle(row.title)).sort().join("|"),
    libraryRecentTv.map((item) => normalizedMovieTitle(item.title)).sort().join("|"),
  ]);
  const recentlyAddedTvBaseRef = useRef(recentlyAddedTvBase);
  recentlyAddedTvBaseRef.current = recentlyAddedTvBase;
  const recentlyAddedTv = useMemo(
    () =>
      recentlyAddedTvBase.map((item) => {
        if (item.poster_url?.trim()) return item;
        const direct = recentTvDetailsByKey[seriesHydrationKey(item)];
        if (direct) return direct;
        const titleMatch = Object.values(recentTvDetailsByKey).find(
          (cached) => normalizedMovieTitle(cached.title) === normalizedMovieTitle(item.title),
        );
        return titleMatch ?? item;
      }),
    [recentlyAddedTvBase, recentTvDetailsByKey],
  );
  const discoverCarousels = useMemo<MovieCarousel[]>(
    () => [
      {
        id: "coming-soon",
        title: "Coming Soon",
        movies: results,
        emptyText: "No movies in the coming-soon window.",
      },
    ],
    [results],
  );

  const sourceReliabilityBySource = useMemo(() => {
    // Baseline source priors keep ranking sensible before enough local history exists.
    const map = new Map<string, number>([
      ["yts", 0.68],
      ["eztv", 0.62],
      ["apibay", 0.55],
    ]);
    for (const row of sourceHealth?.sources ?? []) {
      map.set(row.source.toLowerCase(), row.reliability_score);
    }
    return map;
  }, [sourceHealth]);

  const successfulReleaseGroups = useMemo(() => {
    const map = new Map<string, number>();
    for (const row of queueAll?.candidates ?? []) {
      if (row.status !== "completed") continue;
      const group = extractReleaseGroup(row);
      if (!group) continue;
      map.set(group, (map.get(group) ?? 0) + 1);
    }
    return map;
  }, [queueAll]);

  const refreshOpsData = async (suppressErrors = false) => {
    try {
      const [queue, sources, metrics] = await Promise.all([
        fetchQueueAll(),
        fetchSourceHealth(),
        fetchReliabilityMetrics(),
      ]);
      setQueueAll(queue);
      setSourceHealth(sources);
      setReliability(metrics);
      if (!suppressErrors) setQueueError(null);
    } catch (error) {
      if (!suppressErrors) {
        setQueueError(error instanceof Error ? error.message : String(error));
      }
    }
  };

  const refreshMonitors = async () => {
    try {
      const data = await fetchMediaMonitors();
      setMonitors(data);
    } catch {
      // Keep monitor UI non-blocking if backend monitor list is temporarily unavailable.
      setMonitors(null);
    }
  };

  const searchAndStartBestMovieCandidate = async (movie: MediaItem): Promise<string> => {
    if (!movie.imdb_id?.trim()) {
      return "This title has no IMDb ID yet, so download discovery cannot run.";
    }
    const search = await searchDownloadsForMovie({
      imdb_id: movie.imdb_id,
      title: movie.title,
      tvdb_id: movie.tvdb_id || null,
      year: movie.year || null,
      digital_release_date: movie.digital_release_date ?? null,
    });
    const best = pickBestMovieCandidate(search.candidates, sourceReliabilityBySource, successfulReleaseGroups);
    if (!best) {
      return "No 1080p or 4K torrent candidate found yet.";
    }
    if (["downloading", "finalizing", "completed"].includes(best.status)) {
      return `Best quality candidate is already ${best.status}.`;
    }
    await setCandidateReady(best.content_key, true);
    await startCandidate(best.content_key);
    return `Started ${qualityLabel(best) ?? "qualified"} torrent from ${best.source}.`;
  };

  const handleResetCompletedMovie = async () => {
    const imdbId = activeDetailMovie?.imdb_id?.trim();
    if (!imdbId) {
      setDetailMessage("Cannot reset because IMDb ID is missing.");
      return;
    }
    const title = activeDetailMovie?.title || selectedMovie?.title || "this movie";
    const confirmed = window.confirm(
      `Reset "${title}" on the server?\n\nThis permanently deletes library files, download folders, Transmission torrents, and all queue records for this title.`,
    );
    if (!confirmed) return;
    setResetBusy(true);
    setDetailBusy(true);
    setDetailMessage(null);
    try {
      const result = await resetCompletedMedia("movie", imdbId);
      closeWatchOverlay();
      setSearchedCandidatesByImdb((prev) => {
        const next = { ...prev };
        delete next[imdbId];
        return next;
      });
      await refreshOpsData();
      setDetailMessage(
        `Reset complete: removed ${result.deleted_queue_rows} queue record(s), ${result.removed_torrents} torrent(s), and ${result.removed_paths.length} path(s). You can search for a new candidate.`,
      );
    } catch (error) {
      setDetailMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setResetBusy(false);
      setDetailBusy(false);
    }
  };

  const handleFindCandidates = async () => {
    if (!activeDetailMovie?.imdb_id?.trim()) {
      setDetailMessage("Cannot search candidates because IMDb ID is missing.");
      return;
    }
    setDetailBusy(true);
    setCandidateSearchBusy(true);
    setDetailMessage(null);
    try {
      const search = activeDetailIsSeries
        ? await searchDownloadsForMedia({
            imdb_id: activeDetailMovie.imdb_id,
            media_type: "series",
            title: activeDetailMovie.title,
            tvdb_id: activeDetailMovie.tvdb_id || null,
            season_number: selectedSeasonNumber === "all" ? null : selectedSeasonNumber,
            episode_number: null,
          })
        : await searchDownloadsForMovie({
            imdb_id: activeDetailMovie.imdb_id,
            title: activeDetailMovie.title,
            tvdb_id: activeDetailMovie.tvdb_id || null,
            year: activeDetailMovie.year || null,
            digital_release_date: activeDetailMovie.digital_release_date ?? null,
          });
      const scored = [...search.candidates].sort((a, b) => {
        if (activeDetailIsSeries) {
          return b.seeds - a.seeds || a.title.localeCompare(b.title);
        }
        const aScore = torrentQualityScore(a, sourceReliabilityBySource, successfulReleaseGroups);
        const bScore = torrentQualityScore(b, sourceReliabilityBySource, successfulReleaseGroups);
        if (bScore !== aScore) return bScore - aScore;
        const ratio = (row: MediaDownloadCandidate) => {
          const size = row.torrent_size_bytes;
          const seeds = row.seeds;
          if (!size || size <= 0 || !seeds || seeds <= 0) return Number.MAX_SAFE_INTEGER;
          return size / seeds;
        };
        const aRatio = ratio(a);
        const bRatio = ratio(b);
        if (aRatio !== bRatio) return aRatio - bRatio;
        return a.title.localeCompare(b.title);
      });
      const topRanked = scored.slice(0, activeDetailIsSeries ? 20 : 10);
      setSearchedCandidatesByImdb((prev) => ({
        ...prev,
        [activeDetailMovie.imdb_id]: topRanked,
      }));
      await refreshOpsData(true);
    } catch (error) {
      setDetailMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setCandidateSearchBusy(false);
      setDetailBusy(false);
    }
  };

  const toggleSeasonExpanded = (seasonNumber: number) => {
    setExpandedSeasonNumbers((prev) =>
      prev.includes(seasonNumber)
        ? prev.filter((value) => value !== seasonNumber)
        : [...prev, seasonNumber],
    );
  };

  const handleFindEpisodeCandidate = async (seasonNumber: number, episodeNumber: number) => {
    if (!activeDetailMovie?.imdb_id?.trim()) return;
    const key = `s${seasonNumber}e${episodeNumber}`;
    setEpisodeBusyKey(key);
    setDetailMessage(null);
    try {
      const search = await searchDownloadsForMedia({
        imdb_id: activeDetailMovie.imdb_id,
        media_type: "series",
        title: activeDetailMovie.title,
        tvdb_id: activeDetailMovie.tvdb_id || null,
        season_number: seasonNumber,
        episode_number: episodeNumber,
      });
      const sorted = [...search.candidates].sort((a, b) => b.seeds - a.seeds || a.title.localeCompare(b.title));
      const best = sorted[0];
      if (!best) {
        setDetailMessage(`No candidate found yet for S${String(seasonNumber).padStart(2, "0")}E${String(episodeNumber).padStart(2, "0")}.`);
        return;
      }
      setSearchedCandidatesByImdb((prev) => ({
        ...prev,
        [activeDetailMovie.imdb_id]: [
          ...(prev[activeDetailMovie.imdb_id] ?? []).filter((row) => row.content_key !== best.content_key),
          best,
        ],
      }));
      await refreshOpsData(true);
    } catch (error) {
      setDetailMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setEpisodeBusyKey(null);
    }
  };

  const handleFindEpisodeCandidatesForSeason = async () => {
    if (!activeDetailMovie?.imdb_id?.trim()) {
      setDetailMessage("Cannot search episodes because IMDb ID is missing.");
      return;
    }
    const seasons = selectedSeasonNumber === "all" ? selectedSeriesSeasons.slice(0, 1) : selectedSeriesSeasons;
    const episodes = seasons.flatMap((season) =>
      season.episodes.slice(0, 8).map((episode) => ({
        season_number: season.season_number,
        episode_number: episode.episode_number,
      })),
    );
    if (!episodes.length) {
      setDetailMessage("No episodes available for candidate discovery.");
      return;
    }
    setDetailBusy(true);
    setCandidateSearchBusy(true);
    try {
      const found: MediaDownloadCandidate[] = [];
      for (const entry of episodes) {
        const search = await searchDownloadsForMedia({
          imdb_id: activeDetailMovie.imdb_id,
          media_type: "series",
          title: activeDetailMovie.title,
          tvdb_id: activeDetailMovie.tvdb_id || null,
          season_number: entry.season_number,
          episode_number: entry.episode_number,
        });
        const best = [...search.candidates].sort((a, b) => b.seeds - a.seeds || a.title.localeCompare(b.title))[0];
        if (best) found.push(best);
      }
      setSearchedCandidatesByImdb((prev) => ({
        ...prev,
        [activeDetailMovie.imdb_id]: [
          ...(prev[activeDetailMovie.imdb_id] ?? []).filter(
            (row) =>
              !found.some(
                (f) =>
                  f.season_number === row.season_number &&
                  f.episode_number === row.episode_number,
              ),
          ),
          ...found,
        ],
      }));
      await refreshOpsData(true);
    } catch (error) {
      setDetailMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setCandidateSearchBusy(false);
      setDetailBusy(false);
    }
  };

  const handleRetryAllNeedsAttention = async () => {
    if (!activeDetailMovie?.imdb_id?.trim()) {
      setDetailMessage("Cannot retry episodes because IMDb ID is missing.");
      return;
    }
    if (!seriesNeedsAttentionRows.length) {
      setDetailMessage("No episodes currently need attention.");
      return;
    }
    setDetailBusy(true);
    setCandidateSearchBusy(true);
    setDetailMessage(null);
    try {
      const found: MediaDownloadCandidate[] = [];
      for (const row of seriesNeedsAttentionRows) {
        const season = row.season_number;
        const episode = row.episode_number;
        if (!season || !episode) continue;
        const search = await searchDownloadsForMedia({
          imdb_id: activeDetailMovie.imdb_id,
          media_type: "series",
          title: activeDetailMovie.title,
          tvdb_id: activeDetailMovie.tvdb_id || null,
          season_number: season,
          episode_number: episode,
        });
        const best = [...search.candidates].sort((a, b) => b.seeds - a.seeds || a.title.localeCompare(b.title))[0];
        if (best) found.push(best);
      }
      setSearchedCandidatesByImdb((prev) => ({
        ...prev,
        [activeDetailMovie.imdb_id]: [
          ...(prev[activeDetailMovie.imdb_id] ?? []).filter(
            (candidate) =>
              !found.some(
                (match) =>
                  match.season_number === candidate.season_number &&
                  match.episode_number === candidate.episode_number,
              ),
          ),
          ...found,
        ],
      }));
      await refreshOpsData(true);
      setDetailMessage(found.length ? `Retry search refreshed ${found.length} episode candidate(s).` : "Retry search completed with no viable candidates.");
    } catch (error) {
      setDetailMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setCandidateSearchBusy(false);
      setDetailBusy(false);
    }
  };

  const handleStartSelectedCandidate = async (candidate: MediaDownloadCandidate) => {
    setDetailBusy(true);
    setDetailMessage(null);
    try {
      await startCandidateFromSelection(candidate);
      await refreshOpsData(true);
      setSearchedCandidatesByImdb((prev) => {
        if (!activeDetailMovie?.imdb_id) return prev;
        const current = prev[activeDetailMovie.imdb_id] ?? [];
        return {
          ...prev,
          [activeDetailMovie.imdb_id]: current.filter((row) => row.content_key !== candidate.content_key),
        };
      });
    } catch (error) {
      setDetailMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setDetailBusy(false);
    }
  };

  const waitForPlaybackReady = async (
    url: string,
    onMessage: (message: string) => void,
    onProgress: (pct: number | null) => void,
    startedAtMs: number,
  ): Promise<"ready" | "timeout" | "failed"> => {
    onMessage("Preparing browser playback…");
    onProgress(null);
    // Quality NVENC encodes can take 30–40+ minutes for large HEVC sources.
    const maxAttempts = 900;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        const response = await fetch(url, { headers: { Range: "bytes=0-1" } });
        const contentType = response.headers.get("content-type") ?? "";
        if ((response.ok || response.status === 206) && contentType.includes("video/")) {
          onProgress(100);
          return "ready";
        }
        if (response.status !== 503 && response.status !== 502) {
          onMessage(`Playback unavailable (HTTP ${response.status}).`);
          onProgress(null);
          return "failed";
        }
        let progressPct: number | null = null;
        if (contentType.includes("application/json")) {
          try {
            const body = (await response.json()) as {
              progress_pct?: number;
              gpu_busy?: boolean;
              error?: string;
            };
            if (typeof body.progress_pct === "number" && !Number.isNaN(body.progress_pct)) {
              progressPct = Math.max(0, Math.min(100, body.progress_pct));
            }
            if (body.gpu_busy) {
              onMessage(
                "Waiting for GPU — image-to-video or another transcode is running. Retrying…",
              );
              onProgress(progressPct);
              await new Promise((resolve) => window.setTimeout(resolve, 3000));
              continue;
            }
          } catch {
            // Ignore malformed progress payloads and keep polling.
          }
        }
        onProgress(progressPct);
        const elapsedMin = Math.max(0, Math.floor((Date.now() - startedAtMs) / 60_000));
        if (progressPct !== null) {
          if (progressPct >= 100) {
            onMessage("Finalizing browser playback…");
          } else {
            onMessage(`Converting HEVC for browser playback… ${Math.round(progressPct)}%`);
          }
        } else if (attempt < 2) {
          onMessage("Preparing browser playback…");
        } else if (elapsedMin < 1) {
          onMessage("Converting HEVC for browser playback…");
        } else {
          onMessage(
            `Converting HEVC to browser format (${elapsedMin} min elapsed — quality encode may take 20–40 min). You can close and try Watch again later.`,
          );
        }
      } catch {
        if (attempt >= 2) {
          onMessage("Connection issue while preparing playback. Retrying...");
        }
        onProgress(null);
      }
      await new Promise((resolve) => window.setTimeout(resolve, 3000));
    }
    return "timeout";
  };

  const closeWatchOverlay = () => {
    const video = watchVideoRef.current;
    if (video) {
      video.pause();
      video.currentTime = 0;
    }
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => undefined);
    }
    setWatchPlaybackUrl(null);
    setWatchPhase("idle");
    setWatchPrepareMessage(null);
    setWatchProgressPct(null);
    watchHadElementFullscreenRef.current = false;
    watchPlaybackStartedRef.current = false;
  };

  const beginWatchPlayback = useCallback(async () => {
    if (watchPlaybackStartedRef.current) return;
    watchPlaybackStartedRef.current = true;
    const video = watchVideoRef.current;
    if (!video) return;
    setWatchPhase("playing");
    setWatchPrepareMessage(null);
    setWatchProgressPct(null);
    const container = watchOverlayRef.current;
    if (container && !document.fullscreenElement) {
      try {
        await container.requestFullscreen();
        watchHadElementFullscreenRef.current = true;
      } catch {
        // Transcode wait usually expires the click gesture; viewport CSS fills the window instead.
      }
    }
    try {
      await video.play();
    } catch {
      // User can press play if autoplay is blocked.
    }
  }, []);

  const handleWatchMovie = async () => {
    if (!selectedMovieCanWatch || !selectedMovieActiveQueueRow) return;
    if (watchPhase === "preparing" || watchPhase === "loading") return;
    const url = `/api/media/playback?content_key=${encodeURIComponent(selectedMovieActiveQueueRow.content_key)}`;
    const startedAtMs = Date.now();
    setWatchPhase("preparing");
    setWatchPrepareMessage("Preparing browser playback…");
    setWatchProgressPct(null);
    setWatchPlaybackUrl(null);
    watchHadElementFullscreenRef.current = false;
    watchPlaybackStartedRef.current = false;
    try {
      const result = await waitForPlaybackReady(
        url,
        setWatchPrepareMessage,
        setWatchProgressPct,
        startedAtMs,
      );
      if (result === "failed") {
        setWatchPhase("error");
        return;
      }
      if (result === "timeout") {
        setWatchPhase("error");
        setWatchPrepareMessage(
          "Conversion is still running in the background. Close this dialog and open Watch again later — it will resume, not restart.",
        );
        return;
      }
      setWatchPlaybackUrl(url);
      setWatchPhase("loading");
      setWatchPrepareMessage("Loading video…");
      setWatchProgressPct(100);
    } catch {
      setWatchPhase("error");
      setWatchPrepareMessage("Failed to start playback.");
    }
  };

  useEffect(() => {
    if (!watchPlaybackUrl || watchPhase !== "loading") return;

    let cancelled = false;
    let video: HTMLVideoElement | null = null;

    const onError = () => {
      if (cancelled) return;
      setWatchPhase("error");
      setWatchPrepareMessage(
        "This file couldn't play in the browser. Try again after conversion finishes.",
      );
    };

    const onReady = () => {
      if (cancelled) return;
      void beginWatchPlayback();
    };

    const attach = () => {
      if (cancelled) return;
      video = watchVideoRef.current;
      if (!video) return;

      if (video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) {
        onReady();
        return;
      }

      video.addEventListener("canplay", onReady, { once: true });
      video.addEventListener("loadeddata", onReady, { once: true });
      video.addEventListener("error", onError);
    };

    const rafId = window.requestAnimationFrame(attach);

    return () => {
      cancelled = true;
      window.cancelAnimationFrame(rafId);
      if (!video) return;
      video.removeEventListener("canplay", onReady);
      video.removeEventListener("loadeddata", onReady);
      video.removeEventListener("error", onError);
    };
  }, [watchPlaybackUrl, watchPhase, beginWatchPlayback]);

  useEffect(() => {
    const onFullscreenChange = () => {
      if (!document.fullscreenElement && watchPhase === "playing" && watchHadElementFullscreenRef.current) {
        closeWatchOverlay();
      }
      watchHadElementFullscreenRef.current = Boolean(document.fullscreenElement);
    };
    document.addEventListener("fullscreenchange", onFullscreenChange);
    return () => document.removeEventListener("fullscreenchange", onFullscreenChange);
  }, [watchPhase]);

  const handleMonitorToggle = async () => {
    if (!activeDetailMovie) return;
    if (activeDetailIsEndedSeries) {
      setDetailMessage("Monitoring is disabled for ended series.");
      return;
    }
    if (!activeDetailMovie.imdb_id?.trim()) {
      setDetailMessage("Cannot monitor this title because IMDb ID is missing.");
      return;
    }
    setDetailBusy(true);
    setDetailMessage(null);
    try {
      if (isSelectedMovieMonitored) {
        await unmonitorMedia(isSeriesMedia(activeDetailMovie.media_type) ? "series" : "movie", activeDetailMovie.imdb_id);
        await refreshMonitors();
      } else {
        await monitorMedia({
          imdb_id: activeDetailMovie.imdb_id,
          media_type: isSeriesMedia(activeDetailMovie.media_type) ? "series" : "movie",
          title: activeDetailMovie.title,
          tvdb_id: activeDetailMovie.tvdb_id || null,
        });
        await refreshMonitors();
        if (!isSeriesMedia(activeDetailMovie.media_type)) {
          const gateIso = releaseGateIso(activeDetailMovie);
          const todayIso = toIsoDate(new Date());
          const gateOpen = gateIso ? todayIso >= gateIso : true;
          if (!gateOpen) {
            // Monitored successfully; discovery/start remains deferred until gate opens.
          } else {
            await searchAndStartBestMovieCandidate(activeDetailMovie);
          }
        }
      }
      await refreshOpsData(true);
    } catch (error) {
      setDetailMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setDetailBusy(false);
    }
  };

  const applyDiscoverBootstrap = (movies: MediaItem[], tvLibrary: MediaItem[]) => {
    const uniqueMovies = uniqueByImdb(movies);
    setResults(uniqueMovies);
    setLibraryRecentTv(tvLibrary);
    if (!readDetailDeepLinkImdb()) {
      setSelectedMovie(null);
      setSelectedMovieDetail(null);
    }
  };

  const loadComingSoon = async () => {
    setSearchError(null);
    const cached = readDiscoverBootstrapCache();
    if (cached) {
      applyDiscoverBootstrap(cached.movies, cached.tvLibrary);
    }
    try {
      const [movies, tvLibrary] = await Promise.all([
        fetchComingSoonMovies(),
        fetchRecentTvLibrary(8),
      ]);
      const uniqueMovies = uniqueByImdb(movies);
      writeDiscoverBootstrapCache(uniqueMovies, tvLibrary);
      applyDiscoverBootstrap(uniqueMovies, tvLibrary);
    } catch (error) {
      if (!cached) {
        setResults([]);
        setLibraryRecentTv([]);
        setSelectedMovie(null);
        setSearchError(error instanceof Error ? error.message : String(error));
      }
    }
  };

  const runTitleSearch = async () => {
    const q = searchQuery.trim();
    if (!q) {
      setSearchMessage("Enter a title to search.");
      setSearchResults([]);
      return;
    }
    setSearchBusy(true);
    setSearchMessage(null);
    try {
      const response = await searchMovies(q);
      setSearchResults(response.items);
      setSearchMessage(response.items.length ? null : "No titles matched that search.");
    } catch (error) {
      setSearchResults([]);
      setSearchMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setSearchBusy(false);
    }
  };

  const searchMovieResults = useMemo(
    () => searchResults.filter((item) => item.media_type.toLowerCase() === "movie"),
    [searchResults],
  );
  const searchTvResults = useMemo(
    () =>
      searchResults.filter((item) => {
        const kind = item.media_type.toLowerCase();
        return kind === "series" || kind === "tv" || kind === "show";
      }),
    [searchResults],
  );

  useEffect(() => {
    void loadComingSoon();
  }, []);

  useEffect(() => {
    const applyDeepLink = () => {
      const params = new URLSearchParams(window.location.search);
      const linkedMode = parseViewMode(params.get("view"));
      const linkedImdb = params.get("imdb")?.trim().toLowerCase() || "";
      const linkedQuery = params.get("q")?.trim() || "";
      if (linkedMode) {
        setMode(linkedMode);
      }
      if (linkedMode === "detail" && linkedImdb) {
        setPendingDetailImdb(linkedImdb);
      }
      if (linkedMode === "search" && linkedQuery) {
        setSearchQuery(linkedQuery);
      }
    };
    applyDeepLink();
    const onPopState = () => applyDeepLink();
    window.addEventListener("popstate", onPopState);
    setDeepLinkHydrated(true);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  useEffect(() => {
    void refreshMonitors();
    void refreshOpsData();
    const timer = window.setInterval(() => void refreshOpsData(true), 4000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (mode !== "detail" || !selectedMovie) {
      if (mode !== "detail") {
        setSelectedMovieDetail(null);
        setDetailProviders([]);
        setDetailEnrichmentBusy(false);
      }
      return;
    }
    let active = true;
    const useMinimal = hasDisplayMetadata(selectedMovie);
    setSelectedMovieDetail(selectedMovie);
    setDetailEnrichmentBusy(!useMinimal);
    void fetchMediaDetail(selectedMovie, { minimal: useMinimal })
      .then((detail) => {
        if (!active) return;
        setSelectedMovieDetail(detail.item);
        setDetailProviders(detail.providers);
      })
      .catch(() => {
        if (!active) return;
        setSelectedMovieDetail(selectedMovie);
        setDetailProviders([]);
      })
      .finally(() => {
        if (!active) return;
        setDetailEnrichmentBusy(false);
      });
    return () => {
      active = false;
    };
  }, [selectedMovie, mode]);

  useEffect(() => {
    if (!activeDetailMovie || !isSeriesMedia(activeDetailMovie.media_type) || !activeDetailMovie.tvdb_id?.trim()) {
      setSeriesSeasons(null);
      setSelectedSeasonNumber("all");
      setExpandedSeasonNumbers([]);
      return;
    }
    let active = true;
    setSeriesSeasonsBusy(true);
    void fetchSeriesSeasons(activeDetailMovie.tvdb_id)
      .then((data) => {
        if (!active) return;
        setSeriesSeasons(data);
      })
      .catch(() => {
        if (!active) return;
        setSeriesSeasons(null);
      })
      .finally(() => {
        if (!active) return;
        setSeriesSeasonsBusy(false);
      });
    return () => {
      active = false;
    };
  }, [activeDetailMovie]);

  useEffect(() => {
    if (selectedSeasonNumber === "all") {
      setExpandedSeasonNumbers([]);
      return;
    }
    setExpandedSeasonNumbers([selectedSeasonNumber]);
  }, [selectedSeasonNumber]);

  const hydrateQueueMovieDetail = async (row: MediaDownloadCandidate): Promise<MediaItem | null> => {
    const base = mediaItemFromQueueCandidate(row);
    try {
      const detail = await fetchMediaDetail(base);
      const item = detail.item;
      const looksSynthetic = isSyntheticImdb(item.imdb_id) || isSyntheticImdb(base.imdb_id);
      if (!looksSynthetic || !hasThinDetail(item)) {
        return item;
      }
    } catch {
      // Fall through to title-search fallback.
    }

    try {
      const lookup = await searchMovies(base.title);
      const movies = lookup.items.filter((item) => item.media_type.toLowerCase() === "movie");
      if (!movies.length) return null;
      const year = (base.year || "").trim();
      const bestMatch =
        (year ? movies.find((item) => (item.year || "").trim() === year) : null) ??
        movies.find((item) => !isSyntheticImdb(item.imdb_id)) ??
        movies[0];
      if (!bestMatch) return null;
      const enriched = await fetchMediaDetail(bestMatch);
      return enriched.item;
    } catch {
      return null;
    }
  };

  const hydrateSeriesItem = async (item: MediaItem): Promise<MediaItem> => {
    if (item.poster_url?.trim() && item.imdb_id?.trim()) {
      return item;
    }
    try {
      const response = await fetch(`/api/media/search?q=${encodeURIComponent(item.title)}&limit=24`);
      if (!response.ok) return item;
      const lookup = (await response.json()) as { items?: MediaItem[] };
      const series = (lookup.items ?? []).filter((row) => isSeriesMedia(row.media_type));
      if (!series.length) return item;
      const year = (item.year || "").trim();
      const bestMatch =
        (year ? series.find((row) => (row.year || "").trim() === year) : null) ??
        series.find((row) => normalizedMovieTitle(row.title) === normalizedMovieTitle(item.title)) ??
        series[0];
      if (!bestMatch) return item;
      return {
        ...bestMatch,
        overview: item.overview?.includes("episodes in library") ? item.overview : bestMatch.overview,
      };
    } catch {
      return item;
    }
  };

  useEffect(() => {
    const queueRows = [...activeRail, ...completedRail];
    const uniqueMissingRows = queueRows.filter((row, idx, all) => {
      if (!row.imdb_id?.trim()) return false;
      if (!queueDetailNeedsHydration(displayQueueMovieItem(row, queueMovieDetailsRef.current))) return false;
      return all.findIndex((other) => other.imdb_id === row.imdb_id) === idx;
    });
    if (!uniqueMissingRows.length) return;
    let active = true;
    void Promise.all(
      uniqueMissingRows.map(async (row) => {
        try {
          const item = await hydrateQueueMovieDetail(row);
          if (!item) return null;
          return { imdb_id: row.imdb_id, item } as const;
        } catch {
          return null;
        }
      }),
    ).then((resolved) => {
      if (!active) return;
      const updates = resolved.filter((r): r is { imdb_id: string; item: MediaItem } => Boolean(r));
      if (!updates.length) return;
      setQueueMovieDetailsByImdb((prev) => {
        const next = { ...prev };
        for (const row of updates) {
          next[row.imdb_id] = row.item;
        }
        return next;
      });
    });
    return () => {
      active = false;
    };
  }, [activeRailImdbKey, completedRailImdbKey]);

  useEffect(() => {
    const missing = recentlyAddedTvBaseRef.current.filter((item) => {
      const cachedByKey = recentTvDetailsRef.current[seriesHydrationKey(item)];
      const cachedByTitle = Object.values(recentTvDetailsRef.current).find(
        (cached) => normalizedMovieTitle(cached.title) === normalizedMovieTitle(item.title),
      );
      const cached = cachedByKey ?? cachedByTitle;
      return !cached?.poster_url?.trim() || !cached?.imdb_id?.trim();
    });
    if (!missing.length) return;
    let active = true;
    void Promise.all(
      missing.map(async (item) => {
        const enriched = await hydrateSeriesItem(item);
        return { key: seriesHydrationKey(enriched), item: enriched };
      }),
    ).then((resolved) => {
      if (!active) return;
      setRecentTvDetailsByKey((prev) => {
        const next = { ...prev };
        for (const row of resolved) {
          next[row.key] = row.item;
        }
        return next;
      });
    });
    return () => {
      active = false;
    };
  }, [recentTvTitleKey]);

  useEffect(() => {
    if (!pendingDetailImdb) return;
    const byImdb = (movie: MediaItem | null | undefined) =>
      movie?.imdb_id?.trim().toLowerCase() === pendingDetailImdb;
    const found =
      results.find(byImdb) ??
      searchResults.find(byImdb) ??
      Object.values(queueMovieDetailsByImdb).find(byImdb) ??
      null;
    if (found) {
      setSelectedMovie(found);
      setMode("detail");
      setPendingDetailImdb(null);
      return;
    }
    const queueRow = (queueAll?.candidates ?? []).find(
      (row) => row.imdb_id.trim().toLowerCase() === pendingDetailImdb && row.media_type.toLowerCase() === "movie",
    );
    if (queueRow) {
      setSelectedMovie(mediaItemFromQueueCandidate(queueRow));
      setMode("detail");
      setPendingDetailImdb(null);
    }
  }, [pendingDetailImdb, queueAll, queueMovieDetailsByImdb, results, searchResults]);

  useEffect(() => {
    if (mode !== "search") return;
    if (!searchQuery.trim()) return;
    if (autoSearchFromLinkDone) return;
    setAutoSearchFromLinkDone(true);
    void runTitleSearch();
  }, [mode, searchQuery, autoSearchFromLinkDone]);

  useEffect(() => {
    if (!deepLinkHydrated || mode !== "detail") return;
    const linkedImdb = readDetailDeepLinkImdb();
    if (!linkedImdb || pendingDetailImdb === linkedImdb) return;
    const selectedImdb = selectedMovie?.imdb_id?.trim().toLowerCase() || "";
    if (selectedImdb !== linkedImdb) {
      setPendingDetailImdb(linkedImdb);
    }
  }, [deepLinkHydrated, mode, pendingDetailImdb, selectedMovie?.imdb_id]);

  useEffect(() => {
    if (!deepLinkHydrated) return;
    const params = new URLSearchParams();
    params.set("view", viewModeToParam(mode));
    if (mode === "search" && searchQuery.trim()) {
      params.set("q", searchQuery.trim());
    }
    if (mode === "detail") {
      const imdb =
        pendingDetailImdb ||
        selectedMovie?.imdb_id?.trim().toLowerCase() ||
        readDetailDeepLinkImdb();
      if (imdb) {
        params.set("imdb", imdb);
      }
    }
    const nextSearch = params.toString();
    const nextUrl = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ""}`;
    const currentUrl = `${window.location.pathname}${window.location.search}`;
    if (nextUrl !== currentUrl) {
      window.history.replaceState(null, "", nextUrl);
    }
  }, [deepLinkHydrated, mode, searchQuery, selectedMovie, pendingDetailImdb]);

  return (
    <div className="media-site">
      <header className="media-nav">
        <div className="wordmark">Aether Media</div>
        <nav>
          <button className={mode === "discover" ? "active" : ""} onClick={() => setMode("discover")}>
            Discover
          </button>
          <button className={mode === "search" ? "active" : ""} onClick={() => setMode("search")}>
            Search
          </button>
          <button className={mode === "operations" ? "active" : ""} onClick={() => setMode("operations")}>
            Queue
          </button>
        </nav>
      </header>

      {searchError ? <p className="error">{searchError}</p> : null}

      {mode === "discover" ? (
        <section className="mode-screen rails">
          {discoverCarousels
            .filter((carousel) => carousel.movies.length > 0)
            .map((carousel) => (
            <MovieCarouselSection
              key={carousel.id}
              title={carousel.title}
              movies={carousel.movies}
              selectedMovieKey={selectedMovieKey}
              onSelectMovie={(movie) => {
                setSelectedMovie(movie);
                setMode("detail");
              }}
              emptyText={carousel.emptyText}
            />
            ))}

          {completedRailMovies.length > 0 ? (
            <MovieCarouselSection
              title="Recently Added"
              movies={completedRailMovies}
              selectedMovieKey={selectedMovieKey}
              onSelectMovie={(movie) => {
                setSelectedMovie(movie);
                setMode("detail");
              }}
              emptyText="No completed movies yet."
            />
          ) : null}

          {recentlyAddedTv.length > 0 ? (
            <MovieCarouselSection
              title="Recently Added TV"
              movies={recentlyAddedTv}
              selectedMovieKey={selectedMovieKey}
              onSelectMovie={(series) => {
                setSelectedMovie(series);
                setMode("detail");
              }}
              emptyText="No TV in library yet."
              extraMetaLine={(series) =>
                series.overview?.includes("episodes in library") ? series.overview : null
              }
            />
          ) : null}

          {activeRailMovies.length > 0 ? (
            <MovieCarouselSection
              title="Downloading"
              movies={activeRailMovies}
              selectedMovieKey={selectedMovieKey}
              onSelectMovie={(movie) => {
                setSelectedMovie(movie);
                setMode("detail");
              }}
              emptyText="No active movie downloads."
            />
          ) : null}

          {needsAttentionRail.length > 0 ? (
            <MovieCarouselSection
              title="Needs Attention"
              movies={needsAttentionRail.map((row) => queueMovieDetailsByImdb[row.imdb_id] ?? mediaItemFromQueueCandidate(row))}
              selectedMovieKey={selectedMovieKey}
              onSelectMovie={(movie) => {
                setSelectedMovie(movie);
                setMode("detail");
              }}
              emptyText="No failed verification items."
            />
          ) : null}
        </section>
      ) : mode === "search" ? (
        <section className="mode-screen search-page">
          <div className="search-bar">
            <input
              type="text"
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  void runTitleSearch();
                }
              }}
              placeholder="Search by title..."
              aria-label="Search by title"
            />
            <button type="button" onClick={() => void runTitleSearch()} disabled={searchBusy}>
              {searchBusy ? "Searching..." : "Search"}
            </button>
          </div>
          <p className="rail-empty">
            {searchResults.length} results shown
          </p>
          {searchMessage ? <p className="rail-empty">{searchMessage}</p> : null}
          <MovieCarouselSection
            title="Movies"
            movies={searchMovieResults}
            selectedMovieKey={selectedMovieKey}
            onSelectMovie={(movie) => {
              setSelectedMovie(movie);
              setMode("detail");
            }}
            emptyText="No movie results."
            showMeta={false}
            extraMetaLine={(movie) => {
              if (movie.digital_release_date) {
                return `Digital: ${prettyReleaseDate(movie.digital_release_date)}`;
              }
              if (movie.theatrical_release_date) {
                return `Theatrical: ${prettyReleaseDate(movie.theatrical_release_date)}`;
              }
              return "Release: n/a";
            }}
          />
          <MovieCarouselSection
            title="TV Shows"
            movies={searchTvResults}
            selectedMovieKey={selectedMovieKey}
            onSelectMovie={(movie) => {
              setSelectedMovie(movie);
              setMode("detail");
            }}
            emptyText="No TV results."
            showMeta={false}
            extraMetaLine={(movie) => `Seasons: ${movie.season_count ?? "--"}`}
          />
        </section>
      ) : mode === "detail" ? (
        <section className="mode-screen detail-panel">
          {!selectedMovie ? (
            <p>Select a movie from Discover to open details.</p>
          ) : (
            <>
              <div className="detail-actions">
                {!selectedMovieHasActiveQueue ? (
                  <>
                    {!activeDetailIsEndedSeries ? (
                      <button
                        className="detail-action-button"
                        onClick={handleMonitorToggle}
                        disabled={detailBusy || detailEnrichmentBusy || !activeDetailMovie?.imdb_id}
                      >
                        {isSelectedMovieMonitored ? "Unmonitor" : "Monitor"}
                      </button>
                    ) : null}
                    <button
                      className="secondary detail-action-button"
                      onClick={handleFindCandidates}
                      disabled={detailBusy || detailEnrichmentBusy || !activeDetailMovie?.imdb_id}
                    >
                      {candidateSearchBusy
                        ? "Searching..."
                        : activeDetailIsSeries
                          ? "Find Season Packs"
                          : "Find Candidates"}
                    </button>
                    {activeDetailIsSeries ? (
                      <button
                        className="secondary detail-action-button"
                        onClick={handleFindEpisodeCandidatesForSeason}
                        disabled={detailBusy || detailEnrichmentBusy || !activeDetailMovie?.imdb_id}
                      >
                        {candidateSearchBusy ? "Searching..." : "Find Episode Candidates"}
                      </button>
                    ) : null}
                  </>
                ) : null}
                {selectedMovieHasCompletedDownload ? (
                  <button
                    className="secondary detail-action-button"
                    onClick={() => void handleResetCompletedMovie()}
                    disabled={detailBusy || detailEnrichmentBusy || resetBusy || !activeDetailMovie?.imdb_id}
                  >
                    {resetBusy ? "Resetting..." : "Reset"}
                  </button>
                ) : null}
                <button className="secondary detail-action-button" onClick={() => setMode("discover")}>
                  Back to Discover
                </button>
              </div>

              <div className="detail-grid">
                <article className="detail-card">
                  <img className="detail-section-poster" src={posterSrc(activeDetailMovie)} alt={`${activeDetailMovie?.title || selectedMovie.title} poster`} />
                  {selectedMovieCanWatch ? (
                    <button className="detail-watch-button" onClick={handleWatchMovie} disabled={detailBusy || detailEnrichmentBusy}>
                      Watch
                    </button>
                  ) : null}
                </article>
                <article className="detail-card detail-card--meta">
                  <p className="detail-title-line">
                    <strong className="detail-title">{activeDetailMovie?.title || selectedMovie.title}</strong>
                    {activeDetailMovie?.year ? ` (${activeDetailMovie.year})` : ""}
                  </p>
                  {activeDetailMovie?.overview ? <p>{activeDetailMovie.overview}</p> : null}
                  {selectedMovieIds.length ? (
                    <div className="detail-info-list">
                      {selectedMovieIds.map((entry) => (
                        <p key={entry.label}>
                          {entry.label}: {entry.value}
                        </p>
                      ))}
                    </div>
                  ) : null}
                  {selectedMovieReleaseEntries.length ? (
                    <>
                      <h3 className="detail-subheading">Release Dates</h3>
                      <div className="detail-info-list">
                        {selectedMovieReleaseEntries.map((entry) => (
                          <p key={entry.label}>
                            {entry.label}: {entry.value}
                          </p>
                        ))}
                      </div>
                    </>
                  ) : null}
                  {activeDetailMovie?.cast.length ? (
                    <>
                      <h3 className="detail-subheading">Cast</h3>
                      <div className="cast-chips">
                        {activeDetailMovie.cast.map((name) => (
                          <span key={name} className="cast-chip">{name}</span>
                        ))}
                      </div>
                    </>
                  ) : null}
                  {detailProviders.length ? (
                    <>
                      <h3 className="detail-subheading">Where to Watch</h3>
                      <div className="provider-grid">
                        {detailProviders.map((provider) => (
                          provider.logo_url ? (
                            <img
                              key={provider.provider_id}
                              className="provider-logo"
                              src={provider.logo_url}
                              alt={provider.provider_name}
                              title={provider.provider_name}
                            />
                          ) : null
                        ))}
                      </div>
                    </>
                  ) : null}
                </article>
                {activeDetailIsSeries ? (
                  <article className="detail-card detail-card--wide">
                    <h3>Seasons and Episodes</h3>
                    {seriesSeasonsBusy ? <p>Loading seasons...</p> : null}
                    {!seriesSeasonsBusy && seriesSeasons?.seasons?.length ? (
                      <>
                        <div className="season-tabs">
                          <button
                            type="button"
                            className={selectedSeasonNumber === "all" ? "secondary active" : "secondary"}
                            onClick={() => setSelectedSeasonNumber("all")}
                          >
                            All
                          </button>
                          {allSeriesSeasons.map((season) => (
                            <button
                              key={`season-${season.season_number}`}
                              type="button"
                              className={selectedSeasonNumber === season.season_number ? "secondary active" : "secondary"}
                              onClick={() => setSelectedSeasonNumber(season.season_number)}
                            >
                              Season {season.season_number}
                            </button>
                          ))}
                        </div>
                        <div className="season-groups">
                          {selectedSeriesSeasons.map((season) => {
                            const summary = selectedSeasonSummaries.find((s) => s.season_number === season.season_number);
                            const expanded = expandedSeasonNumbers.includes(season.season_number);
                            return (
                              <section key={`season-group-${season.season_number}`} className="season-group">
                                <button
                                  type="button"
                                  className="season-group-toggle secondary"
                                  onClick={() => toggleSeasonExpanded(season.season_number)}
                                >
                                  <strong>Season {season.season_number}</strong>
                                  <span>{expanded ? "Hide" : "Show"}</span>
                                </button>
                                <div className="season-summary-chips">
                                  <span className="pill active">Queued: {summary?.queued ?? 0}</span>
                                  <span className="pill good">Downloaded: {summary?.downloaded ?? 0}</span>
                                  <span className="pill">Missing: {summary?.missing ?? 0}</span>
                                  {(summary?.needsAttention ?? 0) > 0 ? (
                                    <span className="pill bad">Needs Attention: {summary?.needsAttention ?? 0}</span>
                                  ) : null}
                                </div>
                                {expanded ? (
                                  <div className="candidate-table-wrap">
                                    <table>
                                      <thead>
                                        <tr>
                                          <th>Episode</th>
                                          <th>Title</th>
                                          <th>Air Date</th>
                                          <th>Status</th>
                                          <th>Action</th>
                                        </tr>
                                      </thead>
                                      <tbody>
                                        {season.episodes.map((episode) => {
                                          const key = `s${season.season_number}e${episode.episode_number}`;
                                          const queueRow = seriesQueueRowsByEpisode.get(key);
                                          const searched = activeDetailMovie?.imdb_id
                                            ? (searchedCandidatesByImdb[activeDetailMovie.imdb_id] ?? []).find(
                                                (row) =>
                                                  row.season_number === season.season_number &&
                                                  row.episode_number === episode.episode_number,
                                              )
                                            : null;
                                          const canStart = Boolean(searched);
                                          return (
                                            <tr key={`${season.season_number}-${episode.episode_number}`}>
                                              <td>
                                                S{String(season.season_number).padStart(2, "0")}E
                                                {String(episode.episode_number).padStart(2, "0")}
                                              </td>
                                              <td>{episode.title || "Untitled"}</td>
                                              <td>{prettyReleaseDate(episode.release_date)}</td>
                                              <td>
                                                {queueRow ? (
                                                  <span className={`torrent-status-pill torrent-status-pill--${statusTone(queueRow)}`}>
                                                    {statusLabel(queueRow)}
                                                  </span>
                                                ) : (
                                                  <span className="subtle">Missing</span>
                                                )}
                                              </td>
                                              <td>
                                                {canStart ? (
                                                  <button
                                                    className="inline"
                                                    onClick={() => void handleStartSelectedCandidate(searched as MediaDownloadCandidate)}
                                                    disabled={detailBusy || detailEnrichmentBusy}
                                                  >
                                                    Start Download
                                                  </button>
                                                ) : (
                                                  <button
                                                    className="inline secondary"
                                                    onClick={() =>
                                                      void handleFindEpisodeCandidate(
                                                        season.season_number,
                                                        episode.episode_number,
                                                      )
                                                    }
                                                    disabled={
                                                      detailBusy ||
                                                      detailEnrichmentBusy ||
                                                      episodeBusyKey === key ||
                                                      !activeDetailMovie?.imdb_id
                                                    }
                                                  >
                                                    {episodeBusyKey === key ? "Searching..." : "Find Candidate"}
                                                  </button>
                                                )}
                                              </td>
                                            </tr>
                                          );
                                        })}
                                      </tbody>
                                    </table>
                                  </div>
                                ) : null}
                              </section>
                            );
                          })}
                        </div>
                        {seriesNeedsAttentionRows.length ? (
                          <div className="series-needs-attention">
                            <div className="season-needs-attention-head">
                              <h3 className="detail-subheading">Needs Attention</h3>
                              <button
                                className="inline secondary"
                                onClick={handleRetryAllNeedsAttention}
                                disabled={detailBusy || detailEnrichmentBusy || candidateSearchBusy || !activeDetailMovie?.imdb_id}
                              >
                                {candidateSearchBusy ? "Retrying..." : "Retry All"}
                              </button>
                            </div>
                            <div className="candidate-table-wrap">
                              <table>
                                <thead>
                                  <tr>
                                    <th>Episode</th>
                                    <th>Status</th>
                                    <th>Reason</th>
                                    <th>Action</th>
                                  </tr>
                                </thead>
                                <tbody>
                                  {seriesNeedsAttentionRows.map((row) => (
                                    <tr key={`attention-${row.content_key}`}>
                                      <td>
                                        S{String(row.season_number ?? 0).padStart(2, "0")}E
                                        {String(row.episode_number ?? 0).padStart(2, "0")}
                                      </td>
                                      <td>
                                        <span className={`torrent-status-pill torrent-status-pill--${statusTone(row)}`}>
                                          {statusLabel(row)}
                                        </span>
                                      </td>
                                      <td>{verificationResultLabel(row)}</td>
                                      <td>
                                        <button
                                          className="inline secondary"
                                          onClick={() =>
                                            void handleFindEpisodeCandidate(
                                              row.season_number ?? 1,
                                              row.episode_number ?? 1,
                                            )
                                          }
                                          disabled={detailBusy || detailEnrichmentBusy || !activeDetailMovie?.imdb_id}
                                        >
                                          Retry Candidate
                                        </button>
                                      </td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            </div>
                          </div>
                        ) : null}
                      </>
                    ) : null}
                    {!seriesSeasonsBusy && !seriesSeasons?.seasons?.length ? (
                      <p className="subtle">No season data available for this series yet.</p>
                    ) : null}
                  </article>
                ) : null}
                <article className="detail-card detail-card--wide">
                  {selectedMovieHasActiveQueue && selectedMovieActiveQueueRow && !selectedMovieCanWatch ? (
                    <>
                      <h3>Torrent Status</h3>
                      <div className="torrent-status-panel">
                        <TorrentStatusSummary row={selectedMovieActiveQueueRow} showSource />
                        {reliabilityEventLabels(selectedMovieActiveQueueRow).length ? (
                          <div>
                            <h3 className="detail-subheading">Reliability Events</h3>
                            <div className="cast-chips">
                              {reliabilityEventLabels(selectedMovieActiveQueueRow).map((label) => (
                                <span key={label} className="cast-chip">{label}</span>
                              ))}
                            </div>
                          </div>
                        ) : null}
                      </div>
                    </>
                  ) : selectedMovieCanWatch ? (
                    <p className="subtle">Download and post-processing complete. Use Watch to play this movie.</p>
                  ) : (
                    <>
                      <h3>Download Candidates (All Scores)</h3>
                      <div className="candidate-table-wrap">
                        <table>
                          <thead>
                            <tr>
                              <th>Source</th>
                              <th>Quality</th>
                              <th>Score</th>
                              <th>Signals</th>
                              <th>Seeds</th>
                              <th>Size</th>
                              <th>Action</th>
                            </tr>
                          </thead>
                          <tbody>
                            {candidateSearchBusy ? (
                              <tr>
                                <td colSpan={7}>Searching candidates...</td>
                              </tr>
                            ) : selectedMovieSearchedRows.length ? (
                              selectedMovieSearchedRows.map((row) => (
                                <tr key={row.content_key}>
                                  {(() => {
                                    const details = scoreDetails(row, sourceReliabilityBySource, successfulReleaseGroups);
                                    return (
                                      <>
                                        <td>{row.source}</td>
                                        <td>{qualityLabel(row) ?? "Unknown"}</td>
                                        <td>{details.score}</td>
                                        <td>
                                          <div className="score-signals">
                                            {details.signals.length ? (
                                              details.signals.map((signal) => (
                                                <span
                                                  key={`${row.content_key}:${signal.code}`}
                                                  className={`score-signal score-signal--${signal.tone}`}
                                                  title={signal.title}
                                                >
                                                  {signal.code}
                                                </span>
                                              ))
                                            ) : (
                                              <span className="score-signal score-signal--none" title="No score adjustments">
                                                --
                                              </span>
                                            )}
                                          </div>
                                        </td>
                                        <td>{row.seeds}</td>
                                        <td>{formatTorrentSize(row.torrent_size_bytes)}</td>
                                        <td>
                                          <button
                                            className="inline"
                                            onClick={() => void handleStartSelectedCandidate(row)}
                                            disabled={detailBusy || detailEnrichmentBusy}
                                          >
                                            Start download
                                          </button>
                                        </td>
                                      </>
                                    );
                                  })()}
                                </tr>
                              ))
                            ) : (
                              <tr>
                                <td colSpan={7}>
                                  No candidates listed yet. Click &quot;Find Candidates&quot; to run discovery.
                                </td>
                              </tr>
                            )}
                          </tbody>
                        </table>
                      </div>
                    </>
                  )}
                </article>
              </div>
            </>
          )}
        </section>
      ) : (
        <section className="mode-screen operations">
          <h2>Queue and Operations</h2>
          {queueError ? <p className="error">{queueError}</p> : null}
          <div className="operations-grid">
            <article className="operations-panel--full">
              <h3>Queue Snapshot</h3>
              <p>
                {queueAll?.queued_count ?? 0} queued ({queueAll?.execution_count ?? 0} execution /{" "}
                {queueAll?.candidate_pool_count ?? 0} pool)
              </p>
              {queueSnapshotRows.length ? (
                <div className="queue-snapshot-list">
                  {queueSnapshotRows.map((row) => {
                    const events = reliabilityEventLabels(row);
                    const visibleEvents = events.slice(0, 2);
                    const hiddenCount = Math.max(0, events.length - visibleEvents.length);
                    return (
                      <div key={row.content_key} className="torrent-status-panel queue-snapshot-card">
                        <div className="queue-snapshot-title-line">
                          <strong>{row.title}</strong>
                          <span className="torrent-status-meta">{row.source}</span>
                        </div>
                        <TorrentStatusSummary row={row} />
                        {visibleEvents.length ? (
                          <div className="cast-chips">
                            {visibleEvents.map((label) => (
                              <span key={`${row.content_key}:${label}`} className="cast-chip">
                                {label}
                              </span>
                            ))}
                            {hiddenCount > 0 ? (
                              <span className="cast-chip">+{hiddenCount} more</span>
                            ) : null}
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              ) : (
                <p className="subtle">No queue entries yet.</p>
              )}
            </article>

            <article>
              <h3>Source Health</h3>
              <div className="candidate-table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Source</th>
                      <th>Reliability</th>
                      <th>Total</th>
                      <th>Done</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(sourceHealth?.sources ?? []).slice(0, 10).map((row) => (
                      <tr key={row.source}>
                        <td>{row.source}</td>
                        <td>{Math.round(row.reliability_score * 100)}%</td>
                        <td>{row.total}</td>
                        <td>{row.completed}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </article>

            <article>
              <h3>Reliability Metrics</h3>
              <div className="candidate-table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Metric</th>
                      <th>Value</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr>
                      <td>Stall demotions</td>
                      <td>{reliability?.stall_demotions_total ?? 0}</td>
                    </tr>
                    <tr>
                      <td>Reannounce attempts</td>
                      <td>{reliability?.reannounce_attempts_total ?? 0}</td>
                    </tr>
                    <tr>
                      <td>Tracker add attempts</td>
                      <td>{reliability?.tracker_add_attempts_total ?? 0}</td>
                    </tr>
                    <tr>
                      <td>Discovery refresh attempts</td>
                      <td>{reliability?.discovery_refresh_attempts_total ?? 0}</td>
                    </tr>
                    <tr>
                      <td>Discovery refresh success</td>
                      <td>{reliability?.discovery_refresh_success_total ?? 0}</td>
                    </tr>
                    <tr>
                      <td>Completion verify failures</td>
                      <td>{reliability?.completion_verify_failure_total ?? 0}</td>
                    </tr>
                    <tr>
                      <td>Auto paused candidates</td>
                      <td>{reliability?.auto_paused_candidates_total ?? 0}</td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </article>
          </div>
        </section>
      )}

      {watchPhase !== "idle" ? (
        <div
          ref={watchOverlayRef}
          className={`watch-overlay${
            watchPhase === "playing" ? " watch-overlay--playing" : ""
          }${watchPhase === "preparing" || watchPhase === "loading" ? " watch-overlay--busy" : ""}`}
          onClick={watchPhase === "playing" ? closeWatchOverlay : undefined}
        >
          <div className="watch-overlay-content" onClick={(event) => event.stopPropagation()}>
            {watchPhase !== "playing" ? (
              <button className="watch-overlay-close" onClick={closeWatchOverlay}>
                Close
              </button>
            ) : null}
            {watchPrepareMessage &&
            (watchPhase === "preparing" || watchPhase === "loading" || watchPhase === "error") ? (
              <div className="watch-overlay-status">
                {watchPhase === "preparing" || watchPhase === "loading" ? (
                  <div className="watch-overlay-spinner" aria-hidden />
                ) : null}
                <p className="watch-overlay-message">{watchPrepareMessage}</p>
                {watchProgressPct !== null && watchPhase === "preparing" ? (
                  <div className="watch-overlay-progress" aria-label="Transcode progress">
                    <div
                      className="watch-overlay-progress-fill"
                      style={{ width: `${Math.max(4, Math.min(100, watchProgressPct))}%` }}
                    />
                  </div>
                ) : null}
              </div>
            ) : null}
            {watchPlaybackUrl ? (
              <video
                ref={watchVideoRef}
                className="watch-overlay-video"
                src={watchPlaybackUrl}
                controls
                autoPlay
                playsInline
              />
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}
