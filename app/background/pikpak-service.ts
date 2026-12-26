import { parsePikPakShareUrl } from "@/utils/pikpak";
import { Semaphore } from "async-mutex";
import type { CloudPageFile, PikPakPageRequest, PikPakPageResult } from "./protocol";
import { RestorePrompts, verifyManifest } from "./pikpak/consent.ts";
import { parseRequest } from "./pikpak/boundary.ts";
import { LOGIN_MESSAGE, CONSENT_MESSAGE, type ShareTreeFolder, type ShareTreeFile, type ShareContext, type PikPakRequestContext, type PikPakServiceDeps, PikPakServiceError, directoryItem, addCacheKey } from "./pikpak/model.ts";
import { getTree } from "./pikpak/tree.ts";
import { resolveDrop, verifySelection, resolveTargets } from "./pikpak/selection.ts";
import { RestoreService } from "./pikpak/restore.ts";
import { normalizeConsent, isAuthError, errorMessage, shouldRetryWithLogin, ShareSession } from "./pikpak/session.ts";
import { send } from "./pikpak/delivery.ts";
import { tryDirect } from "./pikpak/originals.ts";
export type { PikPakRequestContext, PikPakServiceDeps, PikPakIntegrityResult } from "./pikpak/model.ts";

const AUTO_SEEN_MS = 30_000;

export class PikPakDownloadService {
  private readonly deps: PikPakServiceDeps;
  private readonly now: () => number;
  private readonly active = new Set<string>();
  private readonly checks = new Semaphore(4);
  private readonly session: ShareSession;
  private readonly restore: RestoreService;
  private readonly autoSeen = new Map<string, { at: number; ok: boolean }>();
  private readonly prompts = new RestorePrompts();

  constructor(deps: PikPakServiceDeps) {
    this.deps = deps;
    this.session = new ShareSession(deps);
    this.restore = new RestoreService(deps, this.checks);
    this.now = deps.now ?? (() => Date.now());
  }

  async handle(
    input: unknown,
    context: PikPakRequestContext,
  ): Promise<PikPakPageResult> {
    const parsed = parsePikPakShareUrl(context.pageUrl);
    if (!parsed) return { ok: false, error: "当前页面不是可识别的 PikPak 分享页。" };
    const request = parseRequest(input);
    if (!request) return { ok: false, error: "无效的 PikPak 请求，请重新选择。" };
    try {
      switch (request.op) {
        case "consent-reset":
          this.prompts.reset();
          await this.deps.setConsent("unknown");
          return { ok: true, consent: "unknown" };
        case "status":
        case "list":
          return await this.list(parsed, request.folderId, context);
        case "snapshot":
          return await this.snapshot(parsed, context, request.ids);
        case "download":
        case "auto":
          return await this.runExclusive(parsed, request, context);
        default:
          return { ok: false, error: "不支持的 PikPak 操作。" };
      }
    } catch (error) {
      if (context.job?.signal.aborted) return { ok: false, cancelled: true, error: "已停止后续操作，已发出的转存或移动请求无法撤回。" };
      if (isAuthError(error)) {
        return { ok: false, needsLogin: true, error: LOGIN_MESSAGE };
      }
      return { ok: false, error: errorMessage(error) };
    }
  }

  private async runExclusive(
    parsed: NonNullable<ReturnType<typeof parsePikPakShareUrl>>,
    request: PikPakPageRequest,
    context: PikPakRequestContext,
  ): Promise<PikPakPageResult> {
    const autoKey = JSON.stringify([context.tabId, parsed.shareId, parsed.fileId]);
    const auto = request.op === "auto";
    const now = this.now();
    const previous = this.autoSeen.get(autoKey);
    if (auto && previous && now - previous.at < AUTO_SEEN_MS) {
      if (!previous.ok) return { ok: false, autoHandled: true, error: "上次提交未全部确认，请核对 FluxDown 任务后手动选择未提交的文件。" };
      return { ok: true, sent: 0, failed: 0, autoHandled: true };
    }
    if (this.active.has(autoKey)) return { ok: false, error: "PikPak 正在处理此分享，请稍候。" };
    this.active.add(autoKey);
    try {
      if (!auto) return await this.download(parsed, request, context);
      const result = await this.download(parsed, { op: "download", recursive: true, consent: request.consent }, context);
      if ((result.sent ?? 0) > 0 || result.deliveryUncertain) {
        addCacheKey(this.autoSeen, autoKey, { at: this.now(), ok: result.ok }, 128);
      }
      return { ...result, autoHandled: true };
    } finally {
      this.active.delete(autoKey);
    }
  }

  private async list(
    parsed: NonNullable<ReturnType<typeof parsePikPakShareUrl>>,
    requestedFolderId: string | undefined,
    context: PikPakRequestContext,
  ): Promise<PikPakPageResult> {
    const share = await this.session.withShareContext(parsed, context, async (shareContext, listing) => {
      const tree = await getTree(shareContext, {
        directory: requestedFolderId ?? parsed.fileId ?? "", recursive: false, listing,
      });
      const initialFile = requestedFolderId === undefined && parsed.fileId
        ? tree.files.find((entry) => entry.id === parsed.fileId)
        : undefined;
      const initialFolder = requestedFolderId === undefined && parsed.fileId
        ? tree.folders.find((entry) => entry.id === parsed.fileId)
        : undefined;
      if (requestedFolderId === undefined && parsed.fileId && !initialFolder && !initialFile) {
        throw new PikPakServiceError("指定的 PikPak 文件或目录已失效，请刷新分享页。");
      }
      const folderId = requestedFolderId !== undefined
        ? requestedFolderId
        : initialFolder?.id ?? initialFile?.parentId ?? "";
      const folder = folderId
        ? tree.folders.find((entry) => entry.id === folderId)
        : undefined;
      if (folderId && !folder) throw new PikPakServiceError("未找到该 PikPak 文件夹，请刷新目录。");
      const children: Array<ShareTreeFolder | ShareTreeFile> = [
        ...tree.folders.filter((entry) => entry.parentId === folderId),
        ...tree.files.filter((entry) => entry.parentId === folderId),
      ];
      const items = children.map(entry => directoryItem(entry, folderId));
      const path = folder ? [...folder.ancestorNames, folder.name] : [];
      const parentId = folder ? (folder.ancestorIds[folder.ancestorIds.length - 1] ?? "") : "";
      if (listing) {
        // 链接若直接指向文件，完整核对后才能确定应显示它的父目录。
        if (initialFile) listing.publish({ first: true, items, path, parentId, folderId });
        return { ok: true, folderId };
      }
      return {
        ok: true,
        items,
        path,
        parentId,
        folderId,
        canUp: folderId !== "",
      } satisfies PikPakPageResult;
    });
    if (context.listing) return share;
    const consent = normalizeConsent(await this.deps.getConsent());
    return { ...share, consent };
  }

  /**
   * 有明确行 ID 时优先核对当前目录，否则读取完整树以排除同名项。
   * 不读取凭证以外的数据、不转存、不下载。
   */
  async snapshot(
    parsed: NonNullable<ReturnType<typeof parsePikPakShareUrl>>,
    context: PikPakRequestContext,
    requestedIds?: string[],
  ): Promise<PikPakPageResult> {
    const ids = requestedIds ?? [];
    const entries = await this.session.withShareContext(parsed, context, async (shareContext) => {
      const tree = await getTree(shareContext, { fileId: ids[0], scopeId: parsed.fileId });
      const items: CloudPageFile[] = [
        ...tree.folders.map((entry) => ({
          id: entry.id,
          parentId: entry.parentId,
          thumbnailKey: entry.thumbnailKey,
          name: entry.name,
          size: 0,
          isDir: true,
          path: entry.relativePath,
        })),
        ...tree.files.map((entry) => ({
          id: entry.id,
          parentId: entry.parentId,
          thumbnailKey: entry.thumbnailKey,
          name: entry.name,
          size: typeof entry.size === "number" ? entry.size : 0,
          isDir: false,
          path: entry.ancestorNames.join("/"),
        })),
      ];
      return items;
    });
    return { ok: true, items: entries };
  }

  private async download(
    parsed: NonNullable<ReturnType<typeof parsePikPakShareUrl>>,
    request: PikPakPageRequest,
    context: PikPakRequestContext,
  ): Promise<PikPakPageResult> {
    const ids = request.ids ?? [];
    const recursive = request.recursive !== false;
    const { job } = context;
    let picked: CloudPageFile | undefined;
    const scope = { directory: request.folderId, selected: new Set(ids), recursive, job };
    const resolve = async (share: ShareContext) => {
      if (request.drop) {
        const resolved = await resolveDrop(share, request.drop, recursive, parsed.fileId, job);
        if (picked && (picked.id !== resolved.picked.id || picked.parentId !== resolved.picked.parentId ||
          picked.name !== resolved.picked.name || picked.isDir !== resolved.picked.isDir ||
          picked.hash !== resolved.picked.hash || picked.size !== resolved.picked.size || picked.thumbnailKey !== resolved.picked.thumbnailKey)) {
          throw new PikPakServiceError("登录后所选目标已变化，请重新选择。");
        }
        picked = resolved.picked;
        return resolved.targets;
      }
      const tree = await getTree(share, scope);
      verifySelection(tree, ids, request.expected, recursive);
      return resolveTargets(parsed, tree, ids, request.folderId, recursive);
    };

    let original: ShareTreeFile[] | undefined;
    let anonymousError: unknown;
    job?.progress({ stage: "directory", done: 0 });
    let incompletePreview = false;
    // 授权答复必须先验证绑定，不能在匿名试探时提前提交。
    if (!request.consent) {
      try {
        const anonymous = await this.session.getShareContext(parsed, undefined, context);
        const targets = await resolve(anonymous);
        original = targets;
        const direct = await tryDirect(this.deps, this.checks, anonymous, targets, context.pageUrl, job);
        if (direct) return send(this.deps, direct, context, targets, { share: anonymous, checks: this.checks });
        incompletePreview = true;
      } catch (error) {
        job?.signal.throwIfAborted();
        anonymousError = error;
        if (isAuthError(error)) incompletePreview = false;
        if (!shouldRetryWithLogin(error)) {
          if (error instanceof PikPakServiceError) {
            return { ok: false, error: error.message, ...(error.needsLogin ? { needsLogin: true } : {}) };
          }
          throw error;
        }
      }
    }

    const credentials = await this.session.readCredentials(context.tabId, job?.signal);
    job?.signal.throwIfAborted();
    if (!credentials.accessToken) {
      if (incompletePreview) {
        return {
          ok: false,
          needsLogin: true,
          incompletePreview: true,
          error: "匿名只能获取预览或不完整流，完整下载需要先登录 PikPak。",
        };
      }
      if (anonymousError && !isAuthError(anonymousError) && !(anonymousError instanceof PikPakServiceError && anonymousError.retryAuth)) {
        return { ok: false, error: errorMessage(anonymousError) };
      }
      return { ok: false, needsLogin: true, error: LOGIN_MESSAGE };
    }

    let authenticated: ShareContext;
    try {
      authenticated = await this.session.getShareContext(parsed, credentials, context);
    } catch (error) {
      if (isAuthError(error)) return { ok: false, needsLogin: true, error: LOGIN_MESSAGE };
      throw error;
    }

    const checkAccount = async () => {
      job?.signal.throwIfAborted();
      const current = await this.deps.readCredentials(context.tabId);
      if (!current.accessToken || current.userId !== credentials.userId ||
          (!credentials.userId && current.accessToken !== credentials.accessToken)) {
        throw new PikPakServiceError("PikPak 登录账号已变化，请刷新后重新选择。");
      }
      job?.signal.throwIfAborted();
    };
    const consentKey = JSON.stringify([context.tabId, parsed.shareId, parsed.fileId]);
    const targets = await resolve(authenticated);
    if (original) verifyManifest(original, targets);
    job?.signal.throwIfAborted();
    await this.prompts.consume(consentKey, credentials, targets, request.consent);
    if (request.consent === "deny") {
      await checkAccount();
      await this.deps.setConsent("deny");
      return { ok: false, needsConsent: true, consent: "deny", message: "已记住不自动转存。" };
    }
    const direct = await tryDirect(this.deps, this.checks, authenticated, targets, context.pageUrl, job);
    await checkAccount();
    if (direct) return send(this.deps, direct, context, targets, { share: authenticated, checks: this.checks }, checkAccount);

    job?.signal.throwIfAborted();
    const requestedConsent = request.consent;
    const consent = requestedConsent ?? normalizeConsent(await this.deps.getConsent());
    job?.signal.throwIfAborted();
    if (requestedConsent) await this.deps.setConsent(requestedConsent);
    if (consent === "unknown") {
      await this.prompts.remember(consentKey, credentials, targets, job?.signal);
      return {
        ok: false,
        needsConsent: true,
        ...(picked ? { picked } : {}),
        consent,
        incompletePreview: true,
        message: CONSENT_MESSAGE,
      };
    }
    if (consent === "deny") {
      return {
        ok: false,
        needsConsent: true,
        ...(picked ? { picked } : {}),
        consent,
        incompletePreview: true,
        message: "已记住不自动转存。可在网盘面板中重置该选择。",
      };
    }

    const restored = await this.restore.resolve(authenticated, targets, context.pageUrl, checkAccount, job);
    if (!restored.ok) return restored;
    return send(this.deps, restored.items, context, targets, { share: authenticated, checks: this.checks, ownIds: restored.ownIds }, checkAccount);
  }
}
