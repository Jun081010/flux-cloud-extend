/** 下载回执的唯一判定入口。无运行时依赖，不连接宿主、不探活、不执行重试。 */
import type { ApiResponse, BatchReceipt } from "./native-messaging";

const lostReplyEntries = [
  ["port disconnected", "native_delivery_uncertain_port_disconnected"],
  ["timeout", "native_delivery_uncertain_timeout"],
  ["app_not_running", "native_delivery_uncertain_app_not_running"],
] as const;

export type NativeDeliveryUncertainCode = typeof lostReplyEntries[number][1];
const lostReplyCodes = new Map<string, NativeDeliveryUncertainCode>(lostReplyEntries);
export function isDeliveryUncertainMessage(message?: string): boolean {
  return message?.startsWith("native_delivery_uncertain_") === true;
}

function beforeWrite(message: string): boolean {
  return message === "native_messaging_unavailable" || message === "postMessage failed";
}

/** 供 capabilities 等无副作用的探测使用。不可达不代表下载尚未写入。 */
export function isUnreachableFailure({ success, message, data }: ApiResponse): boolean {
  return !success && typeof message === "string" && record(data)?.deliveryUncertain !== true &&
    (beforeWrite(message) || lostReplyCodes.has(message) || message.startsWith("remote_unreachable"));
}

export type DeliveryReceipt = { response: ApiResponse } & (
  | { kind: "prewrite"; retryNative: boolean }
  | { kind: "rejected" | "uncertain" | "partial" }
  | { kind: "pending"; transactionIds: string[] }
  | { kind: "handed-off"; taskId?: string }
);
export type DeliveryFailure = Exclude<DeliveryReceipt["kind"], "partial" | "pending" | "handed-off">;

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function batchCounts(value: unknown, size?: number): BatchReceipt | undefined {
  const batch = record(value);
  if (!batch || !size || batch.total !== size) return;
  const { sent, failed } = batch;
  if (typeof sent !== "number" || typeof failed !== "number" ||
    !Number.isSafeInteger(sent) || !Number.isSafeInteger(failed) || sent < 0 || failed < 0 || sent + failed > size) return;
  return { total: size, sent, failed };
}

/** 只接受非空标识符，不把签名地址当作任务号传给面板或跟踪器。 */
function id(value: unknown): string | undefined {
  if (typeof value !== "string" || /(?::|%3a)(?:\/\/|%2f%2f)/i.test(value)) return;
  return value.trim() || undefined;
}

/** 空列表表示没有待确认事务，undefined 表示字段畸形或两处证据冲突。 */
function confirmationIds(direct: unknown, nested: unknown): string[] | undefined {
  if (direct != null && nested != null) {
    if (!Array.isArray(direct) || !Array.isArray(nested) ||
      direct.length !== nested.length || direct.some((value, index) => value !== nested[index])) return;
  }
  const values = direct ?? nested ?? [];
  if (!Array.isArray(values)) return;
  const ids = values.map(id).filter((value): value is string => !!value);
  return ids.length === values.length ? ids : undefined;
}

/**
 * source 由调用者指定，不能信任入站消息自报的 channel。
 * native 表示尚未裁剪的 shared.send 回执，local / remote 表示路由已选定通道。
 * batchSize 只用于批量请求。余数是未确认项，部分成功不能当作整批拒绝。
 */
export function readDeliveryReceipt(
  raw: unknown,
  source: "native" | ApiResponse["channel"],
  batchSize?: number,
): DeliveryReceipt {
  const reply = record(raw) ?? {};
  const data = record(reply.data);
  const message = typeof reply.message === "string" ? reply.message.trim() : "";
  const local = source === "native" || source === "local";
  const response: ApiResponse = { success: reply.success === true };
  if (source === "local" || source === "remote") response.channel = source;
  if (message) response.message = message;
  const batch = batchCounts(reply.batch, batchSize);
  const code = lostReplyCodes.get(message);
  const uncertain = (): DeliveryReceipt => {
    response.success = false;
    response.data = { ...data, deliveryUncertain: true };
    if (source === "native" && code) {
      response.message = code;
      response.data = { ...data, deliveryUncertain: true, originalMessage: message };
    }
    if (batchSize) {
      response.batch = batch && batch.sent + batch.failed < batchSize
        ? batch : { total: batchSize, sent: 0, failed: 0 };
    }
    return { kind: "uncertain", response };
  };

  if (typeof reply.success !== "boolean" || (reply.batch !== undefined && !batch) || data?.batch !== undefined ||
    (reply.data != null && !data) || (data?.success !== undefined && data.success !== reply.success) ||
    (reply.deliveryUncertain != null && reply.deliveryUncertain !== false) ||
    (data?.deliveryUncertain != null && data.deliveryUncertain !== false) ||
    code || isDeliveryUncertainMessage(message) ||
    /^(?:remote_unreachable|remote_bad_response|HTTP\s+(?:408|5\d\d)\b|unknown$)/i.test(message)) {
    return uncertain();
  }
  if (batch) {
    if (batch.sent + batch.failed !== batch.total) return uncertain();
    response.batch = batch;
    if (batch.sent && batch.failed) {
      response.success = false;
      response.data = data;
      return { kind: "partial", response };
    }
    if (reply.success !== (batch.sent === batch.total)) return uncertain();
  }

  const direct = reply.taskId;
  const nested = data?.taskId;
  const transactionIds = confirmationIds(reply.transactionIds, data?.transactionIds);
  if (!transactionIds) return uncertain();
  if (!reply.success) {
    if ((!local && source !== "remote") || !message || direct != null || nested != null || transactionIds.length) {
      return uncertain();
    }
    if (beforeWrite(message)) {
      // nmh-shared 仅用带匹配 msg_id 的宿主回复结算请求。宿主即使回了相同文案，
      // 也不能冒充 connectNative / postMessage 同步失败，更不能让远端授权重试。
      if (!local || reply.msg_id !== undefined || reply.data != null || message !== reply.message) {
        return uncertain();
      }
      // 旧版逐项投递后的完整失败汇总不再具备整批重试资格，保留已证实的失败数。
      if (batch) return source === "local" ? { kind: "rejected", response } : uncertain();
      return { kind: "prewrite", retryNative: source === "native" && message === "postMessage failed", response };
    }
    response.data = reply.data;
    return { kind: "rejected", response };
  }

  if (beforeWrite(message) || message === "remote_auth_failed" || message === "remote_not_configured" ||
    /^unknown action\b|^HTTP\s+4\d\d\b/i.test(message)) return uncertain();
  // 确认框优先于任务号。顶层和嵌套任务号冲突时只报告已交接，不能凭此猜测建任务。
  const { taskId: _taskId, transactionIds: _transactions, ...metadata } = data ?? {};
  if (Object.keys(metadata).length) response.data = metadata;
  if (local && transactionIds.length) {
    response.data = { ...metadata, transactionIds };
    return { kind: "pending", transactionIds, response };
  }
  if (local && !batchSize && (direct == null || nested == null || direct === nested)) {
    const taskId = id(direct ?? nested);
    if (taskId) {
      response.taskId = taskId;
      response.data = { ...metadata, taskId };
      return { kind: "handed-off", taskId, response };
    }
  }
  return { kind: "handed-off", response };
}

/** 先合并 HTTP 与原始 JSON 证据，再裁剪远端字段。服务端的文案不能覆盖网关错误。 */
export function remoteDeliveryResponse(status: number, raw: unknown): ApiResponse {
  const reply = record(raw) ?? {};
  const auth = status === 401 || status === 403;
  const ok = status >= 200 && status < 300;
  let message = typeof reply.message === "string" ? reply.message.trim() : undefined;
  if (auth) message = "remote_auth_failed";
  else if (status < 200 || (status >= 300 && status < 400)) message = "remote_bad_response: HTTP " + status;
  else if (status === 408 || status >= 500 || (!ok && (reply.success !== false || !message))) message = "HTTP " + status;
  else if (typeof reply.success !== "boolean") message = "remote_bad_response: not a FluxDown JSON reply";

  // 401/403 即使没有 JSON 也能证明鉴权拒绝。若正文另有任务、事务或成功标志，仍按冲突处理。
  const success = auth && reply.success === undefined ? false : reply.success;
  const receipt = readDeliveryReceipt({ ...reply, success, message }, "remote");
  if (receipt.response.success) return { success: true, message };
  const transactionIds = confirmationIds(reply.transactionIds, record(reply.data)?.transactionIds);
  return {
    success: false,
    message,
    data: {
      httpStatus: status,
      ...(receipt.kind === "uncertain" ? { deliveryUncertain: true } : {}),
      ...(transactionIds?.length ? { transactionIds } : {}),
    },
  };
}

/** 旧桌面端逐条响应和远程 POST 共用计数。合并请求只有请求级应答，不能拆成逐项回执。 */
export function aggregateBatchResponses(
  results: ApiResponse[],
  sizes?: number[],
  channel: "local" | "remote" = "local",
): ApiResponse {
  const batch = { total: 0, sent: 0, failed: 0 };
  const transactionIds: string[] = [];
  let firstFailure: DeliveryReceipt | undefined;
  results.forEach((result, index) => {
    const size = sizes?.[index] ?? 1;
    batch.total += size;
    const receipt = readDeliveryReceipt(result, channel);
    if (receipt.kind === "pending") transactionIds.push(...receipt.transactionIds);
    if (!receipt.response.success) firstFailure ??= receipt;
    if (size !== 1 || receipt.kind === "uncertain") return;
    if (receipt.response.success) batch.sent++;
    else batch.failed++;
  });
  // 仅单个远程请求的状态能代表整次投递。多请求场景不把其中一个状态套给全部条目。
  const data = channel === "remote" && results.length === 1
    ? record(firstFailure?.response.data)
    : transactionIds.length ? { transactionIds } : undefined;
  if (!firstFailure && batch.total > 0) {
    return batch.sent === batch.total ? { success: true, batch, data } : { success: true };
  }
  if (results.length === 1 && batch.total > 1 && firstFailure && firstFailure.kind !== "uncertain") {
    return firstFailure.response;
  }
  return {
    success: false,
    batch,
    message: firstFailure?.response.message ?? "All items failed",
    data: batch.sent + batch.failed < batch.total ? { ...data, deliveryUncertain: true } : data,
  };
}
