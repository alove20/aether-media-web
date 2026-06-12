export interface MediaItem {
  title: string;
  media_type: string;
  year: string;
  season_count?: number | null;
  series_status?: string | null;
  overview: string;
  poster_url: string;
  tvdb_id: string;
  imdb_id: string;
  tmdb_id?: string;
  theatrical_release_date?: string | null;
  digital_release_date?: string | null;
  cast: string[];
}

export interface StreamingProvider {
  provider_id: number;
  provider_name: string;
  logo_url: string;
  categories: ("flatrate" | "rent" | "buy")[];
}

export interface MediaDetailResponse {
  item: MediaItem;
  providers: StreamingProvider[];
  cached_only: boolean;
}

export interface MediaLookupResponse {
  query: string;
  count: number;
  items: MediaItem[];
}

export interface MediaSeriesEpisode {
  episode_number: number;
  title: string;
  release_date: string;
  overview: string;
}

export interface MediaSeriesSeason {
  season_number: number;
  release_date: string;
  episodes: MediaSeriesEpisode[];
}

export interface MediaSeriesSeasonsResponse {
  tvdb_id: string;
  seasons: MediaSeriesSeason[];
}

export interface MediaDownloadCandidate {
  media_type: string;
  title: string;
  imdb_id: string;
  tvdb_id?: string | null;
  season_number?: number | null;
  episode_number?: number | null;
  is_season_pack: boolean;
  seeds: number;
  source: string;
  queue_lane: "execution" | "candidate_pool" | string;
  status: string;
  ready_for_download: boolean;
  progress_pct: number;
  download_rate_bps: number;
  eta_seconds?: number | null;
  file_name?: string | null;
  torrent_url: string;
  magnet_url?: string | null;
  download_url: string;
  content_key: string;
  started_at?: string | null;
  completed_at?: string | null;
  published_at?: string | null;
  release_gate_kind?: string | null;
  last_error?: string | null;
  download_diagnostic?: string | null;
  post_processing_status?: "queued" | "running" | "success" | "failed" | string | null;
  transcode_progress_pct?: number | null;
  cooldown_until?: string | null;
  cooldown_failures?: number;
  warmup_retry_count?: number;
  last_reannounce_at?: string | null;
  torrent_size_bytes?: number | null;
  connected_peers?: number | null;
  year?: string | null;
  overview?: string | null;
  poster_url?: string | null;
  tmdb_id?: string | null;
  theatrical_release_date?: string | null;
  digital_release_date?: string | null;
}

export interface MediaDownloadSearchResponse {
  imdb_id: string;
  queued_count: number;
  candidates: MediaDownloadCandidate[];
  source_debug?: Array<{
    source: string;
    attempted: boolean;
    succeeded: boolean;
    error?: string | null;
  }>;
}

export interface MediaDownloadQueueAllResponse {
  queued_count: number;
  execution_count: number;
  candidate_pool_count: number;
  candidates: MediaDownloadCandidate[];
}

export interface MediaSourceHealthRow {
  source: string;
  total: number;
  completed: number;
  active: number;
  failed: number;
  blocked_vpn: number;
  stalled: number;
  reliability_score: number;
}

export interface MediaSourceHealthResponse {
  total_rows: number;
  sources: MediaSourceHealthRow[];
}

export interface MediaReliabilityMetrics {
  stall_demotions_total: number;
  reannounce_attempts_total: number;
  tracker_add_attempts_total: number;
  discovery_refresh_attempts_total: number;
  discovery_refresh_success_total: number;
  completion_verify_failure_total: number;
  auto_paused_candidates_total: number;
  effective_reannounce_interval_secs: number;
}

export interface MediaMonitor {
  monitor_key: string;
  imdb_id: string;
  media_type: string;
  title: string;
  tvdb_id?: string | null;
  enabled: boolean;
  monitor_mode: string;
  last_checked_at?: string | null;
  last_error?: string | null;
  created_at: string;
  updated_at: string;
}

export interface MediaMonitorsResponse {
  total: number;
  monitors: MediaMonitor[];
}
