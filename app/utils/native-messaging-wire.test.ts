import { describe, expect, mock, test } from "bun:test";

// 使用实际的 nmh-shared 匹配 msg_id，只替换浏览器端口。
const frames: string[] = [];
const replies: Array<Record<string, unknown> | Error> = [];
mock.module("./connection-diagnostics", () => ({ recordConnectionDiagnostic() {} }));
mock.module("wxt/browser", () => ({
  browser: {
    runtime: {
      connectNative: () => {
        let receive: (frame: unknown) => void;
        return {
          onMessage: { addListener(fn: typeof receive) { receive = fn; } },
          onDisconnect: { addListener() {} },
          disconnect() {},
          postMessage(frame: { action: string; msg_id: number }) {
            frames.push(frame.action);
            const reply = replies.shift();
            if (reply instanceof Error) throw reply;
            receive({ msg_id: frame.msg_id, ...reply });
          },
        };
      },
      getPlatformInfo: async () => ({ os: "windows" }),
    },
    storage: {
      local: { get: async () => ({}), set: async () => {} },
      sync: { get: async () => ({}), set: async () => {} },
    },
  },
}));

const { nmhSendDownloadRequest, nmhSendBatchDownloadRequest, toBatchWireItem } = await import("./native-messaging");

test("仅端口同步抛错可重试一次，宿主回同名错误不会再次写入", async () => {
  const request = { url: "https://example.invalid/file.zip" };
  const hostError = { success: false, message: "postMessage failed" };
  frames.length = 0;
  replies.push(new Error("stale port"), { success: true, taskId: "created" });
  expect(await nmhSendDownloadRequest(request)).toMatchObject({ success: true, taskId: "created" });
  expect(frames).toEqual(["download", "download"]);
  replies.push(hostError);
  expect(await nmhSendDownloadRequest(request)).toMatchObject({
    success: false, data: { deliveryUncertain: true },
  });
  replies.push(hostError);
  expect(await nmhSendBatchDownloadRequest([request])).toMatchObject({
    success: false, batch: { total: 1, sent: 0, failed: 0 }, data: { deliveryUncertain: true },
  });
  expect(frames).toEqual(["download", "download", "download", "batch_download"]);
  expect(replies).toHaveLength(0);
});

describe("toBatchWireItem", () => {
  test("把任务级 proxyUrl 序列化进批量 wire 条目", () => {
    const wire = toBatchWireItem({
      url: "https://video.twimg.com/a.m3u8",
      filename: "clip.mp4",
      proxyUrl: "http://127.0.0.1:7897",
    });
    expect(wire.proxyUrl).toBe("http://127.0.0.1:7897");
  });

  test("没有代理时省略字段，交由引擎使用全局配置", () => {
    const wire = toBatchWireItem({
      url: "https://video.twimg.com/a.m3u8",
      proxyUrl: "",
    });
    expect("proxyUrl" in wire).toBe(false);
  });
});
