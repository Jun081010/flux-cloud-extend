/** 响应头嗅探。主框架下载缓存服务于下载拦截，只有资源入库受嗅探开关控制。 */
import { browser, type Browser } from "wxt/browser";
import { hostOf } from "@/rules/url";
import { logWarn } from "@/utils/error-log";
import { parseContentDispositionFilename } from "@/utils/filename";
import { profileFor } from "@/utils/site-profiles";
import { isDownloadContentType, responseDownloadCache, urlHost, type ResponseDownloadInfo } from "./intercept";
import { extractAuthFromCache } from "./request-cache";
import { recordRuleHit } from "./rule-hits";
import { getEngine } from "./rules-store";
import { peekCachedProfiles, peekCachedSettings } from "./settings-cache";
import { normalizeSniffResponse } from "./sniff-response";
import { getTabPageUrl, ingestResources } from "./tab-state";

type ResponseDetails = Browser.webRequest.OnHeadersReceivedDetails & {
  documentUrl?: string;
  originUrl?: string;
};

/** 缓存冷启动为 null 时放行，避免同步路径丢事件。 */
function sniffAllowed(pageUrl: string): boolean {
  const settings = peekCachedSettings();
  if (settings && !settings.resourceSniffing) return false;
  const profiles = peekCachedProfiles();
  if (!profiles) return true;
  const host = hostOf(pageUrl);
  return !host || profileFor(profiles, host).profile.sniff;
}

function cacheDownload(info: ResponseDownloadInfo): void {
  responseDownloadCache.set(info.url, info);
  // 连续 Range 或同址重复下载时，旧定时器不能提前清掉下一次响应。
  setTimeout(() => {
    if (responseDownloadCache.get(info.url) === info) responseDownloadCache.delete(info.url);
  }, 60_000);
}

function onResponse(details: ResponseDetails): void {
  const { tabId, url, type, frameId } = details;
  const mainFrame = type === "main_frame";
  // 保留高频子资源的快速退出。主框架即使没有可用标签页也需要下载元数据。
  if (!mainFrame && tabId < 0) return;
  if (type === "image" && peekCachedSettings()?.sniffImages === false) return;
  const pageUrl = getTabPageUrl(tabId) || (mainFrame ? url : details.documentUrl || details.originUrl || "");
  if (!mainFrame && !sniffAllowed(pageUrl)) return;

  // 同址再次导航可能变成 302、登录页或普通正文，不能沿用上次下载的文件名和长度。
  // 只撤销同一标签页的导航元数据，其他页、子资源及已入库的历史资源不受影响。
  if (mainFrame && responseDownloadCache.get(url)?.tabId === tabId) responseDownloadCache.delete(url);

  const response = normalizeSniffResponse(details, import.meta.env.FIREFOX);
  if (!response.ok) return;
  const { contentType, contentLength, isAttachment, disposition, headers } = response;
  const navigationDownload = mainFrame && !response.requiresStreamRule && (isAttachment || isDownloadContentType(contentType));
  const filename = disposition
    ? parseContentDispositionFilename(disposition.text, disposition.byteCarrier, { host: urlHost(url) })
    : "";
  if (navigationDownload) {
    cacheDownload({
      url, contentType, contentLength, dispositionFilename: filename, disposition, tabId, ts: Date.now(),
    });
  }
  if (mainFrame && (tabId < 0 || !sniffAllowed(pageUrl))) return;

  const engine = getEngine();
  const decision = engine.classifyResponse({
    url, pageUrl, resourceType: type, mime: contentType, size: contentLength,
    status: details.statusCode, headers, attachment: isAttachment,
  });
  // 让站点规则识别无扩展名的 DASH，不能仅凭查询参数含 .mpd 就接受 XML 错误页。
  if (response.requiresStreamRule && (decision.decision !== "resource" || decision.type !== "stream")) return;
  // 命中统计包含 ignore，便于诊断站点规则。
  if (decision.decision !== "none") recordRuleHit(decision.rule.id);
  if (decision.decision === "ignore") return;
  if (decision.decision === "none" && !isAttachment && !navigationDownload) return;
  const resourceType = decision.decision === "resource" ? decision.type : engine.classify(url, contentType);
  // 清单和站点视频也可以直接导航打开；普通网页资源不扩大主框架的采集范围。
  if (mainFrame && !navigationDownload && !["stream", "video", "audio"].includes(resourceType)) return;

  // 只使用这一跳 URL 自己的请求头，不能把响应头或跳转前的凭证带给目标。
  const auth = extractAuthFromCache(url);
  ingestResources(
    tabId,
    "",
    [{
      url, type: resourceType, filename,
      size: contentLength > 0 ? contentLength : undefined,
      mimeType: contentType,
      detectedBy: "webRequest",
      isAttachment,
    }],
    {
      frameId,
      ruleIds: decision.decision === "resource" ? [decision.rule.id] : undefined,
      cookies: auth.cookies,
      headers: auth.headers,
    },
  );
}

/** 浏览器侧先过滤类型，避免脚本、样式等响应进入扩展。 */
export function installSniff(): void {
  try {
    browser.webRequest.onHeadersReceived.addListener(
      (details) => {
        onResponse(details);
        return undefined;
      },
      {
        urls: ["<all_urls>"],
        types: ["main_frame", "media", "xmlhttprequest", "object", "other", "sub_frame", "image"],
      },
      ["responseHeaders"],
    );
  } catch (e) {
    logWarn("[FluxDown] Failed to register resource sniffer:", e);
  }
}
