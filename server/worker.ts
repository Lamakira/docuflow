/**
 * The Worker runtime (#83, #84, #85). Only a process with the worker role claims
 * Jobs. HTTP never claims — it may still run due-reminder, stale-timer, and
 * Daily Update nudge work on its interval while that flag stays on.
 */

import type { Job, JobsPort } from "./jobs";
import { BACKGROUND_SCAN_MS } from "../shared/idlePolling";
import type { ProcessRole } from "./config";
import { logWarn } from "./logger";
import { MissingWorkspaceContextError, runWithWorkspaceContext } from "./workspaceContext";

export type JobHandler = (job: Job) => Promise<void>;

export interface JobRunner {
  /** Claims and runs one Job. An HTTP-role runner never claims. */
  runOne(): Promise<Job | null>;
}

export interface CreateJobRunnerOptions {
  role: ProcessRole;
  jobs: JobsPort;
  handlers: Record<string, JobHandler>;
  claimerId: string;
}

export function createJobRunner(options: CreateJobRunnerOptions): JobRunner {
  const { role, jobs, handlers, claimerId } = options;

  /**
   * Record a failed Job without letting that recording kill the loop.
   *
   * `fail` refuses a claim that is no longer in flight, which is what a handler
   * outrunning its `timeoutMs` leaves behind. That refusal is about this one
   * Job, and the port already knows how to finish it: the expired lease makes
   * it claimable again, and a claim past `maxAttempts` moves it to a Dead
   * Letter. Rethrowing here instead stopped the whole Worker — every other
   * Workspace's Jobs included — over one slow handler (#229).
   */
  async function recordFailure(job: Job, message: string): Promise<void> {
    try {
      await jobs.fail(job.id, claimerId, message);
    } catch (error) {
      logWarn("worker.fail_lost_claim", {
        jobId: job.id,
        type: job.type,
        workspaceId: job.workspaceId,
        claimerId,
        handlerError: message,
        failError: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return {
    async runOne() {
      if (role !== "worker") return null;

      const job = await jobs.claim(claimerId);
      if (!job) return null;

      const handler = handlers[job.type];
      if (!handler) {
        await recordFailure(job, `No handler registered for Job type "${job.type}".`);
        return job;
      }

      if (!job.workspaceId) {
        await recordFailure(job, new MissingWorkspaceContextError().message);
        return job;
      }

      try {
        await runWithWorkspaceContext({ workspaceId: job.workspaceId }, () => handler(job));
        await jobs.complete(job.id, claimerId);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await recordFailure(job, message);
      }
      return job;
    },
  };
}

/** Completes, without running, a Job whose area the Workspace's Plan leaves out (#299). */
export function whenPlanIncludes(
  included: () => Promise<boolean>,
  handler: JobHandler
): JobHandler {
  return async (job) => {
    if (!(await included())) {
      logWarn("worker.job_skipped_by_plan", { jobId: job.id, type: job.type, workspaceId: job.workspaceId });
      return;
    }
    await handler(job);
  };
}

const TICK_EVERY_MS = BACKGROUND_SCAN_MS;
const POLL_MS = BACKGROUND_SCAN_MS;

export interface WorkerLoop {
  stop: () => void;
  running: Promise<void>;
}

/**
 * Claim loop for `DOCUFLOW_ROLE=worker`. HTTP never calls this. The process
 * stays alive on the loop rather than by listening — ticket 86 is the Reserved
 * VM that hosts it.
 */
export function startWorkerLoop(options?: {
  pollMs?: number;
  tickEveryMs?: number;
  claimerId?: string;
}): WorkerLoop {
  const pollMs = options?.pollMs ?? POLL_MS;
  const tickEveryMs = options?.tickEveryMs ?? TICK_EVERY_MS;
  const claimerId = options?.claimerId ?? `worker-${process.pid}`;
  let stopped = false;
  let wake: (() => void) | undefined;

  const running = (async () => {
    const { db } = await import("./db");
    const { createJobsPort } = await import("./jobs");
    const {
      DUE_REMINDER_JOB,
      DUE_REMINDER_JOB_TYPE,
      handleDueReminderJob,
    } = await import("./dueReminders");
    const {
      STALE_TIMER_JOB,
      STALE_TIMER_JOB_TYPE,
      handleStaleTimerJob,
    } = await import("./staleTimer");
    const {
      DAILY_UPDATE_NUDGE_JOB,
      DAILY_UPDATE_NUDGE_JOB_TYPE,
      handleDailyUpdateNudgeJob,
    } = await import("./dailyUpdateNudge");
    const {
      DOCUMENT_EMBED_JOB,
      DOCUMENT_EMBED_JOB_TYPE,
      DOCUMENT_TRANSCRIPT_JOB,
      DOCUMENT_TRANSCRIPT_JOB_TYPE,
      handleDocumentEmbedJob,
      handleDocumentTranscriptJob,
    } = await import("./documentJobs");
    const {
      ACTIVITY_ATTRIBUTE_JOB,
      ACTIVITY_ATTRIBUTE_JOB_TYPE,
      handleAttributeEvidenceJob,
    } = await import("./modules/activity/evidenceJobs");
    const {
      BILLING_DRIFT_JOB,
      BILLING_DRIFT_JOB_TYPE,
      BILLING_EMAIL_JOB,
      BILLING_EMAIL_JOB_TYPE,
      BILLING_EXPIRE_TRIAL_JOB,
      BILLING_EXPIRE_TRIAL_JOB_TYPE,
      BILLING_PROJECT_JOB,
      BILLING_PROJECT_JOB_TYPE,
      billingProvider,
      featureIncluded,
      handleBillingDriftJob,
      handleBillingEmailJob,
      handleExpireTrialJob,
      handleProjectBillingJob,
    } = await import("./modules/billing");
    const {
      createDueReminderScheduler,
      createStaleTimerScheduler,
      createDailyUpdateNudgeScheduler,
      createBillingDriftScheduler,
      createTrialLifecycleScheduler,
      createAccountErasureScheduler,
    } = await import("./scheduler");

    const jobs = createJobsPort({
      db,
      types: {
        [DUE_REMINDER_JOB]: DUE_REMINDER_JOB_TYPE,
        [STALE_TIMER_JOB]: STALE_TIMER_JOB_TYPE,
        [DAILY_UPDATE_NUDGE_JOB]: DAILY_UPDATE_NUDGE_JOB_TYPE,
        [DOCUMENT_EMBED_JOB]: DOCUMENT_EMBED_JOB_TYPE,
        [DOCUMENT_TRANSCRIPT_JOB]: DOCUMENT_TRANSCRIPT_JOB_TYPE,
        [ACTIVITY_ATTRIBUTE_JOB]: ACTIVITY_ATTRIBUTE_JOB_TYPE,
        [BILLING_PROJECT_JOB]: BILLING_PROJECT_JOB_TYPE,
        [BILLING_DRIFT_JOB]: BILLING_DRIFT_JOB_TYPE,
        [BILLING_EMAIL_JOB]: BILLING_EMAIL_JOB_TYPE,
        [BILLING_EXPIRE_TRIAL_JOB]: BILLING_EXPIRE_TRIAL_JOB_TYPE,
      },
    });
    const runner = createJobRunner({
      role: "worker",
      jobs,
      handlers: {
        [DUE_REMINDER_JOB]: handleDueReminderJob,
        [STALE_TIMER_JOB]: handleStaleTimerJob,
        [DAILY_UPDATE_NUDGE_JOB]: (job) => handleDailyUpdateNudgeJob(job),
        [DOCUMENT_EMBED_JOB]: whenPlanIncludes(() => featureIncluded("knowledge"), handleDocumentEmbedJob),
        [DOCUMENT_TRANSCRIPT_JOB]: whenPlanIncludes(
          () => featureIncluded("knowledge"),
          handleDocumentTranscriptJob
        ),
        [ACTIVITY_ATTRIBUTE_JOB]: handleAttributeEvidenceJob,
        [BILLING_PROJECT_JOB]: (job) => handleProjectBillingJob(job, billingProvider),
        [BILLING_DRIFT_JOB]: (job) => handleBillingDriftJob(job, billingProvider),
        [BILLING_EMAIL_JOB]: handleBillingEmailJob,
        [BILLING_EXPIRE_TRIAL_JOB]: handleExpireTrialJob,
      },
      claimerId,
    });
    const schedulers = [
      createDueReminderScheduler({ role: "worker", jobs, holderId: claimerId }),
      createStaleTimerScheduler({ role: "worker", jobs, holderId: claimerId }),
      createDailyUpdateNudgeScheduler({ role: "worker", jobs, holderId: claimerId }),
      createBillingDriftScheduler({ role: "worker", jobs, holderId: claimerId }),
      createTrialLifecycleScheduler({ role: "worker", jobs, holderId: claimerId }),
      createAccountErasureScheduler({ role: "worker", jobs, holderId: claimerId }),
    ];

    let lastTick = 0;
    while (!stopped) {
      const now = Date.now();
      if (now - lastTick >= tickEveryMs) {
        for (const scheduler of schedulers) {
          await scheduler.tick();
        }
        lastTick = now;
      }
      while (!stopped) {
        const ran = await runner.runOne();
        if (!ran) break;
      }
      if (!stopped) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            wake = undefined;
            resolve();
          }, pollMs);
          wake = () => {
            clearTimeout(timer);
            wake = undefined;
            resolve();
          };
        });
      }
    }
  })();

  return {
    stop() {
      stopped = true;
      wake?.();
    },
    running,
  };
}
