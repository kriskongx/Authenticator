import type { Encryption } from "./encryption";
import { logEvent } from "./logs";
import { UserSettings } from "./settings";
import {
  getClientDay,
  isWebDAVStatusError,
  getWebDAVConfig,
  getWebDAVOrigin,
  pruneWebDAVBackups,
  uploadWebDAVBackup,
} from "./webdav";

export type QuickBackupResult =
  | "ok"
  | "unconfigured"
  | "needsPassword"
  | "denied"
  | "timeout"
  | "error";

/** True when the extension already holds the host permission for this origin. */
function ensureOriginPermission(origin: string): Promise<boolean> {
  return new Promise((resolve) => {
    if (!origin) {
      resolve(false);
      return;
    }
    chrome.permissions.contains({ origins: [origin] }, (contained) => {
      if (contained) {
        resolve(true);
        return;
      }
      // Must run during a user gesture; callers invoke this from a click.
      try {
        chrome.permissions.request({ origins: [origin] }, (granted) =>
          resolve(Boolean(granted))
        );
      } catch {
        resolve(false);
      }
    });
  });
}

/**
 * One-shot WebDAV upload used by the quick actions. Returns a code instead of
 * throwing so callers only have to map it to a message.
 */
export async function quickWebDAVBackup(
  encryption: Encryption
): Promise<QuickBackupResult> {
  const config = await getWebDAVConfig();
  if (!config.url || !config.username || !config.password) {
    logEvent(
      "warn",
      "backup",
      "Quick backup skipped: WebDAV is not configured"
    );
    return "unconfigured";
  }
  const encryptedBackup = config.encrypted !== false;
  if (encryptedBackup && !encryption.getEncryptionStatus()) {
    logEvent("warn", "backup", "Quick backup skipped: vault is locked", {
      meta: { encrypted: encryptedBackup },
    });
    return "needsPassword";
  }
  const origin = getWebDAVOrigin(config.url);
  if (!(await ensureOriginPermission(origin))) {
    logEvent(
      "warn",
      "backup",
      "Quick backup skipped: host permission missing",
      {
        meta: { origin },
      }
    );
    return "denied";
  }
  try {
    const ok = await uploadWebDAVBackup(encryption, encryptedBackup);
    if (!ok) {
      logEvent("error", "backup", "WebDAV rejected the backup upload", {
        meta: { encrypted: encryptedBackup, origin },
      });
      return "error";
    }
    logEvent("info", "backup", "WebDAV backup uploaded", {
      meta: { encrypted: encryptedBackup, origin },
    });
    // Keep the shared schedule in sync: a manual backup also resets the timer.
    await UserSettings.updateItems();
    UserSettings.items.webdavLastBackupTime = getClientDay();
    await UserSettings.commitItems();
    await pruneWebDAVBackups(Number(UserSettings.items.webdavMaxBackups || 0));
    return "ok";
  } catch (error) {
    const message = (error as Error).message;
    // A rejected status is already logged by uploadWebDAVBackup together with
    // the URL, status and server header; do not add a poorer duplicate.
    if (!isWebDAVStatusError(error)) {
      logEvent(
        "error",
        "backup",
        message === "webdavTimeout"
          ? "WebDAV backup timed out"
          : "WebDAV backup failed",
        { detail: error, meta: { encrypted: encryptedBackup, origin } }
      );
    }
    return message === "webdavTimeout" ? "timeout" : "error";
  }
}
