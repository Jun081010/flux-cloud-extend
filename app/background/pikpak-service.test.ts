import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { registerHooks } from "node:module";

interface DownloadCall {
  items: Array<{
    url: string;
    filename?: string;
    relativePath?: string;
    size?: number;
    referrer?: string;
  }>;
  pageUrl: string;
  tabId: number;
}

interface ClientCall {
  method: string;
  input: Record<string, unknown>;
}

interface MockShareFile {
  parent_id?: string;
  thumbnailKey?: string;
  id: string;
  name: string;
  kind: string;
  size?: number;
  parentId?: string;
  hash?: string;
}

const serviceUrl = new URL("./pikpak-service.ts", import.meta.url).href;
const protocolUrl = new URL("./protocol.ts", import.meta.url).href;
const sitesUrl = new URL("../utils/cloud-sites.ts", import.meta.url).href;
const pikpakUrl = new URL("../utils/pikpak.ts", import.meta.url).href;

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "./protocol") return { url: protocolUrl, shortCircuit: true };
    if (specifier === "@/utils/cloud-sites") return { url: sitesUrl, shortCircuit: true };
    if (specifier === "@/utils/pikpak") return { url: pikpakUrl, shortCircuit: true };
    if (specifier === "./filename") return { url: new URL("../utils/filename.ts", import.meta.url).href, shortCircuit: true };
    return next(specifier, context);
  },
});

const { PikPakDownloadService } = await import(serviceUrl);
const { PikPakError } = await import(pikpakUrl);

const context = { pageUrl: "https://mypikpak.com/s/share-id", tabId: 7 };

function fixture() {
  const downloads: DownloadCall[] = [];
  const storageKeys: string[] = [];
  const logValues: unknown[] = [];
  const clientCalls: ClientCall[] = [];
  let consent: "unknown" | "allow" | "deny" = "unknown";
  let now = 1_000;
  const driveFiles: Array<{ id: string; name: string; kind: string; size?: number }> = [];
  const state = {
    pageSize: 0,
    requireLoginAt: -1,
    failPage: 0,
    delayDetail: undefined as (() => Promise<void>) | undefined,
    detailLink: undefined as ((id: string) => string) | undefined,
    afterProbe: undefined as (() => void) | undefined,
    missingId: false,
    wrongRestore: false,
    sharedUrl: false,
    detailHash: undefined as string | undefined,
    detailName: undefined as string | undefined,
    badReceipt: false,
    partialBatch: 0,
    throwBatch: 0,
    brokenFolder: "",
    checkedNames: [] as (string | undefined)[],
    detailSize: undefined as number | undefined,
    duplicateRestore: false,
    mismatch: false,
    replaceAfterRead: false,
    rejectBatch: 0,
    failIntegrity: false,
    integrityNetworkError: false,
    failAuth: false,
    anonymousNetworkError: false,
    restoreWithTrace: true,
    useOriginalMedia: false,
    credentials: { accessToken: "secret-access-token", userId: "user-1", refresh_token: "secret-refresh-token" },
  };

  let shareFiles: MockShareFile[] = [
      { id: "root-file", name: "same.bin", kind: "drive#file", size: 10 },
      { id: "folder", name: "folder", kind: "drive#folder", size: 0 },
      { id: "folder-file", name: "same.bin", kind: "drive#file", size: 20, parentId: "folder" },
  ];

  const service = new PikPakDownloadService({
    createClient(credentials) {
      return {
        async getShareInfo(input) {
          clientCalls.push({ method: "getShareInfo", input: { ...input, token: credentials?.accessToken } });
          if (state.failAuth && credentials?.accessToken) throw new PikPakError("access token expired", { status: 401 });
          if (state.anonymousNetworkError && !credentials?.accessToken) {
            throw new PikPakError("无法连接 PikPak 网盘接口。");
          }
          return { share_status: "OK", pass_code_token: "pass-code-token" };
        },
        async listFolder(input) {
          clientCalls.push({ method: "listFolder", input: { ...input } });
          if (state.brokenFolder && state.brokenFolder === input.parentId) throw Error("broken branch");
          if (state.replaceAfterRead && clientCalls.filter(c => c.method === "listFolder").length > 1) {
            shareFiles = [
              { id: "root-file", name: "same.bin", kind: "drive#folder", size: 0 },
              { id: "other", name: "other.bin", kind: "drive#file", size: 10, parentId: "root-file" },
            ];
          }
          const entries = shareFiles.filter((entry) => (entry.parentId ?? "") === (input.parentId ?? ""));
          const start = Number(input.pageToken || 0);
          if (!credentials && start === state.requireLoginAt) throw new PikPakError("login", { status: 401 });
          if (state.failPage && start === state.failPage) throw Error("later page unavailable");
          const end = start + (state.pageSize || entries.length);
          return {
            files: entries.slice(start, end),
            next_page_token: end < entries.length ? String(end) : "",
          };
        },
        async getShareFileInfo(input) {
          if (state.delayDetail) await state.delayDetail();
          clientCalls.push({ method: "getShareFileInfo", input: { ...input } });
          return {
            id: state.missingId ? undefined : state.mismatch ? "wrong" : input.fileId,
            name: state.detailName ?? shareFiles.find(file => file.id === input.fileId)?.name,
            size: state.detailSize ?? shareFiles.find((file) => file.id === input.fileId)?.size,
            hash: state.detailHash,
            web_content_link: state.detailLink?.(input.fileId) ?? `https://cdn.mypikpak.com/share/${state.sharedUrl ? "same" : input.fileId}.bin`,
            ...(state.useOriginalMedia ? {
              medias: [{
                media_name: "Original",
                is_origin: true,
                is_visible: true,
                link: { url: `https://cdn.mypikpak.com/original/${input.fileId}.bin` },
              }],
            } : {}),
          };
        },
        async restoreFiles(input) {
          clientCalls.push({ method: "restoreFiles", input: { ...input } });
          const created = state.restoreWithTrace
            ? input.fileIds.map((id) => {
              const source = shareFiles.find((entry) => entry.id === id);
              return { id: `own-${id}`, name: source?.name ?? "same.bin", kind: "drive#file", size: source?.size };
            })
            : input.fileIds.map((id) => {
              const source = shareFiles.find((entry) => entry.id === id);
              return { id: `new-${id}`, hash: source?.hash, name: source?.name ?? "same.bin", kind: "drive#file", size: source?.size };
            });
          driveFiles.push(...created);
          if (state.duplicateRestore && created[0]) driveFiles.push({ ...created[0], id: "unrelated" });
          return state.restoreWithTrace ? Object.fromEntries(input.fileIds.map((id) => [id, `own-${id}`])) : {};
        },
        async getOwnFile(fileId) {
          clientCalls.push({ method: "getOwnFile", input: { fileId } });
          return {
            id: fileId,
            name: state.wrongRestore ? "other.mp4" : driveFiles.find(file => file.id === fileId)?.name,
            hash: state.wrongRestore ? "f".repeat(40) : undefined,
            size: driveFiles.find((file) => file.id === fileId)?.size,
            web_content_link: `https://cdn.mypikpak.com/own/${fileId}.bin`,
          };
        },
        async listDrive(input) {
          clientCalls.push({ method: "listDrive", input: { ...input } });
          return { files: driveFiles };
        },
        async createFolder(name, parentId) {
          clientCalls.push({ method: "createFolder", input: { name, parentId } });
          return { id: "flux-folder", name: "FluxDown", kind: "drive#folder" };
        },
        async moveFiles(fileIds, parentId) {
          clientCalls.push({ method: "moveFiles", input: { fileIds, parentId } });
        },
      };
    },
    async readCredentials() {
      logValues.push("readCredentials");
      return state.credentials;
    },
    async getConsent() {
      storageKeys.push("getConsent");
      return consent;
    },
    async setConsent(value) {
      storageKeys.push(`setConsent:${value}`);
      consent = value;
    },
    async checkIntegrity(url, size, expectedFilename) {
      state.checkedNames.push(expectedFilename);
      state.afterProbe?.();
      logValues.push({ integrity: { url, size } });
      if (state.integrityNetworkError && url.includes("/share/")) {
        return { ok: false, reason: "无法访问媒体地址（网络错误或超时）", needsLogin: false };
      }
      return state.failIntegrity && url.includes("/share/")
        ? { ok: false, reason: "incomplete preview" }
        : { ok: true, size };
    },
    async download(items, requestContext) {
      if (state.throwBatch === downloads.length + 1) throw Error("interrupted");
      downloads.push({ items, ...requestContext });
      if (state.badReceipt) return { success: true, sent: items.length, failed: 0, rejected: [0] };
      if (state.partialBatch === downloads.length) return { success: false, sent: 8, failed: 2,
        rejected: [1, 7], deliveryUncertain: true, uncertainCount: 1 };
      if (state.rejectBatch === downloads.length) return { success: false, sent: 0, failed: 0 };
      return { success: true, sent: items.length, failed: 0 };
    },
    async sleep() {
      logValues.push("sleep");
    },
    now() {
      return now;
    },
  });

  return {
    service,
    state,
    downloads,
    storageKeys,
    logValues,
    clientCalls,
    get failIntegrity() {
      return state.failIntegrity;
    },
    set failIntegrity(value: boolean) {
      state.failIntegrity = value;
    },
    set integrityNetworkError(value: boolean) {
      state.integrityNetworkError = value;
    },
    get restoreWithTrace() {
      return state.restoreWithTrace;
    },
    set restoreWithTrace(value: boolean) {
      state.restoreWithTrace = value;
    },
    get failAuth() {
      return state.failAuth;
    },
    set failAuth(value: boolean) {
      state.failAuth = value;
    },
    set anonymousNetworkError(value: boolean) {
      state.anonymousNetworkError = value;
    },
    set useOriginalMedia(value: boolean) {
      state.useOriginalMedia = value;
    },
    set shareFiles(value: typeof shareFiles) {
      shareFiles = value;
    },
    set credentials(value: { accessToken?: string; userId?: string; [key: string]: unknown }) {
      state.credentials = value;
    },
    get consent() {
      return consent;
    },
    set consent(value) {
      consent = value;
    },
    advance(milliseconds: number) {
      now += milliseconds;
    },
    resetSharePages() {
      /* 当前模拟目录无分页，保留方法以兼容测试调用。 */
    },
    get downloadsByChunk() {
      return downloads.map((call) => call.items.length);
    },
  };
}


test("带 ID 的拖放只读取一次完整目标层，不依赖先前的面板", async () => {
  const { f } = listingFixture();
  const res = await f.service.handle({ op: "download", drop: {fileId: "film0", nameHint: "0.mp4"} }, context);
  assert.equal(res.sent, 1);
  assert.equal(f.clientCalls.filter(call => call.method === "listFolder").length, 3);
  assert.equal(f.downloads[0].items[0].filename, "0.mp4");
});

test("拖放名称冲突、后续分页异常都不得发出任务", async () => {
  for (const error of [false,true]) {
    const { f } = listingFixture();
    if (error) f.state.failPage = 100;
    const res = await f.service.handle({ op: "download", drop: {fileId: "film0", nameHint: error ? "0.mp4" : "1.mp4"} }, context);
    assert.equal(res.ok, false);
    assert.equal(f.downloads.length, 0);
  }
});

test("读取中停止，取消后不再获取下一页或转存", async () => {
  const { f, controller } = listingFixture();
  const result = await f.service.handle({ op: "download", folderId: "" }, { ...context, job: {
    signal: controller.signal, progress(p) { if (p.stage === "directory" && p.done === 1) controller.abort(); }
  } });
  assert.equal(result.cancelled, true);
  assert.equal(f.clientCalls.filter(c => c.method === "listFolder").length, 1);
  assert.equal(f.downloads.length, 0);
});

test("校验阶段停止，终止后续任务并阻断提交", async () => {
  const { f, controller } = listingFixture();
  const result = await f.service.handle({ op: "download", folderId: "" }, { ...context, job: {
    signal: controller.signal, progress(p) { if (p.stage === "verify" && p.done >= 3) controller.abort(); }
  } });
  assert.equal(result.cancelled, true);
  assert.ok(f.state.checkedNames.length < 15);
  assert.equal(f.downloads.length, 0);
});
test("混合回执按文件 ID 绑定拒绝项，不把后续未发文件算成未知", async () => {
  const { f } = listingFixture();
  f.state.partialBatch = 1;
  const result = await f.service.handle({ op: "download", folderId: "" }, context);
  assert.deepEqual([result.sent, result.failed, result.uncertainCount, result.notSent], [8, 2, 1, f.state.checkedNames.length - 11]);
  assert.deepEqual(result.rejected?.map(file => file.id), ["film1", "film7"]);
  assert.equal(f.downloads.length, 1);
});

test("授权弹窗期间切换账号不能转存或发送", async () => {
  const f = fixture();
  f.failIntegrity = true;
  const job = { signal: new AbortController().signal, progress() {} };
  const request = { op: "download" as const, ids: ["root-file"] };
  const prompt = await f.service.handle(request, { ...context, job });
  assert.equal(prompt.needsConsent, true);
  f.credentials = { accessToken: "different-account", userId: "user-2" };
  const result = await f.service.handle({ ...request, consent: "allow" }, { ...context, job });
  assert.match(result.error ?? "", /账号已变化/);
  assert.equal(f.clientCalls.some(c => c.method === "restoreFiles"), false);
  assert.equal(f.downloads.length, 0);
});

test("缺少封面复查时，同 ID 文件不能替换为同名目录", async () => {
  const f = fixture();
  f.state.replaceAfterRead = true;
  const result = await f.service.handle({
    op: "download", drop: { fileId: "root-file", nameHint: "same.bin", thumbnailKey: "old" },
  }, context);
  assert.equal(result.ok, false);
  assert.equal(f.downloads.length, 0);
});

test("成功计数和拒绝项矛盾时，自动下载不能再次投递", async () => {
  const f = fixture();
  f.state.badReceipt = true;
  const result = await f.service.handle({ op: "auto" }, context);
  assert.equal(result.deliveryUncertain, true);
  assert.equal(result.rejected?.length, 0);
  assert.equal((await f.service.handle({ op: "auto" }, context)).ok, false);
  assert.equal(f.downloads.length, 1);
});

test("授权绑定会话、选择和当前决定，无效授权值不能覆盖拒绝", async () => {
  for (const change of ["session", "target", "reset", "deny", "invalid"]) {
    const f = fixture();
    f.failIntegrity = true;
    f.credentials = { accessToken: "first-session" };
    const request = { op: "download" as const, ids: ["root-file"] };
    assert.equal((await f.service.handle(request, context)).needsConsent, true);
    if (change === "session") f.credentials = { accessToken: "second-session" };
    if (change === "target") request.ids = ["folder-file"];
    if (change === "reset") await f.service.handle({ op: "consent-reset" }, context);
    if (change === "deny") await f.service.handle({ ...request, consent: "deny" }, context);
    if (change === "invalid") f.consent = "deny";
    const consent = change === "invalid" ? false as unknown as "allow" : "allow";
    const result = await f.service.handle({ ...request, consent }, context);
    assert.equal(result.ok, false, change);
    assert.equal(f.clientCalls.some(c => c.method === "restoreFiles"), false);
    assert.equal(f.downloads.length, 0);
  }
});

describe("PikPakDownloadService", () => {
  test("匿名完整直链：通过完整性检查后发送且不读取登录态", async () => {
    const state = fixture();
    state.consent = "allow";
    const result = await state.service.handle({ op: "download", ids: ["root-file"] }, context);
    assert.equal(result.ok, true);
    assert.equal(result.sent, 1);
    assert.equal(state.downloads.length, 1);
    assert.equal(state.downloads[0].items[0].url, "https://cdn.mypikpak.com/share/root-file.bin");
    assert.equal(state.downloads[0].items[0].filename, "same.bin");
    assert.equal(state.logValues.includes("readCredentials"), false);
  });

  test("匿名完整性失败且未登录：返回 needsLogin 与 incompletePreview", async () => {
    const state = fixture();
    state.consent = "allow";
    state.failIntegrity = true;
    state.credentials = {};
    const result = await state.service.handle({ op: "download", ids: ["root-file"] }, context);
    assert.equal(result.ok, false);
    assert.equal(result.needsLogin, true);
    assert.equal(result.incompletePreview, true);
  });

  test("网页直链完整性失败时继续尝试同一文件的原始媒体候选", async () => {
    const state = fixture();
    state.consent = "allow";
    state.failIntegrity = true;
    state.useOriginalMedia = true;
    const result = await state.service.handle({ op: "download", ids: ["root-file"] }, context);
    assert.equal(result.ok, true);
    assert.equal(state.downloads.length, 1);
    assert.equal(state.downloads[0].items[0].url, "https://cdn.mypikpak.com/original/root-file.bin");
  });

  test("首次 consent unknown：不转存并返回 needsConsent", async () => {
    const state = fixture();
    state.consent = "unknown";
    state.failIntegrity = true;
    const result = await state.service.handle({ op: "download", ids: ["root-file"] }, context);
    assert.equal(result.ok, false);
    assert.equal(result.needsConsent, true);
    assert.equal(result.consent, "unknown");
    assert.equal(state.clientCalls.some((call) => call.method === "restoreFiles"), false);
  });

  test("consent-reset 会把记忆选择恢复为 unknown", async () => {
    const state = fixture();
    state.consent = "deny";
    const result = await state.service.handle({ op: "consent-reset" }, context);
    assert.equal(result.ok, true);
    assert.equal(result.consent, "unknown");
    assert.equal(state.consent, "unknown");
  });

  test("allow 记忆后：转存、创建 /FluxDown、移动并发送完整文件", async () => {
    const state = fixture();
    state.consent = "allow";
    state.failIntegrity = true;
    const result = await state.service.handle({ op: "download", ids: ["root-file"] }, context);
    assert.equal(result.ok, true);
    assert.equal(result.sent, 1);
    assert.ok(state.clientCalls.some((call) => call.method === "restoreFiles"));
    assert.ok(state.clientCalls.some((call) => call.method === "createFolder" && call.input.name === "FluxDown"));
    assert.ok(state.clientCalls.some((call) => call.method === "moveFiles" && call.input.parentId === "flux-folder"));
    assert.equal(state.downloads[0].items[0].url, "https://cdn.mypikpak.com/own/own-root-file.bin");
  });

  test("deny 记忆后：不转存也不下载", async () => {
    const state = fixture();
    state.consent = "deny";
    state.failIntegrity = true;
    const result = await state.service.handle({ op: "download", ids: ["root-file"] }, context);
    assert.equal(result.ok, false);
    assert.equal(result.needsConsent, true);
    assert.equal(state.clientCalls.some((call) => call.method === "restoreFiles"), false);
    assert.equal(state.downloads.length, 0);
  });

  test("递归目录下载保留 relativePath，同名文件不互相覆盖", async () => {
    const state = fixture();
    state.consent = "allow";
    state.failIntegrity = true;
    const result = await state.service.handle({
      op: "download",
      folderId: "",
      recursive: true,
    }, context);
    assert.equal(result.ok, true);
    assert.equal(result.sent, 2);
    const items = state.downloads.flatMap((call) => call.items);
    assert.equal(items.find((item) => item.filename === "same.bin")?.relativePath, undefined);
    assert.equal(items.find((item) => item.relativePath === "folder")?.filename, "same.bin");
  });

  test("auto 30 秒内按分享与 tab 去重，超时后可重新触发", async () => {
    const state = fixture();
    state.consent = "allow";
    state.failIntegrity = true;
    const first = await state.service.handle({ op: "auto" }, context);
    assert.equal(first.ok, true);
    assert.equal(first.sent, 2);
    const second = await state.service.handle({ op: "auto" }, context);
    assert.equal(second.ok, true);
    assert.equal(second.sent, 0);
    assert.equal(second.autoHandled, true);
    state.advance(30_001);
    const third = await state.service.handle({ op: "auto" }, context);
    assert.equal(third.ok, true);
    assert.equal(third.sent, 2);
  });

  test("错误信息不包含 access token 或 refresh token", async () => {
    const state = fixture();
    const result = await state.service.handle({ op: "download", ids: ["missing"] }, context);
    assert.equal(result.ok, false);
    assert.doesNotMatch(result.error ?? "", /secret-access-token|secret-refresh-token/i);
  });

  test("有 access token 时：登录直链成功且不读取 storage、不转存", async () => {
    const state = fixture();
    state.consent = "allow";
    const result = await state.service.handle({ op: "download", ids: ["root-file"] }, context);
    assert.equal(result.ok, true);
    assert.equal(result.sent, 1);
    assert.equal(state.storageKeys.length, 0);
    assert.equal(state.clientCalls.some((call) => call.method === "restoreFiles"), false);
    assert.equal(state.clientCalls.some((call) => call.method === "listDrive"), false);
  });

  test("allow 记忆后：缺少转存映射时只读取唯一摘要相同的新增文件，不移动", async () => {
    const state = fixture();
    state.consent = "allow";
    state.failIntegrity = true;
    state.restoreWithTrace = false;
    state.shareFiles = [{ id: "root-file", name: "same.bin", kind: "drive#file", size: 10, hash: "a".repeat(40) }];
    const result = await state.service.handle({ op: "download", ids: ["root-file"] }, context);
    assert.equal(result.ok, true);
    assert.equal(result.sent, 1);
    assert.equal(state.downloads[0].items[0].url, "https://cdn.mypikpak.com/own/new-root-file.bin");
    assert.equal(state.clientCalls.some((call) => call.method === "moveFiles"), false);
  });

  test("当前目录非递归只下载直接子文件，多选目录递归展开", async () => {
    const state = fixture();
    const direct = await state.service.handle({
      op: "download",
      folderId: "folder",
      recursive: false,
    }, context);
    assert.equal(direct.ok, true);
    assert.equal(direct.sent, 1);
    assert.equal(state.downloads[0].items[0].filename, "same.bin");
    assert.equal(state.downloads[0].items[0].relativePath, "folder");

    state.resetSharePages();
    const selected = await state.service.handle({ op: "download", ids: ["folder"], recursive: true }, context);
    assert.equal(selected.ok, true);
    assert.equal(selected.sent, 1);
    assert.equal(state.downloads[1].items[0].relativePath, "folder");
  });

  test("超过 100 个文件时分批发送并分批 moveFiles", async () => {
    const state = fixture();
    state.consent = "allow";
    state.failIntegrity = true;
    const files = Array.from({ length: 101 }, (_, index) => ({
      id: `file-${index}`,
      name: `file-${index}.bin`,
      kind: "drive#file",
      size: 1,
    }));
    state.shareFiles = files;
    const result = await state.service.handle({
      op: "download",
      folderId: "",
      recursive: true,
    }, context);
    assert.equal(result.ok, true);
    assert.equal(result.sent, 101);
    assert.deepEqual(state.downloadsByChunk, [100, 1]);
    const moveCalls = state.clientCalls.filter((call) => call.method === "moveFiles");
    assert.deepEqual(moveCalls.map((call) => call.input.fileIds.length), [100, 1]);
  });

  test("认证失败返回 needsLogin，且不主动刷新 refresh token", async () => {
    const state = fixture();
    state.failIntegrity = true;
    state.consent = "allow";
    state.failAuth = true;
    state.credentials = { accessToken: "expired-access-token" };
    const result = await state.service.handle({ op: "download", ids: ["root-file"] }, context);
    assert.equal(result.ok, false);
    assert.equal(result.needsLogin, true);
    assert.equal(state.clientCalls.some((call) => call.method === "refreshToken"), false);
    assert.doesNotMatch(result.error ?? "", /secret-refresh-token/i);
  });

  test("根目录非递归只下载直接子文件，并清洗危险文件名", async () => {
    const state = fixture();
    state.shareFiles = [
      { id: "root-file", name: "../evil.bin", kind: "drive#file", size: 10 },
      { id: "folder", name: "safe folder", kind: "drive#folder", size: 0 },
      { id: "folder-file", name: "nested.bin", kind: "drive#file", size: 20, parentId: "folder" },
    ];
    const result = await state.service.handle({
      op: "download",
      folderId: "",
      recursive: false,
    }, context);
    assert.equal(result.ok, true);
    assert.equal(result.sent, 1);
    assert.equal(state.downloads[0].items[0].filename, "_evil.bin");
    assert.equal(state.downloads[0].items[0].relativePath, undefined);
    assert.equal(state.downloads[0].items.some((item) => item.filename === "nested.bin"), false);
  });

  test("分享 URL 的目录段作为初始目录，自动下载只处理该目录的递归内容", async () => {
    const state = fixture();
    const initialContext = { pageUrl: "https://mypikpak.com/s/share-id/folder", tabId: 7 };

    const listed = await state.service.handle({ op: "list" }, initialContext);
    assert.equal(listed.ok, true);
    assert.equal(listed.folderId, "folder");
    assert.deepEqual(listed.path, ["folder"]);
    assert.deepEqual(listed.items?.map((item) => item.id), ["folder-file"]);

    const result = await state.service.handle({ op: "auto", recursive: true }, initialContext);
    assert.equal(result.ok, true);
    assert.equal(result.sent, 1);
    assert.equal(state.downloads[0].items[0].relativePath, "folder");
    assert.equal(state.downloads[0].items[0].filename, "same.bin");
  });

  test("snapshot 只读返回整个分享树的条目（含嵌套目录），不转存不下载", async () => {
    const state = fixture();
    const result = await state.service.handle({ op: "snapshot" }, context);
    assert.equal(result.ok, true);
    assert.equal(result.items?.length, 3);
    const ids = result.items?.map((item) => item.id).sort();
    assert.deepEqual(ids, ["folder", "folder-file", "root-file"]);
    const nested = result.items?.find((item) => item.id === "folder-file");
    assert.equal(nested?.isDir, false);
    assert.equal(nested?.size, 20);
    assert.equal(nested?.parentId, "folder");
    assert.deepEqual(
      result.items?.find((item) => item.id === "folder")?.isDir,
      true,
    );
    assert.equal(state.downloads.length, 0);
    assert.equal(
      state.clientCalls.some((call) => call.method === "restoreFiles" || call.method === "moveFiles"),
      false,
    );
    assert.equal(
      state.clientCalls.some((call) => call.method === "listFolder"),
      true,
    );
  });

  test("匿名网络错误不会误判为登录问题", async () => {
    const state = fixture();
    state.anonymousNetworkError = true;
    const result = await state.service.handle({ op: "download", ids: ["root-file"] }, context);
    assert.equal(result.ok, false);
    assert.equal(result.needsLogin, undefined);
    assert.equal(state.logValues.includes("readCredentials"), false);
  });

  test("匿名 CDN 网络错误不触发登录回退，也不进入转存授权流程", async () => {
    const state = fixture();
    state.consent = "allow";
    state.integrityNetworkError = true;
    const result = await state.service.handle({ op: "download", ids: ["root-file"] }, context);
    assert.equal(result.ok, false);
    assert.equal(result.needsLogin, undefined);
    assert.equal(result.needsConsent, undefined);
    assert.match(result.error ?? "", /网络错误|无法访问媒体地址/);
    assert.equal(state.logValues.includes("readCredentials"), false);
    assert.equal(state.clientCalls.some((call) => call.method === "restoreFiles"), false);
    assert.equal(state.downloads.length, 0);
  });
});

test("指定失效 ID 或空选择不能扩大到整个分享", async () => {
  const f = fixture();
  for (const req of [{ op: "auto" }, { op: "download" }, { op: "list" }]) {
    assert.equal((await f.service.handle(req, { ...context, pageUrl: context.pageUrl + "/gone" })).ok, false);
  }
  assert.equal((await f.service.handle({ op: "download", ids: [] }, context)).ok, false);
  assert.equal(f.downloads.length, 0);
});

test("只下载指定子目录内的同名文件，拒绝跨目录请求和错误详情 ID", async () => {
  const f = fixture();
  const req = { op: "download", folderId: "folder", ids: ["folder-file"] };
  assert.equal((await f.service.handle(req, context)).sent, 1);
  assert.equal(f.downloads[0].items[0].relativePath, "folder");
  assert.equal((await f.service.handle({ ...req, ids: ["root-file"] }, context)).ok, false);
  f.state.mismatch = true;
  assert.equal((await f.service.handle(req, context)).ok, false);
  assert.equal(f.downloads.length, 1);
});

test("自动下载授权确认后立即续跑，只有已提交的请求才去重", async () => {
  const f = fixture();
  f.failIntegrity = true;
  assert.equal((await f.service.handle({ op: "auto" }, context)).needsConsent, true);
  assert.equal((await f.service.handle({ op: "auto", consent: "allow" }, context)).sent, 2);
  assert.equal(f.downloads.length, 1);
});

test("末批拒收且计数为零时不能把部分送达报成成功", async () => {
  const f = fixture();
  f.shareFiles = Array.from({ length: 101 }, (_, i) => ({ id: "f" + i, name: i + ".jpg", kind: "drive#file", size: 42 }));
  f.state.rejectBatch = 2;
  const result = await f.service.handle({ op: "auto" }, context);
  assert.equal((await f.service.handle({ op: "auto" }, context)).ok, false);
  assert.equal(f.downloads.length, 2);
  assert.equal(result.ok, false);
  assert.equal(result.sent, 100);
  assert.equal(result.failed, 1);
});

test("精确拖拽的文件不受无关子目录失败影响，完整快照仍检查子目录", async () => {
  const f = fixture();
  f.shareFiles = [
    { id: "a", name: "01.mp4", kind: "drive#file", size: 10 },
    { id: "b", name: "01.mp4", kind: "drive#file", size: 12 },
    { id: "other", name: "other", kind: "drive#folder" },
    { id: "broken", name: "unknown", kind: "unknown", parentId: "other" },
  ];
  const snapshot = await f.service.handle({ op: "snapshot", ids: ["b"] }, context);
  assert.equal(snapshot.ok, true);
  assert.equal(snapshot.items.find(item => item.id === "b").parentId, "");
  const result = await f.service.handle({ op: "download", ids: ["b"], folderId: "", recursive: false }, context);
  assert.equal(result.sent, 1);
  assert.deepEqual(f.downloads[0].items.map(item => item.url), ["https://cdn.mypikpak.com/share/b.bin"]);
  assert.ok(!f.clientCalls.some(call => call.method === "listFolder" && call.input.parentId));
  assert.equal((await f.service.handle({ op: "snapshot" }, context)).ok, false);
});

test("子目录拖拽跳过损坏的兄弟目录，校验目录归属并保留相对路径", async () => {
  const f = fixture();
  f.shareFiles = [
    { id: "other", name: "other", kind: "drive#folder" },
    { id: "broken", name: "unknown", kind: "unknown", parentId: "other" },
    { id: "target", name: "Album", kind: "drive#folder" },
    { id: "b", name: "02.mp4", kind: "drive#file", size: 12, parentId: "target" },
  ];
  const page = { ...context, pageUrl: context.pageUrl + "/target" };
  const snapshot = await f.service.handle({ op: "snapshot", ids: ["b"] }, page);
  assert.equal(snapshot.items.find(item => item.id === "b").parentId, "target");
  const req = { op: "download", ids: ["b"], folderId: "target", recursive: false };
  assert.equal((await f.service.handle(req, page)).sent, 1);
  assert.equal(f.downloads[0].items[0].relativePath, "Album");
  assert.ok(!f.clientCalls.some(call => call.method === "listFolder" && call.input.parentId === "other"));
  assert.equal((await f.service.handle({ ...req, folderId: "" }, page)).ok, false);
  assert.equal(f.downloads.length, 1);
});

test("列表无大小时用同 ID 的详情大小探测，大小冲突仍拒绝", async () => {
  const f = fixture();
  f.state.detailSize = 42;
  f.shareFiles = [{ id: "a", name: "clip.mp4", kind: "drive#file" },
    { id: "b", name: "other.mp4", kind: "drive#file", size: 7 }];
  assert.equal((await f.service.handle({ op: "download", ids: ["a"] }, context)).sent, 1);
  assert.deepEqual(f.logValues[0], { integrity: { url: "https://cdn.mypikpak.com/share/a.bin", size: 42 } });
  assert.equal((await f.service.handle({ op: "download", ids: ["b"] }, context)).ok, false);
  assert.equal(f.downloads.length, 1);
});

test("详情必须确认原件 ID 与文件名，缺少 ID 或返回另一名称不能提交", async () => {
  for (const change of [{ missingId: true }, { detailName: "other.mp4" }]) {
    const f = fixture();
    Object.assign(f.state, change);
    const result = await f.service.handle({ op: "download", ids: ["root-file"] }, context);
    assert.equal(result.ok, false);
    assert.equal(f.downloads.length, 0);
    assert.equal(f.state.checkedNames.length, 0);
  }
});

test("详情摘要冲突、不同内容共用地址以及错误转存映射不得移动或发送", async () => {
  for (const scenario of ["detail", "url", "restore"]) {
    const f = fixture();
    f.shareFiles = ["a", "b"].map(id => ({ id, name: id + ".mp4", kind: "drive#file", size: 10, hash: id.repeat(40) }));
    if (scenario === "detail") f.state.detailHash = "f".repeat(40);
    if (scenario === "url") f.state.sharedUrl = true;
    if (scenario === "restore") {
      f.state.wrongRestore = true;
      f.consent = "allow";
      f.failIntegrity = true;
    }
    const result = await f.service.handle({ op: "download", folderId: "", ids: ["a", "b"] }, context);
    assert.equal(result.ok, false, scenario);
    assert.equal(f.downloads.length, 0);
    assert.ok(!f.clientCalls.some(call => call.method === "moveFiles"));
  }
});

test("原件探测收到分享文件名，包含转存后解析", async () => {
  const f = fixture();
  f.shareFiles = [{ id: "a", name: "A.mp4", size: 10, kind: "drive#file" }];
  f.failIntegrity = true;
  f.consent = "allow";
  assert.equal((await f.service.handle({ op: "download", ids: ["a"] }, context)).sent, 1);
  assert.deepEqual(f.state.checkedNames, ["A.mp4", "A.mp4", "A.mp4"]);
});

test("用户选中条目后，类型、名称或大小变化均停止，不展开替代目录", async () => {
  for (const change of [{ kind: "drive#folder" }, { name: "other.mp4" }, { size: 101 }]) {
    const f = fixture();
    const file = { id: "a", name: "A.mp4", kind: "drive#file", size: 100 };
    f.shareFiles = [file];
    const expected = (await f.service.handle({ op: "list" }, context)).items;
    f.shareFiles = [{ ...file, ...change }, { ...file, id: "child", parentId: "a" }];
    for (const recursive of [false, true]) {
      const result = await f.service.handle({ op: "download", folderId: "", ids: ["a"], expected, recursive }, context);
      assert.equal(result.ok, false);
    }
    assert.equal(f.downloads.length, 0);
  }
  const f = fixture();
  assert.equal((await f.service.handle({ op: "download", folderId: "", ids: ["folder"], recursive: false }, context)).ok, false);
  assert.equal(f.downloads.length, 0);
});

test("拒绝子目录明确的父级冲突，分享根目录允许原网盘父级", async () => {
  const f = fixture();
  f.shareFiles = [{ id: "d", kind: "drive#folder", name: "D", parent_id: "drive-root" },
    { id: "a", name: "a.mp4", kind: "drive#file", parentId: "d", parent_id: "other" }];
  assert.equal((await f.service.handle({ op: "list" }, context)).ok, true);
  assert.equal((await f.service.handle({ op: "snapshot" }, context)).ok, false);
  assert.equal((await f.service.handle({ op: "download", folderId: "d", ids: ["a"] }, context)).ok, false);
  assert.equal(f.downloads.length, 0);
});

test("列表刷新与默认递归勾选都使用本次目录归属", async () => {
  const f = fixture();
  await f.service.handle({ op: "snapshot" }, context);
  f.shareFiles = [{ id: "folder", name: "folder", kind: "drive#folder" },
    { id: "root-file", name: "same.bin", kind: "drive#file", size: 10, parentId: "folder" }];
  const fresh = await f.service.handle({ op: "list", folderId: "" }, context);
  assert.deepEqual(fresh.items.map(x => x.id), ["folder"]);
  assert.equal((await f.service.handle({ op: "download", folderId: "", ids: ["root-file"], recursive: true }, context)).ok, false);
  assert.equal(f.downloads.length, 0);
});

test("深层文件夹浏览、快照、勾选能绕过无关网络错误，整树仍应失败", async () => {
  const f = fixture();
  f.state.brokenFolder = "bad";
  f.shareFiles = [{ id: "bad", name: "bad", kind: "drive#folder" },
    { id: "d", name: "D", kind: "drive#folder" },
    { id: "e", name: "E", kind: "drive#folder", parentId: "d" },
    { id: "a", name: "a.mp4", kind: "drive#file", parentId: "e", size: 100 }];
  const page = { ...context, pageUrl: context.pageUrl + "/e" };
  assert.deepEqual((await f.service.handle({ op: "list" }, page)).path, ["D", "E"]);
  assert.equal((await f.service.handle({ op: "snapshot", ids: ["a"] }, page)).ok, true);
  assert.equal((await f.service.handle({ op: "download", folderId: "e", ids: ["a"], recursive: true }, page)).sent, 1);
  assert.equal((await f.service.handle({ op: "snapshot" }, context)).ok, false);
  assert.equal((await f.service.handle({ op: "download", folderId: "bad" }, page)).ok, false);
  assert.equal(f.downloads.length, 1);
});

test("全选 1001 项按原选择分批，不额外下载后来新增项", async () => {
  const f = fixture();
  const files = Array.from({ length: 1001 }, (_, i) => ({ id: "f" + i, name: i + ".jpg", kind: "drive#file", size: 10 }));
  f.shareFiles = files;
  const expected = (await f.service.handle({ op: "list" }, context)).items;
  f.shareFiles = [...files, { ...files[0], id: "extra" }];
  const result = await f.service.handle({ op: "download", ids: files.map(x => x.id), expected, folderId: "", recursive: true }, context);
  assert.equal(result.sent, 1001);
  assert.deepEqual(f.downloads.map(x => x.items.length), [...Array(10).fill(100), 1]);
  assert.ok(!f.downloads.flatMap(x => x.items).some(x => x.url.includes("extra")));
});

test("第二批抛异常保留已送计数并阻止自动重送，首批状态不明也不重发", async () => {
  for (const batch of [1, 2]) {
    const f = fixture();
    f.shareFiles = Array.from({ length: 101 }, (_, i) => ({ id: "f" + i, name: i + ".mp4", kind: "drive#file", size: 10 }));
    f.state.throwBatch = batch;
    const r = await f.service.handle({ op: "auto" }, context);
    assert.equal(r.ok, false);
    assert.equal(r.sent, (batch - 1) * 100);
    assert.match(r.error, /核对/);
    f.state.throwBatch = 0;
    assert.equal((await f.service.handle({ op: "auto" }, context)).ok, false);
    assert.equal(f.downloads.length, batch - 1);
  }
});

test("根目录首屏不遍历子目录，完整快照不能复用半棵树", async () => {
  const f = fixture();
  const list = await f.service.handle({ op: "list" }, context);
  assert.deepEqual(list.items.map((entry) => entry.id), ["folder", "root-file"]);
  assert.equal(f.clientCalls.filter((call) => call.method === "listFolder").length, 1);
  const snapshot = await f.service.handle({ op: "snapshot" }, context);
  assert.equal(snapshot.items.length, 3);
  assert.equal(snapshot.items.find((entry) => entry.id === "folder-file").parentId, "folder");
});

test("转存缺少明确映射且出现同名同大小文件时不移动、不提交", async () => {
  const f = fixture();
  f.failIntegrity = true;
  f.restoreWithTrace = false;
  f.shareFiles = [{ id: "root-file", name: "same.bin", kind: "drive#file", size: 10, hash: "a".repeat(40) }];
  f.state.duplicateRestore = true;
  f.consent = "allow";
  const result = await f.service.handle({ op: "download", ids: ["root-file"] }, context);
  assert.equal(result.ok, false);
  assert.equal(f.clientCalls.some((call) => call.method === "moveFiles"), false);
  assert.equal(f.downloads.length, 0);
});

test("重复 ID 或未知类型不能生成可供下载的快照", async () => {
  for (const kind of ["drive#file", "unknown"]) {
    const f = fixture();
    f.shareFiles = [
      { id: "one", name: "a.pdf", kind: "drive#file", size: 10 },
      { id: kind === "unknown" ? "two" : "one", name: "b.pdf", kind, size: 10 },
    ];
    assert.equal((await f.service.handle({ op: "snapshot" }, context)).ok, false);
    assert.equal(f.downloads.length, 0);
  }
});

test("单个同名同大小新增文件缺少摘要时也不能移动或下载", async () => {
  const f = fixture();
  f.failIntegrity = true;
  f.restoreWithTrace = false;
  f.consent = "allow";
  const result = await f.service.handle({ op: "download", ids: ["root-file"] }, context);
  assert.equal(result.ok, false);
  assert.match(result.error, /映射/);
  assert.equal(f.clientCalls.some((call) => call.method === "moveFiles"), false);
  assert.equal(f.downloads.length, 0);
});

function listingFixture() {
  const f = fixture();
  f.state.pageSize = 100;
  f.shareFiles = Array.from({length: 205}, (_, i) => ({
    id: "film" + i, name: i + ".mp4", size: 9_000_000_000 + i, kind: "drive#file",
  }));
  const controller = new AbortController();
  const pages: string[][] = [];
  const listing = {
    signal: controller.signal,
    publish(page: { items: {id: string}[] }) { pages.push(page.items.map(item => item.id)); },
  };
  return { f, pages, controller, listing };
}

test("目录按页显示，首批在第二次请求前到达，不重复传送整棵树", async () => {
  const { f, pages, listing } = listingFixture();
  const calls: number[] = [];
  const result = await f.service.handle({ op: "list" }, { ...context, listing: {
    ...listing, publish(page) {
      calls.push(f.clientCalls.filter(c => c.method === "listFolder").length);
      listing.publish(page);
      assert.equal(page.items[0].size, 9_000_000_000 + 100 * (calls.length - 1));
      assert.equal(page.first, calls.length === 1);
    },
  } });
  assert.deepEqual(calls, [1, 2, 3]);
  assert.deepEqual(pages.map(p => p.length), [100, 100, 5]);
  assert.equal(result.ok, true);
  assert.equal(result.items, undefined);
  assert.equal(f.downloads.length, 0);
});

test("后续分页错误保留首屏，不能把不完整目录标记成功", async () => {
  const { f, pages, listing } = listingFixture();
  f.state.failPage = 100;
  const result = await f.service.handle({ op: "list" }, { ...context, listing });
  assert.equal(result.ok, false);
  assert.equal(pages[0]?.length, 100);
  assert.equal(f.downloads.length, 0);
});

test("停止浏览后不会继续获取其他页面", async () => {
  const { f, controller, listing } = listingFixture();
  const result = await f.service.handle({ op: "list" }, { ...context, listing: {
    ...listing, publish() { controller.abort(); },
  } });
  assert.equal(f.clientCalls.filter(c => c.method === "listFolder").length, 1);
  assert.equal(result.ok, false);
});

test("只发布指定目录，不传送上层文件和未验证的重复条目", async () => {
  const { f, pages, listing } = listingFixture();
  f.state.pageSize = 1;
  f.shareFiles = [
    { id: "folder", name: "目录", kind: "drive#folder" },
    { id: "root", name: "root.jpg", kind: "drive#file" },
    { id: "x", name: "a.mp4", parentId: "folder", kind: "drive#file" },
    { id: "x", name: "b.mp4", parentId: "folder", kind: "drive#file" },
  ];
  const result = await f.service.handle({ op: "list", folderId: "folder" }, { ...context, listing });
  assert.deepEqual(pages, [["x"]]);
  assert.equal(result.ok, false);
});

test("协议校验在访问网盘之前拒绝错误布尔值、混合操作和未知字段", async () => {
  for (const req of [
    { op: "download", recursive: "false" },
    { op: "auto", ids: ["root-file"] },
    { op: "download", id: "wrong-key" },
    { op: "download", ids: ["root-file"], expected: [{ id: "root-file", size: -1 }] },
    { op: "download", folderId: "", drop: { fileId: "folder", nameHint: "" } },
  ]) {
    const f = fixture();
    const result = await f.service.handle(req, context);
    assert.equal(result.ok, false, JSON.stringify(req));
    assert.equal(f.clientCalls.length, 0);
    assert.equal(f.downloads.length, 0);
  }
});

test("多标签共享 4 个校验名额，目录在校验全部阻塞时仍可浏览", async () => {
  const { f } = listingFixture();
  let unlock!: () => void;
  const gate = new Promise<void>(resolve => { unlock = resolve; });
  let active = 0;
  let peak = 0;
  f.state.delayDetail = async () => {
    peak = Math.max(peak, ++active);
    await gate;
    active--;
  };
  const tasks = [11, 12].map(tabId => f.service.handle({ op: "download", folderId: "" }, { ...context, tabId }));
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(peak, 4);
    assert.equal((await f.service.handle({ op: "list" }, { ...context, tabId: 13 })).ok, true);
    assert.equal(active, 4);
  } finally {
    unlock();
    const results = await Promise.all(tasks);
    assert.ok(results.every(result => result.ok));
  }
});

test("同一页面操作进行中，重复投递与自动下载互斥", async () => {
  const f = fixture();
  const req = { op: "download", ids: ["root-file"] };
  const results = await Promise.all([req, req, { op: "auto" }].map(input => f.service.handle(input, context)));
  assert.equal(f.downloads.length, 1);
  assert.deepEqual(results.map(r => r.ok), [true, false, false]);
  assert.equal((await f.service.handle(req, context)).ok, true);
});

test("校验后过期只续取一次，替代地址仍需原件校验", async () => {
  for (const invalid of [false, true]) {
    const f = fixture();
    let calls = 0;
    f.state.detailLink = () => ++calls === 1
      ? "https://cdn.mypikpak.com/share/a.bin?expire=1700000100"
      : invalid ? "https://cdn.mypikpak.com/thumbnails/cover.jpg" : "https://cdn.mypikpak.com/share/fresh.bin?expire=1700000900";
    f.advance(1699999999000);
    f.state.afterProbe = () => { if (calls === 1) f.advance(101000); };
    const r = await f.service.handle({ op: "download", ids: ["root-file"] }, context);
    assert.equal(calls, 2);
    assert.equal(f.downloads.length, invalid ? 0 : 1);
    assert.equal(r.ok, !invalid);
    if (!invalid) {
      assert.equal(f.state.checkedNames.length, 2);
      assert.match(f.downloads[0].items[0].url, /fresh/);
    }
  }
});

test("只有首条目录数据发布之前可以自动切换登录会话", async () => {
  for (const offset of [0, 100]) {
    const { f, listing, pages } = listingFixture();
    f.state.requireLoginAt = offset;
    const result = await f.service.handle({ op: "list" }, { ...context, listing });
    assert.equal(result.ok, offset === 0);
    assert.equal(pages.length, offset === 0 ? 3 : 1);
    assert.equal(f.logValues.includes("readCredentials"), offset === 0);
    if (offset !== 0) assert.match(result.error, /重新读取/);
  }
});

test("授权拒绝不因原件突然可用而发送，两次确认仅能消费一次", async () => {
  const f = fixture();
  f.failIntegrity = true;
  const request = { op: "download", ids: ["root-file"] };
  assert.equal((await f.service.handle(request, context)).needsConsent, true);
  f.failIntegrity = false;
  assert.equal((await f.service.handle({ ...request, consent: "deny" }, context)).consent, "deny");
  assert.equal((await f.service.handle({ ...request, consent: "allow" }, context)).ok, false);
  assert.equal(f.downloads.length, 0);
});

test("再次下载曾转存的同一文件，只读取已有映射，不反复移动", async () => {
  const f = fixture();
  f.failIntegrity = true;
  f.consent = "allow";
  for (let i = 0; i < 2; i++) {
    const result = await f.service.handle({ op: "download", ids: ["root-file"] }, context);
    assert.equal(result.ok, true);
  }
  assert.equal(f.clientCalls.filter(c => c.method === "restoreFiles").length, 1);
  assert.equal(f.clientCalls.filter(c => c.method === "moveFiles").length, 1);
  assert.equal(f.downloads.length, 2);
});

test("排队停止立即退出且不占用同伴的校验名额", async () => {
  const { f } = listingFixture();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  f.state.delayDetail = () => gate;
  const a = f.service.handle({ op: "download", folderId: "" }, context);
  await new Promise(resolve => setImmediate(resolve));
  const control = new AbortController();
  const b = f.service.handle({ op: "download", ids: ["film0"] }, {
    ...context, tabId: 11, job: { signal: control.signal, progress() {} },
  });
  await new Promise(resolve => setImmediate(resolve));
  control.abort();
  try {
    const result = await Promise.race([b, new Promise(resolve => setImmediate(() => resolve(null)))]);
    assert.equal(result?.cancelled, true);
  } finally {
    release();
    assert.equal((await a).ok, true);
    await b;
  }
  assert.equal(f.clientCalls.filter(c => c.method === "getShareFileInfo" && c.input.fileId === "film0").length, 1);
});

test("并发标签下载同一份需转存的文件，只转存和移动一次", async () => {
  const f = fixture();
  f.failIntegrity = true;
  f.consent = "allow";
  const tasks = [1, 2].map(tabId => f.service.handle({ op: "download", ids: ["root-file"] }, { ...context, tabId }));
  assert.ok((await Promise.all(tasks)).every(x => x.ok));
  assert.equal(f.clientCalls.filter(c => c.method === "restoreFiles").length, 1);
  assert.equal(f.clientCalls.filter(c => c.method === "moveFiles").length, 1);
});
