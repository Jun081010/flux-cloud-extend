import type {
  CloudDownloadItem,
  CloudDownloadTaskResult,
  CloudPageFile,
  PikPakConsent,
  PikPakDirectoryPage,
  PikPakPageRequest,
  PikPakPageResult,
  PikPakProgress,
} from "./protocol";
import {
  isPikPakFolder,
  matchPikPakItem,
  parsePikPakShareUrl,
  PikPakError,
  selectPikPakMediaCandidates,
  type DrivePage,
  type PikPakCredentials,
  type PikPakEntry,
  type PikPakFileInfo,
  type PikPakFolderPage,
  type PikPakShareInfo,
} from "@/utils/pikpak";
import { isAllowedDownloadUrlForPage } from "@/utils/cloud-sites";

const MAX_DEPTH = 32;
const MAX_PAGES = 10_000;
const MAX_TREE_ENTRIES = 50_000;
const DOWNLOAD_CHUNK_SIZE = 100;
const AUTO_SEEN_MS = 30_000;
const LOGIN_MESSAGE = "请先在 mypikpak.com 登录，或刷新页面后重试。";
const CONSENT_MESSAGE = "下载完整文件需要先转存到你的 PikPak 网盘 /FluxDown。是否允许自动转存？";

interface PikPakClientLike {
  getShareInfo(input: { shareId: string; passCode?: string }): Promise<PikPakShareInfo>;
  listFolder(input: {
    shareId: string;
    passCodeToken: string;
    parentId?: string;
    pageToken?: string;
  }): Promise<PikPakFolderPage>;
  getShareFileInfo(input: {
    shareId: string;
    fileId: string;
    passCodeToken: string;
  }): Promise<PikPakFileInfo>;
  restoreFiles(input: {
    shareId: string;
    passCodeToken: string;
    fileIds: string[];
    ancestorIds?: string[];
  }): Promise<Record<string, string>>;
  getOwnFile(fileId: string): Promise<PikPakFileInfo>;
  listDrive(input: { parentId?: string; pageToken?: string }): Promise<DrivePage>;
  createFolder(name: string, parentId?: string): Promise<PikPakEntry>;
  moveFiles(fileIds: string[], parentId: string): Promise<void>;
}

interface ShareTreeFolder extends PikPakEntry {
  relativePath: string;
  ancestorIds: string[];
  ancestorNames: string[];
  parentId: string;
}

interface ShareTreeFile extends PikPakEntry {
  relativePath: string;
  ancestorIds: string[];
  ancestorNames: string[];
  parentId: string;
}

interface ShareTree {
  folders: ShareTreeFolder[];
  files: ShareTreeFile[];
}

interface DriveTreeFile extends PikPakEntry {
  relativePath: string;
  ancestorIds: string[];
  parentId: string;
}

interface ShareContext {
  client: PikPakClientLike;
  shareId: string;
  passCodeToken: string;
  authenticated: boolean;
  accountId?: string;
}

type DownloadJob = { signal: AbortSignal; beforeSend?: () => Promise<void>; progress(update: PikPakProgress): void };

export interface PikPakRequestContext {
  job?: DownloadJob;
  pageUrl: string;
  tabId: number;
  /** 仅用于面板浏览。下载和快照始终要求一次完整的归属核对。 */
  listing?: { signal: AbortSignal; publish(page: PikPakDirectoryPage): void };
}

export interface PikPakIntegrityResult {
  ok: boolean;
  size?: number;
  reason?: string;
  needsLogin?: boolean;
}

export interface PikPakServiceDeps {
  createClient(credentials?: PikPakCredentials, signal?: AbortSignal): PikPakClientLike;
  readCredentials(tabId: number): Promise<PikPakCredentials>;
  getConsent(): Promise<PikPakConsent>;
  setConsent(consent: PikPakConsent): Promise<void>;
  checkIntegrity(url: string, size?: number, expectedFilename?: string, signal?: AbortSignal): Promise<PikPakIntegrityResult>;
  download(items: CloudDownloadItem[], context: PikPakRequestContext): Promise<CloudDownloadTaskResult>;
  sleep(milliseconds: number): Promise<void>;
  now?(): number;
}

class PikPakServiceError extends Error {
  readonly needsLogin: boolean;
  readonly retryAuth: boolean;

  constructor(message: string, options: { needsLogin?: boolean; retryAuth?: boolean } = {}) {
    super(message);
    this.name = "PikPakServiceError";
    this.needsLogin = options.needsLogin === true;
    this.retryAuth = options.retryAuth === true;
  }
}

function validId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256 && !/[\s/\\]/.test(value);
}

function directoryItem(entry: PikPakEntry, parentId: string): CloudPageFile {
  return {
    id: entry.id, parentId, thumbnailKey: entry.thumbnailKey, ...(entry.hash ? { hash: entry.hash } : {}),
    name: entry.name, size: entry.size ?? 0, isDir: isPikPakFolder(entry),
  };
}

function validFolderId(value: unknown): value is string {
  return value === undefined || value === "" || validId(value);
}

function cleanSegment(value: string): string {
  const hadPathSeparator = /[/\\]/.test(value);
  const cleaned = value
    .normalize("NFC")
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "")
    .replace(/[/\\]/g, "_")
    .trim()
    .replace(/[ .]+$/g, "");
  const safe = hadPathSeparator ? cleaned.replace(/^\.+/, "") : cleaned;
  return safe && safe !== "." && safe !== ".." ? safe : "_";
}

function joinPath(base: string, name: string): string {
  const segment = cleanSegment(name);
  return base ? `${base}/${segment}` : segment;
}

function splitRelativePath(value: string): { filename: string; relativePath?: string } {
  const parts = value.split("/").filter(Boolean);
  const filename = parts.pop() || value;
  return {
    filename,
    ...(parts.length > 0 ? { relativePath: parts.join("/") } : {}),
  };
}

function normalizeConsent(value: unknown): PikPakConsent {
  return value === "allow" || value === "deny" ? value : "unknown";
}

function isAuthError(error: unknown): boolean {
  if (error instanceof PikPakServiceError) return error.needsLogin;
  if (!(error instanceof PikPakError)) return false;
  if (error.status === 401 || error.status === 403) return true;
  return error.code === 16
    || error.code === 4121
    || error.code === 4122
    || error.code === 4126
    || /登录|unauthorized|invalid[_ ]?grant|token/i.test(error.message);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function shouldRetryWithLogin(error: unknown): boolean {
  if (error instanceof PikPakServiceError) return error.retryAuth;
  if (isAuthError(error)) return true;
  if (error instanceof PikPakError) {
    if (error.status === 400 || error.status === 404) {
      return /prohibited|region|地区|地区限制/i.test(error.message);
    }
    return false;
  }
  return false;
}

function normalizedShareInfo(info: PikPakShareInfo): { token: string } {
  const status = typeof info.share_status === "string" ? info.share_status : "OK";
  const statusText = typeof info.share_status_text === "string" ? info.share_status_text : "";
  if (status === "PASS_CODE_EMPTY") {
    throw new PikPakServiceError("该 PikPak 分享需要提取码，请把提取码一起拖到悬浮球。");
  }
  if (status === "PASS_CODE_ERROR") {
    throw new PikPakServiceError("PikPak 分享提取码不正确。");
  }
  if (status !== "OK" && status !== "") {
    if (/PROHIBITED|REGION/i.test(status)) {
      throw new PikPakServiceError(
        statusText || "当前网络地区无法匿名访问该分享，可登录后重试。",
        { retryAuth: true },
      );
    }
    if (/NOT_FOUND|NOTFOUND|DELETED|EXPIRED|INVALID|CANCEL/i.test(status)) {
      throw new PikPakServiceError(statusText || `PikPak 分享状态异常：${status}`);
    }
    throw new PikPakServiceError(
      statusText || `PikPak 分享状态异常：${status}`,
      { retryAuth: true },
    );
  }
  return { token: typeof info.pass_code_token === "string" ? info.pass_code_token : "" };
}

function addCacheKey<T>(map: Map<string, T>, key: string, value: T, maxSize: number): void {
  map.set(key, value);
  if (map.size <= maxSize) return;
  const oldest = map.keys().next().value;
  if (oldest !== undefined) map.delete(oldest);
}

export class PikPakDownloadService {
  private readonly deps: PikPakServiceDeps;
  private readonly now: () => number;
  private readonly autoPending = new Set<string>();
  private readonly autoSeen = new Map<string, { at: number; ok: boolean }>();
  private readonly prompts = new Map<string, string>();
  private readonly restoredByAccount = new Map<string, string>();

  constructor(deps: PikPakServiceDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => Date.now());
  }

  async handle(
    request: PikPakPageRequest,
    context: PikPakRequestContext,
  ): Promise<PikPakPageResult> {
    const parsed = parsePikPakShareUrl(context.pageUrl);
    if (!parsed) return { ok: false, error: "当前页面不是可识别的 PikPak 分享页。" };
    if (!request || typeof request !== "object") return { ok: false, error: "无效的 PikPak 请求。" };
    if (request.consent !== undefined && request.consent !== "allow" && request.consent !== "deny") {
      return { ok: false, error: "无效的 PikPak 授权选择。" };
    }
    try {
      switch (request.op) {
        case "consent-reset":
          this.prompts.clear();
          await this.deps.setConsent("unknown");
          return { ok: true, consent: "unknown" };
        case "status":
        case "list":
          return await this.list(parsed, request.folderId, context);
        case "snapshot":
          return await this.snapshot(parsed, context, request.ids);
        case "download":
          return await this.download(parsed, request, context, false);
        case "auto":
          return await this.auto(parsed, request, context);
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

  private async auto(
    parsed: NonNullable<ReturnType<typeof parsePikPakShareUrl>>,
    request: PikPakPageRequest,
    context: PikPakRequestContext,
  ): Promise<PikPakPageResult> {
    const autoKey = `${context.tabId}|${parsed.shareId}|${parsed.fileId ?? ""}|${parsed.passCode ?? ""}`;
    const now = this.now();
    const previous = this.autoSeen.get(autoKey);
    if (previous && now - previous.at < AUTO_SEEN_MS) {
      if (!previous.ok) return { ok: false, autoHandled: true, error: "上次提交未全部确认，请核对 FluxDown 任务后手动选择未提交的文件。" };
      return { ok: true, sent: 0, failed: 0, autoHandled: true };
    }
    if (this.autoPending.has(autoKey)) return { ok: false, error: "PikPak 正在处理此分享，请稍候。" };
    this.autoPending.add(autoKey);
    try {
      const result = await this.download(parsed, {
        op: "download",
        recursive: true,
        ...(request.consent ? { consent: request.consent } : {}),
      }, context, true);
      if ((result.sent ?? 0) > 0 || result.deliveryUncertain) {
        addCacheKey(this.autoSeen, autoKey, { at: this.now(), ok: result.ok }, 128);
      }
      return { ...result, autoHandled: true };
    } finally {
      this.autoPending.delete(autoKey);
    }
  }

  private async list(
    parsed: NonNullable<ReturnType<typeof parsePikPakShareUrl>>,
    requestedFolderId: string | undefined,
    context: PikPakRequestContext,
  ): Promise<PikPakPageResult> {
    if (!validFolderId(requestedFolderId)) return { ok: false, error: "PikPak 目录 ID 无效。" };
    const share = await this.withShareContext(parsed, context, async (shareContext) => {
      const tree = await this.getTree(shareContext, {
        directory: requestedFolderId ?? parsed.fileId ?? "", recursive: false, listing: context.listing,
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
      if (context.listing) {
        // 链接若直接指向文件，完整核对后才能确定应显示它的父目录。
        if (initialFile) context.listing.publish({ first: true, items, path, parentId, folderId });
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
    const ids = this.normalizeIds(requestedIds);
    if (!ids || ids.length > 1) return { ok: false, error: "PikPak 文件选择无效。" };
    const entries = await this.withShareContext(parsed, context, async (shareContext) => {
      const tree = await this.getTree(shareContext, { fileId: ids[0], scopeId: parsed.fileId });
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

  /** 在同一份新鲜目录中核对拖放线索和下载目标，不跨操作复用。 */
  private async resolveDrop(
    share: ShareContext, drop: NonNullable<PikPakPageRequest["drop"]>, scopeId?: string, job?: DownloadJob,
  ): Promise<{ picked: CloudPageFile; targets: ShareTreeFile[] }> {
    if ((drop.fileId !== undefined && !validId(drop.fileId)) ||
        (drop.nameHint !== null && typeof drop.nameHint !== "string") ||
        (!drop.fileId && !drop.nameHint?.trim() && !drop.thumbnailKey && !drop.routeId)) {
      throw new PikPakServiceError("无法确认拖放目标，请在面板中勾选。");
    }
    let tree = await this.getTree(share, { fileId: drop.fileId, scopeId: drop.fileId ? scopeId : undefined, job });
    let full = !drop.fileId;
    // 局部缺封面时仍必须排除跨目录冲突。
    if (drop.fileId && drop.thumbnailKey) {
      const original = [...tree.files, ...tree.folders].find(entry => entry.id === drop.fileId);
      if (!original) throw new PikPakServiceError("找不到拖放文件，请刷新后重新选择。");
      if (!original.thumbnailKey) {
        tree = await this.getTree(share, { job });
        this.verifySelection(tree, [original.id], [directoryItem(original, original.parentId)], true);
        full = true;
      }
    }
    if (scopeId && drop.routeId && scopeId !== drop.routeId) {
      throw new PikPakServiceError("分享页面已切换，请重新选择。");
    }
    const entry = matchPikPakItem(drop.nameHint, [...tree.folders, ...tree.files].map(e => directoryItem(e, e.parentId)), { ...drop, routeId: scopeId ?? drop.routeId });
    if (!entry) throw new PikPakServiceError("无法唯一匹配目标，请打开对应目录并勾选原文件。");
    if (entry.isDir && !full) {
      tree = await this.getTree(share, { directory: entry.parentId, selected: new Set([entry.id]), recursive: true, job });
      this.verifySelection(tree, [entry.id], [entry], true);
    }
    return { picked: entry, targets: this.selectTargets(tree, [entry.id], entry.parentId ?? "", entry.isDir) };
  }

  private async download(
    parsed: NonNullable<ReturnType<typeof parsePikPakShareUrl>>,
    request: PikPakPageRequest,
    context: PikPakRequestContext,
    auto: boolean,
  ): Promise<PikPakPageResult> {
    if (!validFolderId(request.folderId)) return { ok: false, error: "PikPak 目录 ID 无效。" };
    const ids = this.normalizeIds(request.ids);
    if (ids === null) return { ok: false, error: "PikPak 文件选择无效或数量过多。" };
    const recursive = request.recursive !== false;
    const { job } = context;
    if (request.drop !== undefined && (!request.drop || ids.length || request.expected || request.folderId !== undefined || auto)) {
      throw new PikPakServiceError("无效的拖放请求。");
    }
    let picked: CloudPageFile | undefined;
    const scope = { directory: request.folderId, selected: new Set(ids), recursive, job };
    const resolve = async (share: ShareContext) => {
      if (request.drop) {
        const resolved = await this.resolveDrop(share, request.drop, parsed.fileId, job);
        if (picked && (picked.id !== resolved.picked.id || picked.parentId !== resolved.picked.parentId ||
          picked.name !== resolved.picked.name || picked.isDir !== resolved.picked.isDir ||
          picked.hash !== resolved.picked.hash || picked.size !== resolved.picked.size || picked.thumbnailKey !== resolved.picked.thumbnailKey)) {
          throw new PikPakServiceError("登录后所选目标已变化，请重新选择。");
        }
        picked = resolved.picked;
        return resolved.targets;
      }
      const tree = await this.getTree(share, scope);
      this.verifySelection(tree, ids, request.expected, recursive);
      return this.resolveTargets(parsed, tree, ids, request.folderId, recursive);
    };

    let anonymousError: unknown;
    job?.progress({ stage: "directory", done: 0 });
    let incompletePreview = false;
    try {
      const anonymous = await this.getShareContext(parsed, undefined, context);
      const targets = await resolve(anonymous);
      const direct = await this.tryDirect(anonymous, targets, context.pageUrl, job);
      if (direct) return this.send(direct, context, targets);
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

    const credentials = await this.readCredentials(context.tabId, job?.signal);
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
      authenticated = await this.getShareContext(parsed, credentials, context);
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
    const consentKey = [context.tabId, parsed.shareId, parsed.fileId].join("|");
    const targets = await resolve(authenticated);
    job?.signal.throwIfAborted();
    // 授权仅可消费一次，绑定账号和原始选择。无用户 ID 时凭证变化也需重新确认。
    const fingerprint = async () => {
      const identity = credentials.userId ? ["user", credentials.userId] : ["session", credentials.accessToken];
      const selected = targets.map(t => [t.id, t.parentId, t.name, t.size, t.hash, t.ancestorIds]);
      const data = new TextEncoder().encode(JSON.stringify([identity, selected]));
      return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", data))).join(".");
    };
    if (request.consent) {
      const binding = this.prompts.get(consentKey);
      this.prompts.delete(consentKey);
      if (!binding || binding !== await fingerprint()) {
        return { ok: false, error: "登录账号已变化或授权请求已失效，请重新选择。" };
      }
    }
    const direct = await this.tryDirect(authenticated, targets, context.pageUrl, job);
    await checkAccount();
    if (direct) return this.send(direct, context, targets, checkAccount);

    job?.signal.throwIfAborted();
    const requestedConsent = request.consent;
    const consent = requestedConsent ?? normalizeConsent(await this.deps.getConsent());
    job?.signal.throwIfAborted();
    if (requestedConsent) await this.deps.setConsent(requestedConsent);
    this.prompts.delete(consentKey);
    if (consent === "unknown") {
      const binding = await fingerprint();
      job?.signal.throwIfAborted();
      addCacheKey(this.prompts, consentKey, binding, 64);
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

    const restored = await this.restoreAndResolve(authenticated, targets, context.pageUrl, checkAccount, job);
    if (!restored.ok || !("items" in restored)) return restored;
    void auto;
    return this.send(restored.items as CloudDownloadItem[], context, targets, checkAccount);
  }

  private normalizeIds(value: unknown): string[] | null {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.length === 0 || value.length > MAX_TREE_ENTRIES) return null;
    const output: string[] = [];
    const seen = new Set<string>();
    for (const entry of value) {
      if (!validId(entry) || seen.has(entry)) return null;
      seen.add(entry);
      output.push(entry);
    }
    return output;
  }

  private verifySelection(tree: ShareTree, ids: string[], expected: CloudPageFile[] | undefined, recursive: boolean): void {
    if (!ids.length && expected === undefined) return;
    const mismatch = new PikPakServiceError("所选文件的身份、类型或目录已变化，请刷新后重新选择。");
    if (expected === undefined) {
      // 兼容旧面板的单文件操作，不能把一个文件请求展开成目录。
      if (!recursive && ids.length === 1 && tree.folders.some(folder => folder.id === ids[0])) throw mismatch;
      return;
    }
    if (!Array.isArray(expected) || !ids.length || expected.length !== ids.length) throw mismatch;
    const remaining = new Set(ids);
    const current = new Map([...tree.files, ...tree.folders].map(entry => [entry.id, entry]));
    for (const before of expected) {
      const entry = current.get(before?.id);
      if (!entry || !remaining.delete(before.id) || before.name !== entry.name || before.isDir !== isPikPakFolder(entry)
        || (before.parentId !== undefined && before.parentId !== entry.parentId)
        || (before.hash && before.hash !== entry.hash)
        || (before.thumbnailKey && before.thumbnailKey !== entry.thumbnailKey)
        || (!before.isDir && before.size > 0 && before.size !== entry.size)) throw mismatch;
    }
  }

  private resolveTargets(
    parsed: NonNullable<ReturnType<typeof parsePikPakShareUrl>>,
    tree: ShareTree,
    ids: string[],
    requestedFolderId: string | undefined,
    recursive: boolean,
  ): ShareTreeFile[] {
    if (ids.length > 0) {
      if (requestedFolderId !== undefined) {
        const children = new Set([...tree.files, ...tree.folders]
          .filter((entry) => entry.parentId === requestedFolderId).map((entry) => entry.id));
        if (ids.some((id) => !children.has(id))) throw new PikPakServiceError("所选项目不在当前目录，请刷新后重新选择。");
      }
      return this.selectTargets(tree, ids, requestedFolderId ?? "", recursive);
    }
    if (requestedFolderId !== undefined) {
      return this.selectTargets(tree, [], requestedFolderId, recursive);
    }
    if (parsed.fileId) {
      if (tree.files.some((entry) => entry.id === parsed.fileId)) {
        return this.selectTargets(tree, [parsed.fileId], "", recursive);
      }
      if (tree.folders.some((entry) => entry.id === parsed.fileId)) {
        return this.selectTargets(tree, [], parsed.fileId, recursive);
      }
      throw new PikPakServiceError("指定的 PikPak 文件或目录已失效，未提交下载。");
    }
    return this.selectTargets(tree, [], "", recursive);
  }

  private selectTargets(
    tree: ShareTree,
    ids: string[],
    folderId: string,
    recursive: boolean,
  ): ShareTreeFile[] {
    if (ids.length > 0) {
      const selectedFolders = new Set<string>();
      const foldersById = new Set(tree.folders.map(entry => entry.id));
      const filesById = new Map(tree.files.map(entry => [entry.id, entry]));
      const files: ShareTreeFile[] = [];
      for (const id of ids) {
        const file = filesById.get(id);
        if (file) {
          files.push(file);
          continue;
        }
        if (foldersById.has(id)) {
          selectedFolders.add(id);
          continue;
        }
        throw new PikPakServiceError("所选 PikPak 文件或文件夹已不在分享中，请刷新目录。");
      }
      if (selectedFolders.size) {
        for (const file of tree.files) {
          if (recursive ? file.ancestorIds.some(id => selectedFolders.has(id)) : selectedFolders.has(file.parentId)) files.push(file);
        }
      }
      const unique = new Map<string, ShareTreeFile>();
      for (const file of files) unique.set(file.id, file);
      if (unique.size === 0) throw new PikPakServiceError("所选目录中没有可下载文件。");
      return [...unique.values()];
    }

    if (folderId && !tree.folders.some((entry) => entry.id === folderId)) {
      throw new PikPakServiceError("未找到当前 PikPak 文件夹，请刷新目录。");
    }
    const files = tree.files.filter((file) => {
      if (!folderId) return recursive || file.parentId === "";
      return recursive ? file.ancestorIds.includes(folderId) : file.parentId === folderId;
    });
    if (files.length === 0) throw new PikPakServiceError("当前目录中没有可下载文件。");
    return files;
  }

  private async tryDirect(
    share: ShareContext,
    targets: ShareTreeFile[],
    pageUrl: string,
    job?: DownloadJob,
  ): Promise<CloudDownloadItem[] | null> {
    let checked = 0;
    let details = 0;
    let probing = 0;
    const report = () => job?.progress({ stage: "verify", done: checked, total: targets.length, details, probing });
    job?.progress({ stage: "verify", done: 0, total: targets.length });
    const output: Array<CloudDownloadItem | null> = new Array(targets.length).fill(null);
    let next = 0;
    let incomplete = false;
    let hardError: string | undefined;
    const worker = async (): Promise<void> => {
      for (;;) {
        const index = next;
        next += 1;
        if (index >= targets.length || incomplete || hardError !== undefined) return;
        job?.signal.throwIfAborted();
        const target = targets[index];
        details++;
        report();
        const info = await share.client.getShareFileInfo({
          shareId: share.shareId,
          fileId: target.id,
          passCodeToken: share.passCodeToken,
        });
        details--;
        probing++;
        report();
        const expectedSize = this.verifyFileInfo(info, target.id, target.size, target.name, target.hash);
        const candidates = selectPikPakMediaCandidates(info)
          .filter((media) => media.isOriginal && isAllowedDownloadUrlForPage(pageUrl, media.url));
        if (candidates.length === 0) {
          incomplete = true;
          return;
        }
        let completed: { url: string; size?: number } | undefined;
        let targetNeedsLogin = false;
        let targetHardError: string | undefined;
        for (const media of candidates) {
          const integrity = await this.deps.checkIntegrity(media.url, expectedSize, target.name, job?.signal);
          if (integrity.ok) {
            completed = { url: media.url, size: integrity.size ?? expectedSize };
            break;
          }
          if (integrity.needsLogin === false) {
            targetHardError ??= integrity.reason || "PikPak 媒体地址无法访问";
          } else {
            targetNeedsLogin = true;
          }
        }
        if (!completed) {
          if (targetNeedsLogin) {
            incomplete = true;
          } else {
            hardError = targetHardError ?? "PikPak 媒体地址无法访问";
          }
          return;
        }
        probing--;
        checked++;
        report();
        const split = splitRelativePath(target.relativePath);
        output[index] = {
          url: completed.url,
          filename: split.filename,
          ...(split.relativePath ? { relativePath: split.relativePath } : {}),
          ...(completed.size !== undefined ? { size: completed.size } : {}),
          referrer: pageUrl,
        };
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, targets.length) }, () => worker().catch(error => {
      incomplete = true;
      throw error;
    })));
    job?.signal.throwIfAborted();
    if (hardError !== undefined) throw new PikPakServiceError(`PikPak 媒体地址下载校验失败：${hardError}`);
    if (incomplete || output.some((entry) => entry === null)) return null;
    this.verifyDistinctContent(output as CloudDownloadItem[], targets);
    return output as CloudDownloadItem[];
  }

  private verifyDistinctContent(items: CloudDownloadItem[], targets: ShareTreeFile[]): void {
    const hashes = new Map<string, string>();
    for (const [index, item] of items.entries()) {
      const hash = targets[index].hash;
      if (!hash) continue;
      const key = item.url.split("#", 1)[0];
      const previous = hashes.get(key);
      if (previous && previous !== hash) throw new PikPakServiceError("不同内容的文件返回相同下载地址，已停止提交。");
      hashes.set(key, hash);
    }
  }

  private async restoreAndResolve(
    share: ShareContext,
    targets: ShareTreeFile[],
    pageUrl: string,
    checkAccount: () => Promise<void>,
    job?: DownloadJob,
  ): Promise<{ ok: true; items: CloudDownloadItem[] } | PikPakPageResult> {
    job?.signal.throwIfAborted();
    job?.progress({ stage: "restore", done: 0, total: targets.length });
    const ownIdByShareId = new Map<string, string>();
    const pending: ShareTreeFile[] = [];
    for (const target of targets) {
      job?.signal.throwIfAborted();
      const cached = share.accountId && this.restoredByAccount.get(this.restoredKey(share, target.id));
      if (!cached) {
        pending.push(target);
        continue;
      }
      try {
        await share.client.getOwnFile(cached);
        ownIdByShareId.set(target.id, cached);
      } catch {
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
    const readOnlyIds = new Set<string>();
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
        this.verifyRestoredFile(info, ownId, target);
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

    const items: CloudDownloadItem[] = [];
    for (const target of targets) {
      const ownId = ownIdByShareId.get(target.id) || "";
      job?.signal.throwIfAborted();
      job?.progress({ stage: "restore", done: items.length, total: targets.length, name: target.name });
      const resolved = await this.resolveOwnMedia(share.client, ownId, target, job);
      if (!resolved || !isAllowedDownloadUrlForPage(pageUrl, resolved.url)) {
        return { ok: false, error: `PikPak 未返回可下载的完整文件地址：${target.name}` };
      }
      const split = splitRelativePath(target.relativePath);
      items.push({
        url: resolved.url,
        filename: split.filename,
        ...(split.relativePath ? { relativePath: split.relativePath } : {}),
        size: resolved.size ?? target.size,
        referrer: pageUrl,
      });
    }
    this.verifyDistinctContent(items, targets);
    if (share.accountId) {
      for (const [fileId, ownId] of ownIdByShareId) {
        if (!readOnlyIds.has(ownId)) this.restoredByAccount.set(this.restoredKey(share, fileId), ownId);
      }
    }
    return { ok: true, items };
  }

  private verifyFileInfo(info: PikPakFileInfo, id: string, size?: number, name?: string, hash?: string): number | undefined {
    if (info.id !== id || (name !== undefined && info.name !== undefined && info.name !== name)
      || (hash && info.hash && hash.toLowerCase() !== info.hash.toLowerCase())
      || (size !== undefined && info.size !== undefined && Number(info.size) !== size)) {
      throw new PikPakServiceError("无法确认 PikPak 文件的 ID、名称、大小或摘要，已停止下载。");
    }
    const detailSize = Number(info.size);
    return size ?? (Number.isSafeInteger(detailSize) && detailSize > 0 ? detailSize : undefined);
  }

  private verifyRestoredFile(info: PikPakFileInfo, ownId: string, target: ShareTreeFile): number | undefined {
    if (!info.name || !this.sameRestoredName(info.name, target.name)) {
      throw new PikPakServiceError("转存文件名称与所选原件不符，已停止操作。");
    }
    return this.verifyFileInfo(info, ownId, target.size, undefined, target.hash);
  }

  private async resolveOwnMedia(
    client: PikPakClientLike,
    ownId: string,
    target: ShareTreeFile,
    job?: DownloadJob,
  ): Promise<{ url: string; size?: number } | null> {
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const info = await client.getOwnFile(ownId);
      const size = this.verifyRestoredFile(info, ownId, target);
      const candidates = selectPikPakMediaCandidates(info).filter((media) => media.isOriginal);
      for (const media of candidates) {
        job?.signal.throwIfAborted();
        const integrity = await this.deps.checkIntegrity(media.url, size, target.name, job?.signal);
        if (integrity.ok) return { url: media.url, size: integrity.size ?? size };
      }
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
        && this.sameRestoredName(entry.name, target.name)
        && target.size !== undefined && entry.size === target.size);
      if (matches.length !== 1) continue;
      const candidate = matches[0];
      if (targets.some((other) => other !== target && other.size === candidate.size
        && this.sameRestoredName(candidate.name, other.name))) continue;
      used.add(candidate.id);
      output.set(target.id, candidate.id);
    }
    return output;
  }

  private sameRestoredName(left: string, right: string): boolean {
    const normalize = (name: string): string =>
      name.replace(/(?: \(\d+\))(?=\.[^.]+$|$)/, "");
    return left === right || normalize(left) === normalize(right);
  }

  private async getTree(
    share: ShareContext,
    { directory, selected, recursive, fileId, scopeId, listing, job }: {
      job?: DownloadJob;
      listing?: PikPakRequestContext["listing"];
      directory?: string;
      selected?: ReadonlySet<string>;
      recursive?: boolean;
      fileId?: string;
      scopeId?: string;
    },
  ): Promise<ShareTree> {
    // 列表、快照和提交都重新验证分享归属，不能沿用上次读取的目录。
    const tree: ShareTree = { folders: [], files: [] };
    const visitedFolders = new Set<string>();
    let totalEntries = 0;
    const entryIds = new Set<string>();
    let pages = 0;
    const lookup = directory ?? fileId;
    let deferredError: unknown;

    const walk = async (
      parentId: string,
      ancestorIds: string[],
      ancestorNames: string[],
      basePath: string,
      depth: number,
    ): Promise<void> => {
      if (depth > MAX_DEPTH) throw new PikPakServiceError("PikPak 分享目录层级过深。");
      const key = parentId;
      if (visitedFolders.has(key)) throw new PikPakServiceError("PikPak 分享目录存在循环。");
      visitedFolders.add(key);
      let pageToken = "";
      const seenTokens = new Set<string>();
      const folders: ShareTreeFolder[] = [];
      const inScope = directory !== undefined && (directory === parentId || ancestorIds.includes(directory));
      const stream = listing && directory === parentId;
      for (let page = 0; page < MAX_PAGES; page += 1) {
        job?.signal.throwIfAborted();
        listing?.signal.throwIfAborted();
        let result: PikPakFolderPage;
        try {
          result = await share.client.listFolder({
            shareId: share.shareId,
            passCodeToken: share.passCodeToken,
            parentId,
            pageToken,
          });
        } catch (error) {
          // 深层链接没有完整路径时，允许继续搜索其他分支。目标层或已读部分分页失败必须停止。
          if (!lookup || inScope || !parentId || parentId === scopeId || page > 0) throw error;
          deferredError ??= error;
          return;
        }
        job?.signal.throwIfAborted();
        listing?.signal.throwIfAborted();
        for (const entry of result.files) {
          totalEntries += 1;
          if (totalEntries > MAX_TREE_ENTRIES) {
            throw new PikPakServiceError("PikPak 分享项目过多，无法完整读取目录。");
          }
          if (!validId(entry.id) || entryIds.has(entry.id) || !["drive#folder", "drive#file"].includes(entry.kind)) {
            throw new PikPakServiceError("PikPak 分享条目标识重复或类型无效，请刷新后重试。");
          }
          if (parentId && entry.parent_id && entry.parent_id !== parentId) {
            throw new PikPakServiceError("PikPak 返回了其他目录中的项目，请刷新后重试。");
          }
          entryIds.add(entry.id);
          if (stream) continue;
          const relativePath = joinPath(basePath, entry.name);
          if (isPikPakFolder(entry)) {
            const folder: ShareTreeFolder = {
              ...entry,
              relativePath,
              ancestorIds: [...ancestorIds],
              ancestorNames: [...ancestorNames],
              parentId,
            };
            tree.folders.push(folder);
            folders.push(folder);
          } else {
            tree.files.push({
              ...entry,
              relativePath,
              ancestorIds: [...ancestorIds],
              ancestorNames: [...ancestorNames],
              parentId,
            });
          }
        }
        job?.progress({ stage: "directory", done: ++pages });
        if (stream && listing) {
          listing.publish({
            first: page === 0, folderId: parentId, parentId: ancestorIds.at(-2) ?? "",
            path: ancestorNames, items: result.files.map(entry => directoryItem(entry, parentId)),
          });
        }
        // 只读浏览已经找到目标目录时无需等上层剩余分页。下载和快照不走此分支。
        if (listing && !stream && directory && folders.some(folder => folder.id === directory)) break;
        pageToken = result.next_page_token ?? "";
        if (!pageToken) break;
        if (seenTokens.has(pageToken)) throw new PikPakServiceError("PikPak 分享目录分页出现循环。");
        seenTokens.add(pageToken);
        if (page + 1 >= MAX_PAGES) throw new PikPakServiceError("PikPak 分享目录分页过多。");
      }
      // 读完本层的全部分页后才可结束。选文件只读到所在层，选目录才按递归选项展开。
      if (fileId && entryIds.has(fileId)) return;
      const branch = !inScope && folders.find(folder => folder.id === (directory ?? scopeId));
      for (const folder of folders) {
        if (branch && branch !== folder) continue;
        if (inScope) {
          if (directory === parentId && selected?.size) {
            if (!selected.has(folder.id)) continue;
          } else if (!recursive) continue;
        } else if (lookup && !branch && entryIds.has(lookup)) break;
        await walk(
          folder.id,
          [...ancestorIds, folder.id],
          [...ancestorNames, folder.name],
          folder.relativePath,
          depth + 1,
        );
      }
    };
    await walk("", [], [], "", 1);
    if (lookup && !entryIds.has(lookup) && deferredError) throw deferredError;
    return tree;
  }

  private restoredKey(share: ShareContext, fileId: string): string {
    return `${share.accountId ?? "anonymous"}|${share.shareId}|${fileId}`;
  }

  private async withShareContext<T>(
    parsed: NonNullable<ReturnType<typeof parsePikPakShareUrl>>,
    context: PikPakRequestContext,
    task: (share: ShareContext) => Promise<T>,
  ): Promise<T> {
    let anonymousError: unknown;
    try {
      return await task(await this.getShareContext(parsed, undefined, context));
    } catch (error) {
      anonymousError = error;
      if (!shouldRetryWithLogin(error)) throw error;
    }
    const credentials = await this.readCredentials(context.tabId);
    if (!credentials.accessToken) {
      if (anonymousError instanceof PikPakServiceError && anonymousError.retryAuth) {
        throw new PikPakServiceError(anonymousError.message, { needsLogin: true });
      }
      if (isAuthError(anonymousError)) throw new PikPakServiceError(LOGIN_MESSAGE, { needsLogin: true });
      throw anonymousError;
    }
    try {
      return await task(await this.getShareContext(parsed, credentials, context));
    } catch (error) {
      if (isAuthError(error)) throw new PikPakServiceError(LOGIN_MESSAGE, { needsLogin: true });
      throw error;
    }
  }

  private async getShareContext(
    parsed: NonNullable<ReturnType<typeof parsePikPakShareUrl>>,
    credentials: PikPakCredentials | undefined,
    context: PikPakRequestContext,
  ): Promise<ShareContext> {
    context.job?.signal.throwIfAborted();
    context.listing?.signal.throwIfAborted();
    const client = this.deps.createClient(credentials, context.listing?.signal ?? context.job?.signal);
    const info = await client.getShareInfo({
      shareId: parsed.shareId,
      passCode: parsed.passCode,
    });
    const { token } = normalizedShareInfo(info);
    return {
      client,
      shareId: parsed.shareId,
      passCodeToken: token,
      authenticated: !!credentials?.accessToken,
      ...(credentials?.userId ? { accountId: credentials.userId } : {}),
    };
  }

  private async readCredentials(tabId: number, signal?: AbortSignal): Promise<PikPakCredentials> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      signal?.throwIfAborted();
      try {
        const credentials = await this.deps.readCredentials(tabId);
        if (credentials.accessToken) {
          return {
            accessToken: credentials.accessToken,
            ...(credentials.userId ? { userId: credentials.userId } : {}),
          };
        }
      } catch {
        /* 页面尚未就绪时重试；错误中可能含页面信息，不记录。 */
      }
      signal?.throwIfAborted();
      if (attempt < 2) await this.deps.sleep(500);
    }
    return {};
  }

  private async send(
    items: CloudDownloadItem[],
    context: PikPakRequestContext,
    targets: ShareTreeFile[],
    checkAccount?: () => Promise<void>,
  ): Promise<PikPakPageResult> {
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
      const batch = items.slice(index, index + DOWNLOAD_CHUNK_SIZE);
      let result: CloudDownloadTaskResult;
      try {
        const batchContext = job ? { ...context, job: {
          signal: job.signal, beforeSend: checkAccount, progress: (p: PikPakProgress) => job.progress({ stage: "send", done: index + p.done, total: items.length }),
        } } : context;
        result = await this.deps.download(batch, batchContext);
      } catch {
        result = { success: false, sent: 0, failed: 0, deliveryUncertain: true };
      }
      const counts = result && [result.sent, result.failed, result.pendingConfirmation ?? 0, result.uncertainCount ?? 0];
      if (!counts || typeof result.success !== "boolean" || counts.some(n => !Number.isInteger(n) || n < 0) ||
          result.sent + result.failed + (result.uncertainCount ?? 0) > batch.length ||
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
}
