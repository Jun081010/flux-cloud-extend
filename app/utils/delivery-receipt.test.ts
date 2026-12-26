import { expect, test } from "bun:test";
import { aggregateBatchResponses, isUnreachableFailure, readDeliveryReceipt } from "./delivery-receipt";

test("写入前失败限于本机传输层，同名宿主回包、远端和通道缺失均不能授权再写", () => {
  for (const message of ["postMessage failed", "native_messaging_unavailable"]) {
    const failed = { success: false, message };
    expect(readDeliveryReceipt(failed, "native")).toMatchObject({ kind: "prewrite", retryNative: message === "postMessage failed" });
    expect(readDeliveryReceipt(failed, "local")).toMatchObject({ kind: "prewrite", retryNative: false });
    expect(readDeliveryReceipt(failed, undefined).kind).toBe("uncertain");
    expect(readDeliveryReceipt({ ...failed, channel: "local" }, "remote").kind).toBe("uncertain");
    for (const extra of [
      { msg_id: 1 }, { taskId: 0 }, { taskId: "" }, { transactionIds: ["tx"] },
      { data: { taskId: "t" } }, { data: { transactionIds: "tx" } }, { data: { deliveryUncertain: true } },
      { data: { batch: { total: 1, sent: 1, failed: 0 } } }, { success: "false" }, { message: " " + message },
    ]) {
      for (const size of [undefined, 1]) {
        const receipt = readDeliveryReceipt({ ...failed, ...extra }, "native", size);
        expect(receipt.kind).toBe("uncertain");
        expect(receipt.response).toMatchObject({ success: false, data: { deliveryUncertain: true } });
        expect(readDeliveryReceipt(receipt.response, "local", size).kind).toBe("uncertain");
      }
    }
  }
});

test("确认中、已交接和直接建任务分开，只有本机一致任务号可对外报告", () => {
  const direct = { success: true, taskId: "task" };
  expect(readDeliveryReceipt(direct, "native")).toMatchObject({ kind: "handed-off", taskId: "task" });
  const pending = readDeliveryReceipt({ ...direct, transactionIds: ["tx"] }, "native");
  expect(pending).toMatchObject({ kind: "pending", transactionIds: ["tx"], response: { success: true } });
  expect(pending.response.taskId).toBeUndefined();
  expect(pending.response.data).toEqual({ transactionIds: ["tx"] });
  expect(readDeliveryReceipt(pending.response, "local").kind).toBe("pending");
  const conflict = readDeliveryReceipt({ ...direct, data: { taskId: "other" } }, "local");
  expect(conflict.kind).toBe("handed-off");
  expect(conflict.response.taskId).toBeUndefined();
  expect(conflict.response.data).toBeUndefined();
  expect(readDeliveryReceipt({ ...direct, data: { taskId: "task" } }, "remote").response)
    .toEqual({ success: true, channel: "remote" });
});

test("缺失、畸形和相互矛盾的回执不能触发旧版拆单", () => {
  for (const raw of [
    null, [], false, {}, { success: 1 }, { success: false, message: 7 }, { success: false, message: "  " },
    { success: false, message: "unknown action", data: { deliveryUncertain: "true" } },
    { success: false, message: "native_delivery_uncertain_new_code" },
    { success: true, message: "unknown action: batch_download" },
    { success: false, message: "unknown action", data: { success: true } },
    { success: false, message: "unknown action", transactionIds: [], data: { transactionIds: ["tx"] } },
    { success: true, transactionIds: ["a"], data: { transactionIds: ["b"] } },
    { success: true, data: { transactionIds: [""] } },
  ]) {
    expect(readDeliveryReceipt(raw, "native", 3)).toMatchObject({
      kind: "uncertain", response: { success: false, data: { deliveryUncertain: true }, batch: { total: 3, sent: 0, failed: 0 } },
    });
  }
});

test("整批拒绝、逐条部分送达与未知余数的语义不同，非法计数不能触发重投", () => {
  const failure = { success: false, message: "queue full" };
  expect(readDeliveryReceipt(failure, "local", 3).kind).toBe("rejected");
  expect(readDeliveryReceipt({ ...failure, batch: { total: 3, sent: 1, failed: 2 } }, "local", 3).kind).toBe("partial");
  const incomplete = { total: 3, sent: 1, failed: 1 };
  expect(readDeliveryReceipt({ ...failure, batch: incomplete }, "local", 3)).toMatchObject({
    kind: "uncertain", response: { batch: incomplete, data: { deliveryUncertain: true } },
  });
  for (const batch of [
    { total: 4, sent: 0, failed: 4 }, { total: 3, sent: 3, failed: 0 }, { total: 3, sent: -1, failed: 4 },
    { total: 3, sent: 0.5, failed: 2.5 }, { total: 3, sent: 2, failed: 2 },
  ]) {
    expect(readDeliveryReceipt({ ...failure, batch }, "local", 3)).toMatchObject({
      kind: "uncertain", response: { batch: { total: 3, sent: 0, failed: 0 } },
    });
  }
});

test("旧版逐条汇总后仍是确认中，仅收集已核验的本机事务", () => {
  const pending = readDeliveryReceipt({ success: true, transactionIds: ["tx1"] }, "native");
  const combined = aggregateBatchResponses([pending.response]);
  expect(readDeliveryReceipt(combined, "local", 1)).toMatchObject({ kind: "pending", transactionIds: ["tx1"] });
  expect(aggregateBatchResponses([pending.response, {
    success: false, message: "refused", data: { transactionIds: ["unverified"] },
  }])).toMatchObject({
    batch: { total: 2, sent: 1, failed: 0 }, data: { transactionIds: ["tx1"], deliveryUncertain: true },
  });
  expect(aggregateBatchResponses([pending.response], [1], "remote").data).toBeUndefined();
});

test("合并成功或拒绝都没有逐项凭据，不能推算组内数量", () => {
  const rejected = { success: false, message: "remote_auth_failed" };
  expect(aggregateBatchResponses([{ success: true }], [3], "remote")).toEqual({ success: true });
  expect(aggregateBatchResponses([rejected], [3], "remote")).toMatchObject(rejected);
  expect(aggregateBatchResponses([{ success: true }, rejected, { success: false, message: "HTTP 503" }], [2, 1, 1], "remote"))
    .toMatchObject({ success: false, batch: { total: 4, sent: 0, failed: 1 }, data: { deliveryUncertain: true } });
});

test("探测不可达与下载可重投分别判断", () => {
  for (const message of ["timeout", "port disconnected", "app_not_running", "remote_unreachable: timeout"]) {
    const reply = { success: false, message };
    expect(isUnreachableFailure(reply)).toBe(true);
    expect(readDeliveryReceipt(reply, "local").kind).toBe("uncertain");
  }
});
