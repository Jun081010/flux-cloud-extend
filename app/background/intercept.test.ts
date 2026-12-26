import { beforeEach, expect, mock, test } from "bun:test";
import type { Browser } from "wxt/browser";
import { ServiceWorkerScopes } from "@/utils/download-source";

type Headers = Browser.webRequest.OnHeadersReceivedDetails & { ip?: string; fromCache?: boolean };
type Item = Browser.downloads.DownloadItem & { finalUrl?: string };
let block: (details: Headers) => { cancel: boolean } | undefined;
let create: (item: Item) => void;
const send = mock(async (_request: unknown) => ({ success: true }));
const cancel = mock(async (_id: number) => {});
const search = mock(async (): Promise<Item[]> => []);
const fallback = mock();
const scopes = new ServiceWorkerScopes();
const settings = {
  enabled: true, interceptMode: "smart", minFileSize: 0, excludeExtensions: [], interceptMimeTypes: ["application/zip"],
};
let bypass = false;
let down = false;
let profiles = {};

mock.module("wxt/browser", () => ({ browser: {
  storage: { local: {} },
  webRequest: { onHeadersReceived: {
    addListener(fn: typeof block, filter: { types: string[] }, extra: string[]) {
      expect(filter.types).toEqual(["main_frame", "sub_frame"]);
      expect(extra).toContain("blocking");
      block = fn;
    },
  } },
  downloads: { onCreated: { addListener(fn: typeof create) { create = fn; } }, cancel, search },
} }));
mock.module("./sender", () => ({ sendToFluxDown: send, fallbackAfterSendFailure: fallback }));
mock.module("./settings-cache", () => ({
  peekCachedSettings: () => settings, getCachedSettings: async () => settings,
  peekCachedProfiles: () => profiles, getCachedProfiles: async () => profiles,
}));
mock.module("./breaker", () => ({ hasActiveBypass: () => bypass, isAppKnownDown: () => down }));
mock.module("./sw-scopes", () => ({ peekServiceWorkerScopes: () => scopes, loadServiceWorkerScopes: async () => scopes }));
mock.module("./tab-state", () => ({ getTabPageUrl: (id: number) => `https://site${id}.test/`, whenRestored: async () => {} }));
mock.module("./request-cache", () => ({ sawNetworkRequest: () => true }));
mock.module("./link-capture", () => ({ linkCapture: { owns: () => false } }));
mock.module("./notify", () => ({ sleep: async () => {} }));
const { installIntercept, responseDownloadCache } = await import("./intercept");
installIntercept();

const url = "https://source.test/file.zip";
const finalUrl = "https://cdn.test/target.zip";
const type = (value: string) => ({ name: "Content-Type", value });
const attachment = { name: "Content-Disposition", value: "attachment; filename=export.zip" };
const zip = type("application/zip");
const flush = () => new Promise(resolve => setTimeout(resolve, 0));
function respond(change: Partial<Headers> = {}) {
  return block({ type: "main_frame", tabId: 1, url, method: "GET", statusCode: 200,
    responseHeaders: [zip, attachment], ...change } as Headers);
}

beforeEach(() => {
  send.mockClear();
  cancel.mockReset().mockResolvedValue(undefined);
  search.mockReset().mockResolvedValue([]);
  fallback.mockClear();
  settings.enabled = true;
  settings.minFileSize = 0;
  profiles = {};
  bypass = down = false;
  responseDownloadCache.clear();
});

for (const frame of ["main_frame", "sub_frame"] as const) {
  test(`Firefox ${frame} 缺少实体、分段无效、错误页和不可重放地址均不取消、不发送`, async () => {
    const cases: Partial<Headers>[] = [
      { statusCode: 204 }, { statusCode: 302 }, { statusCode: 206 },
      { statusCode: 206, responseHeaders: [zip, attachment, { name: "Content-Range", value: "bytes 4-9/9" }] },
      { method: "HEAD" }, { method: "OPTIONS" }, { url: "blob:https://source.test/a" },
      { responseHeaders: [type("text/html"), attachment] }, { responseHeaders: [type("application/problem+json"), attachment] },
      { responseHeaders: [zip, attachment, { name: "Content-Length", value: "0" }] },
      { responseHeaders: [zip, attachment, { name: "X-Xos-Err-Desc", value: "expired" }] },
      { responseHeaders: [zip, attachment, { name: "Content-Disposition", value: "inline" }] },
      { responseHeaders: [zip, { name: "Content-Disposition", value: "inline" }, attachment] },
    ];
    const decisions = cases.map(input => respond({ ...input, type: frame }));
    await flush();
    expect(decisions.every(item => item === undefined)).toBe(true);
    expect(send).not.toHaveBeenCalled();
    expect(fallback).not.toHaveBeenCalled();
  });
}

test("Firefox 合法 206 按实体总长判断文件大小和发送，内联 PDF、媒体以及 XHR 仍放行", async () => {
  settings.minFileSize = 100;
  expect(respond({ type: "xmlhttprequest" })).toBeUndefined();
  for (const mime of ["application/pdf", "video/mp4", "audio/mpeg"]) {
    expect(respond({ responseHeaders: [type(mime)] })).toBeUndefined();
  }
  expect(respond({ statusCode: 206, responseHeaders: [
    zip, attachment, { name: "Content-Length", value: "2" }, { name: "Content-Range", value: "bytes 0-1/1234" },
  ] })).toEqual({ cancel: true });
  await flush();
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0][0]).toMatchObject({ url, filename: "export.zip", fileSize: 1234, mimeType: "application/zip" });
});

test("Firefox 附件保留站点放行、绕过、熔断、总开关和浏览器合成响应保护", async () => {
  bypass = true;
  expect(respond()).toBeUndefined();
  bypass = false;
  down = true;
  expect(respond()).toBeUndefined();
  down = false;
  settings.enabled = false;
  expect(respond()).toBeUndefined();
  settings.enabled = true;
  profiles = { "site1.test": { intercept: "never" } };
  expect(respond()).toBeUndefined();
  profiles = {};
  scopes.add("https://sw.test/");
  expect(respond({ url: "https://sw.test/file.zip", fromCache: false })).toBeUndefined();
  expect(respond({ type: "sub_frame", responseHeaders: [type("application/pdf"),
    { name: "Content-Disposition", value: "attachment; filename=book.pdf" }] })).toEqual({ cancel: true });
  await flush();
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0][0]).toMatchObject({ filename: "book.pdf" });
});

function cache(address: string, name: string, size: number, tabId: number) {
  const info = { url: address, dispositionFilename: name, contentType: "application/zip",
    contentLength: size, tabId, ts: Date.now() };
  responseDownloadCache.set(address, info);
  return info;
}

test("重定向的兜底拦截只认最终响应，不能借用旧入口的文件名、大小和站点", async () => {
  cache(url, "old.zip", 41, 1);
  cache(finalUrl, "new.zip", 87, 2);
  profiles = { "site1.test": { intercept: "never" } };
  create({ id: 31, url, finalUrl } as Item);
  await flush();
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0][0]).toMatchObject({ url: finalUrl, originalUrl: url, filename: "new.zip", fileSize: 87 });
});

test("最终响应缺失时使用浏览器元数据，不回退到旧入口附件", async () => {
  cache(url, "old.zip", 41, 1);
  const item = { id: 32, url, finalUrl, filename: "browser.zip", fileSize: 88, state: "in_progress" } as Item;
  search.mockResolvedValueOnce([item]);
  create(item);
  await flush();
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0][0]).toMatchObject({ url: finalUrl, filename: "browser.zip", fileSize: 88 });
});

test("旧下载完成清理时不能删除后来同址的新缓存", async () => {
  cache(url, "first.zip", 41, 1);
  cancel.mockImplementationOnce(async () => { cache(url, "second.zip", 88, 2); });
  create({ id: 33, url } as Item);
  await flush();
  expect(send).toHaveBeenCalledTimes(1);
  expect(responseDownloadCache.get(url)?.dispositionFilename).toBe("second.zip");
});

test("下载项带有不同标签页编号时，不能借用另一页的同址缓存", async () => {
  const other = cache(url, "other.zip", 41, 1);
  const item = { id: 34, url, tabId: 2, filename: "mine.zip", fileSize: 73, state: "in_progress" } as Item;
  search.mockResolvedValueOnce([item]);
  create(item);
  await flush();
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0][0]).toMatchObject({ filename: "mine.zip", fileSize: 73 });
  expect(responseDownloadCache.get(url)).toBe(other);
});
