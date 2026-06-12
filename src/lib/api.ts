import {
  mediaDetailSchema,
  mediaDownloadCandidateSchema,
  mediaDownloadQueueAllSchema,
  mediaDownloadSearchSchema,
  mediaLookupSchema,
  mediaSeriesSeasonsSchema,
  mediaMonitorsSchema,
  mediaReliabilityMetricsSchema,
  mediaSourceHealthSchema,
} from "./schemas";
import type {
  MediaDownloadCandidate,
  MediaDownloadQueueAllResponse,
  MediaDetailResponse,
  MediaMonitorsResponse,
  MediaItem,
  MediaDownloadSearchResponse,
  MediaLookupResponse,
  MediaSeriesSeasonsResponse,
  MediaReliabilityMetrics,
  MediaSourceHealthResponse,
  StreamingProvider,
} from "../types";

async function parseJson<T>(
  response: Response,
  parser: { safeParse: (value: unknown) => { success: true; data: T } | { success: false } },
  label: string,
): Promise<T> {
  const bodyText = await response.text().catch(() => "");
  const json = bodyText
    ? (() => {
        try {
          return JSON.parse(bodyText) as unknown;
        } catch {
          return {};
        }
      })()
    : {};
  if (!response.ok) {
    const proxyUnavailable =
      response.status >= 500 &&
      /ECONNREFUSED|EHOSTUNREACH|proxy|upstream|socket hang up|connect ECONNREFUSED/i.test(bodyText);
    const message = typeof (json as { error?: unknown }).error === "string"
      ? ((json as { error: string }).error)
      : proxyUnavailable
        ? `${label} failed: backend API is unreachable at http://127.0.0.1:3030. Start aether-nexus and retry.`
      : `${label} failed (HTTP ${response.status})`;
    throw new Error(message);
  }
  const parsed = parser.safeParse(json);
  if (!parsed.success) throw new Error(`${label} response schema mismatch.`);
  return parsed.data;
}

async function searchMoviesFromNexus(query: string): Promise<MediaLookupResponse> {
  const url = `/api/media/search?q=${encodeURIComponent(query)}&limit=24`;
  const response = await fetch(url);
  const result = await parseJson(response, mediaLookupSchema, "Movie search");
  return {
    ...result,
    items: result.items,
  };
}

async function fetchTmdbImdbId(
  tmdbId: number,
  accessToken: string,
  mediaKind: "movie" | "tv",
): Promise<string> {
  try {
    const response = await fetch(`https://api.themoviedb.org/3/${mediaKind}/${tmdbId}/external_ids`, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/json",
      },
    });
    const json = (await response.json().catch(() => ({}))) as { imdb_id?: unknown };
    if (!response.ok) return "";
    return typeof json.imdb_id === "string" ? json.imdb_id : "";
  } catch {
    return "";
  }
}

function tmdbDateOnly(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const match = value.match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : null;
}

function minIsoDate(values: string[]): string | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a.localeCompare(b));
  return sorted[0] || null;
}

async function fetchTmdbRegionalReleaseDates(
  tmdbMovieId: number,
  accessToken: string,
  region: string,
): Promise<{ digital: string | null; theatrical: string | null }> {
  try {
    const response = await fetch(`https://api.themoviedb.org/3/movie/${tmdbMovieId}/release_dates`, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/json",
      },
    });
    if (!response.ok) return { digital: null, theatrical: null };
    const json = (await response.json().catch(() => ({}))) as {
      results?: Array<{
        iso_3166_1?: unknown;
        release_dates?: Array<{ type?: unknown; release_date?: unknown }>;
      }>;
    };
    const regional = (json.results ?? []).find((row) => row.iso_3166_1 === region);
    if (!regional?.release_dates?.length) return { digital: null, theatrical: null };

    const digitalDates: string[] = [];
    const theatricalDates: string[] = [];
    for (const entry of regional.release_dates) {
      const type = typeof entry.type === "number" ? entry.type : null;
      const dateOnly = tmdbDateOnly(entry.release_date);
      if (!type || !dateOnly) continue;
      if (type === 4) digitalDates.push(dateOnly);
      if (type === 2 || type === 3) theatricalDates.push(dateOnly);
    }

    return {
      digital: minIsoDate(digitalDates),
      theatrical: minIsoDate(theatricalDates),
    };
  } catch {
    return { digital: null, theatrical: null };
  }
}

function tmdbToken(): string {
  const token = import.meta.env.VITE_TMDB_ACCESS_TOKEN;
  if (!token) throw new Error("TMDB token not configured.");
  return token;
}

function tmdbRegion(): string {
  return import.meta.env.VITE_TMDB_PROVIDER_REGION || "US";
}

function tmdbPosterUrl(raw: Record<string, unknown>): string {
  const posterPath = typeof raw.poster_path === "string" ? raw.poster_path : "";
  if (posterPath) return `https://image.tmdb.org/t/p/w780${posterPath}`;
  const backdropPath = typeof raw.backdrop_path === "string" ? raw.backdrop_path : "";
  if (backdropPath) return `https://image.tmdb.org/t/p/w780${backdropPath}`;
  return "";
}

function tmdbReleaseFields(
  releaseDate: string | null,
  releaseKind: "digital" | "theatrical",
): { digital: string | null; theatrical: string | null } {
  if (!releaseDate) {
    return { digital: null, theatrical: null };
  }
  if (releaseKind === "digital") {
    // Preserve an explicit fallback so the UI can always show digital-or-theatrical date.
    return { digital: releaseDate, theatrical: releaseDate };
  }
  return { digital: null, theatrical: releaseDate };
}

async function mapTmdbRowsToMediaItems(
  rows: Record<string, unknown>[],
  token: string,
  region: string,
  releaseKind: "digital" | "theatrical",
  limit: number,
): Promise<MediaItem[]> {
  const baseRows = rows.slice(0, limit).map((row) => {
    const raw = row as Record<string, unknown>;
    const releaseDate = typeof raw.release_date === "string" ? raw.release_date : null;
    const releaseFields = tmdbReleaseFields(releaseDate, releaseKind);
    return {
      item: {
        title: typeof raw.title === "string" ? raw.title : "Untitled",
        media_type: "movie",
        year: typeof releaseDate === "string" && releaseDate.length >= 4 ? releaseDate.slice(0, 4) : "",
        season_count: null,
        series_status: null,
        overview: typeof raw.overview === "string" ? raw.overview : "",
        poster_url: tmdbPosterUrl(raw),
        tvdb_id: "",
        imdb_id: "",
        tmdb_id: typeof raw.id === "number" ? String(raw.id) : "",
        digital_release_date: releaseFields.digital,
        theatrical_release_date: releaseFields.theatrical,
        cast: [],
      } satisfies MediaItem,
      tmdbMovieId: typeof raw.id === "number" ? raw.id : null,
    };
  });

  return Promise.all(
    baseRows.map(async ({ item, tmdbMovieId }) => {
      if (tmdbMovieId == null) return item;
      const [imdbId, releaseDates] = await Promise.all([
        fetchTmdbImdbId(tmdbMovieId, token, "movie"),
        fetchTmdbRegionalReleaseDates(tmdbMovieId, token, region),
      ]);
      return {
        ...item,
        imdb_id: imdbId || "",
        // Prefer explicit TMDB release type dates over generic `release_date`.
        digital_release_date: releaseDates.digital || item.digital_release_date,
        theatrical_release_date:
          releaseDates.theatrical ||
          releaseDates.digital ||
          item.theatrical_release_date ||
          item.digital_release_date,
      };
    }),
  );
}

async function mapTmdbTvRowsToMediaItems(
  rows: Record<string, unknown>[],
  token: string,
  limit: number,
): Promise<MediaItem[]> {
  const baseRows = rows.slice(0, limit).map((row) => {
    const raw = row as Record<string, unknown>;
    const firstAirDate = typeof raw.first_air_date === "string" ? raw.first_air_date : null;
    return {
      item: {
        title:
          (typeof raw.name === "string" && raw.name) ||
          (typeof raw.original_name === "string" && raw.original_name) ||
          "Untitled",
        media_type: "series",
        year: typeof firstAirDate === "string" && firstAirDate.length >= 4 ? firstAirDate.slice(0, 4) : "",
        season_count: null,
        series_status: null,
        overview: typeof raw.overview === "string" ? raw.overview : "",
        poster_url: tmdbPosterUrl(raw),
        tvdb_id: "",
        imdb_id: "",
        tmdb_id: typeof raw.id === "number" ? String(raw.id) : "",
        digital_release_date: null,
        theatrical_release_date: null,
        cast: [],
      } satisfies MediaItem,
      tmdbTvId: typeof raw.id === "number" ? raw.id : null,
    };
  });

  return Promise.all(
    baseRows.map(async ({ item, tmdbTvId }) => {
      if (tmdbTvId == null) return item;
      const imdbId = await fetchTmdbImdbId(tmdbTvId, token, "tv");
      return {
        ...item,
        imdb_id: imdbId || "",
      };
    }),
  );
}

async function searchMediaFromTmdb(query: string, limit = 24): Promise<MediaItem[]> {
  const token = tmdbToken();
  const region = tmdbRegion();
  const params = new URLSearchParams({
    query,
    include_adult: "false",
    language: "en-US",
    page: "1",
  });
  const response = await fetch(`https://api.themoviedb.org/3/search/movie?${params.toString()}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
    },
  });
  const json = (await response.json().catch(() => ({}))) as { results?: unknown[]; status_message?: string };
  if (!response.ok) {
    throw new Error(typeof json.status_message === "string" ? json.status_message : `TMDB search failed (HTTP ${response.status})`);
  }
  const rows = (Array.isArray(json.results) ? json.results : [])
    .filter((row) => (row as Record<string, unknown>).original_language === "en") as Record<string, unknown>[];
  const movieItems = await mapTmdbRowsToMediaItems(rows, token, region, "theatrical", limit);

  const tvResponse = await fetch(`https://api.themoviedb.org/3/search/tv?${params.toString()}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
    },
  });
  const tvJson = (await tvResponse.json().catch(() => ({}))) as { results?: unknown[]; status_message?: string };
  if (!tvResponse.ok) {
    throw new Error(
      typeof tvJson.status_message === "string"
        ? tvJson.status_message
        : `TMDB TV search failed (HTTP ${tvResponse.status})`,
    );
  }
  const tvRows = (Array.isArray(tvJson.results) ? tvJson.results : [])
    .filter((row) => (row as Record<string, unknown>).original_language === "en") as Record<string, unknown>[];
  const tvItems = await mapTmdbTvRowsToMediaItems(tvRows, token, limit);
  return [...movieItems, ...tvItems];
}

type MediaSource = "tmdb" | "tvdb";

function mediaKey(item: MediaItem): string {
  if (item.imdb_id?.trim()) return `imdb:${item.imdb_id.toLowerCase()}`;
  return `fallback:${item.media_type.toLowerCase()}:${item.title.toLowerCase()}:${item.year || ""}`;
}

function pickString(preferred: string, fallback: string): string {
  return preferred?.trim() ? preferred : fallback;
}

function pickDate(preferred?: string | null, fallback?: string | null): string | null {
  return preferred?.trim() ? preferred : fallback?.trim() ? fallback : null;
}

function mergePreferredMedia(preferred: MediaItem, secondary: MediaItem): MediaItem {
  return {
    title: pickString(preferred.title, secondary.title),
    media_type: pickString(preferred.media_type, secondary.media_type),
    year: pickString(preferred.year, secondary.year),
    season_count: preferred.season_count ?? secondary.season_count ?? null,
    series_status: pickString(preferred.series_status || "", secondary.series_status || "") || null,
    overview: pickString(preferred.overview, secondary.overview),
    poster_url: pickString(preferred.poster_url, secondary.poster_url),
    tvdb_id: pickString(preferred.tvdb_id, secondary.tvdb_id),
    imdb_id: pickString(preferred.imdb_id, secondary.imdb_id),
    tmdb_id: pickString(preferred.tmdb_id || "", secondary.tmdb_id || ""),
    theatrical_release_date: pickDate(preferred.theatrical_release_date, secondary.theatrical_release_date),
    digital_release_date: pickDate(preferred.digital_release_date, secondary.digital_release_date),
    cast: preferred.cast.length ? preferred.cast : secondary.cast,
  };
}

function consolidateMediaItems(items: Array<{ item: MediaItem; source: MediaSource }>): MediaItem[] {
  const buckets = new Map<string, { tmdb?: MediaItem; tvdb?: MediaItem }>();
  for (const row of items) {
    const key = mediaKey(row.item);
    if (!buckets.has(key)) buckets.set(key, {});
    const bucket = buckets.get(key)!;
    if (row.source === "tmdb") {
      bucket.tmdb = bucket.tmdb ? mergePreferredMedia(bucket.tmdb, row.item) : row.item;
    } else {
      bucket.tvdb = bucket.tvdb ? mergePreferredMedia(bucket.tvdb, row.item) : row.item;
    }
  }

  return [...buckets.values()].map((bucket) => {
    const canonical = bucket.tmdb ?? bucket.tvdb;
    if (!canonical) {
      throw new Error("unexpected empty merge bucket");
    }
    const isMovie = canonical.media_type.toLowerCase() === "movie";
    const preferred = isMovie ? bucket.tmdb ?? canonical : bucket.tvdb ?? canonical;
    const secondary = isMovie ? bucket.tvdb : bucket.tmdb;
    return secondary ? mergePreferredMedia(preferred, secondary) : preferred;
  });
}

export async function searchMovies(query: string): Promise<MediaLookupResponse> {
  const [tmdbResult, tvdbResult] = await Promise.allSettled([
    searchMediaFromTmdb(query, 24),
    searchMoviesFromNexus(query),
  ]);

  const sourceRows: Array<{ item: MediaItem; source: MediaSource }> = [];
  if (tmdbResult.status === "fulfilled") {
    sourceRows.push(...tmdbResult.value.map((item) => ({ item, source: "tmdb" as const })));
  }
  if (tvdbResult.status === "fulfilled") {
    sourceRows.push(...tvdbResult.value.items.map((item) => ({ item, source: "tvdb" as const })));
  }

  const merged = consolidateMediaItems(sourceRows).filter((item) => {
    const imdb = item.imdb_id?.trim();
    const tmdb = item.tmdb_id?.trim();
    if (!imdb && !tmdb) {
      return false;
    }
    const mediaType = item.media_type.toLowerCase();
    if (mediaType === "series" || mediaType === "tv" || mediaType === "show") {
      // Keep only TV rows that indicate at least one season/episode in source metadata.
      return (item.season_count ?? 0) > 0;
    }
    return true;
  });
  return {
    query,
    count: merged.length,
    items: merged,
  };
}

export async function fetchComingSoonMovies(limit?: number): Promise<MediaItem[]> {
  const query = new URLSearchParams();
  if (typeof limit === "number" && limit > 0) {
    query.set("limit", String(limit));
  }
  const response = await fetch(`/api/media/coming-soon${query.toString() ? `?${query.toString()}` : ""}`);
  const parsed = await parseJson(response, mediaLookupSchema, "Coming soon cache");
  return parsed.items;
}

export async function fetchRecentTvLibrary(limit = 8): Promise<MediaItem[]> {
  const query = new URLSearchParams({ limit: String(limit) });
  const response = await fetch(`/api/media/library/recent-tv?${query.toString()}`);
  const parsed = await parseJson(response, mediaLookupSchema, "Recent TV library");
  return parsed.items;
}

export async function fetchMediaDetail(
  item: MediaItem,
  options?: { minimal?: boolean },
): Promise<MediaDetailResponse> {
  const params = new URLSearchParams({
    media_type: item.media_type,
    title: item.title,
  });
  if (item.year) params.set("year", item.year);
  if (item.overview) params.set("overview", item.overview);
  if (item.poster_url) params.set("poster_url", item.poster_url);
  if (item.tvdb_id) params.set("tvdb_id", item.tvdb_id);
  if (item.imdb_id) params.set("imdb_id", item.imdb_id);
  if (item.tmdb_id) params.set("tmdb_id", item.tmdb_id);
  if (item.theatrical_release_date) params.set("theatrical_release_date", item.theatrical_release_date);
  if (item.digital_release_date) params.set("digital_release_date", item.digital_release_date);
  if (options?.minimal) params.set("minimal", "true");
  const response = await fetch(`/api/media/details?${params.toString()}`);
  const parsed = await parseJson(response, mediaDetailSchema, "Media detail");
  return parsed;
}

export async function searchDownloadsForMovie(movie: {
  imdb_id: string;
  title: string;
  tvdb_id?: string | null;
  year?: string | null;
  digital_release_date?: string | null;
}): Promise<MediaDownloadSearchResponse> {
  return searchDownloadsForMedia({
    imdb_id: movie.imdb_id,
    media_type: "movie",
    title: movie.title,
    tvdb_id: movie.tvdb_id || null,
    year: movie.year ?? null,
    digital_release_date: movie.digital_release_date ?? null,
    season_number: null,
    episode_number: null,
  });
}

export async function searchDownloadsForMedia(media: {
  imdb_id: string;
  media_type: "movie" | "series";
  title: string;
  tvdb_id?: string | null;
  year?: string | null;
  digital_release_date?: string | null;
  season_number?: number | null;
  episode_number?: number | null;
}): Promise<MediaDownloadSearchResponse> {
  const response = await fetch("/api/media/downloads/search", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      imdb_id: media.imdb_id,
      media_type: media.media_type,
      title: media.title,
      tvdb_id: media.tvdb_id || null,
      year: media.year ?? null,
      digital_release_date: media.digital_release_date ?? null,
      season_number: media.season_number ?? null,
      episode_number: media.episode_number ?? null,
    }),
  });
  return parseJson(response, mediaDownloadSearchSchema, "Download discovery");
}

export async function fetchQueueAll(): Promise<MediaDownloadQueueAllResponse> {
  const response = await fetch("/api/media/downloads?limit=1000");
  return parseJson(response, mediaDownloadQueueAllSchema, "Queue fetch");
}

export async function fetchSourceHealth(): Promise<MediaSourceHealthResponse> {
  const response = await fetch("/api/media/source-health");
  return parseJson(response, mediaSourceHealthSchema, "Source health");
}

export async function fetchReliabilityMetrics(): Promise<MediaReliabilityMetrics> {
  const response = await fetch("/api/media/reliability-metrics");
  return parseJson(response, mediaReliabilityMetricsSchema, "Reliability metrics");
}

export async function fetchMediaMonitors(): Promise<MediaMonitorsResponse> {
  const response = await fetch("/api/media/monitors");
  return parseJson(response, mediaMonitorsSchema, "Media monitors");
}

export async function monitorMovie(movie: {
  imdb_id: string;
  title: string;
  tvdb_id?: string | null;
}): Promise<void> {
  return monitorMedia({
    imdb_id: movie.imdb_id,
    media_type: "movie",
    title: movie.title,
    tvdb_id: movie.tvdb_id || null,
  });
}

export async function monitorMedia(media: {
  imdb_id: string;
  media_type: "movie" | "series";
  title: string;
  tvdb_id?: string | null;
}): Promise<void> {
  const response = await fetch("/api/media/monitors", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      imdb_id: media.imdb_id,
      media_type: media.media_type,
      title: media.title,
      tvdb_id: media.tvdb_id || null,
      enabled: true,
    }),
  });
  if (!response.ok) {
    const json = await response.json().catch(() => ({}));
    throw new Error(typeof (json as { error?: unknown }).error === "string" ? (json as { error: string }).error : "Monitor update failed.");
  }
}

export async function unmonitorMovie(imdbId: string): Promise<void> {
  return unmonitorMedia("movie", imdbId);
}

export async function unmonitorMedia(mediaType: "movie" | "series", imdbId: string): Promise<void> {
  const response = await fetch(`/api/media/monitors/${mediaType}/${encodeURIComponent(imdbId)}`, {
    method: "DELETE",
  });
  if (!response.ok) {
    const json = await response.json().catch(() => ({}));
    throw new Error(typeof (json as { error?: unknown }).error === "string" ? (json as { error: string }).error : "Unmonitor failed.");
  }
}

export async function fetchSeriesSeasons(tvdbId: string): Promise<MediaSeriesSeasonsResponse> {
  const response = await fetch(`/api/media/series/${encodeURIComponent(tvdbId)}/seasons`);
  return parseJson(response, mediaSeriesSeasonsSchema, "Series seasons");
}

export async function setCandidateReady(contentKey: string, ready: boolean): Promise<MediaDownloadCandidate> {
  const response = await fetch(`/api/media/downloads/${encodeURIComponent(contentKey)}/ready`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ready_for_download: ready }),
  });
  return parseJson(response, mediaDownloadCandidateSchema, "Ready update");
}

export async function startCandidate(contentKey: string): Promise<MediaDownloadCandidate> {
  const response = await fetch(`/api/media/downloads/${encodeURIComponent(contentKey)}/start`, {
    method: "POST",
  });
  return parseJson(response, mediaDownloadCandidateSchema, "Download start");
}

export async function startCandidateFromSelection(candidate: MediaDownloadCandidate): Promise<MediaDownloadCandidate> {
  const response = await fetch("/api/media/downloads/start-selected", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(candidate),
  });
  return parseJson(response, mediaDownloadCandidateSchema, "Selected download start");
}

export async function deleteCandidate(contentKey: string): Promise<void> {
  const response = await fetch(`/api/media/download-candidates/${encodeURIComponent(contentKey)}`, {
    method: "DELETE",
  });
  if (!response.ok) {
    const json = await response.json().catch(() => ({}));
    throw new Error(typeof (json as { error?: unknown }).error === "string" ? (json as { error: string }).error : "Delete failed.");
  }
}

export type ResetMediaDownloadResult = {
  media_type: string;
  imdb_id: string;
  deleted_queue_rows: number;
  removed_torrents: number;
  removed_paths: string[];
};

export async function resetCompletedMedia(
  mediaType: "movie" | "series",
  imdbId: string,
): Promise<ResetMediaDownloadResult> {
  const response = await fetch(
    `/api/media/downloads/reset/${encodeURIComponent(mediaType)}/${encodeURIComponent(imdbId)}`,
    { method: "POST" },
  );
  const json = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(
      typeof (json as { error?: unknown }).error === "string"
        ? (json as { error: string }).error
        : "Reset failed.",
    );
  }
  return json as ResetMediaDownloadResult;
}

export async function fetchMovieWatchProviders(tmdbMovieId: string): Promise<StreamingProvider[]> {
  const token = tmdbToken();
  const region = import.meta.env.VITE_TMDB_PROVIDER_REGION || "US";
  const response = await fetch(`https://api.themoviedb.org/3/movie/${encodeURIComponent(tmdbMovieId)}/watch/providers`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
    },
  });
  const json = (await response.json().catch(() => ({}))) as {
    results?: Record<
      string,
      {
        flatrate?: Array<{ provider_id?: unknown; provider_name?: unknown; logo_path?: unknown }>;
        rent?: Array<{ provider_id?: unknown; provider_name?: unknown; logo_path?: unknown }>;
        buy?: Array<{ provider_id?: unknown; provider_name?: unknown; logo_path?: unknown }>;
      }
    >;
  };
  if (!response.ok) {
    return [];
  }
  const regional = json.results?.[region];
  if (!regional) return [];

  const pushProviders = (
    bucket: Map<number, StreamingProvider>,
    rows: Array<{ provider_id?: unknown; provider_name?: unknown; logo_path?: unknown }> | undefined,
    category: "flatrate" | "rent" | "buy",
  ) => {
    for (const row of rows ?? []) {
      const id = typeof row.provider_id === "number" ? row.provider_id : null;
      const name = typeof row.provider_name === "string" ? row.provider_name : "";
      if (id == null || !name) continue;
      const logoPath = typeof row.logo_path === "string" ? row.logo_path : "";
      const existing = bucket.get(id);
      if (!existing) {
        bucket.set(id, {
          provider_id: id,
          provider_name: name,
          logo_url: logoPath ? `https://image.tmdb.org/t/p/w185${logoPath}` : "",
          categories: [category],
        });
        continue;
      }
      if (!existing.categories.includes(category)) {
        existing.categories.push(category);
      }
    }
  };

  const bucket = new Map<number, StreamingProvider>();
  pushProviders(bucket, regional.flatrate, "flatrate");
  pushProviders(bucket, regional.rent, "rent");
  pushProviders(bucket, regional.buy, "buy");
  return [...bucket.values()].sort((a, b) => a.provider_name.localeCompare(b.provider_name));
}
