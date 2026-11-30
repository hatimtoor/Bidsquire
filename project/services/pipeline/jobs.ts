// Postgres-backed job queue for the local pipeline. Every lot (and every
// whole-auction dispatch) is a row, so work survives restarts and a failed lot
// is visible with its error instead of hanging as a placeholder.
import { databaseService } from '@/services/database';
import { LIMITS } from './config';

export type JobKind = 'lot' | 'auction';
export type JobStatus = 'queued' | 'running' | 'done' | 'failed';

export interface PipelineJob {
  id: string;
  kind: JobKind;
  item_id: string | null;
  admin_id: string | null;
  payload: Record<string, unknown>;
  status: JobStatus;
  attempts: number;
  max_attempts: number;
  last_error: string | null;
}

const MAX_ERROR_CHARS = 2000;
const ACTIVE_STATUSES = `('queued','running')`;

let tableReady: Promise<void> | null = null;

async function query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
  const client = await databaseService.getClient();
  try {
    const result = await client.query(sql, params);
    return result.rows as T[];
  } finally {
    client.release();
  }
}

async function createTable(): Promise<void> {
  await query(`
    CREATE TABLE IF NOT EXISTS pipeline_jobs (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      kind VARCHAR(20) NOT NULL,
      item_id VARCHAR(255),
      admin_id VARCHAR(255),
      payload JSONB NOT NULL DEFAULT '{}'::jsonb,
      status VARCHAR(20) NOT NULL DEFAULT 'queued',
      attempts INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 2,
      run_after TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      locked_at TIMESTAMPTZ,
      last_error TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
  await query(`CREATE INDEX IF NOT EXISTS idx_pipeline_jobs_claim ON pipeline_jobs(status, run_after, created_at)`);
  await query(`CREATE INDEX IF NOT EXISTS idx_pipeline_jobs_item ON pipeline_jobs(item_id)`);
  await query(`CREATE INDEX IF NOT EXISTS idx_pipeline_jobs_admin ON pipeline_jobs(admin_id, status)`);
}

/** Create the queue table once per process; a failed attempt is retried next call. */
export function ensureJobsTable(): Promise<void> {
  if (!tableReady) {
    tableReady = createTable().catch((error) => {
      tableReady = null;
      throw error;
    });
  }
  return tableReady;
}

export async function enqueueJob(job: {
  kind: JobKind;
  itemId?: string;
  adminId?: string;
  payload: Record<string, unknown>;
  maxAttempts?: number;
}): Promise<string> {
  await ensureJobsTable();
  const rows = await query<{ id: string }>(
    `INSERT INTO pipeline_jobs (kind, item_id, admin_id, payload, max_attempts)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id`,
    [job.kind, job.itemId || null, job.adminId || null, JSON.stringify(job.payload), job.maxAttempts ?? LIMITS.maxLotAttempts]
  );
  return rows[0].id;
}

/** Take up to `limit` due jobs for this worker. Safe with several workers. */
export async function claimJobs(limit: number): Promise<PipelineJob[]> {
  await ensureJobsTable();
  return query<PipelineJob>(
    `UPDATE pipeline_jobs
     SET status = 'running', locked_at = NOW(), attempts = attempts + 1, updated_at = NOW()
     WHERE id IN (
       SELECT id FROM pipeline_jobs
       WHERE status = 'queued' AND run_after <= NOW()
       ORDER BY created_at
       FOR UPDATE SKIP LOCKED
       LIMIT $1
     )
     RETURNING *`,
    [limit]
  );
}

/** Heartbeat: show a long-running job is still alive so it is not released as stale. */
export async function touchJob(id: string): Promise<void> {
  await query(`UPDATE pipeline_jobs SET locked_at = NOW() WHERE id = $1 AND status = 'running'`, [id]);
}

export async function completeJob(id: string): Promise<void> {
  await query(
    `UPDATE pipeline_jobs SET status = 'done', locked_at = NULL, last_error = NULL, updated_at = NOW() WHERE id = $1`,
    [id]
  );
}

/** Record a failure; `retry` puts the job back in the queue after a pause. */
export async function failJob(id: string, error: string, retry: boolean): Promise<void> {
  await query(
    `UPDATE pipeline_jobs
     SET status = $2,
         locked_at = NULL,
         last_error = $3,
         run_after = NOW() + ($4 || ' milliseconds')::interval,
         updated_at = NOW()
     WHERE id = $1`,
    [id, retry ? 'queued' : 'failed', error.slice(0, MAX_ERROR_CHARS), String(retry ? LIMITS.retryBackoffMs : 0)]
  );
}

/**
 * Put a job back in the queue after a failure that was not its fault (an
 * outage of a service every lot needs). The run does not count as an attempt.
 */
export async function deferJob(id: string, error: string, delayMs: number): Promise<void> {
  await query(
    `UPDATE pipeline_jobs
     SET status = 'queued',
         locked_at = NULL,
         attempts = GREATEST(attempts - 1, 0),
         last_error = $2,
         run_after = NOW() + ($3 || ' milliseconds')::interval,
         updated_at = NOW()
     WHERE id = $1`,
    [id, error.slice(0, MAX_ERROR_CHARS), String(delayMs)]
  );
}

/**
 * Recover jobs whose worker died mid-run (deploy or crash). Jobs with attempts
 * left go back in the queue; the rest are returned as failed for clean-up.
 */
export async function releaseStaleJobs(): Promise<PipelineJob[]> {
  await ensureJobsTable();
  const released = await query<PipelineJob>(
    `UPDATE pipeline_jobs
     SET status = CASE WHEN attempts < max_attempts THEN 'queued' ELSE 'failed' END,
         locked_at = NULL,
         last_error = 'Worker stopped while this job was running',
         updated_at = NOW()
     WHERE status = 'running'
       AND locked_at < NOW() - ($1 || ' minutes')::interval
     RETURNING *`,
    [String(LIMITS.staleLockMinutes)]
  );
  return released.filter((job) => job.status === 'failed');
}

/**
 * Called once when the worker starts. This server runs a single worker, so any
 * job still marked running was cut off by a restart: put it straight back in
 * the queue, and do not count the interrupted run as an attempt.
 */
export async function requeueInterruptedJobs(): Promise<number> {
  await ensureJobsTable();
  const rows = await query(
    `UPDATE pipeline_jobs
     SET status = 'queued', locked_at = NULL, attempts = GREATEST(attempts - 1, 0), updated_at = NOW()
     WHERE status = 'running'
     RETURNING id`
  );
  return rows.length;
}

export async function hasActiveJobForItem(itemId: string): Promise<boolean> {
  await ensureJobsTable();
  const rows = await query(
    `SELECT 1 FROM pipeline_jobs WHERE item_id = $1 AND status IN ${ACTIVE_STATUSES} LIMIT 1`,
    [itemId]
  );
  return rows.length > 0;
}

export interface QueueSnapshot {
  counts: Record<string, number>;
  recentFailures: Array<{ id: string; kind: string; item_id: string | null; last_error: string | null; updated_at: string }>;
}

export async function queueSnapshot(): Promise<QueueSnapshot> {
  await ensureJobsTable();
  const countRows = await query<{ status: string; n: number }>(
    `SELECT status, COUNT(*)::int AS n FROM pipeline_jobs GROUP BY status`
  );
  const recentFailures = await query<QueueSnapshot['recentFailures'][number]>(
    `SELECT id, kind, item_id, last_error, updated_at
     FROM pipeline_jobs
     WHERE last_error IS NOT NULL
     ORDER BY updated_at DESC
     LIMIT 20`
  );
  const counts: Record<string, number> = {};
  for (const row of countRows) counts[row.status] = row.n;
  return { counts, recentFailures };
}

export interface StuckPlaceholder {
  id: string;
  url: string;
  admin_id: string;
}

/** Placeholders still "processing" with no queued or running job behind them. */
export async function findStuckPlaceholders(options: {
  adminId?: string;
  olderThanMinutes: number;
  limit: number;
}): Promise<StuckPlaceholder[]> {
  await ensureJobsTable();
  return query<StuckPlaceholder>(
    `SELECT i.id, COALESCE(i.url_main, i.url) AS url, i.admin_id
     FROM auction_items i
     WHERE i.status = 'processing'
       AND i.admin_id IS NOT NULL
       AND COALESCE(i.url_main, i.url) IS NOT NULL
       AND i.created_at < NOW() - ($1 || ' minutes')::interval
       AND ($2::text IS NULL OR i.admin_id = $2)
       AND NOT EXISTS (
         SELECT 1 FROM pipeline_jobs j
         WHERE j.item_id = i.id AND j.status IN ${ACTIVE_STATUSES}
       )
     ORDER BY i.created_at
     LIMIT $3`,
    [String(options.olderThanMinutes), options.adminId || null, options.limit]
  );
}
