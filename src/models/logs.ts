/**
 * Operation log: a small ring buffer of user-visible actions (backup, restore,
 * import/export, unlock, ...) so a failure can be diagnosed after the fact.
 *
 * Rules of thumb:
 * - never store secrets: values of password/token/secret style keys are masked
 * - best effort only: logging must never break the action it describes
 * - capped: the newest MAX_ENTRIES entries survive, older ones are dropped
 */

export type LogLevel = "info" | "warn" | "error";

export type LogScope =
  | "backup"
  | "restore"
  | "import"
  | "export"
  | "webdav"
  | "auth"
  | "local-import"
  | "api"
  | "app";

export type LogEntry = {
  /** Epoch milliseconds. */
  at: number;
  level: LogLevel;
  scope: LogScope;
  /** Short technical summary, English so it is searchable/stable. */
  message: string;
  /** Error text, HTTP status, counts — anything that helps diagnose. */
  detail?: string;
  /** Small key/value context with sensitive values already masked. */
  meta?: Record<string, string>;
};

const STORAGE_KEY = "OperationLogs";
const MAX_ENTRIES = 300;
const MAX_DETAIL_LENGTH = 600;

// Anything that looks like a credential is masked, keys and inline urls alike.
const SENSITIVE_KEY = /pass|passwd|token|secret|key|otp|code|cookie|auth/i;
const INLINE_CREDENTIALS = /(:\/\/[^/\s:@]+:)[^/\s@]+@/g;
const INLINE_SECRET_PARAM = /([?&](?:token|key|secret|password)=)[^&\s]+/gi;

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

function redactText(value: string): string {
  return truncate(
    value
      .replace(INLINE_CREDENTIALS, "$1***@")
      .replace(INLINE_SECRET_PARAM, "$1***"),
    MAX_DETAIL_LENGTH
  );
}

function describeValue(value: unknown): string {
  if (value === null || value === undefined) {
    return "";
  }
  if (value instanceof Error) {
    // The stack repeats the message on its first line; drop that duplicate.
    const stack = (value.stack || "")
      .split("\n")
      .filter((line, index) => index > 0 || !line.includes(value.message))
      .join("\n");
    return redactText(
      `${value.name}: ${value.message}` + (stack ? `\n${stack}` : "")
    );
  }
  if (typeof value === "string") {
    return redactText(value);
  }
  if (typeof value === "object") {
    try {
      return redactText(JSON.stringify(value));
    } catch {
      return String(value);
    }
  }
  return String(value);
}

function sanitizeMeta(
  meta?: Record<string, unknown>
): Record<string, string> | undefined {
  if (!meta) {
    return undefined;
  }
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(meta)) {
    if (value === undefined || value === null || value === "") {
      continue;
    }
    result[key] = SENSITIVE_KEY.test(key)
      ? "***"
      : truncate(describeValue(value), 160);
  }
  return Object.keys(result).length ? result : undefined;
}

export type LogOptions = {
  detail?: unknown;
  meta?: Record<string, unknown>;
};

// Writes are chained so two contexts sharing the storage do not interleave
// read-modify-write cycles within one worker.
let writeChain: Promise<void> = Promise.resolve();
let lastSignature = "";
let lastSignatureAt = 0;

function storageAvailable(): boolean {
  return Boolean(
    typeof chrome !== "undefined" && chrome.storage && chrome.storage.local
  );
}

async function readStored(): Promise<LogEntry[]> {
  if (!storageAvailable()) {
    return [];
  }
  try {
    const stored = await chrome.storage.local.get(STORAGE_KEY);
    const entries = stored?.[STORAGE_KEY];
    return Array.isArray(entries) ? (entries as LogEntry[]) : [];
  } catch (error) {
    console.error("[logs] Unable to read the operation log", error);
    return [];
  }
}

/**
 * Records an operation. Fire and forget: callers never await this, and a
 * logging failure is swallowed instead of breaking the action.
 */
export function logEvent(
  level: LogLevel,
  scope: LogScope,
  message: string,
  options: LogOptions = {}
): void {
  const signature = `${level}|${scope}|${message}`;
  const now = Date.now();
  // Guard against a retry loop writing the same line hundreds of times.
  if (signature === lastSignature && now - lastSignatureAt < 800) {
    return;
  }
  lastSignature = signature;
  lastSignatureAt = now;

  const entry: LogEntry = {
    at: now,
    level,
    scope,
    message: truncate(message, 160),
  };
  const detail =
    options.detail === undefined ? "" : describeValue(options.detail);
  if (detail) {
    entry.detail = detail;
  }
  const meta = sanitizeMeta(options.meta);
  if (meta) {
    entry.meta = meta;
  }

  console.info(`[${scope}] ${message}`, entry.detail || "", meta || "");

  if (!storageAvailable()) {
    return;
  }
  writeChain = writeChain
    .then(async () => {
      const entries = await readStored();
      entries.unshift(entry);
      await chrome.storage.local.set({
        [STORAGE_KEY]: entries.slice(0, MAX_ENTRIES),
      });
    })
    .catch((error) => {
      console.error("[logs] Unable to persist the operation log", error);
    });
}

/** Waits for pending writes; only tests and the UI need this. */
export async function flushLogs(): Promise<void> {
  await writeChain;
}

/** Newest first. */
export async function readLogs(): Promise<LogEntry[]> {
  return readStored();
}

export async function clearLogs(): Promise<void> {
  if (!storageAvailable()) {
    return;
  }
  lastSignature = "";
  lastSignatureAt = 0;
  await chrome.storage.local.remove(STORAGE_KEY);
}

export function formatLogs(entries: LogEntry[]): string {
  return entries
    .map((entry) => {
      const time = new Date(entry.at).toISOString();
      const meta = entry.meta
        ? " " +
          Object.entries(entry.meta)
            .map(([key, value]) => `${key}=${value}`)
            .join(" ")
        : "";
      const detail = entry.detail ? `\n    ${entry.detail}` : "";
      return `${time} [${entry.level}] ${entry.scope}: ${entry.message}${meta}${detail}`;
    })
    .join("\n");
}

export const LOG_LIMITS = {
  maxEntries: MAX_ENTRIES,
  maxDetailLength: MAX_DETAIL_LENGTH,
};
