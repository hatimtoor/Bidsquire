// In-process worker for the local pipeline. It lives inside the Next.js server:
// a timer claims queued jobs from Postgres and runs a few at a time, and a
// second timer sends auction summary emails. Jobs are rows, so a restart only
// delays work — nothing is lost.
import { runAuctionSummaryCycle } from '@/services/auctionSummary';
import { PermanentJobError, runAuctionJob, type AuctionJobPayload } from './auctionJob';
import { LIMITS, pipelineMode } from './config';
import { errorMessage, pipelineLog } from './http';
import { markLotFailed } from './itemWrites';
import { ClaudeOutageError } from './claude';
import {
  claimJobs,
  completeJob,
  deferJob,
  failJob,
  releaseStaleJobs,
  requeueInterruptedJobs,
  touchJob,
  type PipelineJob,
} from './jobs';
import { runLotPipeline } from './lotPipeline';
import type { LotJobInput } from './types';

const STALE_CHECK_EVERY_TICKS = 12;
const HEARTBEAT_MS = 2 * 60 * 1000;

interface WorkerState {
  active: number;
  ticking: boolean;
  tickCount: number;
  /** Epoch ms until which no new jobs are claimed (set by a Claude outage). */
  pausedUntil: number;
}

// Kept on globalThis so hot reloads and multiple route bundles share one worker.
const globalRef = globalThis as typeof globalThis & { __bidsquirePipelineWorker?: WorkerState };

async function runJob(job: PipelineJob): Promise<void> {
  if (job.kind === 'auction') {
    await runAuctionJob(job.payload as unknown as AuctionJobPayload);
    return;
  }
  const outcome = await runLotPipeline(job.payload as unknown as LotJobInput);
  pipelineLog.info(`lot ${job.item_id} ${outcome.kind}`, outcome);
}

async function giveUpOnLot(job: PipelineJob, reason: string): Promise<void> {
  if (job.kind !== 'lot' || !job.item_id) return;
  try {
    await markLotFailed(job.item_id, job.admin_id || '', reason);
  } catch (error) {
    pipelineLog.error(`could not mark lot ${job.item_id} failed`, errorMessage(error));
  }
}

async function processJob(state: WorkerState, job: PipelineJob): Promise<void> {
  state.active += 1;
  const heartbeat = setInterval(() => {
    touchJob(job.id).catch((error) => pipelineLog.warn(`heartbeat failed for job ${job.id}`, errorMessage(error)));
  }, HEARTBEAT_MS);
  try {
    await runJob(job);
    await completeJob(job.id);
  } catch (error) {
    const reason = errorMessage(error);
    if (error instanceof ClaudeOutageError) {
      // Not this lot's fault: keep it, and stop taking new work for a while.
      state.pausedUntil = Date.now() + LIMITS.outagePauseMs;
      pipelineLog.error(`PIPELINE PAUSED for ${LIMITS.outagePauseMs / 60000} min — ${reason}`);
      await deferJob(job.id, reason, LIMITS.outagePauseMs).catch((deferError) =>
        pipelineLog.error(`could not defer job ${job.id}`, errorMessage(deferError))
      );
      return;
    }
    const retry = !(error instanceof PermanentJobError) && job.attempts < job.max_attempts;
    pipelineLog.error(`${job.kind} job ${job.id} failed (attempt ${job.attempts}/${job.max_attempts})`, reason);
    try {
      await failJob(job.id, reason, retry);
    } catch (recordError) {
      pipelineLog.error(`could not record failure of job ${job.id}`, errorMessage(recordError));
    }
    if (!retry) await giveUpOnLot(job, reason);
  } finally {
    clearInterval(heartbeat);
    state.active -= 1;
  }
}

async function tick(state: WorkerState): Promise<void> {
  if (state.ticking) return;
  state.ticking = true;
  try {
    state.tickCount += 1;
    if (state.tickCount % STALE_CHECK_EVERY_TICKS === 1) {
      for (const dead of await releaseStaleJobs()) {
        await giveUpOnLot(dead, dead.last_error || 'Worker stopped while this job was running');
      }
    }
    if (Date.now() < state.pausedUntil) return;
    const free = LIMITS.concurrency - state.active;
    if (free <= 0) return;
    for (const job of await claimJobs(free)) {
      void processJob(state, job);
    }
  } catch (error) {
    pipelineLog.error('worker tick failed', errorMessage(error));
  } finally {
    state.ticking = false;
  }
}

/** Start the worker once per process. Does nothing unless PIPELINE_MODE=local. */
export function ensurePipelineWorker(): void {
  if (pipelineMode() !== 'local' || globalRef.__bidsquirePipelineWorker) return;

  const state: WorkerState = { active: 0, ticking: false, tickCount: 0, pausedUntil: 0 };
  globalRef.__bidsquirePipelineWorker = state;

  requeueInterruptedJobs()
    .then((count) => count > 0 && pipelineLog.info(`re-queued ${count} jobs interrupted by a restart`))
    .catch((error) => pipelineLog.error('could not re-queue interrupted jobs', errorMessage(error)));

  setInterval(() => void tick(state), LIMITS.workerTickMs).unref();
  setInterval(() => {
    runAuctionSummaryCycle().catch((error) => pipelineLog.error('summary cycle failed', errorMessage(error)));
  }, LIMITS.summaryIntervalMs).unref();

  pipelineLog.info(`local pipeline worker started (concurrency ${LIMITS.concurrency})`);
}
