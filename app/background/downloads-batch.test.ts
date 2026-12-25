import { beforeEach, expect, mock, test } from "bun:test";
import type { ApiResponse } from "../utils/native-messaging";

const dispatch = mock(async (): Promise<ApiResponse> => ({ success: true }));
const open = mock(async () => true);
const notify = mock(() => {});
const poll = mock(() => {});
const stat = mock(async () => {});
let protocol = false;
let notifications = true;
mock.module("wxt/browser", () => ({ browser: {} }));
mock.module("@/utils/download-dispatch", () => ({ sendBatchDownloadRequest: dispatch, warmupNativeHost() {} }));
mock.module("@/utils/platform", () => ({ isAndroidPlatform: async () => false }));
mock.module("@/utils/system-proxy", () => ({ getSystemProxy: async () => ({ enabled: false }) }));
mock.module("./settings-cache", () => ({ getCachedSettings: async () => ({ enableFluxdownProtocol: protocol }) }));
mock.module("./notify", () => ({ notify, sleep: async () => {} }));
mock.module("./request-cache", () => ({
  extractAuthFromCache: () => ({ cookies: "fixture" }), requestHeaderCache: new Map(), withBrowserUserAgent: h => h,
}));
mock.module("./sender", () => ({
  openProtocolUrl: open, shouldNotifyChannel: async () => notifications, resolveSaveDir: async () => undefined,
  describeSendError: String, sendToFluxDown: mock(), withRuleHeaders: (_url, _referrer, headers) => headers,
}));
mock.module("./stats", () => ({ incrementStat: stat }));
mock.module("./tasks", () => ({ maybeArmTaskPollForChannel: poll }));
mock.module("./tab-state", () => ({
  findStoredResource: mock(), getResources: mock(), getTabPageUrl: mock(), mergeStoredHeaders: mock(), sameOrigin: mock(),
}));
mock.module("./tab-view", () => ({ buildTabView: mock() }));
mock.module("./view-model", () => ({ allRows: mock() }));

const { setLocale } = await import("@/utils/i18n");
const { downloadUrls } = await import("./downloads");
const send = () => downloadUrls(["https://example.invalid/a.zip", "https://example.invalid/b.zip",
  "https://example.invalid/b.zip"], undefined, undefined, undefined);
const batch = { total: 2, sent: 1, failed: 1 };

beforeEach(() => {
  setLocale("zh-CN");
  protocol = false;
  notifications = true;
  for (const fn of [dispatch, open, notify, poll, stat]) fn.mockClear();
});

test("去重后部分成功同时传给 UI 和通知，保留任务轮询", async () => {
  dispatch.mockResolvedValueOnce({ success: false, channel: "local", batch });
  const result = await send();
  expect(result).toMatchObject({ success: false, channel: "local", batch });
  expect(result.message).toContain("成功 1 个，失败 1 个");
  expect(notify).toHaveBeenCalledWith("批量下载", result.message);
  expect(poll).toHaveBeenCalledWith("local");
  expect(dispatch).toHaveBeenCalledTimes(1);
});

test("协议逐条唤起部分失败也不显示整批成功", async () => {
  protocol = true;
  open.mockResolvedValueOnce(false);
  const result = await send();
  expect(result).toMatchObject({ success: false, channel: "local", batch });
  expect(notify).toHaveBeenCalledWith("批量下载", result.message);
  expect(open).toHaveBeenCalledTimes(2);
  expect(dispatch).not.toHaveBeenCalled();
});

test("缺失的回执不推算为失败，关闭通知仍有 UI 提示", async () => {
  notifications = false;
  dispatch.mockResolvedValueOnce({ success: false, channel: "remote", batch: { ...batch, failed: 0 } });
  const result = await send();
  expect(result.message).toContain("未确认");
  expect(result.deliveryUncertain).toBe(true);
  expect(result.message).not.toContain("失败 1 个");
  expect(notify).not.toHaveBeenCalled();
});

test("请求级成功不生成逐条计数，完整回执才显示总数", async () => {
  dispatch.mockResolvedValueOnce({ success: true, channel: "remote" });
  expect((await send()).success).toBe(true);
  expect(notify.mock.calls[0].join(" ")).not.toContain("2 个");
  dispatch.mockResolvedValueOnce({ success: true, batch: { total: 2, sent: 2, failed: 0 } });
  expect((await send()).success).toBe(true);
  expect(notify.mock.calls[1][1]).toContain("2 个任务已发送");
});

test("即使外层标志为成功也优先使用部分回执", async () => {
  dispatch.mockResolvedValueOnce({ success: true, batch, channel: "remote" });
  const result = await send();
  expect(result).toMatchObject({ success: false, batch, deliveryUncertain: false });
  expect(notify).toHaveBeenCalledWith("批量下载", result.message);
  expect(result.message).toContain("成功 1 个，失败 1 个");
});

test("明确全部拒绝保留错误，不启动轮询", async () => {
  dispatch.mockResolvedValueOnce({
    success: false, message: "remote_auth_failed", channel: "remote", batch: { total: 2, sent: 0, failed: 2 },
  });
  expect(await send()).toMatchObject({ success: false, message: "remote_auth_failed" });
  expect(notify).toHaveBeenCalledWith("发送失败", "remote_auth_failed");
  expect(poll).not.toHaveBeenCalled();
  expect(stat).toHaveBeenCalledTimes(1);
  expect(stat).toHaveBeenCalledWith("failed");
});
