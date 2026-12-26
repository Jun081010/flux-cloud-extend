import { Semaphore } from "async-mutex";
import { schedule } from "./schedule.ts";
import { originalLink, type VerifiedItem } from "./links.ts";
import { isPikPakFolder, type PikPakEntry, PikPakError } from "@/utils/pikpak";
import { isAllowedDownloadUrlForPage } from "@/utils/cloud-sites";
import { MAX_DEPTH, MAX_PAGES, MAX_TREE_ENTRIES, DOWNLOAD_CHUNK_SIZE, type PikPakClientLike, type ShareTreeFile, type DriveTreeFile, type ShareContext, type DownloadJob, type PikPakServiceDeps, PikPakServiceError, validId, joinPath, splitRelativePath, addCacheKey } from "./model.ts";
import { verifyRestoredFile, sameRestoredName } from "./files.ts";

export class RestoreService {
  // 共享账号的转存与移动必须串行，否则两次快照可能互相认领对方的新文件。
  private readonly writes = new Semaphore(1);
  private readonly checks: Semaphore;
  private readonly restoredByAccount = new Map<string, string>();
  private readonly deps: PikPakServiceDeps;

  constructor(deps: PikPakServiceDeps, checks: Semaphore) {
    this.checks = checks;
    this.deps = deps;
  }

  async resolve(
    share: ShareContext,
    targets: ShareTreeFile[],
    pageUrl: string,
    checkAccount: () => Promise<void>,
    job?: DownloadJob,
  ): Promise<{ ok: true; items: VerifiedItem[]; ownIds: Map<string, string> } | { ok: false; error: string }> {
    return schedule(this.writes, job?.signal, async () => {
      await checkAccount();
      if (await this.deps.getConsent() !== "allow") {
        return { ok: false, error: "转存授权已变化，请重新选择。" };
      }
      return this.restore(share, targets, pageUrl, checkAccount, job);
    });
  }

  private async restore(
    share: ShareContext,
    targets: ShareTreeFile[],
    pageUrl: string,
    checkAccount: () => Promise<void>,
    job?: DownloadJob,
  ): Promise<{ ok: true; items: VerifiedItem[]; ownIds: Map<string, string> } | { ok: false; error: string }> {
    job?.signal.throwIfAborted();
    job?.progress({ stage: "restore", done: 0, total: targets.length });
    const ownIdByShareId = new Map<string, string>();
    const pending: ShareTreeFile[] = [];
    const readOnlyIds = new Set<string>();
    for (const target of targets) {
      job?.signal.throwIfAborted();
      const cached = share.accountId && this.restoredByAccount.get(this.restoredKey(share, target.id));
      if (!cached) {
        pending.push(target);
        continue;
      }
      try {
        verifyRestoredFile(await share.client.getOwnFile(cached), cached, target);
        // 先前已移动的文件可能已被用户重新整理，重试只读，不再移动。
        readOnlyIds.add(cached);
        ownIdByShareId.set(target.id, cached);
      } catch (error) {
        if (!(error instanceof PikPakError && error.status === 404)) throw error;
        this.restoredByAccount.delete(this.restoredKey(share, target.id));
        pending.push(target);
      }
    }

    const groups = new Map<string, { ancestorIds: string[]; files: ShareTreeFile[] }>();
    for (const target of pending) {
      const key = target.ancestorIds.join("\u0000");
      const group = groups.get(key) ?? { ancestorIds: [...target.ancestorIds], files: [] };
      group.files.push(target);
      groups.set(key, group);
    }

    // 内容摘要只能证明字节一致，不能证明网盘文件由本次转存创建。
    // 缺少服务端映射时允许读取经摘要核对的原件，但不能移动或缓存推断出的 ID。
    for (const group of groups.values()) {
      const before = group.files.some((file) => file.hash)
        ? new Set((await this.listDriveFiles(share.client)).map((entry) => entry.id))
        : undefined;
      job?.signal.throwIfAborted();
      await checkAccount();
      const trace = await share.client.restoreFiles({
        shareId: share.shareId,
        passCodeToken: share.passCodeToken,
        fileIds: group.files.map((file) => file.id),
        ancestorIds: group.ancestorIds,
      });
      job?.signal.throwIfAborted();
      const missing = group.files.filter((file) => !validId(trace[file.id]));
      for (const file of group.files) {
        const ownId = trace[file.id];
        if (validId(ownId)) {
          ownIdByShareId.set(file.id, ownId);
        }
      }
      if (missing.length === 0) continue;
      if (!before || missing.some((file) => !file.hash)) {
        return { ok: false, error: "PikPak 转存未返回文件映射或可核对的内容摘要，已停止移动和下载。请先查看网盘中的转存结果。" };
      }
      let matched = new Map<string, string>();
      for (let attempt = 0; attempt < 6 && matched.size < missing.length; attempt += 1) {
        job?.signal.throwIfAborted();
        const after = await this.listDriveFiles(share.client);
        matched = this.matchNewDriveFiles(before, after, missing, new Set(ownIdByShareId.values()));
        if (matched.size === missing.length) break;
        await this.deps.sleep(400);
      }
      if (matched.size !== missing.length) {
        return {
          ok: false,
          error: "PikPak 转存已完成，但无法在当前账号网盘中确认新文件，请稍后重试。",
        };
      }
      for (const file of missing) {
        const ownId = matched.get(file.id);
        if (!ownId) continue;
        ownIdByShareId.set(file.id, ownId);
        readOnlyIds.add(ownId);
      }
    }

    const ownIds = [...ownIdByShareId.values()];
    if (ownIds.length !== targets.length || new Set(ownIds).size !== ownIds.length) {
      return { ok: false, error: "PikPak 转存后缺少部分文件映射，请稍后重试。" };
    }

    const movable = ownIds.filter((id) => !readOnlyIds.has(id));
    if (movable.length > 0) {
      // 先核对整批目标，再创建目录或移动。转存后服务端可能给同名文件添加序号。
      for (const target of targets) {
        const ownId = ownIdByShareId.get(target.id)!;
        if (readOnlyIds.has(ownId)) continue;
        job?.signal.throwIfAborted();
        const info = await share.client.getOwnFile(ownId);
        verifyRestoredFile(info, ownId, target);
      }
      job?.signal.throwIfAborted();
      await checkAccount();
      const fluxDownId = await this.ensureFluxDownFolder(share.client, checkAccount);
      for (let index = 0; index < movable.length; index += DOWNLOAD_CHUNK_SIZE) {
        job?.signal.throwIfAborted();
        await checkAccount();
        await share.client.moveFiles(movable.slice(index, index + DOWNLOAD_CHUNK_SIZE), fluxDownId);
      }
    }

    const items: VerifiedItem[] = [];
    for (const target of targets) {
      const ownId = ownIdByShareId.get(target.id) || "";
      job?.signal.throwIfAborted();
      job?.progress({ stage: "restore", done: items.length, total: targets.length, name: target.name });
      const resolved = await schedule(this.checks, job?.signal, () =>
        this.resolveOwnMedia(share.client, ownId, target, pageUrl, job));
      if (!resolved || !isAllowedDownloadUrlForPage(pageUrl, resolved.url)) {
        return { ok: false, error: `PikPak 未返回可下载的完整文件地址：${target.name}` };
      }
      const split = splitRelativePath(target.relativePath);
      items.push({
        ...resolved,
        filename: split.filename,
        ...(split.relativePath ? { relativePath: split.relativePath } : {}),
        size: resolved.size ?? target.size,
        referrer: pageUrl,
      });
    }
    if (share.accountId) {
      for (const [fileId, ownId] of ownIdByShareId) {
        if (!readOnlyIds.has(ownId)) addCacheKey(this.restoredByAccount, this.restoredKey(share, fileId), ownId, 4096);
      }
    }
    return { ok: true, items, ownIds: ownIdByShareId };
  }

  private async resolveOwnMedia(
    client: PikPakClientLike,
    ownId: string,
    target: ShareTreeFile,
    pageUrl: string,
    job?: DownloadJob,
  ) {
    for (let attempt = 0; attempt < 6; attempt++) {
      job?.signal.throwIfAborted();
      const info = await client.getOwnFile(ownId);
      const link = await originalLink(this.deps, info, target, pageUrl, job?.signal, ownId);
      if (link) return link;
      if (attempt < 5) await this.deps.sleep(400);
    }
    return null;
  }

  private async ensureFluxDownFolder(client: PikPakClientLike, checkAccount: () => Promise<void>): Promise<string> {
    let pageToken = "";
    const seenTokens = new Set<string>();
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const result = await client.listDrive({ parentId: "", pageToken });
      const existing = result.files.find((entry) => isPikPakFolder(entry) && entry.name === "FluxDown");
      if (existing) return existing.id;
      pageToken = result.next_page_token ?? "";
      if (!pageToken) break;
      if (seenTokens.has(pageToken)) throw new PikPakServiceError("PikPak 网盘根目录分页出现循环。");
      seenTokens.add(pageToken);
    }
    await checkAccount();
    return (await client.createFolder("FluxDown")).id;
  }

  private async listDriveFiles(client: PikPakClientLike): Promise<DriveTreeFile[]> {
    const output: DriveTreeFile[] = [];
    const visitedFolders = new Set<string>();
    let totalEntries = 0;

    const walk = async (
      parentId: string,
      ancestorIds: string[],
      basePath: string,
      depth: number,
    ): Promise<void> => {
      if (depth > MAX_DEPTH) throw new PikPakServiceError("PikPak 网盘目录层级过深。");
      const key = parentId;
      if (visitedFolders.has(key)) throw new PikPakServiceError("PikPak 网盘目录存在循环。");
      visitedFolders.add(key);
      let pageToken = "";
      const seenTokens = new Set<string>();
      const folders: PikPakEntry[] = [];
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const result = await client.listDrive({ parentId, pageToken });
        for (const entry of result.files) {
          totalEntries += 1;
          if (totalEntries > MAX_TREE_ENTRIES) {
            throw new PikPakServiceError("PikPak 网盘项目过多，无法建立转存快照。");
          }
          if (isPikPakFolder(entry)) {
            folders.push(entry);
          } else {
            output.push({
              ...entry,
              relativePath: joinPath(basePath, entry.name),
              ancestorIds: [...ancestorIds],
              parentId,
            });
          }
        }
        pageToken = result.next_page_token ?? "";
        if (!pageToken) break;
        if (seenTokens.has(pageToken)) throw new PikPakServiceError("PikPak 网盘目录分页出现循环。");
        seenTokens.add(pageToken);
        if (page + 1 >= MAX_PAGES) throw new PikPakServiceError("PikPak 网盘目录分页过多。");
      }
      for (const folder of folders) {
        await walk(
          folder.id,
          [...ancestorIds, folder.id],
          joinPath(basePath, folder.name),
          depth + 1,
        );
      }
    };
    await walk("", [], "", 1);
    return output;
  }

  private matchNewDriveFiles(
    before: Set<string>,
    after: DriveTreeFile[],
    targets: ShareTreeFile[],
    used: Set<string>,
  ): Map<string, string> {
    const fresh = after.filter((entry) => !before.has(entry.id));
    const output = new Map<string, string>();
    for (const target of targets) {
      const matches = fresh.filter((entry) => !used.has(entry.id)
        && !!target.hash && target.hash === entry.hash
        && sameRestoredName(entry.name, target.name)
        && target.size !== undefined && entry.size === target.size);
      if (matches.length !== 1) continue;
      const candidate = matches[0];
      if (targets.some((other) => other !== target && other.size === candidate.size
        && sameRestoredName(candidate.name, other.name))) continue;
      used.add(candidate.id);
      output.set(target.id, candidate.id);
    }
    return output;
  }

  private restoredKey(share: ShareContext, fileId: string): string {
    return JSON.stringify([share.accountId, share.shareId, fileId]);
  }
}
