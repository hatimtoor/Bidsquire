// Pipeline configuration. Everything that used to live inside n8n nodes
// (URLs, model ids, thresholds, pacing) is named here so it can be tuned from
// the server's environment without touching the pipeline code.

export type PipelineMode = 'n8n' | 'local';

function intFromEnv(name: string, fallback: number): number {
  const parsed = parseInt(process.env[name] || '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** 'local' runs lots on this server; anything else keeps the legacy n8n path. */
export function pipelineMode(): PipelineMode {
  return (process.env.PIPELINE_MODE || '').trim().toLowerCase() === 'local' ? 'local' : 'n8n';
}

export const HIBID_SCRAPER_BASE = process.env.HIBID_SCRAPER_BASE || 'https://hibid-seven.vercel.app';
export const N8N_LOT_WEBHOOK_URL =
  process.env.N8N_HIBID_LOT_WEBHOOK_URL ||
  'https://sorcer.app.n8n.cloud/webhook/789023dc-a9bf-459c-8789-d9d0c993d1cb';
export const N8N_AUCTION_DISPATCH_URL =
  process.env.N8N_AUCTION_DISPATCH_URL || 'https://sorcer.app.n8n.cloud/webhook/auction-dispatch';

// Override per role from the environment to move to other models.
export const MODELS = {
  text: process.env.PIPELINE_TEXT_MODEL || 'claude-sonnet-4-6',
  imageAnalysis: process.env.PIPELINE_IMAGE_ANALYSIS_MODEL || 'claude-sonnet-5-5',
};

export type ClaudeEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';
const EFFORT_LEVELS: ClaudeEffort[] = ['low', 'medium', 'high', 'xhigh', 'max'];

function effortFromEnv(name: string): ClaudeEffort | undefined {
  const value = (process.env[name] || '').trim().toLowerCase() as ClaudeEffort;
  return EFFORT_LEVELS.includes(value) ? value : undefined;
}

/** Thinking effort per role; low keeps a simple description step cheap. */
export const EFFORT = {
  imageAnalysis: effortFromEnv('PIPELINE_IMAGE_ANALYSIS_EFFORT') || 'low',
};

export const LIMITS = {
  /** Lots processed at the same time by the in-process worker. */
  concurrency: intFromEnv('PIPELINE_CONCURRENCY', 3),
  /** Whole-lot attempts before the lot is marked failed and refunded. */
  maxLotAttempts: intFromEnv('PIPELINE_MAX_ATTEMPTS', 2),
  /** A running job untouched for this long is assumed dead and re-queued. */
  staleLockMinutes: intFromEnv('PIPELINE_STALE_LOCK_MINUTES', 30),
  workerTickMs: 5_000,
  summaryIntervalMs: 10 * 60 * 1000,
  retryBackoffMs: 60_000,
  /** How long the worker stops taking jobs after Claude rejects our key or balance. */
  outagePauseMs: 10 * 60 * 1000,
  /** Room for the reply plus any thinking; only tokens actually produced are billed. */
  claudeMaxTokens: 16000,
  /** Listings asked of eBay per search, and kept after merging the searches. */
  ebaySearchResults: 20,
  comparableListings: 24,
  /** Photo searches stop once they have found this many listings. */
  enoughPhotoListings: 8,
  /** item_db returns at most this many re-hosted lot photos. */
  lotImagesForVision: 4,
  /** Anthropic rejects base64 images above 5 MB encoded; stay well under it. */
  maxInlineImageBytes: 3_500_000,
};

export const THRESHOLDS = {
  exactMatchConfidence: 0.9,
  categoryMatchConfidence: 0.5,
  /** Highest confidence possible while prices come from asking prices only. */
  confidenceCap: 0.75,
  outlierMedianFraction: 0.1,
  outlierMedianMultiple: 4,
  lowConfidenceWarning: 0.5,
};

export const TIMEOUTS = {
  scrapeLotMs: 300_000,
  scrapeAuctionMs: 60_000,
  lotImageMs: 30_000,
  apiMs: 30_000,
};
