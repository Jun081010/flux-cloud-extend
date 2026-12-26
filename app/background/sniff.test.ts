import { beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { compileBundled } from "@/rules/engine";
import type { Browser } from "wxt/browser";

type Details = Browser.webRequest.OnHeadersReceivedDetails;
const registrations: {
  listener: (event: Details) => unknown;
  filter: { urls: string[]; types: string[] };
  extra: string[];
}[] = [];
mock.module("wxt/browser", () => ({
  browser: {
    storage: {},
    webRequest: {
      onHeadersReceived: {
        addListener: (listener, filter, extra) => registrations.push({ listener, filter, extra }),
      },
    },
  },
}));
let settings = { resourceSniffing: true, sniffImages: true };
let profiles: Record<string, { sniff: boolean }> = {};
const hits: string[] = [];
const settingsCache = await import("./settings-cache");
mock.module("./settings-cache", () => ({
  ...settingsCache,
  peekCachedSettings: () => settings,
  peekCachedProfiles: () => profiles,
}));
mock.module("./rules-store", () => ({ getEngine: () => compileBundled({ sniffImages: settings.sniffImages }) }));
mock.module("./rule-hits", () => ({ recordRuleHit: (id: string) => hits.push(id) }));
// 只替换浏览器、配置和统计出口。使用实际监听器、规则、请求缓存、下载缓存与 tab-state。
const { installSniff } = await import("./sniff");
const { responseDownloadCache } = await import("./intercept");
const { requestHeaderCache } = await import("./request-cache");
const { getResources, syncTabPageUrl } = await import("./tab-state");
installSniff();

const source = "https://cdn.example.test/file.mp4?part=1";
const video = { name: "Content-Type", value: "Video/MP4; codecs=avc1" };
const attachment = { name: "Content-Disposition", value: "attachment; filename=movie.mp4" };
const length = (value: string) => ({ name: "Content-Length", value });
const range = (value: string) => ({ name: "Content-Range", value });
let tabId = 0;
beforeEach(() => {
  tabId++;
  settings = { resourceSniffing: true, sniffImages: true };
  profiles = {};
  hits.length = 0;
  responseDownloadCache.clear();
  requestHeaderCache.clear();
});

function respond(type: Details["type"], details: Partial<Details> = {}) {
  const matched = registrations.filter(({ filter }) => filter.types.includes(type));
  expect(matched).toHaveLength(1);
  const [{ listener, filter, extra }] = matched;
  expect(filter.urls).toEqual(["<all_urls>"]);
  expect(extra).toEqual(["responseHeaders"]);
  const event = {
    type, tabId, url: source, requestId: "r1", frameId: type === "main_frame" ? 0 : 7,
    method: "GET", statusCode: 200, responseHeaders: [video, attachment], ...details,
  } as Details;
  expect(listener(event)).toBeUndefined();
}

for (const type of ["main_frame", "xmlhttprequest"] as const) {
  describe(type, () => {
    test("跳转链只收最终响应，保留原查询和最终地址自己的请求头", () => {
      const url = "https://files.example.test/movie.mp4?part=2";
      requestHeaderCache.set(url, {
        cookies: "fixture=final", headers: { Range: "bytes=0-1", "X-Fixture": "final" },
        ts: 0, navigationPreload: false,
      });
      respond(type, { statusCode: 302, responseHeaders: [video, attachment, { name: "Location", value: url }] });
      expect(responseDownloadCache.size).toBe(0);
      expect(getResources(tabId)).toEqual([]);
      expect(hits).toEqual([]);
      respond(type, { url, responseHeaders: [video, length("9000000001")] });
      expect(getResources(tabId)).toMatchObject([{
        url, size: 9_000_000_001, mimeType: "video/mp4", type: "video",
        cookies: "fixture=final", headers: { "X-Fixture": "final" }, detectedBy: "webRequest",
      }]);
      expect(getResources(tabId)[0].headers).not.toHaveProperty("Range");
      expect([...responseDownloadCache.keys()]).toEqual(type === "main_frame" ? [url] : []);
    });

    test("无正文、未完成或错误的响应即使声明视频附件也不能入库", () => {
      for (const statusCode of [100, 103, 202, 204, 205, 301, 304, 307, 308, 403, 416, 503]) {
        respond(type, { statusCode });
      }
      for (const method of ["HEAD", "OPTIONS"]) respond(type, { method });
      respond(type, { responseHeaders: undefined });
      respond(type, { responseHeaders: [video, attachment, length("0")] });
      expect(getResources(tabId)).toEqual([]);
      expect(responseDownloadCache.size).toBe(0);
      expect(hits).toEqual([]);
    });

    test("登录页、结构化错误和伪装成媒体的 API 响应被拦在规则之前", () => {
      for (const value of [" Text/HTML ; charset=UTF-8", "application/xhtml+xml", "application/problem+json", "application/problem+xml"]) {
        respond(type, { responseHeaders: [{ name: "Content-Type", value }, attachment] });
      }
      for (const value of ["application/json", "text/xml", "application/xml"]) {
        respond(type, { responseHeaders: [{ name: "Content-Type", value }] });
      }
      respond(type, { responseHeaders: [video, { name: "X-Xos-Err-Desc", value: "expired" }] });
      expect(getResources(tabId)).toEqual([]);
      expect(responseDownloadCache.size).toBe(0);
      expect(hits).toEqual([]);
    });

    test("附件和内联声明无论顺序如何都拒绝，不让后一个头覆盖前一个", () => {
      const json = { name: "Content-Type", value: "application/json" };
      const inline = { name: "content-disposition", value: "inline" };
      for (const pair of [[inline, attachment], [attachment, inline]]) {
        respond(type, { responseHeaders: [json, ...pair] });
        respond(type, { responseHeaders: [video, ...pair] });
        expect(getResources(tabId)).toEqual([]);
        expect(responseDownloadCache.size).toBe(0);
        expect(hits).toEqual([]);
      }
    });

    test("206 缺少范围、区间矛盾或分段长度不符时不污染两种缓存", () => {
      for (const fields of [[], [range("garbage/9000000001")], [range("bytes */42")],
        [range("bytes 7-5/42")], [range("bytes 0-42/42")], [range("bytes 5-7/42"), length("2")]]) {
        respond(type, { statusCode: 206, responseHeaders: [video, attachment, ...fields] });
      }
      expect(getResources(tabId)).toEqual([]);
      expect(responseDownloadCache.size).toBe(0);
      expect(hits).toEqual([]);
    });

    test("206 总长未知不取分段长度，后续大文件末段更新总长", () => {
      respond(type, { statusCode: 206, responseHeaders: [video, range("bytes 0-1/*"), length("2")] });
      expect(getResources(tabId).map(r => r.size)).toEqual([-1]);
      if (type === "main_frame") expect(responseDownloadCache.get(source)?.contentLength).toBe(-1);
      respond(type, {
        statusCode: 206,
        responseHeaders: [length("2"), video, range("BYTES 8999999999-9000000000/9000000001")],
      });
      expect(getResources(tabId).map(r => r.size)).toEqual([9_000_000_001]);
      if (type === "main_frame") expect(responseDownloadCache.get(source)?.contentLength).toBe(9_000_000_001);
    });

    test("POST 附件保留原始字节和文件名，JSON 导出不当作 API 噪声", () => {
      const url = "https://example.test/api/v1/export";
      const text = ' Attachment ; filename="报表.json"';
      const binaryValue = new TextEncoder().encode(text).buffer;
      respond(type, { url, method: "POST", responseHeaders: [
        { name: "Content-Disposition", binaryValue }, { name: "content-type", value: "application/json" },
      ] });
      expect(getResources(tabId)).toMatchObject([{ url, isAttachment: true, filename: "报表.json" }]);
      if (type === "main_frame") expect(responseDownloadCache.get(url)).toMatchObject({
        dispositionFilename: "报表.json", disposition: { byteCarrier: true },
      });
    });

    test("保留 HLS、DASH 和无扩展名音频，清单不会凭空变成导航下载", () => {
      const entries = [
        ["hls", "application/vnd.apple.mpegurl", "stream"],
        ["dash", "application/dash+xml", "stream"],
        ["index.m3u8", "text/plain", "stream"],
        ["index.mpd", "application/xml", "stream"],
        ["sound", "audio/mpeg", "audio"],
      ];
      for (const [path, value, expected] of entries) {
        const url = `https://cdn.example.test/${path}`;
        respond(type, { url, responseHeaders: [{ name: "Content-Type", value }] });
        expect(getResources(tabId).find(r => r.url === url)?.type).toBe(expected);
        expect(responseDownloadCache.has(url)).toBe(type === "main_frame" && expected === "audio");
      }
    });
  });
}

test("站点规则保留无扩展名视频、清单、原图升级和命中统计", () => {
  syncTabPageUrl(tabId, "https://x.com/home", "document");
  for (const [type, url, id] of [
    ["media", "https://video.twimg.com/1/pu/vid/avc1/a", "official.x.video"],
    ["sub_frame", "https://video.twimg.com/1/pu/pl/playlist", "official.x.stream"],
    ["image", "https://pbs.twimg.com/media/Test?format=jpg&name=small", "official.x.image"],
  ] as const) {
    respond(type, { url, responseHeaders: [length("800000")] });
    expect(getResources(tabId).find(r => r.ruleIds?.includes(id))).toMatchObject({
      pageUrl: "https://x.com/home", frameId: 7, url: url.replace("name=small", "name=orig"),
    });
  }
  respond("object", { url: "https://www.google-analytics.com/collect", responseHeaders: [video] });
  respond("other", { url: "https://example.test/unknown", responseHeaders: [] });
  expect(getResources(tabId)).toHaveLength(3);
  expect(hits).toEqual(["official.x.video", "official.x.stream", "official.x.image", "builtin.noise.substr"]);
});

test("全局和站点开关只控制列表，不关闭导航下载缓存", () => {
  for (const mode of ["global", "profile"]) {
    settings.resourceSniffing = mode !== "global";
    if (mode === "profile") {
      profiles = { "page.test": { sniff: false } };
      syncTabPageUrl(tabId, "https://www.page.test/home", "document");
    }
    respond("main_frame");
    respond("media");
    expect(responseDownloadCache.has(source)).toBe(true);
    expect(getResources(tabId)).toEqual([]);
    expect(hits).toEqual([]);
    responseDownloadCache.clear();
  }
});

test("图片关闭时跳过图片请求，无标签页时只保留导航下载", () => {
  settings.sniffImages = false;
  respond("image", { url: "https://example.test/pic.jpg" });
  respond("media", { tabId: -1 });
  respond("main_frame", { tabId: -1 });
  expect(getResources(tabId)).toEqual([]);
  expect(getResources(-1)).toEqual([]);
  expect(responseDownloadCache.get(source)?.tabId).toBe(-1);
  expect(hits).toEqual([]);
});

test("XML 清单由站点规则识别，查询字符串里的 .mpd 不能把 XML 错误页伪装成视频", () => {
  const responseHeaders = [{ name: "Content-Type", value: "application/xml" }];
  const url = "https://video.twimg.com/1/pu/pl/token";
  respond("xmlhttprequest", { url: source + "&next=bad.mpd", responseHeaders });
  respond("xmlhttprequest", { url: "https://cdn.example.test/segment.m4s", responseHeaders });
  respond("xmlhttprequest", { url, responseHeaders });
  expect(getResources(tabId).map(r => [r.url, r.type])).toEqual([[url, "stream"]]);
  expect(hits).toEqual(["official.x.stream"]);
});

test("同址后续响应更新缓存后，旧的到期回调不能提前删除它", () => {
  const expired: (() => void)[] = [];
  const timer = spyOn(globalThis, "setTimeout").mockImplementation((callback, ms) => {
    expect(ms).toBe(60_000);
    expired.push(callback);
    return 0;
  });
  try {
    respond("main_frame", { responseHeaders: [video, length("9000000001")] });
    respond("main_frame", { responseHeaders: [video, length("9000000002")] });
    expect(expired).toHaveLength(2);
    expired[0]();
    expect(responseDownloadCache.get(source)?.contentLength).toBe(9_000_000_002);
    expired[1]();
    expect(responseDownloadCache.has(source)).toBe(false);
  } finally {
    timer.mockRestore();
  }
});

test("同一标签页同址再次导航时，重定向、错误和非下载响应清除旧文件名与长度", () => {
  const original = { responseHeaders: [video, attachment, length("9000000001")] };
  const finalUrl = "https://other.example.test/final.mp4";
  for (const rejected of [
    { statusCode: 302, responseHeaders: [{ name: "Location", value: finalUrl }] },
    { statusCode: 403 }, { statusCode: 206 }, { method: "HEAD" }, { responseHeaders: undefined },
    { responseHeaders: [{ name: "Content-Type", value: "text/html" }] },
    { responseHeaders: [{ name: "Content-Type", value: "text/plain" }] },
    { responseHeaders: [video, attachment, { name: "content-disposition", value: "inline" }] },
  ]) {
    respond("main_frame", { ...original, requestId: "previous" });
    expect(responseDownloadCache.get(source)).toMatchObject({
      dispositionFilename: "movie.mp4", contentLength: 9_000_000_001,
    });
    respond("main_frame", { ...rejected, requestId: "current" });
    expect(responseDownloadCache.has(source)).toBe(false);
  }
  respond("main_frame", { url: finalUrl, requestId: "current", responseHeaders: [
    video, length("9000000042"), { name: "Content-Disposition", value: "attachment; filename=final.mp4" },
  ] });
  expect([...responseDownloadCache.keys()]).toEqual([finalUrl]);
  expect(responseDownloadCache.get(finalUrl)).toMatchObject({
    dispositionFilename: "final.mp4", contentLength: 9_000_000_042,
  });
});

test("其他标签、子资源和不同查询的失败不能清掉当前导航的缓存", () => {
  respond("main_frame");
  const current = responseDownloadCache.get(source);
  expect(current).toBeDefined();
  respond("main_frame", { tabId: tabId + 1, statusCode: 302 });
  respond("media", { statusCode: 404 });
  respond("sub_frame", { statusCode: 302 });
  respond("main_frame", { url: source + "&part=2", statusCode: 307 });
  expect(responseDownloadCache.get(source)).toBe(current);
});
