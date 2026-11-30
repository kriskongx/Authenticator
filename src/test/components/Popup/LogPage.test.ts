import "mocha";
import { expect } from "chai";
import * as sinon from "sinon";

import { createLocalVue, mount } from "@vue/test-utils";
import Vuex, { Store } from "vuex";

import LogPage from "../../../components/Popup/LogPage.vue";
import { loadI18nMessages } from "../../../store/i18n";

mocha.setup("bdd");
const localVue = createLocalVue();

async function seedLogs() {
  const now = Date.now();
  await chrome.storage.local.set({
    OperationLogs: [
      {
        at: now,
        level: "error",
        scope: "backup",
        message: "Scheduled WebDAV backup failed",
        detail: "Error: webdavStatus:500 Internal Server Error",
        meta: { intervalDays: "1" },
      },
      {
        at: now - 60_000,
        level: "info",
        scope: "restore",
        message: "Backup restored",
        meta: { imported: "12" },
      },
    ],
  });
}

describe("LogPage", () => {
  let store: Store<unknown>;

  before(async () => {
    localVue.prototype.i18n = await loadI18nMessages();
    localVue.use(Vuex);
  });

  beforeEach(async () => {
    await seedLogs();
    store = new Vuex.Store({
      modules: {
        notification: {
          namespaced: true,
          actions: { confirm: sinon.fake.resolves(true) },
          mutations: { alert: sinon.fake() },
        },
      },
    });
  });

  afterEach(async () => {
    await chrome.storage.local.remove("OperationLogs");
  });

  const mountPage = async () => {
    const wrapper = mount(LogPage, { store, localVue });
    await new Promise((resolve) => setTimeout(resolve, 80));
    return wrapper;
  };

  it("shows a localized headline with the raw message underneath", async () => {
    const wrapper = await mountPage();
    const titles = wrapper
      .findAll(".log-title")
      .wrappers.map((row) => row.text());
    const messages = wrapper
      .findAll(".log-message")
      .wrappers.map((row) => row.text());

    expect(titles[0]).to.equal("备份 · 失败");
    expect(titles[1]).to.equal("恢复 · 成功");
    expect(messages[0]).to.contain("Scheduled WebDAV backup failed");
    expect(wrapper.findAll(".log-extra")).to.have.length(0);
  });

  it("reveals the technical detail only after a click", async () => {
    const wrapper = await mountPage();

    await wrapper.findAll(".log-row").at(0).trigger("click");
    const detail = wrapper.find(".log-detail");
    expect(detail.exists()).to.equal(true);
    expect(detail.text()).to.contain("webdavStatus:500");
  });

  it("labels an import that changed nothing as 无变更", async () => {
    await chrome.storage.local.set({
      OperationLogs: [
        {
          at: Date.now(),
          level: "info",
          scope: "local-import",
          message: "Native import finished with no new entries",
          meta: { imported: "0", failed: "0" },
        },
      ],
    });

    const wrapper = await mountPage();
    expect(wrapper.find(".log-title").text()).to.equal("本地导入 · 无变更");
  });

  it("labels an import that changed nothing as 无变更", async () => {
    await chrome.storage.local.set({
      OperationLogs: [
        {
          at: Date.now(),
          level: "info",
          scope: "local-import",
          message: "Native import finished with no new entries",
          meta: { imported: "0", failed: "0" },
        },
      ],
    });

    const wrapper = await mountPage();
    expect(wrapper.find(".log-title").text()).to.equal("本地导入 · 无变更");
  });

  it("orders the status options from shortest to longest", async () => {
    const wrapper = await mountPage();
    const labels = wrapper
      .findAll(".logs-filter option")
      .wrappers.map((option) => option.text())
      .slice(1); // keep "全部" as the first entry
    const lengths = labels.map((label) => label.length);

    expect(lengths).to.deep.equal([...lengths].sort((a, b) => a - b));
    expect(labels[0]).to.equal("失败");
  });

  it("orders the status options from shortest to longest", async () => {
    const wrapper = await mountPage();
    const labels = wrapper
      .findAll(".logs-filter option")
      .wrappers.map((option) => option.text())
      .slice(1); // keep "全部" as the first entry
    const lengths = labels.map((label) => label.length);

    expect(lengths).to.deep.equal([...lengths].sort((a, b) => a - b));
    expect(labels[0]).to.equal("失败");
  });

  it("filters by status from the dropdown", async () => {
    const wrapper = await mountPage();
    expect(wrapper.findAll(".log-row")).to.have.length(2);

    await wrapper.find(".logs-filter").setValue("failed");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(wrapper.findAll(".log-row")).to.have.length(1);

    await wrapper.find(".logs-filter").setValue("ok");
    await new Promise((resolve) => setTimeout(resolve, 20));
    const rows = wrapper.findAll(".log-row");
    expect(rows).to.have.length(1);
    expect(rows.at(0).find(".log-title").text()).to.equal("恢复 · 成功");
  });
});
