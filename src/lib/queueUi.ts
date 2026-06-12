import type { MediaDownloadCandidate } from "../types";

export type QueueDisplayTone = "queued" | "ready" | "active" | "good" | "bad";

export type QueueDisplayStatus = {
  label: string;
  stageLabel: string;
  tone: QueueDisplayTone;
  progressPct: number;
  progressIndeterminate: boolean;
  progressCaption: string | null;
  showDownloadStats: boolean;
  showPostProcessingDetails: boolean;
};

function postProcessingPhase(candidate: MediaDownloadCandidate): string {
  return (candidate.post_processing_status ?? "").trim().toLowerCase();
}

function diagnosticText(candidate: MediaDownloadCandidate): string {
  return `${candidate.download_diagnostic ?? ""} ${candidate.last_error ?? ""}`.toLowerCase();
}

export function verificationState(candidate: MediaDownloadCandidate): "pass" | "pending" | "failed" {
  if (/completion verification failed/i.test(diagnosticText(candidate))) {
    return "failed";
  }
  if (candidate.status === "completed") {
    return "pass";
  }
  return "pending";
}

function isOrganizingLibrary(candidate: MediaDownloadCandidate): boolean {
  const detail = diagnosticText(candidate);
  return (
    detail.includes("organized media") ||
    detail.includes("media organization") ||
    detail.includes("transcode skipped")
  );
}

function isTranscodingLibrary(candidate: MediaDownloadCandidate): boolean {
  if (postProcessingPhase(candidate) !== "running" || candidate.status !== "completed") {
    return false;
  }
  if (isOrganizingLibrary(candidate)) {
    return false;
  }
  // Post-download pipeline transcodes before moving into the library folder.
  return true;
}

function transcodeProgressPct(candidate: MediaDownloadCandidate): number {
  if (typeof candidate.transcode_progress_pct !== "number" || Number.isNaN(candidate.transcode_progress_pct)) {
    return 0;
  }
  return Math.max(0, Math.min(100, candidate.transcode_progress_pct));
}

export function queueDisplayStatus(candidate: MediaDownloadCandidate): QueueDisplayStatus {
  const downloadPct = Math.max(0, Math.min(100, candidate.progress_pct || 0));
  const post = postProcessingPhase(candidate);
  const verify = verificationState(candidate);

  if (candidate.status === "blocked_vpn") {
    return {
      label: "VPN blocked",
      stageLabel: "Download blocked",
      tone: "bad",
      progressPct: downloadPct,
      progressIndeterminate: false,
      progressCaption: null,
      showDownloadStats: false,
      showPostProcessingDetails: true,
    };
  }

  if (candidate.status === "failed" || verify === "failed") {
    return {
      label: verify === "failed" ? "Verification failed" : "Failed",
      stageLabel: "Download failed",
      tone: "bad",
      progressPct: downloadPct,
      progressIndeterminate: false,
      progressCaption: null,
      showDownloadStats: candidate.status === "downloading",
      showPostProcessingDetails: true,
    };
  }

  if (candidate.status === "queued_not_ready") {
    return {
      label: "Queued",
      stageLabel: "Awaiting candidate",
      tone: "queued",
      progressPct: 0,
      progressIndeterminate: false,
      progressCaption: null,
      showDownloadStats: false,
      showPostProcessingDetails: false,
    };
  }

  if (candidate.status === "queued_ready") {
    return {
      label: "Ready",
      stageLabel: "Ready to start",
      tone: "ready",
      progressPct: 0,
      progressIndeterminate: false,
      progressCaption: null,
      showDownloadStats: false,
      showPostProcessingDetails: false,
    };
  }

  if (candidate.status === "downloading" || candidate.status === "finalizing") {
    if (downloadPct >= 99) {
      return {
        label: "Finishing download",
        stageLabel: "Download",
        tone: "active",
        progressPct: downloadPct,
        progressIndeterminate: false,
        progressCaption: "Torrent is at 100% — verifying pieces and wrapping up in Transmission.",
        showDownloadStats: true,
        showPostProcessingDetails: false,
      };
    }
    return {
      label: candidate.status === "finalizing" ? "Finalizing" : "Downloading",
      stageLabel: "Download",
      tone: "active",
      progressPct: downloadPct,
      progressIndeterminate: false,
      progressCaption: null,
      showDownloadStats: true,
      showPostProcessingDetails: false,
    };
  }

  if (candidate.status === "completed") {
    if (post === "failed") {
      return {
        label: "Post-processing failed",
        stageLabel: "Post-processing",
        tone: "bad",
        progressPct: 100,
        progressIndeterminate: false,
        progressCaption: "Download finished, but library prep did not complete.",
        showDownloadStats: false,
        showPostProcessingDetails: true,
      };
    }

    if (post === "running") {
      if (isOrganizingLibrary(candidate)) {
        return {
          label: "Moving to library",
          stageLabel: "Post-processing",
          tone: "active",
          progressPct: 100,
          progressIndeterminate: true,
          progressCaption: "Organizing the finished file into your Movies/TV library.",
          showDownloadStats: false,
          showPostProcessingDetails: false,
        };
      }
      if (isTranscodingLibrary(candidate)) {
        const transcodePct = transcodeProgressPct(candidate);
        const hasTranscodeProgress = transcodePct > 0 && transcodePct < 100;
        return {
          label: hasTranscodeProgress ? `Transcoding (${Math.round(transcodePct)}%)` : "Transcoding to HEVC",
          stageLabel: "Post-processing",
          tone: "active",
          progressPct: hasTranscodeProgress ? transcodePct : 100,
          progressIndeterminate: !hasTranscodeProgress,
          progressCaption:
            "Download is done. Converting the file for your library — CPU encode can take a while and progress may stay at 0% until it finishes.",
          showDownloadStats: false,
          showPostProcessingDetails: false,
        };
      }
      return {
        label: "Post-processing",
        stageLabel: "Post-processing",
        tone: "active",
        progressPct: 100,
        progressIndeterminate: true,
        progressCaption: "Download is done. Preparing the file for your library.",
        showDownloadStats: false,
        showPostProcessingDetails: false,
      };
    }

    if (post === "queued") {
      return {
        label: "Post-processing queued",
        stageLabel: "Post-processing",
        tone: "active",
        progressPct: 100,
        progressIndeterminate: true,
        progressCaption: "Download is done. Waiting to verify, transcode, and move the file.",
        showDownloadStats: false,
        showPostProcessingDetails: false,
      };
    }

    if (post === "success") {
      return {
        label: "Ready to watch",
        stageLabel: "Library",
        tone: "good",
        progressPct: 100,
        progressIndeterminate: false,
        progressCaption: null,
        showDownloadStats: false,
        showPostProcessingDetails: false,
      };
    }

    return {
      label: "Verifying download",
      stageLabel: "Post-processing",
      tone: "active",
      progressPct: 100,
      progressIndeterminate: true,
      progressCaption: "Download is done. Checking files on disk before library prep.",
      showDownloadStats: false,
      showPostProcessingDetails: false,
    };
  }

  return {
    label: candidate.status || "Queued",
    stageLabel: "Unknown",
    tone: "queued",
    progressPct: downloadPct,
    progressIndeterminate: false,
    progressCaption: null,
    showDownloadStats: false,
    showPostProcessingDetails: false,
  };
}

export const statusLabel = (candidate: MediaDownloadCandidate): string => {
  return queueDisplayStatus(candidate).label;
};

export const statusTone = (candidate: MediaDownloadCandidate): QueueDisplayTone => {
  return queueDisplayStatus(candidate).tone;
};

export function postProcessingStatusLabel(candidate: MediaDownloadCandidate): string {
  switch (postProcessingPhase(candidate)) {
    case "queued":
      return "Queued";
    case "running":
      if (isTranscodingLibrary(candidate)) {
        return "Transcoding";
      }
      if (isOrganizingLibrary(candidate)) {
        return "Organizing";
      }
      return "Running";
    case "success":
      return "Success";
    case "failed":
      return "Failed";
    default:
      return "n/a";
  }
}

export function postProcessingProgressLabel(candidate: MediaDownloadCandidate): string {
  const display = queueDisplayStatus(candidate);
  if (display.progressIndeterminate && display.stageLabel === "Post-processing") {
    return "In progress";
  }
  if (typeof candidate.transcode_progress_pct !== "number" || Number.isNaN(candidate.transcode_progress_pct)) {
    return "--";
  }
  const pct = transcodeProgressPct(candidate);
  return `${Math.round(pct)}%`;
};
