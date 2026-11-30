import { abortableSleep } from "../../../domain/cluster/framesApi";
import { OperatorApiError, type OperatorClient } from "../../../domain/cluster/operatorApi";
import type { CampaignActualState, CampaignStep, PipelineStage, TaskDetail, TaskJob, TaskView } from "../../../domain/cluster/schemas";

/**
 * Following a workbench entry on the control node: the engine creates the entry's task of the page's step, and
 * the task's jobs one stage after the other (`generate_scene`, `monitor_scene`, ...; a new try of a job when one
 * found no usable result). The workbench polls the task and, once a stage has its job, follows that job like one it
 * submitted itself.
 */

export type EntryClient = Pick<OperatorClient, "listTasks" | "getTask" | "getCampaign">;

export interface EntryFollowOptions {
  signal?: AbortSignal;
  /** Between two polls of the task. */
  pollMs?: number;
  /** Replaced by tests; resolves early when the signal aborts. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/** The entry or its task no longer exists (deleted), or ended without what the page waits for. */
export class EntryEndedError extends Error {
  readonly gone: boolean;

  constructor(message: string, gone: boolean) {
    super(message);
    this.name = "EntryEndedError";
    this.gone = gone;
  }
}

const FINAL_CAMPAIGN_STATES: readonly CampaignActualState[] = ["stopped", "completed"];

export function isGone(error: unknown): boolean {
  return (error instanceof OperatorApiError && error.status === 404) || (error instanceof EntryEndedError && error.gone);
}

function abortError(): DOMException {
  return new DOMException("Following the entry was stopped.", "AbortError");
}

function checkAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw abortError();
  }
}

async function wrapGone<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof OperatorApiError && error.status === 404) {
      throw new EntryEndedError("The entry was deleted.", true);
    }
    throw error;
  }
}

/** The entry's tasks in creation order (the first page; a workbench entry has one task per scenario and step it runs). */
export async function entryTasks(client: EntryClient, campaignId: string, signal?: AbortSignal): Promise<TaskView[]> {
  const page = await wrapGone(() => client.listTasks(campaignId, { limit: 500 }, signal));
  return [...page.items].sort((a, b) => a.task_id - b.task_id);
}

/** What a page waits for: the first task of a step in a FEC (any FEC when none is given). */
export interface TaskWanted {
  fecId: string | null;
  step: CampaignStep;
}

function isWanted(task: TaskView, wanted: TaskWanted): boolean {
  return task.step === wanted.step && (wanted.fecId === null || task.fec_id === wanted.fecId);
}

/**
 * The entry's first task of a step in a FEC (any FEC when none is given), once the engine made it. Rejects
 * when the entry ends without one or is deleted.
 */
export async function waitForTask(client: EntryClient, campaignId: string, wanted: TaskWanted, options: EntryFollowOptions = {}): Promise<TaskView> {
  const { signal, pollMs = 1000, sleep = abortableSleep } = options;
  for (;;) {
    checkAborted(signal);
    const found = (await entryTasks(client, campaignId, signal)).find((item) => isWanted(item, wanted));
    if (found) {
      return found;
    }
    const campaign = await wrapGone(() => client.getCampaign(campaignId, signal));
    if (FINAL_CAMPAIGN_STATES.includes(campaign.actual_state)) {
      throw new EntryEndedError(`The entry ended (${campaign.actual_state}) before it started this task.`, false);
    }
    await sleep(pollMs, signal);
  }
}

/**
 * Waits for the tasks of one step in several FECs of one entry with one poll of the task list (a batch
 * entry has a task per scenario). Every waiter rejects when the entry ends without its task.
 */
export function createTaskWaiter(client: EntryClient, campaignId: string, step: CampaignStep, options: EntryFollowOptions = {}) {
  const { signal, pollMs = 1000, sleep = abortableSleep } = options;
  const waiters = new Map<string, { resolve: (view: TaskView) => void; reject: (error: unknown) => void }>();
  let running = false;

  const settle = (tasks: TaskView[]) => {
    for (const [fecId, waiter] of [...waiters]) {
      const found = tasks.find((item) => isWanted(item, { fecId, step }));
      if (found) {
        waiters.delete(fecId);
        waiter.resolve(found);
      }
    }
  };
  const rejectAll = (error: unknown) => {
    for (const waiter of waiters.values()) {
      waiter.reject(error);
    }
    waiters.clear();
  };
  const loop = async () => {
    running = true;
    try {
      while (waiters.size > 0) {
        checkAborted(signal);
        settle(await entryTasks(client, campaignId, signal));
        if (waiters.size === 0) {
          break;
        }
        const campaign = await wrapGone(() => client.getCampaign(campaignId, signal));
        if (FINAL_CAMPAIGN_STATES.includes(campaign.actual_state)) {
          throw new EntryEndedError(`The entry ended (${campaign.actual_state}) before it started this task.`, false);
        }
        await sleep(pollMs, signal);
      }
    } catch (error) {
      rejectAll(error);
    } finally {
      running = false;
    }
  };

  return {
    /** The first task of the step in a FEC. */
    waitFor(fecId: string): Promise<TaskView> {
      const promise = new Promise<TaskView>((resolve, reject) => waiters.set(fecId, { resolve, reject }));
      if (!running) {
        void loop();
      }
      return promise;
    },
  };
}

/** The newest job of a stage in a task (its newest try), null while the engine has not submitted one. */
export function stageJob(detail: Pick<TaskDetail, "jobs">, stage: PipelineStage): TaskJob | null {
  const jobs = detail.jobs.filter((job) => job.stage === stage && job.job_id !== null);
  if (jobs.length === 0) {
    return null;
  }
  return jobs.reduce((newest, job) => (job.try_index >= newest.try_index ? job : newest));
}

/** Whether a task will not change any more. */
export function isTaskFinal(view: Pick<TaskView, "state">): boolean {
  return view.state !== "active";
}

/**
 * Polls a task until `ready` returns a value (a stage's job, a run record), or the task ends
 * without it (null). Each poll's detail goes to `onDetail`.
 */
export async function pollTask<T>(
  client: EntryClient,
  campaignId: string,
  taskId: number,
  ready: (detail: TaskDetail) => T | null,
  options: EntryFollowOptions & { onDetail?: (detail: TaskDetail) => void } = {}
): Promise<{ value: T | null; detail: TaskDetail }> {
  const { signal, pollMs = 1000, sleep = abortableSleep } = options;
  for (;;) {
    checkAborted(signal);
    const detail = await wrapGone(() => client.getTask(campaignId, taskId, signal));
    options.onDetail?.(detail);
    const value = ready(detail);
    if (value !== null || isTaskFinal(detail)) {
      return { value, detail };
    }
    await sleep(pollMs, signal);
  }
}

/**
 * The job id of a stage once the engine submitted it, null when the task ended without one. The id is the newest
 * try's when the poll reads it: a page that follows a job which found no usable result sees the task still active
 * and may wait for the next try (`after`).
 */
export async function waitForStageJob(client: EntryClient, campaignId: string, taskId: number, stage: PipelineStage, options: EntryFollowOptions & { after?: string } = {}) {
  const fresh = (current: TaskDetail) => {
    const jobId = stageJob(current, stage)?.job_id ?? null;
    return jobId !== null && jobId !== options.after ? jobId : null;
  };
  const { value, detail } = await pollTask(client, campaignId, taskId, fresh, options);
  return { jobId: value, detail };
}

/** The task once it ended. */
export async function waitForTaskEnd(client: EntryClient, campaignId: string, taskId: number, options: EntryFollowOptions = {}): Promise<TaskDetail> {
  return (await pollTask(client, campaignId, taskId, () => null, options)).detail;
}

/** What the page says about a task that ended without the output it waited for. */
export function taskEndMessage(detail: Pick<TaskView, "state" | "reason">): string {
  return detail.reason ? `The entry's task ended ${detail.state}: ${detail.reason}` : `The entry's task ended ${detail.state}.`;
}
