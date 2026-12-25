import { beforeEach, expect, mock, test } from "bun:test";
import type { ApiResponse } from "./native-messaging";

const native = mock(async (_action: string): Promise<ApiResponse> => ({ success: true }));
const single = mock(async (): Promise<ApiResponse> => ({ success: true }));
const group = mock(async (): Promise<ApiResponse> => ({ success: true }));
mock.module("wxt/browser", () => ({ browser: {} }));
mock.module("./nmh-shared", () => ({
  createSharedChannel: () => ({ send: native, recycle() {} }),
}));
mock.module("./connection-diagnostics", () => ({ recordConnectionDiagnostic() {} }));
mock.module("./remote-server", () => ({
  remoteSendDownloadRequest: single, remoteSendBatchDownloadRequest: group, remotePing: mock(),
}));
mock.module("./platform", () => ({ isAndroidPlatform: async () => false, peekAndroidPlatform: () => false }));
mock.module("@/background/android-handoff", () => ({
  ANDROID_UNSUPPORTED_MESSAGES: new Set(), androidSendBatchDownloadRequest: mock(), androidSendDownloadRequest: mock(),
}));
mock.module("@/background/settings-cache", () => ({
  getCachedSettings: async () => ({ remoteMode: "fallback", remoteVerified: true, remoteUrl: "https://example.invalid" }),
  peekCachedSettings: () => undefined,
}));
mock.module("./settings", () => ({ ensureRemoteSettingsVerified: (s: unknown) => s }));

const { sendBatchDownloadRequest, sendDownloadRequest, isDeliveryUncertainFailure } = await import("./download-dispatch");
const items = [1, 2, 3].map(i => ({ url: `https://example.invalid/${i}`, filename: `${i}.zip` }));
const rejected = { success: false, message: "rejected" };
const legacy = { success: false, message: "unknown action" };

beforeEach(() => {
  for (const fn of [single, group, native]) {
    fn.mockReset();
    fn.mockResolvedValue({ success: true });
  }
});

const writeFailed = { success: false, message: "postMessage failed" };
const unavailable = { success: false, message: "native_messaging_unavailable" };
const ambiguous = [
  { ...writeFailed, taskId: "task" },
  { ...writeFailed, data: { transactionIds: ["tx"] } },
  { ...unavailable, taskId: "task" },
  { success: false, message: "timeout", taskId: "task" },
  { ...writeFailed, data: { deliveryUncertain: true } },
  { ...rejected, taskId: "task" },
  { message: "postMessage failed" },
  { ...writeFailed, data: { taskId: "task" } },
  { ...writeFailed, transactionIds: ["tx"] },
  { ...writeFailed, success: "false" },
  { message: "native_messaging_unavailable" },
];

test("单条矛盾或不完整回执均只写一次，标记本机送达未知", async () => {
  for (const reply of ambiguous) {
    native.mockClear().mockResolvedValueOnce(reply as ApiResponse);
    const result = await sendDownloadRequest(items[0]);
    expect(native).toHaveBeenCalledTimes(1);
    expect(single).not.toHaveBeenCalled();
    expect(result).toMatchObject({ success: false, channel: "local", data: { deliveryUncertain: true } });
    expect(isDeliveryUncertainFailure(result)).toBe(true);
  }
});

test("批量回执缺少 success 时不重试、不改投", async () => {
  native.mockResolvedValueOnce({ message: "postMessage failed" } as ApiResponse);
  expect(await sendBatchDownloadRequest(items)).toMatchObject({
    success: false, channel: "local", batch: { total: 3, sent: 0, failed: 0 },
  });
  expect(native).toHaveBeenCalledTimes(1);
  expect(single).not.toHaveBeenCalled();
});

test("仅明确写入失败可以重试一次，第二次回执矛盾则停止", async () => {
  native.mockResolvedValueOnce(writeFailed).mockResolvedValueOnce({ ...writeFailed, taskId: "pending" });
  expect(await sendDownloadRequest(items[0])).toMatchObject({
    success: false, channel: "local", data: { deliveryUncertain: true },
  });
  expect(native).toHaveBeenCalledTimes(2);
  expect(single).not.toHaveBeenCalled();
});

test("本机单条异常不改投，远程异常不重复发送", async () => {
  native.mockRejectedValueOnce(new Error("lost local reply"));
  expect(await sendDownloadRequest(items[0])).toMatchObject({
    success: false, channel: "local", data: { deliveryUncertain: true },
  });
  expect(native).toHaveBeenCalledTimes(1);
  expect(single).not.toHaveBeenCalled();
  native.mockResolvedValueOnce(unavailable);
  single.mockRejectedValueOnce(new Error("lost remote reply"));
  expect(await sendDownloadRequest(items[0])).toMatchObject({
    success: false, channel: "remote", data: { deliveryUncertain: true },
  });
  expect(single).toHaveBeenCalledTimes(1);
});

test("两次明确未写入后允许一次远程回退", async () => {
  native.mockResolvedValueOnce(writeFailed).mockResolvedValueOnce(writeFailed);
  expect(await sendDownloadRequest(items[0])).toMatchObject({ success: true, channel: "remote" });
  expect(native).toHaveBeenCalledTimes(2);
  expect(single).toHaveBeenCalledTimes(1);
});

test("远程逐条发送保留确认计数，异常不重发也不冒充明确拒绝", async () => {
  native.mockResolvedValueOnce({ success: false, message: "native_messaging_unavailable" });
  single.mockResolvedValueOnce(rejected).mockRejectedValueOnce(new Error("lost reply"));
  const result = await sendBatchDownloadRequest(items);
  expect(single).toHaveBeenCalledTimes(3);
  expect(result.channel).toBe("remote");
  expect(result.batch).toEqual({ total: 3, sent: 1, failed: 1 });
});

test("远程合并 POST 没有逐项回执，不能把整组算作确认成功", async () => {
  single.mockResolvedValueOnce(rejected);
  const result = await sendBatchDownloadRequest([{ url: "a" }, { url: "b" }, items[2]], "remote");
  expect(group).toHaveBeenCalledTimes(1);
  expect(result.batch).toEqual({ total: 3, sent: 0, failed: 1 });
});

test("旧桌面逐项回执保留部分成功，不改投远程", async () => {
  native.mockResolvedValueOnce(legacy).mockResolvedValueOnce(rejected);
  const result = await sendBatchDownloadRequest(items);
  expect(result.batch).toEqual({ total: 3, sent: 2, failed: 1 });
  expect(native.mock.calls.map(([action]) => action)).toEqual(["batch_download", "download", "download", "download"]);
  expect(single).not.toHaveBeenCalled();
});

test("首块已确认后断线，保留已送条数和事务号，不回退或逐条重送", async () => {
  native.mockResolvedValueOnce({ success: true, data: { transactionIds: ["tx"] } })
    .mockResolvedValueOnce({ success: false, message: "port disconnected" });
  const result = await sendBatchDownloadRequest(Array.from({ length: 1001 }, () => items[0]));
  expect(result.batch).toEqual({ total: 1001, sent: 1000, failed: 0 });
  expect(result.data).toMatchObject({ transactionIds: ["tx"], deliveryUncertain: true });
  expect(native).toHaveBeenCalledTimes(2);
  expect(single).not.toHaveBeenCalled();
});

test("分块发送中抛错也不整批回退", async () => {
  native.mockResolvedValueOnce({ success: true }).mockRejectedValueOnce(new Error("lost reply"));
  const result = await sendBatchDownloadRequest(Array.from({ length: 1001 }, () => items[0]));
  expect(single).not.toHaveBeenCalled();
  expect(result.batch).toEqual({ total: 1001, sent: 1000, failed: 0 });
});

test("远程逐条明确拒绝与缺回执分别计数", async () => {
  single.mockResolvedValueOnce(rejected).mockResolvedValueOnce({ success: false, message: "HTTP 504" })
    .mockResolvedValueOnce({ success: false });
  const result = await sendBatchDownloadRequest(items, "remote");
  expect(result).toMatchObject({
    success: false, batch: { total: 3, sent: 0, failed: 1 }, data: { deliveryUncertain: true },
  });
});

test("矛盾的本机回执不能触发旧版回退或被报作成功", async () => {
  for (const reply of [
    { ...legacy, data: { transactionIds: ["pending"] } },
    { success: true, data: { deliveryUncertain: true } },
    { success: false, message: "native_messaging_unavailable", taskId: "task" },
  ]) {
    native.mockResolvedValueOnce(reply);
    const result = await sendBatchDownloadRequest(items);
    expect(result).toMatchObject({ success: false, batch: { total: 3, sent: 0, failed: 0 } });
  }
  expect(native).toHaveBeenCalledTimes(3);
  expect(single).not.toHaveBeenCalled();
});

test("已确认第一块后遇到旧版拒绝，不切换为整批逐条投递", async () => {
  native.mockResolvedValueOnce({ success: true }).mockResolvedValueOnce(legacy);
  const result = await sendBatchDownloadRequest(Array.from({ length: 1002 }, () => items[0]));
  expect(result.batch).toEqual({ total: 1002, sent: 1000, failed: 2 });
  expect(native).toHaveBeenCalledTimes(2);
  expect(single).not.toHaveBeenCalled();
});
