import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { createStorageArea } from "./storage-mock.test-util";

const settings = {
  remoteMode: "always", remoteVerified: true, remoteUrl: "https://server.invalid", remoteToken: "fixture",
  notifyRemoteTask: false,
};
mock.module("wxt/browser", () => ({ browser: {
  storage: { local: createStorageArea(), sync: createStorageArea() },
  runtime: { getPlatformInfo: async () => ({ os: "linux" }), sendMessage: async () => {} },
  cookies: { getAll: async () => [] },
} }));
const realSettings = await import("./settings");
mock.module("./settings", () => ({ ...realSettings, ensureRemoteSettingsVerified: async (s: unknown) => s }));
mock.module("@/background/settings-cache", () => ({
  getCachedProfiles: async () => ({}), peekCachedProfiles: () => ({}),
  getCachedSettings: async () => settings, peekCachedSettings: () => settings,
}));
mock.module("./system-proxy", () => ({ getSystemProxy: async () => ({ enabled: false }) }));

// 只替换网络和浏览器，保留 HTTP 解析、路由、sender 与网盘拒绝列表的真实调用链。
const { remoteSendDownloadRequest } = await import("./remote-server");
const { sendBatchDownloadRequest } = await import("./download-dispatch");
const { downloadCloudItems } = await import("@/background/downloads");
const items = ["first", "second"].map(id => ({ url: "https://d.pcs.baidu.com/file/" + id }));
const download = (count = 2) => downloadCloudItems(items.slice(0, count), 7, "https://pan.baidu.com/s/fixture", "remote");
const originalFetch = globalThis.fetch;
const post = mock(async () => Response.json({ success: true }));
beforeEach(() => {
  post.mockReset().mockImplementation(async () => Response.json({ success: true }));
  globalThis.fetch = post as unknown as typeof fetch;
});
afterEach(() => { globalThis.fetch = originalFetch; });

for (const [status, body] of [
  [503, {}], [503, { success: false, message: "busy" }], [502, { success: true }],
  [408, { success: false, message: "busy" }], [200, { message: "queue" }],
  [200, { success: "false", message: "queue" }], [200, { success: false, message: "queue", transactionIds: ["tx"] }],
  [200, { success: false, message: "queue", data: { transactionIds: ["tx"] } }],
  [200, { success: false, message: "queue", taskId: "task" }],
  [200, { success: true, data: { deliveryUncertain: true } }], [400, { success: true, message: "ok" }],
  [403, { success: false, message: "denied", transactionIds: ["tx"] }],
] as const) {
  test(`HTTP ${status} ${JSON.stringify(body)} 停止后续发送，不进入重试列表`, async () => {
    post.mockResolvedValueOnce(Response.json(body, { status }));
    expect(await download()).toMatchObject({ success: false, sent: 0, failed: 0, deliveryUncertain: true, rejected: [] });
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0][0]).toBe(settings.remoteUrl + "/download");
  });
}

test("HTTP 状态和失败事务同时保留，不外传无关响应字段", async () => {
  post.mockResolvedValueOnce(Response.json({
    success: false, message: "busy", transactionIds: ["pending"], data: { secret: "private" },
  }, { status: 503 }));
  const result = await remoteSendDownloadRequest(items[0], settings);
  expect(result).toMatchObject({
    success: false, message: "HTTP 503", data: { httpStatus: 503, transactionIds: ["pending"], deliveryUncertain: true },
  });
  expect(JSON.stringify(result)).not.toContain("private");
  expect(post).toHaveBeenCalledTimes(1);
});

test("鉴权失败和明确业务拒绝仍可单独重试，正常成功继续发送", async () => {
  for (const status of [401, 403]) {
    post.mockResolvedValueOnce(new Response("", { status }));
    expect(await download(1)).toMatchObject({ success: false, sent: 0, failed: 1, rejected: [0], message: "remote_auth_failed" });
  }
  post.mockResolvedValueOnce(Response.json({ success: false, message: "queue" }));
  expect(await download()).toMatchObject({ success: false, sent: 1, failed: 1, rejected: [0] });
  expect(post).toHaveBeenCalledTimes(4);
});

test("合并远端 POST 遇 503 非空响应时不拆单、不推算拒绝数量", async () => {
  post.mockResolvedValueOnce(Response.json({ success: false, message: "busy", data: { transactionIds: ["tx"] } }, { status: 503 }));
  expect(await sendBatchDownloadRequest(items, "remote")).toMatchObject({
    success: false, batch: { total: 2, sent: 0, failed: 0 },
    data: { deliveryUncertain: true, httpStatus: 503, transactionIds: ["tx"] },
  });
  expect(post).toHaveBeenCalledTimes(1);
  expect(post.mock.calls[0][0]).toBe(settings.remoteUrl + "/download/batch");
});
