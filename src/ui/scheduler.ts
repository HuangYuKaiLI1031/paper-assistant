import { TaskTier } from "./tokenOptimizer.js";

export type ScheduledTaskKind =
  | "translate"
  | "suggest"
  | "full-review"
  | "review-item-iterate"
  | "review-batch-iterate"
  | "review-followup"
  | "compile"
  | "diff"
  | "session-compact"
  | "illustrator-edit"
  | "batch-annotate-suggest"
  | "ideation-turn";

export type ScheduledTaskStatus = "queued" | "running" | "completed" | "failed" | "cancelled";

export interface ScheduledTaskInfo<T = unknown> {
  id: string;
  kind: ScheduledTaskKind;
  title: string;
  workspaceId: string;
  workspaceName: string;
  tier?: TaskTier;
  agent?: string;
  modelLabel?: string;
  sessionId?: string;
  status: ScheduledTaskStatus;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  promptTokens?: number;
  completionTokens?: number;
  savedTokens?: number;
  cached?: boolean;
  error?: string;
  result?: T;
}

interface InternalTaskRecord<T = unknown> {
  info: ScheduledTaskInfo<T>;
  abortController: AbortController;
  promise: Promise<T>;
  dedupKey?: string;
}

/**
 * Central Task & Session Concurrency Scheduler:
 * 1. Tracks all queued/running/recent tasks across workspaces so switching papers or refreshing never loses progress.
 * 2. Coalesces identical concurrent in-flight requests (`dedupKey`) so double-clicks never burn 2x tokens.
 * 3. Provides per-`sessionId` async mutex locks (`acquireSessionLock`) so two parallel requests targeting the same
 *    Orca chat session serialize cleanly instead of interleaving prompts and stealing replies.
 * 4. Supports `AbortSignal` task cancellation (`cancelTask`).
 */
class WorkbenchTaskScheduler {
  private tasks = new Map<string, InternalTaskRecord<unknown>>();
  private inFlightByKey = new Map<string, InternalTaskRecord<unknown>>();
  private sessionLocks = new Map<string, Promise<void>>();
  private readonly maxHistory = 60;

  private makeTaskId(kind: ScheduledTaskKind): string {
    return `tsk-${kind}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  }

  private pruneHistory(): void {
    if (this.tasks.size <= this.maxHistory) return;
    const finished = [...this.tasks.values()]
      .filter((t) => t.info.status !== "running" && t.info.status !== "queued")
      .sort((a, b) => (a.info.finishedAt ?? a.info.createdAt) - (b.info.finishedAt ?? b.info.createdAt));
    const toRemove = this.tasks.size - this.maxHistory;
    for (let i = 0; i < toRemove && i < finished.length; i++) {
      this.tasks.delete(finished[i].info.id);
    }
  }

  /**
   * Acquires an exclusive FIFO lock for an Orca session ID, respecting AbortSignal while queued.
   */
  async acquireSessionLock(sessionId: string, signal?: AbortSignal): Promise<() => void> {
    const cleanId = sessionId.replace(/^orca_session_id:/, "");
    if (!cleanId) return () => {};

    if (signal?.aborted) {
      throw new Error("任务已取消");
    }

    const prev = this.sessionLocks.get(cleanId) ?? Promise.resolve();
    let releaseFn!: () => void;
    const currentGate = new Promise<void>((resolve) => {
      releaseFn = resolve;
    });
    const chained = prev.then(
      () => currentGate,
      () => currentGate,
    );
    this.sessionLocks.set(cleanId, chained);

    // Even if this waiter is cancelled, successors must still wait for its predecessor.
    void chained.then(() => {
      if (this.sessionLocks.get(cleanId) === chained) this.sessionLocks.delete(cleanId);
    });
    let onAbort: (() => void) | undefined;
    try {
      if (signal) {
        await Promise.race([
          prev,
          new Promise<never>((_, reject) => {
            onAbort = () => reject(new Error("任务在排队期间已取消"));
            signal.addEventListener("abort", onAbort, { once: true });
          }),
        ]);
        signal.throwIfAborted();
      } else await prev;
    } catch (err) {
      releaseFn();
      throw err;
    } finally {
      if (onAbort) signal?.removeEventListener("abort", onAbort);
    }

    let released = false;
    return () => {
      if (released) return;
      released = true;
      releaseFn();
      if (this.sessionLocks.get(cleanId) === chained) {
        this.sessionLocks.delete(cleanId);
      }
    };
  }

  isSessionLocked(sessionId: string): boolean {
    const cleanId = sessionId.replace(/^orca_session_id:/, "");
    return this.sessionLocks.has(cleanId);
  }

  enqueue<T>(params: {
    kind: ScheduledTaskKind;
    title: string;
    workspaceId: string;
    workspaceName: string;
    tier?: TaskTier;
    dedupKey?: string;
    runner: (ctx: {
      signal: AbortSignal;
      updateMeta: (patch: Partial<Omit<ScheduledTaskInfo<unknown>, "result">>) => void;
      acquireSessionLock: (sessionId: string) => Promise<() => void>;
    }) => Promise<T>;
  }): { task: ScheduledTaskInfo<T>; promise: Promise<T>; coalesced: boolean } {
    if (params.dedupKey) {
      params = { ...params, dedupKey: JSON.stringify([params.workspaceId, params.kind, params.dedupKey]) };
    }
    if (params.dedupKey) {
      const existing = this.inFlightByKey.get(params.dedupKey) as InternalTaskRecord<T> | undefined;
      if (existing && (existing.info.status === "queued" || existing.info.status === "running")) {
        return { task: existing.info, promise: existing.promise, coalesced: true };
      }
    }

    const id = this.makeTaskId(params.kind);
    const abortController = new AbortController();
    const info: ScheduledTaskInfo<T> = {
      id,
      kind: params.kind,
      title: params.title,
      workspaceId: params.workspaceId,
      workspaceName: params.workspaceName,
      tier: params.tier,
      status: "queued",
      createdAt: Date.now(),
    };

    const updateMeta = (patch: Partial<ScheduledTaskInfo<T>>) => {
      Object.assign(info, patch);
    };

    const promise = (async () => {
      if (abortController.signal.aborted) {
        info.status = "cancelled";
        info.finishedAt = Date.now();
        throw new Error("任务已取消");
      }
      info.status = "running";
      info.startedAt = Date.now();

      try {
        const result = await params.runner({
          signal: abortController.signal,
          updateMeta,
          acquireSessionLock: (sid: string) => this.acquireSessionLock(sid, abortController.signal),
        });
        if (abortController.signal.aborted) {
          info.status = "cancelled";
          info.finishedAt = Date.now();
          throw new Error("任务已取消");
        }
        const outcome = result as {
          success?: boolean;
          ok?: boolean;
          errors?: string[];
          error?: string;
        } | null;
        if (outcome?.success === false || outcome?.ok === false) {
          info.status = "failed";
          info.error = outcome.error || outcome.errors?.[0] || "任务执行失败";
        } else info.status = "completed";
        info.result = result;
        info.finishedAt = Date.now();
        return result;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (abortController.signal.aborted || /已取消|abort/i.test(msg)) {
          info.status = "cancelled";
          info.error = "已取消";
        } else {
          info.status = "failed";
          info.error = msg;
        }
        info.finishedAt = Date.now();
        throw err;
      } finally {
        if (params.dedupKey && this.inFlightByKey.get(params.dedupKey)?.info.id === id) {
          this.inFlightByKey.delete(params.dedupKey);
        }
        this.pruneHistory();
      }
    })();

    // Prevent unhandled rejection noise when task runs asynchronously in background
    promise.catch(() => {});

    const record: InternalTaskRecord<T> = {
      info,
      abortController,
      promise,
      dedupKey: params.dedupKey,
    };
    this.tasks.set(id, record as InternalTaskRecord<unknown>);
    if (params.dedupKey) {
      this.inFlightByKey.set(params.dedupKey, record as InternalTaskRecord<unknown>);
    }

    return { task: info, promise, coalesced: false };
  }

  getTask(taskId: string): ScheduledTaskInfo | null {
    const rec = this.tasks.get(taskId);
    return rec ? rec.info : null;
  }

  listTasks(options?: { workspaceId?: string; includeResult?: boolean }): ScheduledTaskInfo[] {
    const all = [...this.tasks.values()]
      .map((r) => {
        if (options?.includeResult) return r.info;
        const { result: _omit, ...light } = r.info;
        return light;
      })
      .filter((t) => (options?.workspaceId ? t.workspaceId === options.workspaceId : true))
      .sort((a, b) => b.createdAt - a.createdAt);
    return all;
  }

  cancelTask(taskId: string): boolean {
    const rec = this.tasks.get(taskId);
    if (!rec) return false;
    if (rec.info.status === "queued" || rec.info.status === "running") {
      rec.info.status = "cancelled";
      rec.info.error = "用户手动取消";
      rec.info.finishedAt = Date.now();
      rec.abortController.abort();
      if (rec.dedupKey && this.inFlightByKey.get(rec.dedupKey) === rec) {
        this.inFlightByKey.delete(rec.dedupKey);
      }
      return true;
    }
    return false;
  }

  clearFinishedTasks(workspaceId?: string): number {
    let removed = 0;
    for (const [id, rec] of this.tasks.entries()) {
      if (workspaceId && rec.info.workspaceId !== workspaceId) continue;
      if (rec.info.status !== "queued" && rec.info.status !== "running") {
        this.tasks.delete(id);
        removed++;
      }
    }
    return removed;
  }
}

export const taskScheduler = new WorkbenchTaskScheduler();
