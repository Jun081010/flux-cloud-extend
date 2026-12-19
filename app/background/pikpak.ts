import {
  handlePikPakPageCore,
  handlePikPakSnapshotCore,
  setPikPakAdapterDownload,
  setPikPakAdapterDeps,
} from "./pikpak-core";
import { downloadCloudItems } from "./downloads";
import { browser } from "wxt/browser";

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

setPikPakAdapterDownload(async (items, context) =>
  downloadCloudItems(items, context.tabId, context.pageUrl));

export async function handlePikPakPage(request: unknown, sender: Parameters<typeof handlePikPakPageCore>[1]) {
  return handlePikPakPageCore(request, sender);
}

export async function handlePikPakSnapshot(sender: Parameters<typeof handlePikPakSnapshotCore>[0]) {
  return handlePikPakSnapshotCore(sender);
}
