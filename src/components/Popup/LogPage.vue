<template>
  <div class="subpage logs-page">
    <div class="subpage-head">
      <div class="subpage-title">{{ i18n.ui_logs_title }}</div>
      <div class="subpage-subtitle">{{ i18n.ui_logs_subtitle }}</div>
    </div>

    <section class="subpage-section">
      <div class="subpage-section-head">
        <div class="subpage-section-title">{{ i18n.ui_logs_section }}</div>
        <span class="logs-count">{{ countLabel }}</span>
      </div>

      <div class="subpage-list-card logs-card">
        <div class="logs-toolbar">
          <select
            class="subpage-select logs-filter"
            v-model="statusFilter"
            :aria-label="i18n.ui_logs_filter_label"
          >
            <option value="all">{{ i18n.ui_logs_filter_all }}</option>
            <option v-for="state in stateOptions" :key="state" :value="state">
              {{ stateLabel(state) }}
            </option>
          </select>
          <span class="logs-toolbar-actions">
            <button
              type="button"
              class="subpage-button logs-action"
              @click="refresh"
            >
              {{ i18n.ui_logs_refresh }}
            </button>
            <button
              type="button"
              class="subpage-button logs-action"
              :disabled="!entries.length"
              @click="copyAll"
            >
              {{ i18n.ui_logs_copy }}
            </button>
            <button
              type="button"
              class="subpage-button logs-action"
              :disabled="!entries.length"
              @click="clearAll"
            >
              {{ i18n.ui_logs_clear }}
            </button>
          </span>
        </div>

        <div class="logs-empty" v-if="!visibleEntries.length">
          {{ entries.length ? i18n.ui_logs_filter_empty : i18n.ui_logs_empty }}
        </div>

        <ul class="logs-list" v-else>
          <li
            v-for="(entry, index) in visibleEntries"
            :key="entry.at + '-' + index"
            class="log-row"
            v-bind:class="['level-' + entry.level, { open: expanded[index] }]"
            @click="toggle(index)"
          >
            <div class="log-line">
              <span class="log-dot"></span>
              <span class="log-title">{{ titleOf(entry) }}</span>
              <span class="log-time">{{ formatTime(entry.at) }}</span>
            </div>
            <div class="log-sub">
              <span class="log-message">{{ entry.message }}</span>
              <span class="log-caret" v-if="hasExtra(entry)">›</span>
            </div>
            <div class="log-extra" v-if="expanded[index]">
              <pre class="log-detail" v-if="entry.detail">{{
                entry.detail
              }}</pre>
              <div class="log-meta" v-if="entry.meta">
                {{ metaText(entry) }}
              </div>
            </div>
          </li>
        </ul>
      </div>
    </section>
  </div>
</template>
<script lang="ts">
import Vue from "vue";
import {
  LogEntry,
  LogScope,
  clearLogs,
  formatLogs,
  readLogs,
} from "../../models/logs";

const SCOPE_KEYS: Record<LogScope, string> = {
  backup: "ui_logs_scope_backup",
  restore: "ui_logs_scope_restore",
  import: "ui_logs_scope_import",
  export: "ui_logs_scope_export",
  webdav: "ui_logs_scope_webdav",
  auth: "ui_logs_scope_auth",
  "local-import": "ui_logs_scope_local_import",
  api: "ui_logs_scope_api",
  app: "ui_logs_scope_app",
};

const STATE_OPTIONS = [
  "unchanged",
  "failed",
  "skipped",
  "timeout",
  "partial",
  "progress",
  "warn",
  "ok",
];

export default Vue.extend({
  data() {
    return {
      entries: [] as LogEntry[],
      statusFilter: "all",
      expanded: {} as Record<number, boolean>,
    };
  },
  computed: {
    visibleEntries(): LogEntry[] {
      if (this.statusFilter === "all") {
        return this.entries;
      }
      return this.entries.filter(
        (entry) => this.stateKeyOf(entry) === this.statusFilter
      );
    },
    /** Shortest label first, so the list stays scannable in every language. */
    stateOptions(): string[] {
      return [...STATE_OPTIONS].sort(
        (left, right) =>
          this.stateLabel(left).length - this.stateLabel(right).length
      );
    },
    countLabel(): string {
      // `{count}` instead of `$COUNT$`: chrome.i18n treats the latter as a
      // placeholder and refuses to load the extension when it is undeclared.
      return (this.i18n.ui_logs_count || "{count}").replace(
        "{count}",
        String(this.entries.length)
      );
    },
  },
  mounted() {
    void this.refresh();
  },
  methods: {
    async refresh() {
      this.entries = await readLogs();
      this.expanded = {};
    },
    async clearAll() {
      if (
        !(await this.$store.dispatch(
          "notification/confirm",
          this.i18n.ui_logs_clear_confirm
        ))
      ) {
        return;
      }
      await clearLogs();
      await this.refresh();
      this.$store.commit("notification/alert", this.i18n.ui_logs_cleared);
    },
    async copyAll() {
      const text = formatLogs(this.visibleEntries);
      try {
        await navigator.clipboard.writeText(text);
        this.$store.commit("notification/alert", this.i18n.ui_logs_copied);
      } catch (error) {
        console.error("[logs] Unable to copy", error);
        this.$store.commit("notification/alert", this.i18n.ui_logs_copy_failed);
      }
    },
    toggle(index: number) {
      if (!this.hasExtra(this.visibleEntries[index])) {
        return;
      }
      this.$set(this.expanded, index, !this.expanded[index]);
    },
    hasExtra(entry: LogEntry): boolean {
      return Boolean(entry && (entry.detail || entry.meta));
    },
    /** Localized headline: what happened, without the technical wording. */
    titleOf(entry: LogEntry): string {
      return `${this.scopeLabel(entry.scope)} · ${this.stateLabel(
        this.stateKeyOf(entry)
      )}`;
    },
    /** Outcome of an entry, derived from its message; also drives the filter. */
    stateKeyOf(entry: LogEntry): string {
      const message = entry.message.toLowerCase();
      if (message.includes("no new")) {
        return "unchanged";
      }
      if (message.includes("partly") || message.includes("with errors")) {
        return "partial";
      }
      if (message.includes("timed out") || message.includes("timeout")) {
        return "timeout";
      }
      if (message.includes("skip")) {
        return "skipped";
      }
      if (
        message.includes("reject") ||
        message.includes("fail") ||
        message.includes("unable")
      ) {
        return "failed";
      }
      if (
        message.includes("downloading") ||
        message.includes("restoring") ||
        message.includes("uploading")
      ) {
        return "progress";
      }
      return entry.level === "info" ? "ok" : "warn";
    },
    stateLabel(state: string): string {
      const key = `ui_logs_state_${state}`;
      return this.i18n[key] || state;
    },
    formatTime(at: number): string {
      const date = new Date(at);
      const pad = (value: number) => String(value).padStart(2, "0");
      return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
        date.getHours()
      )}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
    },
    scopeLabel(scope: LogScope): string {
      const key = SCOPE_KEYS[scope] || "ui_logs_scope_app";
      return this.i18n[key] || scope;
    },
    metaText(entry: LogEntry): string {
      return Object.entries(entry.meta || {})
        .map(([key, value]) => `${key}: ${value}`)
        .join(" · ");
    },
  },
});
</script>
