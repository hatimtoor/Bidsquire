// Small fetch helpers shared by the pipeline's outbound calls: a hard timeout
// on every request and bounded retries for transient failures.

const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);
const DEFAULT_ATTEMPTS = 3;
const DEFAULT_RETRY_DELAY_MS = 5_000;

export class HttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly url: string,
    public readonly bodySnippet: string
  ) {
    super(`HTTP ${status} from ${new URL(url).host}: ${bodySnippet}`);
    this.name = 'HttpError';
  }
}

/**
 * A service the pipeline depends on is refusing us for a reason no lot can
 * fix (rejected key, exhausted balance). The worker pauses on this instead of
 * failing and refunding every lot in the queue.
 */
export class PipelineOutageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PipelineOutageError';
  }
}

export interface PipelineLogger {
  info(message: string, detail?: unknown): void;
  warn(message: string, detail?: unknown): void;
  error(message: string, detail?: unknown): void;
}

/** One place for pipeline log output, so every line carries the same prefix. */
export const pipelineLog: PipelineLogger = {
  info: (message, detail) => console.info(`[pipeline] ${message}`, detail ?? ''),
  warn: (message, detail) => console.warn(`[pipeline] ${message}`, detail ?? ''),
  error: (message, detail) => console.error(`[pipeline] ${message}`, detail ?? ''),
};

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    // 'no-store' matters: Next.js caches fetch responses by default, which
    // replayed an expired eBay token for hours and failed every lot.
    return await fetch(url, { ...init, cache: 'no-store', signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export interface RequestOptions {
  timeoutMs: number;
  attempts?: number;
  retryDelayMs?: number;
}

/** Fetch and parse JSON, retrying network errors and transient HTTP statuses. */
export async function fetchJson<T>(url: string, init: RequestInit, options: RequestOptions): Promise<T> {
  const attempts = options.attempts ?? DEFAULT_ATTEMPTS;
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const response = await fetchWithTimeout(url, init, options.timeoutMs);
      if (response.ok) return (await response.json()) as T;
      const body = (await response.text().catch(() => '')).slice(0, 300);
      const httpError = new HttpError(response.status, url, body);
      if (!RETRYABLE_STATUS.has(response.status)) throw httpError;
      lastError = httpError;
    } catch (error) {
      if (error instanceof HttpError && !RETRYABLE_STATUS.has(error.status)) throw error;
      lastError = error;
    }
    if (attempt < attempts) await sleep(options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS);
  }
  throw lastError instanceof Error ? lastError : new Error(errorMessage(lastError));
}

/** Run `task` over `items` with at most `limit` in flight, keeping input order. */
export async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  task: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await task(items[index], index);
    }
  });
  await Promise.all(runners);
  return results;
}
