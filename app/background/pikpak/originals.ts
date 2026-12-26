import { schedule } from "./schedule.ts";
import type { Semaphore } from "async-mutex";
import type { DownloadJob, PikPakServiceDeps, ShareContext, ShareTreeFile } from "./model.ts";
import { splitRelativePath } from "./model.ts";
import { originalLink, readDetails, type VerifiedItem } from "./links.ts";

// 目录浏览不占原件校验名额。同一标签最多排队四项，防止大目录挤占整个队列。
export async function tryDirect(
  deps: PikPakServiceDeps,
  checks: Semaphore,
  share: ShareContext,
  targets: ShareTreeFile[],
  pageUrl: string,
  job?: DownloadJob,
): Promise<VerifiedItem[] | null> {
  let done = 0;
  let details = 0;
  let probing = 0;
  let stop = false;
  const report = () => job?.progress({ stage: "verify", done, total: targets.length, details, probing });
  report();
  const output: VerifiedItem[] = [];
  const entries = targets.entries();
  async function verify(index: number, target: ShareTreeFile) {
    if (stop) return;
    job?.signal.throwIfAborted();
    details++;
    report();
    job?.signal.throwIfAborted();
    const info = await readDetails(share, target);
    details--;
    if (stop) return;
    job?.signal.throwIfAborted();
    probing++;
    report();
    const link = await originalLink(deps, info, target, pageUrl, job?.signal);
    probing--;
    if (!link) {
      stop = true;
      return;
    }
    const { filename, relativePath } = splitRelativePath(target.relativePath);
    output[index] = { ...link, filename, ...(relativePath ? { relativePath } : {}), referrer: pageUrl };
    done++;
    report();
  }
  const work = async () => {
    try {
      for (const [index, target] of entries) {
        if (stop) break;
        await schedule(checks, job?.signal, () => verify(index, target));
      }
    } catch (error) {
      stop = true;
      throw error;
    }
  };
  // 原匿名任务必须全部退出才能开始登录重试，避免旧进度串入新阶段。
  const results = await Promise.allSettled(Array.from({ length: Math.min(4, targets.length) }, work));
  job?.signal.throwIfAborted();
  const failure = results.find(r => r.status === "rejected");
  if (failure) throw failure.reason;
  return done === targets.length ? output : null;
}
