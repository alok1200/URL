import { cleanupPath } from "./cleanup";

export type JobStage =
  | "fetching"
  | "downloading"
  | "merging"
  | "converting"
  | "zipping"
  | "ready"
  | "error";

export interface ProgressEvent {
  id: string;
  stage: JobStage;
  percent: number;
  speed: string | null;
  eta: string | null;
  currentItem?: number;
  totalItems?: number;
  error?: string;
}

export interface PreparedFile {
  filePath: string;
  tempDir: string;
  filename: string;
  contentType: string;
  size: number;
}

type Subscriber = (event: ProgressEvent) => void;

interface JobRecord {
  state: ProgressEvent;
  updatedAt: number;
  subscribers: Set<Subscriber>;
  preparedFile?: PreparedFile;
  claimed?: boolean;
}

const JOB_TTL_MS = 10 * 60 * 1000; // 10 minutes to claim large playlist downloads

class JobManager {
  private readonly jobs = new Map<string, JobRecord>();

  private ensureJob(id: string): JobRecord {
    let record = this.jobs.get(id);
    if (!record) {
      record = {
        state: {
          id,
          stage: "fetching",
          percent: 0,
          speed: null,
          eta: null,
        },
        updatedAt: Date.now(),
        subscribers: new Set(),
      };
      this.jobs.set(id, record);
    }
    return record;
  }

  update(
    id: string,
    patch: Partial<Omit<ProgressEvent, "id">>,
  ): ProgressEvent {
    const record = this.ensureJob(id);
    record.state = {
      ...record.state,
      ...patch,
      id,
    };
    record.updatedAt = Date.now();

    for (const sub of record.subscribers) {
      try {
        sub(record.state);
      } catch {
        // Ignore broken subscriber streams
      }
    }

    if (record.state.stage === "ready" || record.state.stage === "error") {
      this.scheduleCleanup(id);
    }

    return record.state;
  }

  setPreparedFile(id: string, file: PreparedFile): void {
    const record = this.ensureJob(id);
    record.preparedFile = file;
    record.claimed = false;
    record.updatedAt = Date.now();
    this.scheduleCleanup(id);
  }

  /**
   * Retrieves a prepared file without deleting it immediately, because iOS Safari
   * and mobile download managers issue multiple GET / Range requests for the same URL.
   * Cleanup happens automatically via the job TTL timer.
   */
  getPreparedFile(id: string): PreparedFile | undefined {
    const record = this.jobs.get(id);
    if (!record?.preparedFile) {
      return undefined;
    }
    record.updatedAt = Date.now();
    this.scheduleCleanup(id);
    return record.preparedFile;
  }

  claimPreparedFile(id: string): PreparedFile | undefined {
    return this.getPreparedFile(id);
  }

  hasActiveJobs(): boolean {
    for (const rec of this.jobs.values()) {
      if (rec.state.stage !== "ready" && rec.state.stage !== "error") {
        return true;
      }
    }
    return false;
  }

  getState(id: string): ProgressEvent | undefined {
    return this.jobs.get(id)?.state;
  }

  subscribe(id: string, callback: Subscriber): () => void {
    const record = this.ensureJob(id);
    record.subscribers.add(callback);

    callback(record.state);

    return () => {
      record.subscribers.delete(callback);
    };
  }

  private scheduleCleanup(id: string): void {
    const timer = setTimeout(() => {
      const record = this.jobs.get(id);
      if (record && Date.now() - record.updatedAt >= JOB_TTL_MS - 1000) {
        if (record.preparedFile) {
          void cleanupPath(record.preparedFile.tempDir);
        }
        this.jobs.delete(id);
      }
    }, JOB_TTL_MS);

    if (typeof timer.unref === "function") {
      timer.unref();
    }
  }
}

const globalForJobs = globalThis as typeof globalThis & {
  __umdJobManager?: JobManager;
};

export function getJobManager(): JobManager {
  if (
    !globalForJobs.__umdJobManager ||
    typeof globalForJobs.__umdJobManager.getPreparedFile !== "function" ||
    typeof globalForJobs.__umdJobManager.hasActiveJobs !== "function"
  ) {
    globalForJobs.__umdJobManager = new JobManager();
  }
  return globalForJobs.__umdJobManager;
}
