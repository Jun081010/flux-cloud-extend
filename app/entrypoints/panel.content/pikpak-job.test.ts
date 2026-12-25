import { test, expect } from "bun:test";
import { startJob, progressLabel, receiptLabel } from "./pikpak-job";
import type { PikPakJobMessage } from "@/background/protocol";

function fixture(idle = 5000) {
  const messages: string[] = [];
  const updates: string[] = [];
  let receive!: (msg: PikPakJobMessage) => void;
  let disconnect!: () => void;
  const port = {
    onMessage: { addListener(fn: typeof receive) { receive = fn; } },
    onDisconnect: { addListener(fn: typeof disconnect) { disconnect = fn; } },
    postMessage(msg: { type: string }) { messages.push(msg.type); },
    disconnect() { disconnect(); },
  };
  const job = startJob(() => port as unknown as ReturnType<Parameters<typeof startJob>[0]>,
    { op: "download", ids: ["item"] }, p => updates.push(progressLabel(p)), idle);
  return { ...job, messages, updates, receive, disconnect };
}

test("停止只发一次，仍接收已在途的回执，忽略晚到进度", async () => {
  const f = fixture();
  f.receive({ type: "progress", progress: { stage: "verify", done: 38, total: 120, details: 3, probing: 1 } });
  f.stop();
  f.stop();
  f.receive({ type: "progress", progress: { stage: "send", done: 40, total: 120 } });
  f.receive({ type: "end", result: { ok: false, cancelled: true, sent: 9, failed: 1, notSent: 110 } });
  expect(f.updates).toEqual(["校验原件 38 / 120（详情 3 · 原件 1）"]);
  expect(f.messages).toEqual(["start", "stop"]);
  expect(receiptLabel(await f.result)).toBe("已提交 9 · 失败 1 · 未发送 110");
});

for (const reason of ["idle", "disconnect"]) {
  test(reason + " 视为未知，不能重发或覆盖结果", async () => {
    const f = fixture(20);
    if (reason === "disconnect") f.disconnect();
    const result = await f.result;
    f.receive({ type: "end", result: { ok: true, sent: 1 } });
    f.stop();
    expect(result.deliveryUncertain).toBe(true);
    expect(result.ok).toBe(false);
    expect(f.messages).toEqual(["start"]);
  });
}
