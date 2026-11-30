import "mocha";
import { expect } from "chai";

import {
  LOG_LIMITS,
  clearLogs,
  flushLogs,
  formatLogs,
  logEvent,
  readLogs,
} from "../../models/logs";

mocha.setup("bdd");

describe("operation log", () => {
  beforeEach(async () => {
    await clearLogs();
  });

  it("keeps the newest entry first", async () => {
    logEvent("info", "backup", "first");
    await flushLogs();
    logEvent("error", "restore", "second");
    await flushLogs();

    const entries = await readLogs();
    expect(entries).to.have.length(2);
    expect(entries[0].message).to.equal("second");
    expect(entries[0].level).to.equal("error");
    expect(entries[1].scope).to.equal("backup");
  });

  it("masks secrets in meta and in the detail text", async () => {
    logEvent("error", "webdav", "upload failed", {
      detail: "PUT https://user:hunter2@dav.example.com/x -> 401",
      meta: {
        password: "hunter2",
        url: "https://dav.example.com/backups?token=abc123",
        fileName: "2026-11-30.json",
      },
    });
    await flushLogs();

    const [entry] = await readLogs();
    expect(entry.detail).to.contain("***@dav.example.com");
    expect(entry.detail).to.not.contain("hunter2");
    expect(entry.meta?.password).to.equal("***");
    expect(entry.meta?.url).to.contain("token=***");
    expect(entry.meta?.fileName).to.equal("2026-11-30.json");
  });

  it("drops the oldest entries once the buffer is full", async () => {
    const total = LOG_LIMITS.maxEntries + 3;
    for (let index = 0; index < total; index++) {
      logEvent("info", "app", `entry-${index}`);
      await flushLogs();
    }

    const entries = await readLogs();
    expect(entries).to.have.length(LOG_LIMITS.maxEntries);
    expect(entries[0].message).to.equal(`entry-${total - 1}`);
    expect(entries.some((entry) => entry.message === "entry-0")).to.equal(
      false
    );
  });

  it("formats entries as copy friendly text", async () => {
    logEvent("warn", "import", "imported with errors", {
      meta: { imported: 3, failed: 1 },
    });
    await flushLogs();

    const text = formatLogs(await readLogs());
    expect(text).to.contain("[warn] import: imported with errors");
    expect(text).to.contain("imported=3");
  });
});
