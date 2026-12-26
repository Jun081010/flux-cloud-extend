import {
  handlePikPakPageCore,
  handlePikPakSnapshotCore,
  setPikPakAdapterDownload,
  setPikPakAdapterDeps,
} from "./pikpak-core";
import { downloadCloudItems } from "./downloads";
import { browser } from "wxt/browser";
import { PIKPAK_JOB_PORT, type PikPakJobMessage, PIKPAK_LIST_PORT, type PikPakListMessage } from "./protocol";

/** 每次浏览单独建连接，关闭面板或切换目录时取消尚未完成的网络请求。 */
export function installPikPakListing(): void {
  browser.runtime.onConnect.addListener(port => {
    if (port.name === PIKPAK_JOB_PORT && port.sender) {
      const sender = port.sender;
      const controller = new AbortController();
      let started = false;
      const send = (message: PikPakJobMessage) => {
        try { port.postMessage(message); } catch { controller.abort(); }
      };
      port.onDisconnect.addListener(() => controller.abort());
      port.onMessage.addListener(message => {
        if (message?.type === "stop") return controller.abort();
        if (started || controller.signal.aborted || message?.type !== "start") return;
        started = true;
        if (!["download", "auto"].includes(message.request?.op)) {
          return send({ type: "end", result: { ok: false, error: "无效的下载请求。" } });
        }
        void handlePikPakPageCore(message.request, sender, undefined, {
          signal: controller.signal,
          progress: progress => send({ type: "progress", progress }),
        }).then(result => send({ type: "end", result }), () =>
          send({ type: "end", result: { ok: false, deliveryUncertain: true, error: "请核对 FluxDown 任务后再继续。" } }));
      });
      return;
    }
    if (port.name !== PIKPAK_LIST_PORT || !port.sender) return;
    const sender = port.sender;
    const controller = new AbortController();
    port.onDisconnect.addListener(() => controller.abort());
    const send = (message: PikPakListMessage) => {
      if (controller.signal.aborted) return;
      try { port.postMessage(message); } catch { controller.abort(); }
    };
    let started = false;
    port.onMessage.addListener(request => {
      if (started || controller.signal.aborted) return;
      started = true;
      // 此端口只允许浏览，不接收下载、登录授权或转存操作。
      void handlePikPakPageCore({ op: "list", folderId: request?.folderId }, sender, {
        signal: controller.signal,
        publish: page => send({ type: "page", page }),
      }).then(result => send({ type: "end", result }), () =>
        send({ type: "end", result: { ok: false, error: "PikPak 目录读取中断，请重试。" } }));
    });
  });
}

setPikPakAdapterDeps({
  async getStorage(keys) {
    return browser.storage.local.get(keys);
  },
  async setStorage(values) {
    await browser.storage.local.set(values);
  },
  async executeReadCredentials(tabId) {
    const results = await browser.scripting.executeScript({
      target: { tabId, frameIds: [0] },
      world: "MAIN",
      injectImmediately: true,
      func: () => {
        try {
          const raw = localStorage.getItem("credentials_YUMx5nI8ZU8Ap8pm");
          if (raw === null) return {};
          let value: unknown = JSON.parse(raw);
          for (let depth = 0; depth < 4 && value !== null && typeof value === "object"; depth += 1) {
            const record = value as Record<string, unknown>;
            const accessToken = record.access_token;
            const userId = record.sub;
            if (
              typeof accessToken === "string"
              && accessToken.length >= 20
              && accessToken.length <= 8192
              && /^[A-Za-z0-9_-]+$/.test(accessToken)
              && (userId === undefined || (typeof userId === "string" && userId.length >= 1 && userId.length <= 256 && /^[A-Za-z0-9_-]+$/.test(userId)))
            ) {
              return userId === undefined ? { accessToken } : { accessToken, userId };
            }
            value = record.credentials ?? record.data ?? record.value;
          }
          return {};
        } catch {
          return {};
        }
      },
    });
    const result = results[0]?.result;
    if (result === null || typeof result !== "object" || Array.isArray(result)) return undefined;
    const record = result as Record<string, unknown>;
    const accessToken = record.accessToken;
    const userId = record.userId;
    const accessTokenValid = typeof accessToken === "string" && accessToken.length >= 20 && accessToken.length <= 8192 && /^[A-Za-z0-9_-]+$/.test(accessToken);
    const userIdValid = userId === undefined || (typeof userId === "string" && userId.length >= 1 && userId.length <= 256 && /^[A-Za-z0-9_-]+$/.test(userId));
    if (!accessTokenValid || !userIdValid) {
      return undefined;
    }
    return { ...(accessToken ? { accessToken } : {}), ...(userId ? { userId } : {}) };
  },
});

setPikPakAdapterDownload(async (items, context) => {
  const { job } = context;
  return downloadCloudItems(items, context.tabId, context.pageUrl, undefined, job && {
    ...job,
    async beforeSend(offset: number) {
      const fresh = await job.beforeSend?.(offset);
      const tab = await browser.tabs.get(context.tabId);
      if (tab.url !== context.pageUrl) throw new Error("PikPak 分享页面已切换。");
      return fresh;
    },
  });
});

export async function handlePikPakPage(request: unknown, sender: Parameters<typeof handlePikPakPageCore>[1]) {
  return handlePikPakPageCore(request, sender);
}

export async function handlePikPakSnapshot(sender: Parameters<typeof handlePikPakSnapshotCore>[0]) {
  return handlePikPakSnapshotCore(sender);
}
