import type { CloudDownloadItem, CloudDownloadTaskResult, CloudPageFile, PikPakPageResult, PikPakProgress } from "../protocol";
import { DOWNLOAD_CHUNK_SIZE, type ShareTreeFile, type PikPakRequestContext, type PikPakServiceDeps, directoryItem } from "./model.ts";

import { prepareLinks, type VerifiedItem, type LinkSource } from "./links.ts";

export async function send(
  deps: PikPakServiceDeps,
  items: VerifiedItem[],
  context: PikPakRequestContext,
  targets: ShareTreeFile[],
  source: LinkSource,
  checkAccount?: () => Promise<void>,
): Promise<PikPakPageResult> {
  const prepare = prepareLinks(deps, source, items, targets, context.pageUrl, context.job);
  let sent = 0;
  let pendingConfirmation = 0;
  const { job } = context;
  const rejected: CloudPageFile[] = [];
  const stopped = (unknown = 0): PikPakPageResult => ({
    ok: false, sent, failed, rejected, pendingConfirmation, uncertainCount: unknown, notSent: items.length - sent - failed - unknown,
    deliveryUncertain: unknown > 0, cancelled: !!job?.signal.aborted,
    error: unknown ? "送达状态未知，请核对 FluxDown 任务，避免重复提交。" : "已停止后续发送。",
  });
  let failed = 0;
  let accepted = true;
  let message: string | undefined;
  for (let index = 0; index < items.length; index += DOWNLOAD_CHUNK_SIZE) {
    if (job?.signal.aborted) return stopped();
    job?.progress({ stage: "send", done: index, total: items.length });
    if (job?.signal.aborted) return stopped();
    if (checkAccount) {
      try { await checkAccount(); } catch {
        if (job?.signal.aborted) return stopped();
        return { ...stopped(), error: "无法确认当前登录账号，已停止提交。" };
      }
    }
    const batch: CloudDownloadItem[] = [];
    try {
      // 首次提交及跨批前先复核。真正逐项写入前仍要检查排队期间是否临期。
      for (let i = index; i < Math.min(items.length, index + DOWNLOAD_CHUNK_SIZE); i++) {
        await prepare(i);
        const { expiresAt: _, contentHash: __, ...item } = items[i];
        batch.push(item);
      }
    } catch {
      return job?.signal.aborted ? stopped() : { ...stopped(), error: "无法续取并核对原件，已停止后续发送。" };
    }
    let result: CloudDownloadTaskResult;
    try {
      const batchContext = { ...context, job: {
        signal: job?.signal ?? new AbortController().signal,
        current: (offset: number, url: string) => prepare.current(index + offset, url),
        async beforeSend(offset: number) {
          const url = await prepare(index + offset);
          await checkAccount?.();
          return url;
        },
        progress: (p: PikPakProgress) => job?.progress({ stage: "send", done: index + p.done, total: items.length }),
      } };
      result = await deps.download(batch, batchContext);
    } catch {
      result = { success: false, sent: 0, failed: 0, deliveryUncertain: true };
    }
    const counts = result && [result.sent, result.failed, result.pendingConfirmation ?? 0, result.uncertainCount ?? 0];
    if (!counts || typeof result.success !== "boolean" || counts.some(n => !Number.isInteger(n) || n < 0) ||
        result.sent + result.failed + (result.uncertainCount ?? 0) > batch.length ||
        (result.deliveryUncertain !== undefined && typeof result.deliveryUncertain !== "boolean") ||
        (result.stopped !== undefined && typeof result.stopped !== "boolean") ||
        (!result.success && result.sent === batch.length) ||
        (result.pendingConfirmation ?? 0) > result.sent ||
        (result.deliveryUncertain && (result.uncertainCount === 0 || result.sent + result.failed >= batch.length)) ||
        (!result.deliveryUncertain && result.uncertainCount) ||
        (result.success && (result.sent !== batch.length || result.stopped || result.deliveryUncertain)) ||
        (result.rejected !== undefined && (!Array.isArray(result.rejected) ||
          result.rejected.length > result.failed || new Set(result.rejected).size !== result.rejected.length ||
          result.rejected.some(i => !Number.isInteger(i) || i < 0 || i >= result.sent + result.failed)))) {
      return stopped(batch.length);
    }
    pendingConfirmation += result.pendingConfirmation ?? 0;
    sent += result.sent;
    failed += result.failed;
    for (const offset of result.rejected ?? []) {
      const target = targets[index + offset];
      if (target && offset >= 0 && offset < batch.length) rejected.push(directoryItem(target, target.parentId));
    }
    if (result.deliveryUncertain) return stopped(result.uncertainCount ?? batch.length - result.sent - result.failed);
    if (result.stopped) return { ...stopped(), ...(result.message ? { error: result.message } : {}) };
    if (!result.success || result.sent !== batch.length) accepted = false;
    failed += Math.max(0, batch.length - result.sent - result.failed);
    if (!message && result.message) message = result.message;
  }
  const ok = accepted && sent > 0 && sent === items.length && failed === 0;
  return {
    ok,
    sent,
    failed,
    ...(pendingConfirmation ? { pendingConfirmation } : {}),
    ...(rejected.length ? { rejected } : {}),
    ...(message ? { message } : {}),
    ...(!ok && !message ? { error: "发送到 FluxDown 失败。" } : {}),
  };
}
