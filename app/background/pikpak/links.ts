import { schedule } from "./schedule.ts";
import type { Semaphore } from "async-mutex";
import { selectPikPakMediaCandidates, type PikPakFileInfo, type PikPakSelectedMedia } from "@/utils/pikpak";
import { isAllowedDownloadUrlForPage } from "@/utils/cloud-sites";
import type { CloudDownloadItem } from "../protocol";
import { PikPakServiceError, type DownloadJob, type PikPakServiceDeps, type ShareContext, type ShareTreeFile } from "./model.ts";
import { verifyFileInfo, verifyRestoredFile } from "./files.ts";

// 有效期只存在于当前操作内。没有可靠时间时保留原有的 Range 校验结果。
export type VerifiedItem = CloudDownloadItem & { expiresAt?: number; contentHash?: string };
export const EXPIRY_MARGIN_MS = 15_000;
export function expiry(media: PikPakSelectedMedia): number | undefined {
  const values = new URL(media.url).searchParams.getAll("expire");
  const raw = media.media?.link?.expire;
  if (typeof raw === "string" || typeof raw === "number") values.push(String(raw));
  const times = values.map(raw => {
    const value = raw.trim();
    if (/^\d{1,13}$/.test(value)) return Number(value) * (value.length > 11 ? 1 : 1000);
    return /^\d{4}-\d{2}-\d{2}T/.test(value) ? Date.parse(value) : NaN;
  }).filter(Number.isFinite);
  return times.length ? Math.min(...times) : undefined;
}

export async function readDetails(share: ShareContext, target: ShareTreeFile, ownId?: string) {
  if (ownId) return share.client.getOwnFile(ownId);
  return share.client.getShareFileInfo({
    shareId: share.shareId, fileId: target.id, passCodeToken: share.passCodeToken,
  });
}

// 匿名、登录、转存及临期续取走相同的身份与原件判定。续取不会执行转存或移动。
export async function originalLink(
  deps: PikPakServiceDeps,
  info: PikPakFileInfo,
  target: ShareTreeFile,
  pageUrl: string,
  signal?: AbortSignal,
  ownId?: string,
): Promise<{ url: string; size?: number; expiresAt?: number; contentHash?: string } | null> {
  const size = ownId ? verifyRestoredFile(info, ownId, target)
    : verifyFileInfo(info, target.id, target.size, target.name, target.hash);
  let needsLogin = false;
  let failure: string | undefined;
  for (const media of selectPikPakMediaCandidates(info)) {
    if (!media.isOriginal || !isAllowedDownloadUrlForPage(pageUrl, media.url)) continue;
    signal?.throwIfAborted();
    const expiresAt = expiry(media);
    if (expiresAt !== undefined && expiresAt <= (deps.now?.() ?? Date.now())) {
      failure = "直链已过期";
      continue;
    }
    const result = await deps.checkIntegrity(media.url, size, target.name, signal);
    signal?.throwIfAborted();
    if (result.ok) return {
      url: media.url, size: result.size ?? size,
      ...(info.hash ? { contentHash: info.hash.toLowerCase() } : {}),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
    };
    if (result.needsLogin === false) failure ??= result.reason || "无法访问媒体地址";
    else needsLogin = true;
  }
  if (failure && !needsLogin) throw new PikPakServiceError("PikPak 媒体地址下载校验失败：" + failure);
  return null;
}

export type LinkSource = {
  share: ShareContext;
  checks: Semaphore;
  ownIds?: Map<string, string>;
};

export function prepareLinks(
  deps: PikPakServiceDeps,
  source: LinkSource,
  items: VerifiedItem[],
  targets: ShareTreeFile[],
  pageUrl: string,
  job?: DownloadJob,
) {
  const now = deps.now ?? Date.now;
  const renewed = new Map<number, Promise<string>>();
  const seen = new Map<string, { hash?: string; size?: number }>();
  const canonical = (url: string) => new URL(url).href.split("#", 1)[0];
  const register = (item: VerifiedItem, index: number) => {
    const hash = targets[index].hash?.toLowerCase() ?? item.contentHash;
    const key = canonical(item.url);
    const previous = seen.get(key);
    if (previous && ((previous.hash && hash && previous.hash !== hash) ||
        (previous.size && item.size && previous.size !== item.size))) {
      throw new PikPakServiceError("不同内容的文件返回相同下载地址，已停止提交。");
    }
    seen.set(key, { hash: hash ?? previous?.hash, size: item.size ?? previous?.size });
  };
  items.forEach(register);
  const stale = (end?: number) => end !== undefined && end <= now() + EXPIRY_MARGIN_MS;
  const expired = () => new PikPakServiceError("直链已过期且无法核对新原件，请重新选择未提交的文件。");

  async function refresh(index: number): Promise<string> {
    const target = targets[index];
    const ownId = source.ownIds?.get(target.id);
    if (source.ownIds && !ownId) throw expired();
    const fresh = await schedule(source.checks, job?.signal, async () => {
      job?.signal.throwIfAborted();
      const info = await readDetails(source.share, target, ownId);
      job?.signal.throwIfAborted();
      return originalLink(deps, info, target, pageUrl, job?.signal, ownId);
    });
    const old = items[index];
    if (!fresh || stale(fresh.expiresAt) || (old.size && fresh.size !== old.size) ||
        (old.contentHash && old.contentHash !== fresh.contentHash) ||
        (canonical(fresh.url) === canonical(old.url) && fresh.expiresAt === undefined)) throw expired();
    register(fresh, index);
    items[index] = { ...old, ...fresh, expiresAt: fresh.expiresAt };
    return fresh.url;
  }

  const prepare = async (index: number) => {
    job?.signal.throwIfAborted();
    if (!stale(items[index].expiresAt)) return items[index].url;
    // 同一项最多取一次新链接，并发调用共享一次在途请求，失败不再重试。
    if (!renewed.has(index)) renewed.set(index, refresh(index));
    const url = await renewed.get(index)!;
    if (stale(items[index].expiresAt)) throw expired();
    return url;
  };
  return Object.assign(prepare, {
    // 账号和标签页检查也可能耗时。写入前同步确认，不使用异步检查之前的时间。
    current: (index: number, url: string) => items[index]?.url === url && !stale(items[index].expiresAt),
  });
}
