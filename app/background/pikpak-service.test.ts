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
  id: string;
  name: string;
  kind: string;
  size?: number;
  parentId?: string;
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
  let driveFiles: Array<{ id: string; name: string; kind: string; size?: number }> = [];
  const state = {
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
          return {
            files: shareFiles.filter((entry) => (entry.parentId ?? "") === (input.parentId ?? "")),
          };
        },
        async getShareFileInfo(input) {
          clientCalls.push({ method: "getShareFileInfo", input: { ...input } });
          return {
            id: input.fileId,
            name: input.fileId,
            size: input.fileId === "folder-file" ? 20 : 10,
            web_content_link: `https://cdn.mypikpak.com/share/${input.fileId}.bin`,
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
          driveFiles = state.restoreWithTrace
            ? input.fileIds.map((id) => {
              const source = shareFiles.find((entry) => entry.id === id);
              return { id: `own-${id}`, name: source?.name ?? "same.bin", kind: "drive#file", size: source?.size };
            })
            : input.fileIds.map((id) => {
              const source = shareFiles.find((entry) => entry.id === id);
              return { id: `new-${id}`, name: source?.name ?? "same.bin", kind: "drive#file", size: source?.size };
            });
          return state.restoreWithTrace ? Object.fromEntries(input.fileIds.map((id) => [id, `own-${id}`])) : {};
        },
        async getOwnFile(fileId) {
          clientCalls.push({ method: "getOwnFile", input: { fileId } });
          return {
            id: fileId,
            name: "same.bin",
            size: fileId === "own-folder-file" ? 20 : 10,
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
    async checkIntegrity(url, size) {
      logValues.push({ integrity: { url, size } });
      if (state.integrityNetworkError && url.includes("/share/")) {
        return { ok: false, reason: "无法访问媒体地址（网络错误或超时）", needsLogin: false };
      }
      return state.failIntegrity && url.includes("/share/")
        ? { ok: false, reason: "incomplete preview" }
        : { ok: true, size };
    },
    async download(items, requestContext) {
      downloads.push({ items, ...requestContext });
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

  test("allow 记忆后：转存 trace 缺失时用网盘快照差异兜底", async () => {
    const state = fixture();
    state.consent = "allow";
    state.failIntegrity = true;
    state.restoreWithTrace = false;
    const result = await state.service.handle({ op: "download", ids: ["root-file"] }, context);
    assert.equal(result.ok, true);
    assert.equal(result.sent, 1);
    assert.equal(state.downloads[0].items[0].url, "https://cdn.mypikpak.com/own/new-root-file.bin");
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
