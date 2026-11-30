import { Encryption } from "./encryption";
import { MAX_BACKUP_CONTENT_BYTES } from "./import-limits";
import { logEvent } from "./logs";
import { EntryStorage } from "./storage";
import { UserSettings } from "./settings";

export type WebDAVConfig = {
  url: string;
  username: string;
  password: string;
  encrypted: boolean;
};

export type WebDAVFile = {
  name: string;
  displayName: string;
  size?: number;
  lastModified?: string;
};

function pickHeader(headers: string, name: string): string {
  const match = new RegExp(`^${name}:\\s*(.+)$`, "im").exec(headers || "");
  return match ? match[1].trim() : "";
}

/** Strips embedded credentials before a URL is written to the log. */
function redactUrl(url: string): string {
  return url.replace(/(:\/\/[^/\s:@]+:)[^/\s@]+@/, "$1***@");
}

type WebDAVResponse = {
  status: number;
  statusText: string;
  headers: string;
  responseText: string;
};

export type WebDAVTransferOptions = {
  signal?: AbortSignal;
  onDownloadProgress?: (loadedBytes: number, totalBytes?: number) => void;
};

type WebDAVRequestOptions = WebDAVTransferOptions & {
  maxResponseBytes?: number;
  preferDirect?: boolean;
  timeout?: number;
};

export const WEBDAV_CONTROL_TIMEOUT_MS = 15000;
export const WEBDAV_TRANSFER_TIMEOUT_MS = 5 * 60 * 1000;

export const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Day ordinal for the backup schedule, aligned to the **local** calendar day
 * (UTC midnight would put the boundary at 08:00 in UTC+8).
 */
export function getClientDay(now = Date.now()): number {
  const date = new Date(now);
  return Math.floor(
    (date.getTime() - date.getTimezoneOffset() * 60000) / DAY_MS
  );
}

/** True when the server answered with an HTTP status we already logged in detail. */
export function isWebDAVStatusError(error: unknown): boolean {
  return error instanceof Error && error.name === "WebDAVStatusError";
}

/** Coerces a stored `webdavLastBackupTime` into a day ordinal (>= 0). */
export function normalizeBackupDay(value: unknown): number {
  const day = Math.floor(Number(value));
  return Number.isFinite(day) && day > 0 ? day : 0;
}

export function backupDayToMs(value: unknown): number {
  const day = normalizeBackupDay(value);
  if (day <= 0) {
    return 0;
  }
  return day * DAY_MS + new Date().getTimezoneOffset() * 60000;
}

/**
 * Hour of day (0-23) the upload may start; -1 means "as soon as it is due".
 */
export function normalizeBackupHour(value: unknown): number {
  const hour = Math.floor(Number(value));
  if (!Number.isFinite(hour) || hour < 0) {
    return -1;
  }
  return Math.min(hour, 23);
}

/** True once the local clock has reached the configured hour. */
export function isBackupHourReached(
  targetHour: number,
  now = new Date()
): boolean {
  return targetHour < 0 || now.getHours() >= targetHour;
}

export const DEFAULT_BACKUP_INTERVAL_DAYS = 7;

/** Clamp a user supplied interval; 0 / garbage falls back to the default. */
export function normalizeBackupIntervalDays(value: unknown): number {
  const days = Math.floor(Number(value));
  if (!Number.isFinite(days) || days < 1) {
    return DEFAULT_BACKUP_INTERVAL_DAYS;
  }
  return Math.min(days, 365);
}

export function isWebDAVBackupDue(
  currentDay: number,
  lastBackupDay: number,
  intervalDays = DEFAULT_BACKUP_INTERVAL_DAYS
) {
  const delta =
    normalizeBackupDay(currentDay) - normalizeBackupDay(lastBackupDay);
  return delta < 0 || delta >= intervalDays;
}

function getBaseUrl(url: string) {
  return url.replace(/\/+$/, "");
}

export function getWebDAVOrigin(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}/*`;
  } catch (error) {
    console.error(error);
    return "";
  }
}

function hasSessionFetchSupport() {
  return typeof fetch === "function";
}

async function runtimeSendMessage<T>(message: unknown): Promise<T> {
  if (typeof chrome.runtime.sendMessage !== "function") {
    return Promise.reject(
      new Error("Runtime messaging is not available in this context.")
    );
  }

  return new Promise<T>((resolve, reject) => {
    try {
      chrome.runtime.sendMessage(message, (response) => {
        if (chrome.runtime.lastError) {
          // Silently reject - caller will handle by using directFetch
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        resolve(response as T);
      });
    } catch (error) {
      reject(error as Error);
    }
  });
}

async function directFetch(
  method: string,
  url: string,
  headers: Record<string, string>,
  body?: string,
  options: WebDAVRequestOptions = {}
): Promise<WebDAVResponse> {
  if (!hasSessionFetchSupport()) {
    throw new Error("Fetch is not available.");
  }

  const controller = new AbortController();
  const timeout = options.timeout || WEBDAV_CONTROL_TIMEOUT_MS;
  const timeoutId = setTimeout(() => controller.abort(), timeout);
  const abortFromCaller = () => controller.abort();
  if (options.signal?.aborted) {
    controller.abort();
  } else {
    options.signal?.addEventListener("abort", abortFromCaller, { once: true });
  }

  try {
    const response = await fetch(url, {
      method,
      headers,
      body,
      signal: controller.signal,
    });

    const responseText = await readWebDAVResponseText(response, {
      maxBytes: options.maxResponseBytes,
      onProgress: options.onDownloadProgress,
      signal: controller.signal,
    });
    const headerLines: string[] = [];
    response.headers.forEach((value, key) => {
      headerLines.push(`${key}: ${value}`);
    });

    const result = {
      status: response.status,
      statusText: response.statusText,
      headers: headerLines.join("\r\n"),
      responseText,
    };
    return result;
  } catch (error) {
    if (options.signal?.aborted) {
      throw new Error("cancelled");
    }
    if (error instanceof DOMException && error.name === "AbortError") {
      throw new Error("webdavTimeout");
    }
    throw error;
  } finally {
    clearTimeout(timeoutId);
    options.signal?.removeEventListener("abort", abortFromCaller);
  }
}

export async function readWebDAVResponseText(
  response: Response,
  options: {
    maxBytes?: number;
    onProgress?: (loadedBytes: number, totalBytes?: number) => void;
    signal?: AbortSignal;
  } = {}
) {
  const contentLength = Number(response.headers.get("content-length") || 0);
  if (options.maxBytes && contentLength > options.maxBytes) {
    throw new Error("backupContentTooLarge");
  }

  if (!response.body) {
    const responseText = await response.text();
    const responseBytes = new Blob([responseText]).size;
    if (options.maxBytes && responseBytes > options.maxBytes) {
      throw new Error("backupContentTooLarge");
    }
    options.onProgress?.(responseBytes, contentLength || responseBytes);
    return responseText;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let loadedBytes = 0;
  let readComplete = false;

  try {
    while (!readComplete) {
      if (options.signal?.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      const result = await reader.read();
      if (result.done) {
        readComplete = true;
        continue;
      }
      if (!result.value) {
        continue;
      }
      loadedBytes += result.value.byteLength;
      if (options.maxBytes && loadedBytes > options.maxBytes) {
        await reader.cancel();
        throw new Error("backupContentTooLarge");
      }
      chunks.push(decoder.decode(result.value, { stream: true }));
      options.onProgress?.(
        loadedBytes,
        contentLength > 0 ? contentLength : undefined
      );
    }
    chunks.push(decoder.decode());
    options.onProgress?.(
      loadedBytes,
      contentLength > 0 ? contentLength : loadedBytes
    );
    return chunks.join("");
  } finally {
    reader.releaseLock();
  }
}

export function encodeBasicAuth(username: string, password: string): string {
  const bytes = new TextEncoder().encode(`${username}:${password}`);
  let binary = "";
  for (let index = 0; index < bytes.length; index++) {
    binary += String.fromCharCode(bytes[index]);
  }
  return btoa(binary);
}

export function isAuthenticatorBackupFileName(fileName: string): boolean {
  const baseName = fileName.split("/").pop() || "";
  return /^authenticator-.+\.json$/i.test(baseName);
}

export function extractWebDAVRelativePath(
  rawHref: string,
  baseUrl: string
): string {
  let pathname = rawHref.trim();
  if (!pathname) {
    return "";
  }
  try {
    pathname = new URL(pathname, baseUrl).pathname;
  } catch {
    // Keep raw path when server sends a non-URL relative string.
  }
  let decoded = pathname;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    // Preserve undecodable percent sequences rather than aborting listing.
  }
  let basePath = "/";
  try {
    const rawBasePath = new URL(baseUrl).pathname;
    try {
      basePath = decodeURIComponent(rawBasePath);
    } catch {
      basePath = rawBasePath;
    }
  } catch {
    basePath = "/";
  }
  const normalizedBase = basePath.replace(/\/+$/, "");
  let filePath = decoded;
  if (
    normalizedBase &&
    (filePath === normalizedBase || filePath.startsWith(`${normalizedBase}/`))
  ) {
    filePath = filePath.substring(normalizedBase.length);
  }
  return filePath.replace(/^\/+/, "");
}

async function sendWebDAVRequest(
  method: string,
  url: string,
  username: string,
  password: string,
  body?: string,
  additionalHeaders?: Record<string, string>,
  options: WebDAVRequestOptions = {}
): Promise<WebDAVResponse> {
  const credentials = encodeBasicAuth(username, password);
  const headers: Record<string, string> = {
    Authorization: `Basic ${credentials}`,
    ...additionalHeaders,
  };

  const message = {
    action: "webdavRequest",
    method,
    url,
    headers,
    body,
    timeout: options.timeout || WEBDAV_CONTROL_TIMEOUT_MS,
  };

  if (options.preferDirect) {
    return directFetch(method, url, headers, body, options);
  }

  try {
    const response = await runtimeSendMessage<WebDAVResponse>(message);
    return response;
  } catch (error) {
    return await directFetch(method, url, headers, body, options);
  }
}

export async function getWebDAVConfig(): Promise<WebDAVConfig> {
  await UserSettings.updateItems();
  return {
    url: UserSettings.items.webdavUrl || "",
    username: UserSettings.items.webdavUsername || "",
    password: UserSettings.items.webdavPassword || "",
    encrypted:
      UserSettings.items.webdavEncrypted === undefined
        ? true
        : UserSettings.items.webdavEncrypted === true,
  };
}

export async function saveWebDAVConfig(config: WebDAVConfig) {
  await UserSettings.updateItems();
  UserSettings.items.webdavUrl = config.url;
  UserSettings.items.webdavUsername = config.username;
  UserSettings.items.webdavPassword = config.password;
  UserSettings.items.webdavEncrypted = config.encrypted;
  await UserSettings.commitItems();
}

export async function clearWebDAVConfig() {
  await UserSettings.updateItems();
  delete UserSettings.items.webdavUrl;
  delete UserSettings.items.webdavUsername;
  delete UserSettings.items.webdavPassword;
  delete UserSettings.items.webdavEncrypted;
  await UserSettings.commitItems();
}

export async function testWebDAVConnection(): Promise<boolean> {
  const config = await getWebDAVConfig();
  if (!config.url || !config.username || !config.password) {
    throw new Error("Missing WebDAV configuration.");
  }
  const url = getBaseUrl(config.url);

  const response = await sendWebDAVRequest(
    "OPTIONS",
    url,
    config.username,
    config.password
  );

  if (response.status >= 200 && response.status < 300) {
    return true;
  }

  if (response.status === 405 || response.status === 403) {
    const propfindResponse = await sendWebDAVRequest(
      "PROPFIND",
      url,
      config.username,
      config.password,
      `<?xml version="1.0" encoding="UTF-8" ?>
      <d:propfind xmlns:d="DAV:">
        <d:prop>
          <d:displayname />
        </d:prop>
      </d:propfind>`,
      {
        Depth: "0",
        "Content-Type": "text/xml",
      }
    );
    return propfindResponse.status === 207 || propfindResponse.status === 200;
  }

  return false;
}

export async function uploadWebDAVBackup(
  encryption: Encryption,
  encryptedBackup: boolean,
  options: WebDAVTransferOptions = {}
): Promise<boolean> {
  const config = await getWebDAVConfig();
  if (!config.url || !config.username || !config.password) {
    throw new Error("Missing WebDAV configuration.");
  }
  if (encryptedBackup && !encryption.getEncryptionStatus()) {
    throw new Error("encryptionRequired");
  }

  const exportData = await EntryStorage.backupGetExport(
    encryption,
    encryptedBackup
  );
  const backup = JSON.stringify(exportData, null, 2);
  if (new Blob([backup]).size > MAX_BACKUP_CONTENT_BYTES) {
    throw new Error("backupContentTooLarge");
  }
  const now = new Date();
  const fileName = buildWebDAVBackupFileName(now, encryptedBackup);
  const baseUrl = getBaseUrl(config.url);
  const uploadUrl = buildWebDAVFileUrl(baseUrl, fileName);

  // Retry logic for handling 423 (Locked) status
  const maxRetries = 3;
  let folderRepairTried = false;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    if (options.signal?.aborted) {
      throw new Error("cancelled");
    }
    try {
      const response = await sendWebDAVRequest(
        "PUT",
        uploadUrl,
        config.username,
        config.password,
        backup,
        {
          "Content-Type": "application/json",
        },
        {
          preferDirect: true,
          signal: options.signal,
          timeout: WEBDAV_TRANSFER_TIMEOUT_MS,
        }
      );

      if (
        response.status === 200 ||
        response.status === 201 ||
        response.status === 204
      ) {
        return true;
      }

      // Handle 423 Locked error with retry
      if (response.status === 423 && attempt < maxRetries) {
        console.log(
          `[WebDAV] Upload locked (423), retrying (${attempt}/${maxRetries})...`
        );
        // Wait before retry (exponential backoff)
        await waitForWebDAVRetry(1000 * attempt, options.signal);
        continue;
      }

      if (
        !folderRepairTried &&
        (response.status === 404 ||
          response.status === 409 ||
          response.status >= 500)
      ) {
        folderRepairTried = true;
        const created = await ensureWebDAVDirectory(baseUrl, config, options);
        logEvent(
          created ? "info" : "warn",
          "webdav",
          created
            ? "Created the WebDAV backup folder before retrying"
            : "Could not create the WebDAV backup folder",
          { meta: { url: redactUrl(baseUrl), status: response.status } }
        );
        continue;
      }

      if (
        !folderRepairTried &&
        (response.status === 404 ||
          response.status === 409 ||
          response.status >= 500)
      ) {
        folderRepairTried = true;
        const created = await ensureWebDAVDirectory(baseUrl, config, options);
        logEvent(
          created ? "info" : "warn",
          "webdav",
          created
            ? "Created the WebDAV backup folder before retrying"
            : "Could not create the WebDAV backup folder",
          { meta: { url: redactUrl(baseUrl), status: response.status } }
        );
        continue;
      }

      const body = (response.responseText || "").slice(0, 200);
      const server = pickHeader(response.headers, "server");
      const contentType = pickHeader(response.headers, "content-type");
      console.error(
        `[WebDAV] Upload failed: PUT ${redactUrl(uploadUrl)} -> ` +
          `${response.status} ${response.statusText}`,
        server,
        body
      );
      logEvent("error", "webdav", "WebDAV upload rejected", {
        meta: {
          method: "PUT",
          url: redactUrl(uploadUrl),
          status: response.status,
          server,
          contentType,
          bytes: backup.length,
        },
      });
      // Throw instead of returning false so callers can log the real reason,
      // and mark it so the retry loop does not hammer a deterministic failure.
      const error = new Error(
        `webdavStatus:${response.status} ${response.statusText} @ ${redactUrl(
          uploadUrl
        )}` + (body ? `\n${body}` : "")
      );
      error.name = "WebDAVStatusError";
      throw error;
    } catch (error) {
      if (
        options.signal?.aborted ||
        (error instanceof Error && error.message === "cancelled")
      ) {
        throw new Error("cancelled");
      }
      if (error instanceof Error && error.name === "WebDAVStatusError") {
        // 4xx/5xx will not change by retrying.
        throw error;
      }
      if (attempt < maxRetries) {
        console.log(
          `[WebDAV] Upload error, retrying (${attempt}/${maxRetries})...`,
          error
        );
        await waitForWebDAVRetry(1000 * attempt, options.signal);
        continue;
      }
      throw error;
    }
  }

  return false;
}

function waitForWebDAVRetry(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("cancelled"));
      return;
    }
    // `window` does not exist in the MV3 service worker; the bare timers do.
    const timeoutId = setTimeout(() => {
      signal?.removeEventListener("abort", handleAbort);
      resolve();
    }, ms);
    const handleAbort = () => {
      clearTimeout(timeoutId);
      reject(new Error("cancelled"));
    };
    signal?.addEventListener("abort", handleAbort, { once: true });
  });
}

type WebDAVMultistatusEntry = {
  href: string;
  displayName?: string;
  size?: string;
  lastModified?: string;
};

function decodeXmlEntities(value: string): string {
  const named: Record<string, string> = {
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
    amp: "&",
  };
  return value.replace(
    /&(#x[0-9a-f]+|#\d+|lt|gt|quot|apos|amp);/gi,
    (match, entity: string) => {
      if (entity[0] === "#") {
        const isHex = entity[1] === "x" || entity[1] === "X";
        const codePoint = parseInt(
          entity.slice(isHex ? 2 : 1),
          isHex ? 16 : 10
        );
        if (
          Number.isFinite(codePoint) &&
          codePoint >= 0 &&
          codePoint <= 0x10ffff
        ) {
          return String.fromCodePoint(codePoint);
        }
        return match;
      }
      return named[entity.toLowerCase()] ?? match;
    }
  );
}

function multistatusTagText(block: string, tag: string): string | undefined {
  // WebDAV responses use prefixes (`<d:href>`), so the prefix is optional.
  const pattern = new RegExp(
    `<(?:[\\w.-]+:)?${tag}\\b[^>]*>([\\s\\S]*?)</(?:[\\w.-]+:)?${tag}>`,
    "i"
  );
  const match = pattern.exec(block);
  if (!match) {
    return undefined;
  }
  const text = decodeXmlEntities(match[1].replace(/<[^>]*>/g, "")).trim();
  return text || undefined;
}

function isOkPropstatStatus(statusText?: string): boolean {
  return !statusText || /\b200\b/.test(statusText);
}

/** Fallback used in the service worker, where DOMParser does not exist. */
function parseMultistatusFallback(xml: string): WebDAVMultistatusEntry[] {
  const blocks =
    xml.match(/<([\w.-]+:)?response\b[\s\S]*?<\/\1?response>/gi) || [];
  return blocks.map((block) => {
    const propstats =
      block.match(/<([\w.-]+:)?propstat\b[\s\S]*?<\/\1?propstat>/gi) || [];
    const okPropstats = propstats.filter((ps) =>
      isOkPropstatStatus(multistatusTagText(ps, "status"))
    );
    const searchBlocks = okPropstats.length ? okPropstats : [block];
    const findTag = (tag: string): string | undefined => {
      for (const candidate of searchBlocks) {
        const value = multistatusTagText(candidate, tag);
        if (value !== undefined) {
          return value;
        }
      }
      return undefined;
    };
    return {
      href: multistatusTagText(block, "href") || "",
      displayName: findTag("displayname"),
      size: findTag("getcontentlength"),
      lastModified: findTag("getlastmodified"),
    };
  });
}

export function parseMultistatus(xml: string): WebDAVMultistatusEntry[] {
  const Parser = (globalThis as { DOMParser?: typeof DOMParser }).DOMParser;
  if (typeof Parser !== "function") {
    return parseMultistatusFallback(xml);
  }
  const doc = new Parser().parseFromString(xml, "text/xml");
  return Array.from(doc.getElementsByTagNameNS("*", "response")).map((node) => {
    const text = (element?: Element | null) =>
      element?.textContent?.trim() || undefined;
    const propstats = Array.from(node.getElementsByTagNameNS("*", "propstat"));
    const okProps = propstats
      .filter((ps) =>
        isOkPropstatStatus(text(ps.getElementsByTagNameNS("*", "status")[0]))
      )
      .map((ps) => ps.getElementsByTagNameNS("*", "prop")[0])
      .filter((prop): prop is Element => Boolean(prop));
    const props = okProps.length
      ? okProps
      : Array.from(node.getElementsByTagNameNS("*", "prop"));
    const findPropText = (tag: string): string | undefined => {
      for (const prop of props) {
        const value = text(prop.getElementsByTagNameNS("*", tag)[0]);
        if (value !== undefined) {
          return value;
        }
      }
      return undefined;
    };
    return {
      href: text(node.getElementsByTagNameNS("*", "href")[0]) || "",
      displayName: findPropText("displayname"),
      size: findPropText("getcontentlength"),
      lastModified: findPropText("getlastmodified"),
    };
  });
}

export async function listWebDAVBackups(): Promise<WebDAVFile[]> {
  const config = await getWebDAVConfig();
  if (!config.url || !config.username || !config.password) {
    throw new Error("Missing WebDAV configuration.");
  }

  const baseUrl = getBaseUrl(config.url);

  const response = await sendWebDAVRequest(
    "PROPFIND",
    baseUrl + "/",
    config.username,
    config.password,
    `<?xml version="1.0" encoding="utf-8" ?>
    <d:propfind xmlns:d="DAV:">
      <d:prop>
        <d:displayname />
        <d:getlastmodified />
        <d:getcontentlength />
      </d:prop>
    </d:propfind>`,
    {
      Depth: "1",
      "Content-Type": "text/xml",
      "Cache-Control": "no-cache, no-store, must-revalidate",
      Pragma: "no-cache",
      Expires: "0",
    }
  );

  if (response.status !== 207 && response.status !== 200) {
    throw new Error(response.statusText || "Failed to fetch file list.");
  }

  const files: WebDAVFile[] = [];

  parseMultistatus(response.responseText).forEach((entry) => {
    if (!entry.href) {
      return;
    }
    const filePath = extractWebDAVRelativePath(entry.href, baseUrl);

    if (!filePath || filePath.endsWith("/")) {
      return;
    }

    files.push({
      name: filePath,
      displayName: entry.displayName || filePath,
      size: entry.size ? Number(entry.size) : undefined,
      lastModified: entry.lastModified,
    });
  });

  return files.sort(compareWebDAVFilesNewestFirst);
}

export async function downloadWebDAVBackup(
  fileName: string,
  options: WebDAVTransferOptions = {}
): Promise<string> {
  logEvent("info", "restore", "Downloading a WebDAV backup", {
    meta: { fileName },
  });
  const config = await getWebDAVConfig();
  if (!config.url || !config.username || !config.password) {
    throw new Error("Missing WebDAV configuration.");
  }

  const baseUrl = getBaseUrl(config.url);
  const fileUrl = buildWebDAVFileUrl(baseUrl, fileName);
  const response = await sendWebDAVRequest(
    "GET",
    fileUrl,
    config.username,
    config.password,
    undefined,
    undefined,
    {
      maxResponseBytes: MAX_BACKUP_CONTENT_BYTES,
      onDownloadProgress: options.onDownloadProgress,
      preferDirect: true,
      signal: options.signal,
      timeout: WEBDAV_TRANSFER_TIMEOUT_MS,
    }
  );

  if (response.status >= 200 && response.status < 300) {
    return response.responseText;
  }

  throw new Error(response.statusText || "Failed to download backup.");
}

export async function deleteWebDAVBackup(fileName: string): Promise<boolean> {
  const config = await getWebDAVConfig();
  if (!config.url || !config.username || !config.password) {
    throw new Error("Missing WebDAV configuration.");
  }

  const baseUrl = getBaseUrl(config.url);
  const fileUrl = buildWebDAVFileUrl(baseUrl, fileName);
  const response = await sendWebDAVRequest(
    "DELETE",
    fileUrl,
    config.username,
    config.password
  );

  return (
    response.status === 200 ||
    response.status === 204 ||
    response.status === 404
  );
}

export function getWebDAVBackupsToPrune(
  files: WebDAVFile[],
  maxBackups: number
) {
  const normalizedLimit = Math.max(0, Math.floor(Number(maxBackups) || 0));
  if (!normalizedLimit || files.length <= normalizedLimit) {
    return [];
  }
  return [...files].sort(compareWebDAVFilesNewestFirst).slice(normalizedLimit);
}

export async function pruneWebDAVBackups(
  maxBackups: number,
  knownFiles?: WebDAVFile[]
) {
  const normalizedLimit = Math.max(0, Math.floor(Number(maxBackups) || 0));
  if (!normalizedLimit) {
    return 0;
  }

  let files: WebDAVFile[];
  try {
    files = knownFiles || (await listWebDAVBackups());
  } catch (error) {
    console.error("Failed to list WebDAV backups for retention cleanup", error);
    return 0;
  }
  const managedFiles = files.filter((file) =>
    isAuthenticatorBackupFileName(file.name)
  );
  const filesToDelete = getWebDAVBackupsToPrune(managedFiles, normalizedLimit);
  let deletedCount = 0;

  for (const file of filesToDelete) {
    try {
      if (await deleteWebDAVBackup(file.name)) {
        deletedCount++;
      }
    } catch (error) {
      console.error("Failed to delete old WebDAV backup:", file.name, error);
    }
  }

  return deletedCount;
}

function compareWebDAVFilesNewestFirst(a: WebDAVFile, b: WebDAVFile) {
  if (a.lastModified && b.lastModified) {
    const timestampDelta =
      new Date(b.lastModified).getTime() - new Date(a.lastModified).getTime();
    if (Number.isFinite(timestampDelta) && timestampDelta !== 0) {
      return timestampDelta;
    }
  }
  return b.name.localeCompare(a.name);
}

export function buildWebDAVBackupFileName(
  now: Date,
  encryptedBackup: boolean,
  platform = getWebDAVClientPlatform()
) {
  const timestamp = now.toISOString().replace(/[:.]/g, "-");
  // Add milliseconds to make filename more unique and avoid 423 conflicts.
  const ms = now.getMilliseconds().toString().padStart(3, "0");
  const backupType = encryptedBackup ? "encrypted" : "plain";
  return `authenticator-${platform}-${backupType}-${timestamp}-${ms}.json`;
}

export function getWebDAVClientPlatform(
  userAgent = typeof navigator === "undefined" ? "" : navigator.userAgent || "",
  platform = typeof navigator === "undefined" ? "" : navigator.platform || ""
) {
  const normalizedUserAgent = userAgent.toLowerCase();
  const normalizedPlatform = platform.toLowerCase();
  if (
    normalizedUserAgent.includes("mac os") ||
    normalizedUserAgent.includes("macintosh") ||
    normalizedPlatform.includes("mac")
  ) {
    return "mac";
  }
  if (
    normalizedUserAgent.includes("windows") ||
    normalizedPlatform.includes("win")
  ) {
    return "windows";
  }
  if (
    normalizedUserAgent.includes("linux") ||
    normalizedPlatform.includes("linux")
  ) {
    return "linux";
  }
  return "unknown";
}

/**
 * Some servers (OpenList/AList, plain nginx + mod_dav) answer a PUT into a
 * missing collection with 404/409/500. Creating the collection is idempotent:
 * 201 means created, 405/301 mean it already exists or was redirected.
 */
async function ensureWebDAVDirectory(
  baseUrl: string,
  config: WebDAVConfig,
  options: WebDAVTransferOptions = {}
): Promise<boolean> {
  try {
    const response = await sendWebDAVRequest(
      "MKCOL",
      baseUrl,
      config.username,
      config.password,
      "",
      {},
      {
        preferDirect: true,
        signal: options.signal,
        timeout: WEBDAV_TRANSFER_TIMEOUT_MS,
      }
    );
    return (
      response.status === 201 ||
      response.status === 200 ||
      response.status === 204 ||
      response.status === 301 ||
      response.status === 405
    );
  } catch (error) {
    console.warn("[WebDAV] MKCOL failed", error);
    return false;
  }
}

function buildWebDAVFileUrl(baseUrl: string, fileName: string) {
  return `${baseUrl}/${fileName
    .split("/")
    .map((part) => encodeURIComponent(part))
    .join("/")}`;
}
