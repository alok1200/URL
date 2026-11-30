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
  started: boolean;
  readers: number;
  cleanupTimer?: ReturnType<typeof setTimeout>;
  subscribers: Set<Subscriber>;
  preparedFile?: PreparedFile;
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
        started: false,
        readers: 0,
        subscribers: new Set(),
      };
      this.jobs.set(id, record);
      this.scheduleCleanup(id, record);
    }
    return record;
  }

  start(id: string): boolean {
    const record = this.ensureJob(id);
    if (record.started) return false;
    record.started = true;
    clearTimeout(record.cleanupTimer);
    return true;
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

    for (const sub of record.subscribers) {
      try {
        sub(record.state);
      } catch {
        // Ignore broken subscriber streams
      }
    }

    if (record.state.stage === "ready" || record.state.stage === "error") {
      this.scheduleCleanup(id, record);
    }

    return record.state;
  }

  setPreparedFile(id: string, file: PreparedFile): void {
    const record = this.ensureJob(id);
    record.preparedFile = file;
    this.scheduleCleanup(id, record);
  }

  openPreparedFile(id: string): { file: PreparedFile; release: () => void } | undefined {
    const record = this.jobs.get(id);
    if (!record?.preparedFile) return undefined;

    clearTimeout(record.cleanupTimer);
    record.readers += 1;
    return {
      file: record.preparedFile,
      release: () => {
        record.readers -= 1;
        if (record.readers === 0) this.scheduleCleanup(id, record);
      },
    };
  }

  getState(id: string): ProgressEvent | undefined {
    return this.jobs.get(id)?.state;
  }

  subscribe(id: string, callback: Subscriber): () => void {
    const record = this.ensureJob(id);
    record.subscribers.add(callback);

    return () => {
      record.subscribers.delete(callback);
    };
  }

  private scheduleCleanup(id: string, record: JobRecord): void {
    clearTimeout(record.cleanupTimer);
    record.cleanupTimer = setTimeout(() => {
      if (record.preparedFile) void cleanupPath(record.preparedFile.tempDir);
      this.jobs.delete(id);
    }, JOB_TTL_MS);
    record.cleanupTimer.unref();
  }
}

const globalForJobs = globalThis as typeof globalThis & {
  __umdJobManager?: JobManager;
};

export function getJobManager(): JobManager {
  if (
    !globalForJobs.__umdJobManager ||
    typeof globalForJobs.__umdJobManager.openPreparedFile !== "function"
  ) {
    globalForJobs.__umdJobManager = new JobManager();
  }
  return globalForJobs.__umdJobManager;
}
