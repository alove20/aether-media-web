import { z } from "zod";

export const mediaItemSchema = z.object({
  title: z.string(),
  media_type: z.string(),
  year: z.string(),
  season_count: z.number().nullable().optional(),
  series_status: z.string().nullable().optional(),
  overview: z.string(),
  poster_url: z.string(),
  tvdb_id: z.string(),
  imdb_id: z.string(),
  tmdb_id: z.string().optional(),
  theatrical_release_date: z.string().nullable().optional(),
  digital_release_date: z.string().nullable().optional(),
  cast: z.array(z.string()),
});

export const streamingProviderSchema = z.object({
  provider_id: z.number(),
  provider_name: z.string(),
  logo_url: z.string(),
  categories: z.array(z.enum(["flatrate", "rent", "buy"])),
});

export const mediaDetailSchema = z.object({
  item: mediaItemSchema,
  providers: z.array(streamingProviderSchema),
  cached_only: z.boolean(),
});

export const mediaLookupSchema = z.object({
  query: z.string(),
  count: z.number(),
  items: z.array(mediaItemSchema),
});

export const mediaSeriesSeasonsSchema = z.object({
  tvdb_id: z.string(),
  seasons: z.array(
    z.object({
      season_number: z.number(),
      release_date: z.string(),
      episodes: z.array(
        z.object({
          episode_number: z.number(),
          title: z.string(),
          release_date: z.string(),
          overview: z.string(),
        }),
      ),
    }),
  ),
});

export const mediaDownloadCandidateSchema = z.object({
  media_type: z.string(),
  title: z.string(),
  imdb_id: z.string(),
  tvdb_id: z.string().nullable().optional(),
  season_number: z.number().nullable().optional(),
  episode_number: z.number().nullable().optional(),
  is_season_pack: z.boolean(),
  seeds: z.number(),
  source: z.string(),
  queue_lane: z.string().optional().default("candidate_pool"),
  status: z.string(),
  ready_for_download: z.boolean(),
  progress_pct: z.number(),
  download_rate_bps: z.number(),
  eta_seconds: z.number().nullable().optional(),
  file_name: z.string().nullable().optional(),
  torrent_url: z.string(),
  magnet_url: z.string().nullable().optional(),
  download_url: z.string(),
  content_key: z.string(),
  started_at: z.string().nullable().optional(),
  completed_at: z.string().nullable().optional(),
  published_at: z.string().nullable().optional(),
  release_gate_kind: z.string().nullable().optional(),
  last_error: z.string().nullable().optional(),
  download_diagnostic: z.string().nullable().optional(),
  post_processing_status: z.enum(["queued", "running", "success", "failed"]).or(z.string()).nullable().optional(),
  transcode_progress_pct: z.number().nullable().optional(),
  cooldown_until: z.string().nullable().optional(),
  cooldown_failures: z.number().optional(),
  warmup_retry_count: z.number().optional(),
  last_reannounce_at: z.string().nullable().optional(),
  torrent_size_bytes: z.number().nullable().optional(),
  connected_peers: z.number().nullable().optional(),
  year: z.string().nullable().optional(),
  overview: z.string().nullable().optional(),
  poster_url: z.string().nullable().optional(),
  tmdb_id: z.string().nullable().optional(),
  theatrical_release_date: z.string().nullable().optional(),
  digital_release_date: z.string().nullable().optional(),
});

export const mediaDownloadSearchSchema = z.object({
  imdb_id: z.string(),
  queued_count: z.number(),
  candidates: z.array(mediaDownloadCandidateSchema),
  source_debug: z
    .array(
      z.object({
        source: z.string(),
        attempted: z.boolean(),
        succeeded: z.boolean(),
        error: z.string().nullable().optional(),
      }),
    )
    .optional(),
});

export const mediaDownloadQueueAllSchema = z
  .object({
    queued_count: z.number(),
    execution_count: z.number().optional(),
    candidate_pool_count: z.number().optional(),
    candidates: z.array(mediaDownloadCandidateSchema),
  })
  .transform((value) => {
    const executionCount =
      value.execution_count ??
      value.candidates.filter((c) => c.queue_lane === "execution").length;
    const candidatePoolCount =
      value.candidate_pool_count ??
      Math.max(0, value.candidates.length - executionCount);
    return {
      ...value,
      execution_count: executionCount,
      candidate_pool_count: candidatePoolCount,
    };
  });

export const mediaSourceHealthSchema = z.object({
  total_rows: z.number(),
  sources: z.array(
    z.object({
      source: z.string(),
      total: z.number(),
      completed: z.number(),
      active: z.number(),
      failed: z.number(),
      blocked_vpn: z.number(),
      stalled: z.number(),
      reliability_score: z.number(),
    }),
  ),
});

export const mediaReliabilityMetricsSchema = z.object({
  stall_demotions_total: z.number(),
  reannounce_attempts_total: z.number(),
  tracker_add_attempts_total: z.number(),
  discovery_refresh_attempts_total: z.number(),
  discovery_refresh_success_total: z.number(),
  completion_verify_failure_total: z.number(),
  auto_paused_candidates_total: z.number(),
  effective_reannounce_interval_secs: z.number(),
});

export const mediaMonitorSchema = z.object({
  monitor_key: z.string(),
  imdb_id: z.string(),
  media_type: z.string(),
  title: z.string(),
  tvdb_id: z.string().nullable().optional(),
  enabled: z.boolean(),
  monitor_mode: z.string(),
  last_checked_at: z.string().nullable().optional(),
  last_error: z.string().nullable().optional(),
  created_at: z.string(),
  updated_at: z.string(),
});

export const mediaMonitorsSchema = z.object({
  total: z.number(),
  monitors: z.array(mediaMonitorSchema),
});
