import { beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { createStorageArea } from "@/utils/storage-mock.test-util";
import { isUnreachableFailure } from "@/utils/delivery-receipt";
import type { ApiResponse, DownloadRequest } from "@/utils/native-messaging";
import type { SendOutcome } from "./sender";

const local = createStorageArea();
const sync = createStorageArea();
const download = mock(async (_options: unknown) => 1);
const openTab = mock(async (_options: unknown) => ({}));
const notification = mock((_title: string, _message: string) => {});
// 观察发送层实际传给通知的文案，避免通知模块跨用例的 5 秒去重。
mock.module("./notify", () => ({ notify: notification, sleep: async () => {} }));
mock.module("wxt/browser", () => ({
  browser: {
    storage: { local, sync },
    runtime: {
      getPlatformInfo: async () => ({ os: "linux" }),
      sendMessage: async () => undefined,
    },
    cookies: { getAll: async () => [] },
    alarms: { get: async () => undefined, create: async () => {}, clear: async () => {} },
    tabs: { create: openTab },
    downloads: { download },
  },
}));

// 只替换路由和探活。回执解析直接使用产品模块，避免在测试替身中重复生产判定。
const dispatched: DownloadRequest[] = [];
let reply: ApiResponse | Error;
mock.module("@/utils/download-dispatch", () => ({
  checkFluxDownAvailable: async () => true,
  checkFluxDownAvailableWithRetry: async () => true,
  checkRemoteAvailable: async () => false,
  effectiveRemoteMode: async () => "off",
  isUnreachableFailure,
  sendBatchDownloadRequest: async () => ({ success: true, channel: "local" }),
  warmupNativeHost: () => {},
  sendDownloadRequest: async (request: DownloadRequest) => {
    dispatched.push(request);
    if (reply instanceof Error) throw reply;
    return reply;
  },
}));
const markAppUp = mock(() => {});
const probeAppReachable = mock(async () => false);
const armPoll = mock((_channel?: string) => {});
mock.module("./breaker", () => ({
  allowBypass: () => {},
  claimAppDownNotice: () => true,
  markAppDown: () => {},
  markAppUp,
  probeAppReachable,
}));
mock.module("./tasks", () => ({ maybeArmTaskPollForChannel: armPoll }));

// 列表为空不能证明投递失败。记录调用，防止重新引入按文件名查本机任务的逻辑。
const listTasks = mock(async () => ({ success: true, tasks: [] }));
const realNativeMessaging = await import("@/utils/native-messaging");
mock.module("@/utils/native-messaging", () => ({
  ...realNativeMessaging,
  nmhListTasks: listTasks,
}));

// 必须先 mock 再加载被测模块（与 host-page-scripts.test.ts 同一约定），故此处动态导入。
const { addSendObserver, describeSendError, fallbackAfterSendFailure, sendToFluxDown } = await import("./sender");
const observed: SendOutcome[] = [];
addSendObserver((_input, outcome) => observed.push(outcome));
const { requestRecordCache } = await import("./request-cache");
const { getCachedSettings } = await import("./settings-cache");
const { recordCapturedRequest } = await import("./request-record");
const { setLocale } = await import("@/utils/i18n");

// 去重状态是模块级的（3s 窗口），每个用例用独立 URL 隔离。
let seq = 0;
let url = "";
const form = (id: string) => ({ kind: "formData" as const, fields: { id: [id] } });
const post = (id: string) => recordCapturedRequest(requestRecordCache, url, "POST", form(id), Date.now());

beforeEach(() => {
  url = `https://oa.example.com/api/export?case=${(seq += 1)}`;
  reply = { success: true, channel: "local" };
  for (const fn of [download, openTab, notification, markAppUp, probeAppReachable, armPoll, listTasks]) fn.mockClear();
  observed.length = 0;
  dispatched.length = 0;
  requestRecordCache.clear();
});

describe("sendToFluxDown 自动拦截去重接线", () => {
  test("同 URL 的两次 GET 自动拦截只送达一次", async () => {
    const [a, b] = await Promise.all([
      sendToFluxDown({ url, origin: "intercept" }),
      sendToFluxDown({ url, origin: "intercept" }),
    ]);
    expect(dispatched).toHaveLength(1);
    expect(a.success && b.success).toBe(true);
  });

  test("同 URL、不同 POST body 的两次自动拦截都要送达（不得静默丢弃第二个）", async () => {
    post("1");
    await sendToFluxDown({ url, origin: "intercept" });
    post("2");
    const second = await sendToFluxDown({ url, origin: "intercept" });
    expect(second.success).toBe(true);
    expect(dispatched.map((r) => r.method)).toEqual(["POST", "POST"]);
    expect(dispatched.map((r) => r.body)).toEqual([form("1"), form("2")]);
  });

  test("同 URL、同 POST body 的重复自动拦截仍只送达一次", async () => {
    post("1");
    await sendToFluxDown({ url, origin: "intercept" });
    post("1");
    await sendToFluxDown({ url, origin: "intercept" });
    expect(dispatched).toHaveLength(1);
  });

  test("同 URL 的 GET 与 POST 互不去重", async () => {
    await sendToFluxDown({ url, origin: "intercept" });
    post("1");
    await sendToFluxDown({ url, origin: "intercept" });
    expect(dispatched.map((r) => r.method)).toEqual([undefined, "POST"]);
  });

  test("手动发送与带 channel 的发送不去重", async () => {
    await sendToFluxDown({ url });
    await sendToFluxDown({ url });
    await sendToFluxDown({ url, origin: "intercept", channel: "local" });
    await sendToFluxDown({ url, origin: "intercept", channel: "local" });
    expect(dispatched).toHaveLength(4);
  });
});

describe("普通网页自动拦截回执", () => {
  const intercept = () => sendToFluxDown({ url, origin: "intercept", filename: "report.pdf" });
  function expectNoRetry() {
    expect(dispatched).toHaveLength(1);
    expect(listTasks).not.toHaveBeenCalled();
    expect(probeAppReachable).not.toHaveBeenCalled();
    expect(download).not.toHaveBeenCalled();
    expect(openTab).not.toHaveBeenCalled();
  }

  for (const receipt of [{ taskId: "task-1" }, { data: { taskId: "task-1" } }]) {
    test(`本机直接建任务，文件名与 URL 无关 ${JSON.stringify(receipt)}`, async () => {
      reply = { success: true, channel: "local", ...receipt };
      const result = await intercept();
      expect(result).toMatchObject({ success: true, channel: "local", taskId: "task-1" });
      expect(observed).toEqual([result]);
      expect(markAppUp).toHaveBeenCalledTimes(1);
      expect(armPoll).toHaveBeenCalledWith("local");
      expectNoRetry();
    });
  }

  test("确认框事务原样交给跟踪器，重复拦截不重复登记", async () => {
    const data = { transactionIds: ["pending-1"] };
    reply = { success: true, channel: "local", data };
    const result = await intercept();
    expect(await intercept()).toEqual(result);
    expect(result).toMatchObject({ success: true, channel: "local", data });
    expect(result.taskId).toBeUndefined();
    expect(observed).toEqual([result]);
    expectNoRetry();
  });

  for (const receipt of [
    {}, { taskId: " " }, { data: { taskId: 42 } }, { taskId: "a", data: { taskId: "b" } },
    { taskId: "https://example.invalid/?token=secret" },
    { taskId: "a", data: { transactionIds: ["pending"] } },
  ]) {
    test(`本机已接收但无法确认建任务 ${JSON.stringify(receipt)}`, async () => {
      reply = { success: true, channel: "local", ...receipt };
      const result = await intercept();
      expect(result.success).toBe(true);
      expect(result.taskId).toBeUndefined();
      expectNoRetry();
    });
  }

  for (const channel of ["remote", undefined] as const) {
    test(`实际通道 ${channel} 不认作本机任务，不启动本机轮询`, async () => {
      reply = { success: true, channel, taskId: "not-local" };
      const result = await intercept();
      expect(result.success).toBe(true);
      expect(result.channel).toBe(channel);
      expect(result.taskId).toBeUndefined();
      expect(markAppUp).not.toHaveBeenCalled();
      expect(armPoll).not.toHaveBeenCalled();
      expectNoRetry();
    });
  }

  test("明确拒绝按设置回退，复用原 POST 请求体", async () => {
    reply = { success: false, channel: "local", message: "queue full" };
    post("123");
    const result = await intercept();
    expect(result.success).toBe(false);
    expect(result.deliveryUncertain).toBeUndefined();
    expect(download).not.toHaveBeenCalled();
    await fallbackAfterSendFailure(url, "report.pdf");
    expect(probeAppReachable).not.toHaveBeenCalled();
    expect(download).toHaveBeenCalledTimes(1);
    expect(download.mock.calls[0][0]).toMatchObject({ url, filename: "report.pdf", method: "POST", body: "id=123" });
  });

  test("关闭拒绝回退后仅通知，明确拒绝不会阻止下次投递", async () => {
    const settings = await getCachedSettings();
    const previous = settings.fallbackOnReject;
    settings.fallbackOnReject = false;
    try {
      reply = { success: false, channel: "local", message: "queue full" };
      expect((await intercept()).success).toBe(false);
      await fallbackAfterSendFailure(url);
      expect(notification).toHaveBeenCalledTimes(1);
      expectNoRetry();
      reply = { success: true, channel: "local", taskId: "next" };
      expect((await intercept()).taskId).toBe("next");
      expect(dispatched).toHaveLength(2);
    } finally {
      settings.fallbackOnReject = previous;
    }
  });

  test("本机无法建立连接且探活失败时仍可回退", async () => {
    reply = { success: false, channel: "local", message: "native_messaging_unavailable" };
    expect((await intercept()).success).toBe(false);
    await fallbackAfterSendFailure(url);
    expect(probeAppReachable).toHaveBeenCalledTimes(1);
    expect(download).toHaveBeenCalledTimes(1);
  });

  test("没有失败回执不能仅凭探活离线重放", async () => {
    await fallbackAfterSendFailure(url);
    expect(probeAppReachable).not.toHaveBeenCalled();
    expect(download).not.toHaveBeenCalled();
  });

  for (const [reason, failure] of [
    ["本机超时", { success: false, channel: "local", message: "native_delivery_uncertain_timeout" }],
    ["本机断连", { success: false, channel: "local", message: "port disconnected" }],
    ["结构化未确认", { success: false, channel: "local", message: "lost", data: { deliveryUncertain: true } }],
    ["远端超时", { success: false, channel: "remote", message: "remote_unreachable: timeout" }],
    ["远端非协议响应", { success: false, channel: "remote", message: "remote_bad_response: redirected" }],
    ["网关超时", { success: false, channel: "remote", message: "HTTP 504" }],
    ["被空白包围的网关故障", { success: false, channel: "remote", message: " HTTP 502 Bad Gateway " }],
    ["远端声称本机尚未写入", { success: false, channel: "remote", message: "postMessage failed" }],
    ["顶层事务与拒绝冲突", { success: false, channel: "local", message: "rejected", transactionIds: ["tx"] }],
    ["成功与超时冲突", { success: true, channel: "local", message: "timeout" }],
    ["失败却有任务 ID", { success: false, channel: "local", message: "failed", data: { taskId: "task" } }],
    ["失败却有待确认事务", { success: false, channel: "local", message: "failed", data: { transactionIds: ["tx"] } }],
    ["矛盾的送达标记", { success: true, channel: "local", data: { deliveryUncertain: true } }],
    ["无失败原因", { success: false }],
    ["通道未知", { success: false, message: "invalid reply" }],
    ["发送异常", new Error("lost reply")],
  ] as const) {
    test(`${reason}，并发和短窗内的重复拦截都不重放`, async () => {
      reply = failure;
      const results = await Promise.all([intercept(), intercept()]);
      results.push(await intercept());
      for (const result of results) {
        expect(result).toMatchObject({ success: false, deliveryUncertain: true });
        await fallbackAfterSendFailure(url);
      }
      expectNoRetry();
      expect(notification).toHaveBeenCalledTimes(1);
    });
    test(`手动发送同样返回 deliveryUncertain — ${reason}`, async () => {
      reply = failure;
      const result = await sendToFluxDown({ url, channel: "channel" in failure ? failure.channel : undefined });
      expect(result).toMatchObject({ success: false, deliveryUncertain: true });
      expectNoRetry();
    });
  }

  test("手动发送由路由选中远端，超时标为未确认，鉴权拒绝仍是明确失败", async () => {
    reply = { success: false, channel: "remote", message: "remote_unreachable: timeout" };
    expect(await sendToFluxDown({ url })).toMatchObject({ success: false, channel: "remote", deliveryUncertain: true });
    reply = { success: false, channel: "remote", message: "remote_auth_failed" };
    const rejected = await sendToFluxDown({ url, channel: "remote" });
    expect(rejected).toMatchObject(reply);
    expect(rejected.deliveryUncertain).toBeUndefined();
    await fallbackAfterSendFailure(url, undefined, false, "remote");
    expect(download).not.toHaveBeenCalled();
  });

  test("自动选中远端后明确拒绝也只通知，不探活、不回放 POST、短窗内不再发", async () => {
    reply = { success: false, channel: "remote", message: "remote_auth_failed" };
    for (let i = 0; i < 2; i++) {
      post("remote");
      const result = await intercept();
      expect(result).toMatchObject(reply);
      expect(result.deliveryUncertain).toBeUndefined();
      await fallbackAfterSendFailure(url);
    }
    expect(notification).toHaveBeenCalledTimes(1);
    expectNoRetry();
  });

  test("CloudItems 收到远端超时即停止，未确认项不进入可重试的拒绝列表", async () => {
    const { downloadCloudItems } = await import("./downloads");
    reply = { success: false, channel: "remote", message: "remote_unreachable: timeout" };
    const items = ["first", "second"].map(name => ({ url: `https://d.pcs.baidu.com/file/${name}` }));
    const result = await downloadCloudItems(items, 7, "https://pan.baidu.com/s/fixture", "remote");
    expect(result).toMatchObject({ success: false, deliveryUncertain: true, sent: 0, failed: 0, rejected: [] });
    expect(dispatched.map(request => request.url)).toEqual([items[0].url]);
    expectNoRetry();
  });

  for (const channel of ["local", "remote"] as const) {
    test(`${channel} 去重、失败与回退日志和通知不带签名链接`, async () => {
      url += "&token=PRIVATE_VALUE";
      reply = { success: false, channel, message: `rejected ${url}` };
      const settings = await getCachedSettings();
      const notifyLocal = settings.notifyLocalTask;
      settings.notifyLocalTask = true;
      const info = spyOn(console, "info").mockImplementation(() => {});
      const log = spyOn(console, "log").mockImplementation(() => {});
      try {
        const results = await Promise.all([intercept(), intercept()]);
        for (const result of results) {
          expect(result.success).toBe(false);
          await fallbackAfterSendFailure(url);
        }
        expect(dispatched).toHaveLength(1);
        expect(download).toHaveBeenCalledTimes(channel === "local" ? 1 : 0);
        expect(notification).toHaveBeenCalledTimes(1);
        expect(JSON.stringify([results, info.mock.calls, log.mock.calls, notification.mock.calls])).not.toContain("PRIVATE_VALUE");
      } finally {
        settings.notifyLocalTask = notifyLocal;
        info.mockRestore();
        log.mockRestore();
      }
    });
  }

  test("远端已接收但无文件名，通知只用主机名兜底", async () => {
    reply = { success: true, channel: "remote" };
    const result = await sendToFluxDown({ url: "https://oa.example.com/?token=PRIVATE_VALUE", origin: "intercept" });
    expect(result.success).toBe(true);
    expect(notification).toHaveBeenCalledTimes(1);
    expect(notification.mock.calls[0][1]).toContain("oa.example.com");
    expect(notification.mock.calls[0][1]).not.toContain("PRIVATE_VALUE");
    expectNoRetry();
  });
});

describe("describeSendError", () => {
  test("Native Messaging 送达不确定错误映射为可操作文案", () => {
    setLocale("zh-CN");
    expect(describeSendError("native_delivery_uncertain_port_disconnected")).toContain("下载桥已断开");
    expect(describeSendError("native_delivery_uncertain_timeout")).toContain("下载桥响应超时");
    expect(describeSendError("native_delivery_uncertain_app_not_running")).toContain("未确认 FluxDown 正在运行");
    expect(describeSendError("port disconnected")).toContain("无法连接到 FluxDown 应用");
  });
});
