/**
 * UI / 右键菜单触发的下载：候选（含清晰度）、资源行、任意 URL 列表、整页转交桌面端解析。
 */
import { browser } from "wxt/browser";
import type { Browser } from "wxt/browser";
import { sendBatchDownloadRequest, warmupNativeHost } from "@/utils/download-dispatch";
import { extractCleanFilename } from "@/utils/filename";
import { parseP2PName } from "@/utils/link-protocols";
import { xMediaFilename } from "@/utils/x-media";
import { t } from "@/utils/i18n";
import { findAudioPair } from "@/utils/audio-pairing";
import type { AudioPairMatch } from "@/utils/audio-pairing";
import {
  candidateFilename,
  defaultCandidateVariant,
  isFragmentMediaUrl,
  isIncompleteFragmentResource,
} from "@/utils/media-candidates";
import type { MediaCandidate, MediaCandidateVariant } from "@/utils/media-candidates";
import type { BatchDownloadItem } from "@/utils/native-messaging";
import { isAndroidPlatform } from "@/utils/platform";
import { getCachedSettings } from "./settings-cache";
import { notify, sleep } from "./notify";
import type { SendChannel, SendResult } from "./protocol";
import { extractAuthFromCache, requestHeaderCache, withBrowserUserAgent } from "./request-cache";
import {
  describeSendError,
  openProtocolUrl,
  resolveSaveDir,
  sendToFluxDown,
  shouldNotifyChannel,
  withRuleHeaders,
} from "./sender";
import { incrementStat } from "./stats";
import { maybeArmTaskPollForChannel } from "./tasks";
import {
  findStoredResource,
  getResources,
  getTabPageUrl,
  mergeStoredHeaders,
  sameOrigin,
} from "./tab-state";
import { buildTabView } from "./tab-view";
import { allRows } from "./view-model";
import type { CandidateRow, TabView } from "./protocol";
import { isAllowedDownloadUrlForPage, isPikPakThumbnailUrl, isPrivateHostname } from "@/utils/cloud-sites";
import { getSystemProxy } from "@/utils/system-proxy";
import { upgradeXImageUrl } from "@/utils/x-image";
import type { CloudDownloadItem, CloudDownloadTaskResult } from "./protocol";

/** 单次 batch_download 条数上限（与桌面端 MAX_BATCH_ITEMS 对齐）。 */
const BATCH_LIMIT = 1000;

const MAX_CLOUD_DOWNLOAD_ITEMS = 100;
const MAX_CLOUD_URL_LENGTH = 8192;
const MAX_CLOUD_TEXT_LENGTH = 1024;
const MAX_CLOUD_HEADER_COUNT = 64;

const FORBIDDEN_DOWNLOAD_HEADERS = new Set([
  "host",
  "content-length",
  "connection",
  "transfer-encoding",
  "upgrade",
  "cookie",
  "cookie2",
  "proxy-authorization",
  "origin",
  "referer",
]);

const MAX_CLOUD_FILENAME_UNITS = 200;
const MAX_CLOUD_FILENAME_EXTENSION_UNITS = 20;
const MAX_CLOUD_RELATIVE_PATH_UNITS = 1024;
const MAX_CLOUD_RELATIVE_PATH_SEGMENTS = 16;
const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const WINDOWS_DRIVE_NAME = /^[A-Za-z]:/;

function trimFilenameEdges(value: string): string {
  return value.replace(/^[ .]+|[ .]+$/g, "");
}

function truncateFilenameUnits(value: string, maxUnits: number): string {
  const dot = value.lastIndexOf(".");
  const extensionLength = value.length - dot - 1;
  const hasExtension = dot > 0 && extensionLength > 0 && extensionLength <= MAX_CLOUD_FILENAME_EXTENSION_UNITS;
  const extension = hasExtension ? value.slice(dot) : "";
  const stem = hasExtension ? value.slice(0, dot) : value;
  const limit = Math.max(1, maxUnits - extension.length);
  let truncated = "";
  for (const character of stem) {
    if (truncated.length + character.length > limit) break;
    truncated += character;
  }
  return `${trimFilenameEdges(truncated)}${extension}`;
}

function isWindowsReservedName(value: string): boolean {
  const stem = value.split(".")[0].replace(/[ .]+$/g, "");
  return WINDOWS_RESERVED_NAME.test(stem);
}

function sanitizePathSegment(value: string): string | null {
  const segment = value.normalize("NFC");
  if (WINDOWS_DRIVE_NAME.test(segment)) return null;
  if (/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069<>:"|?*\\]/.test(segment)) return null;
  const cleaned = trimFilenameEdges(segment);
  if (!cleaned || cleaned === "." || cleaned === "..") return null;
  if (isWindowsReservedName(cleaned)) return null;
  if (cleaned.length > MAX_CLOUD_FILENAME_UNITS) {
    const truncated = truncateFilenameUnits(cleaned, MAX_CLOUD_FILENAME_UNITS);
    return trimFilenameEdges(truncated) || null;
  }
  return cleaned;
}

/**
 * 清洗网盘相对目录，并合成 FluxDown 支持的相对文件名。
 * 相对路径只放入 filename（如 `folder/sub/file.ext`），绝不作为 saveDir 下发。
 */
export function sanitizeCloudRelativePath(value: string | undefined): { ok: true; value?: string } | { ok: false; error: string } {
  if (value === undefined) return { ok: true };
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_CLOUD_TEXT_LENGTH) {
    return { ok: false, error: "invalid relative path" };
  }
  if (value.includes("\\")) return { ok: false, error: "invalid relative path" };
  const rawSegments = value.split("/");
  if (rawSegments.length === 0 || rawSegments.length > MAX_CLOUD_RELATIVE_PATH_SEGMENTS || rawSegments[0] === "") {
    return { ok: false, error: "invalid relative path" };
  }
  const segments: string[] = [];
  let totalUnits = 0;
  for (const rawSegment of rawSegments) {
    const segment = sanitizePathSegment(rawSegment);
    if (!segment) return { ok: false, error: "invalid relative path" };
    totalUnits += segment.length + 1;
    if (totalUnits > MAX_CLOUD_RELATIVE_PATH_UNITS) return { ok: false, error: "relative path too long" };
    segments.push(segment);
  }
  return { ok: true, value: segments.join("/") };
}

export function combineCloudFilename(filename: string | undefined, relativePath: string | undefined): string | undefined {
  if (!relativePath) return filename;
  if (!filename) return undefined;
  const combined = `${relativePath}/${filename}`;
  return combined.length > MAX_CLOUD_RELATIVE_PATH_UNITS ? undefined : combined;
}

/** 将网盘文件名收窄为可安全落盘的 basename，不保留任何路径语义。 */
export function sanitizeCloudFilename(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  let name = value.split(/[/\\]/).pop() ?? "";
  name = name.normalize("NFC");
  name = name.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "");
  name = name.replace(/[<>:"|?*]/g, "_");
  name = trimFilenameEdges(name);
  if (!name || name === "." || name === "..") return undefined;
  if (isWindowsReservedName(name)) name = `_${name}`;
  if (name.length > MAX_CLOUD_FILENAME_UNITS) name = truncateFilenameUnits(name, MAX_CLOUD_FILENAME_UNITS);
  name = trimFilenameEdges(name);
  if (!name || name === "." || name === "..") return undefined;
  return name;
}

function sanitizeCloudHeaders(value: unknown): { ok: true; headers: Record<string, string>; cookies: string } | { ok: false; error: string } {
  if (value === undefined || value === null) return { ok: true, headers: {}, cookies: "" };
  if (typeof value !== "object" || Array.isArray(value)) return { ok: false, error: "invalid headers" };
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > MAX_CLOUD_HEADER_COUNT) return { ok: false, error: "too many headers" };
  const headers: Record<string, string> = {};
  let cookies = "";
  for (const [rawName, rawValue] of entries) {
    if (typeof rawValue !== "string" || rawValue.length > 8192 || /[\u0000-\u001f\u007f]/.test(rawName) || /[\u0000-\u001f\u007f]/.test(rawValue)) {
      return { ok: false, error: "invalid header" };
    }
    const lower = rawName.toLowerCase();
    if (lower === "cookie" || lower === "cookie2") {
      cookies = rawValue;
      continue;
    }
    if (FORBIDDEN_DOWNLOAD_HEADERS.has(lower) || lower.startsWith("proxy-") || lower.startsWith("sec-")) continue;
    headers[rawName] = rawValue;
  }
  return { ok: true, headers, cookies };
}

function normalizedCloudItem(
  value: unknown,
  pageUrl: string,
): { ok: true; item: CloudDownloadItem; headers: Record<string, string>; cookies: string } | { ok: false; error: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { ok: false, error: "invalid item" };
  const input = value as Partial<CloudDownloadItem>;
  if (typeof input.url !== "string" || input.url.length === 0 || input.url.length > MAX_CLOUD_URL_LENGTH || !isAllowedDownloadUrlForPage(pageUrl, input.url)) {
    return { ok: false, error: "url not allowed" };
  }
  let url: URL;
  try {
    url = new URL(input.url);
  } catch {
    return { ok: false, error: "url not allowed" };
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password || isPrivateHostname(url.hostname)) {
    return { ok: false, error: "url not allowed" };
  }
  for (const text of [input.filename, input.referrer, input.relativePath]) {
    if (text !== undefined && (typeof text !== "string" || text.length > MAX_CLOUD_TEXT_LENGTH)) return { ok: false, error: "invalid text field" };
  }
  if (input.size !== undefined && (typeof input.size !== "number" || !Number.isFinite(input.size) || input.size < 0)) return { ok: false, error: "invalid size" };
  const referrer = normalizedReferrer(input.referrer, pageUrl);
  if (!referrer.ok) return { ok: false, error: referrer.error };
  const sanitized = sanitizeCloudHeaders(input.headers);
  if (!sanitized.ok) return { ok: false, error: sanitized.error };
  const filename = sanitizeCloudFilename(input.filename);
  const relativePath = sanitizeCloudRelativePath(input.relativePath);
  if (!relativePath.ok) return { ok: false, error: relativePath.error };
  const combinedFilename = combineCloudFilename(filename, relativePath.value);
  if (relativePath.value && combinedFilename === undefined) return { ok: false, error: "relative path too long" };
  return {
    ok: true,
    item: {
      url: input.url,
      filename: combinedFilename,
      relativePath: relativePath.value,
      size: input.size,
      referrer: referrer.value,
    },
    headers: sanitized.headers,
    cookies: sanitized.cookies,
  };
}

function normalizedReferrer(value: string | undefined, pageUrl: string): { ok: true; value: string } | { ok: false; error: string } {
  if (value === undefined) return { ok: true, value: pageUrl };
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, error: "referrer not allowed" };
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password || isPrivateHostname(url.hostname)) {
    return { ok: false, error: "referrer not allowed" };
  }
  try {
    if (url.origin === new URL(pageUrl).origin) return { ok: true, value: value };
  } catch {
    return { ok: false, error: "referrer not allowed" };
  }
  return { ok: false, error: "referrer not allowed" };
}

export async function downloadCloudItems(
  rawItems: unknown,
  tabId: number,
  pageUrl: string,
  channel?: SendChannel,
  control?: { signal: AbortSignal; current?: (index: number, url: string) => boolean; beforeSend?: (index: number) => Promise<void | string>; progress(update: { stage: "send"; done: number; total: number }): void },
): Promise<CloudDownloadTaskResult> {
  if (!Array.isArray(rawItems) || rawItems.length === 0 || rawItems.length > MAX_CLOUD_DOWNLOAD_ITEMS) {
    return { success: false, sent: 0, failed: 0, message: "invalid items" };
  }
  const items: Array<{ item: CloudDownloadItem; headers: Record<string, string>; cookies: string }> = [];
  for (const rawItem of rawItems) {
    const normalized = normalizedCloudItem(rawItem, pageUrl);
    if (!normalized.ok) return { success: false, sent: 0, failed: 0, ...(control ? { stopped: true } : {}), message: normalized.error };
    items.push({ item: normalized.item, headers: normalized.headers, cookies: normalized.cookies });
  }
  let sent = 0;
  let failed = 0;
  let firstError: string | undefined;
  let lastChannel: SendChannel | undefined;
  let pendingConfirmation = 0;
  const rejected: number[] = [];
  const uncertain = () => ({
    success: false, sent, failed, pendingConfirmation, deliveryUncertain: true, uncertainCount: 1, rejected,
    message: "当前任务送达状态未知，请核对 FluxDown 任务后再继续。",
  });
  for (const { item, headers, cookies } of items) {
    if (control?.beforeSend && !control.signal.aborted) {
      try {
        const fresh = await control.beforeSend(sent + failed);
        if (fresh && fresh !== item.url) {
          const normalized = normalizedCloudItem({ ...item, url: fresh }, pageUrl);
          if (!normalized.ok || cookies || Object.keys(headers).length) throw new Error("Unsafe replacement");
          item.url = normalized.item.url;
        }
      } catch {
        return { success: false, sent, failed, stopped: true, pendingConfirmation, rejected,
          message: control.signal.aborted ? "已停止后续发送。" : "无法核对原件、页面或账号，已停止后续发送。" };
      }
    }
    if (control?.signal.aborted) return { success: false, sent, failed, stopped: true, pendingConfirmation, rejected };
    if (control?.current && !control.current(sent + failed, item.url)) {
      return { success: false, sent, failed, stopped: true, pendingConfirmation, rejected,
        message: "直链在提交前已失效，已停止后续发送。" };
    }
    let result;
    try {
      result = await sendToFluxDown({
        url: item.url,
        filename: item.filename,
        fileSize: typeof item.size === "number" && Number.isFinite(item.size) ? item.size : 0,
        referrer: item.referrer || pageUrl,
        storedCookies: cookies || undefined,
        storedHeaders: Object.keys(headers).length > 0 ? headers : undefined,
        pageHost: hostOf(pageUrl),
        channel,
      });
    } catch {
      return uncertain();
    }
    if (result.deliveryUncertain || (!result.success && result.message?.startsWith("native_delivery_uncertain_"))) return uncertain();
    if (result.success) {
      sent += 1;
      const data = result.data;
      if (data && typeof data === "object" && "transactionIds" in data &&
          Array.isArray(data.transactionIds) && data.transactionIds.length) pendingConfirmation++;
      lastChannel = result.channel ?? lastChannel;
    } else {
      rejected.push(sent + failed);
      failed += 1;
      firstError ??= result.message ?? "send failed";
    }
    control?.progress({ stage: "send", done: sent + failed, total: items.length });
  }
  return {
    ...(pendingConfirmation ? { pendingConfirmation } : {}),
    ...(rejected.length ? { rejected } : {}),
    success: failed === 0 && sent > 0,
    sent,
    failed,
    ...(firstError ? { message: firstError } : {}),
    ...(lastChannel ? { channel: lastChannel } : {}),
  };
}

/** 候选下载（可指定清晰度）。 */
export async function downloadCandidate(
  tabId: number,
  candidateId: string,
  variantId: string | undefined,
  channel: SendChannel | undefined,
): Promise<SendResult> {
  const view = await buildTabView(tabId, { withHandoff: false });
  const row = allRows(view).find((r) => r.candidate.id === candidateId);
  if (!row) return { success: false, message: "candidate_not_found" };
  const candidate = row.candidate;
  // 分片汇总行（fragments / ignored）不是可下载候选：单条 m4s 没有初始化段。
  if (!candidate.downloadable) return { success: false, message: t("float.fragmentOnlyHint") };
  // DRM 内容下载得到的是无法播放的密文，不发给下载器。
  if (candidate.protected) return { success: false, message: t("float.protectedHint") };
  // SW 合成的地址引擎重放只会拿到网页。
  if (candidate.browserOnly) return { success: false, message: t("float.browserOnlyHint") };
  const variant = variantId
    ? candidate.variants.find((v) => v.id === variantId)
    : defaultCandidateVariant(candidate);
  if (!variant) return { success: false, message: "variant_not_found" };
  // 旧面板 / 旧快照可能仍持有 .m4s 分片地址。分片缺少初始化段，单独下载或
  // 与音频分片合并都必然无法播放；若能找到同一标签页已捕获的 HLS / DASH
  // 清单，就自动改投清单，否则明确拒绝，避免产出坏文件。
  const stored = getResources(tabId);
  const resource =
    stored.find((r) => r.id === variant.resourceId) ??
    findStoredResource(stored, variant.videoUrl);
  if (isFragmentMediaUrl(variant.videoUrl) && (!resource || isIncompleteFragmentResource(resource))) {
    const fallback = findManifestFallback(view, tabId, variant.videoUrl);
    if (fallback) {
      return sendCandidateVariant(tabId, view, fallback.candidate, fallback.variant, channel);
    }
    return { success: false, message: t("float.fragmentOnlyHint") };
  }
  return sendCandidateVariant(tabId, view, candidate, variant, channel);
}

function urlKey(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return url.split(/[?#]/, 1)[0] || url;
  }
}

/**
 * 分片与播放清单是否属于同一个媒体。
 *
 * X / Twitter 把主清单放在 `/amplify_video/<id>/pl/…m3u8`，分片放在
 * `/amplify_video/<id>/vid|aud/…m4s`；同源且共享前两段路径即可认定为同一媒体。
 * 只用于「用户已经点到分片」时的补救，不会把普通直链误配成清单。
 */
function sameManifestFamily(manifestUrl: string, fragmentUrl: string): boolean {
  try {
    const manifest = new URL(manifestUrl);
    const fragment = new URL(fragmentUrl);
    if (manifest.origin !== fragment.origin) return false;
    const a = manifest.pathname.split("/").filter(Boolean);
    const b = fragment.pathname.split("/").filter(Boolean);
    if (a.length < 3 || b.length < 3) return false;
    if (!a.includes("pl") && !b.includes("pl")) return false;
    return a[0] === b[0] && a[1] === b[1];
  } catch {
    return false;
  }
}

/** 为一条分片找到同一标签页里已捕获、可下载的 HLS / DASH 清单候选。 */
function findManifestFallback(
  view: TabView,
  tabId: number,
  fragmentUrl: string,
): { candidate: MediaCandidate; variant: MediaCandidateVariant } | null {
  const rows = allRows(view).filter(
    (row) =>
      row.candidate.downloadable &&
      !row.candidate.protected &&
      !row.candidate.browserOnly &&
      (row.candidate.source === "hls" || row.candidate.source === "dash"),
  );
  if (rows.length === 0) return null;

  const key = urlKey(fragmentUrl);
  const stored = getResources(tabId);
  const resource = stored.find((r) => urlKey(r.url) === key || urlKey(r.finalUrl ?? "") === key);
  if (resource) {
    const byId = rows.find((row) => row.candidate.rawResourceIds.includes(resource.id));
    const variant = byId ? defaultCandidateVariant(byId.candidate) : undefined;
    if (byId && variant) return { candidate: byId.candidate, variant };
  }

  for (const row of rows) {
    const variant = defaultCandidateVariant(row.candidate);
    if (variant && sameManifestFamily(variant.videoUrl, fragmentUrl)) {
      return { candidate: row.candidate, variant };
    }
  }
  return null;
}

/**
 * 发送候选的某一档。视频轨 + 独立音频轨一起下发，桌面端负责合并：
 * 只发视频轨会得到无声视频（B 站 DASH / 带 EXT-X-MEDIA 的 HLS）。
 */
async function sendCandidateVariant(
  tabId: number,
  view: TabView,
  candidate: MediaCandidate,
  variant: MediaCandidateVariant,
  channel: SendChannel | undefined,
): Promise<SendResult> {
  if (isPikPakThumbnailUrl(variant.videoUrl) || isPikPakThumbnailUrl(variant.audioUrl)) {
    return { success: false, message: t("float.pikpakThumbnail") };
  }
  // 从嗅探到的资源取回当时的 cookies / headers（requestHeaderCache 可能已过期）。
  const stored = getResources(tabId);
  // 播放器没请求过的档（其它清晰度 / 主清单）没有自己的记录：退回同一候选里同域名的资源，
  // 同一 CDN 上的鉴权头（Referer / Origin / 自定义签名头）通常一致。Cookie 不跨域名借用。
  const sibling = (url: string) => {
    const host = hostOf(url);
    const ids = new Set(candidate.rawResourceIds);
    return stored.find((r) => ids.has(r.id) && hostOf(r.url) === host && (r.headers || r.cookies));
  };
  const video = findStoredResource(stored, variant.videoUrl) ?? sibling(variant.videoUrl);
  const audio =
    variant.audioUrl && sameOrigin(variant.videoUrl, variant.audioUrl)
      ? findStoredResource(stored, variant.audioUrl)
      : undefined;
  const result = await sendToFluxDown({
    url: upgradeXImageUrl(variant.videoUrl),
    audioUrl: variant.audioUrl,
    filename: candidateFilename(candidate, variant),
    fileSize: variant.fileSize && variant.fileSize > 0 ? variant.fileSize : -1,
    mimeType: variant.mimeType,
    referrer: view.pageUrl,
    storedCookies: video?.cookies || audio?.cookies,
    storedHeaders: mergeStoredHeaders(video?.headers, audio?.headers),
    channel,
    pageHost: view.site.host,
  });
  return {
    success: result.success,
    message: result.success ? undefined : result.message ?? t("notify.sendFailed"),
    channel: result.channel,
  };
}
/**
 * 快捷键「下载正在播放的媒体」：取活动标签页当前播放元素关联的候选（正在播放的档优先），
 * 结果用系统通知反馈（快捷键没有页面内 UI）。
 */
export async function downloadPlayingMedia(): Promise<void> {
  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  if (tab?.id === undefined) return;
  const view = await buildTabView(tab.id, { withHandoff: false });
  const row = view.playing.find((r) => r.candidate.downloadable && !r.candidate.protected && !r.candidate.browserOnly);
  if (!row) {
    const blocked = view.playing.find((r) => r.candidate.protected || r.candidate.browserOnly)?.candidate;
    const hint = blocked?.protected ? t("float.protectedHint") : blocked ? t("float.browserOnlyHint") : t("shortcut.noPlayingMedia");
    notify(t("shortcut.downloadTitle"), hint);
    return;
  }
  const result = await downloadCandidate(tab.id, row.candidate.id, row.playingVariantId ?? undefined, undefined);
  if (!result.success) notify(t("shortcut.downloadTitle"), result.message ?? t("notify.sendFailed"));
}

interface BatchInput {
  url: string;
  audioUrl?: string;
  referrer?: string;
  filename?: string;
  fileSize?: number;
  mimeType?: string;
}

/**
 * 批量发送。本地通道单条 batch_download 携带全部条目（超大批量由 native-messaging 分块），
 * 旧桌面端自动回退逐条；远程通道单次 POST /download/batch。
 */
async function sendBatch(
  rawItems: BatchInput[],
  tabId: number | undefined,
  channel: SendChannel | undefined,
  pageHost: string | undefined,
): Promise<SendResult> {
  // 相同视频轨 + 音频轨只允许创建一个任务；不同清晰度/编码的 URL 保留。
  const seen = new Set<string>();
  const items = rawItems
    .filter((item) => {
      if (!item?.url) return false;
      const key = `${item.url}\u0000${item.audioUrl || ""}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .map((item) => ({
      ...item,
      filename: extractCleanFilename(item.filename, item.url, item.mimeType) || undefined,
    }));
  if (items.length === 0) return { success: false, message: "No valid items" };

  // success 供只识别布尔结果的调用方使用。部分送达必须走摘要分支，不能让它们按选择数报全成功。
  async function finish(response: SendResult, poll: boolean): Promise<SendResult> {
    const { channel, batch } = response;
    const success = response.success && (!batch || batch.sent === batch.total);
    const anySent = success || (batch?.sent ?? 0) > 0;
    const notifyOk = await shouldNotifyChannel(channel);
    if (anySent) {
      await incrementStat("sent");
      if (poll) maybeArmTaskPollForChannel(channel);
    }
    if (batch ? batch.failed > 0 : !success) await incrementStat("failed");

    if (batch && !success && batch.failed !== batch.total) {
      const { total, sent, failed } = batch;
      const unknown = total - sent - failed;
      const message = unknown > 0
        ? `已确认发送 ${sent} 个，失败 ${failed} 个，${unknown} 个未确认。请核对任务列表，勿整批重发。`
        : t("notify.batchResult", { total: String(total), sent: String(sent), failed: String(failed) });
      if (notifyOk) notify(t("panel.batchDownload"), message);
      return { success: false, channel, batch, message, deliveryUncertain: unknown > 0 };
    }
    if (success) {
      if (notifyOk) {
        const detail = batch ? t("notify.batchSentDetail", { count: String(batch.sent) }) : t("list.sent");
        notify(t("notify.downloadSent"), detail);
      }
      return { success, channel, batch };
    }
    if (notifyOk) notify(t("notify.sendFailed"), describeSendError(response.message));
    return { success, channel, batch, message: response.message };
  }

  // === fluxdown:// 协议模式（仅桌面；Android 由 Intent 交接取代）：逐条唤起（认证信息无法携带；带音频轨的必须走 NMH/远程） ===
  const settings = await getCachedSettings();
  if (settings.enableFluxdownProtocol && !channel && !items.some((item) => item.audioUrl) && !(await isAndroidPlatform())) {
    const batch = { total: items.length, sent: 0, failed: 0 };
    for (const item of items) {
      try {
        if (await openProtocolUrl(item.url, item.filename)) batch.sent++;
        else batch.failed++;
      } catch {
        // 缺少唤起结果，不能断言失败或重发。
      }
      await sleep(800);
    }
    return finish({ success: batch.sent === batch.total, channel: "local", batch }, false);
  }

  // 预热 NMH：App 冷启动与下方逐项 cookie 收集（各 500ms 上限）并行
  warmupNativeHost();
  const tabResources = tabId !== undefined && tabId >= 0 ? getResources(tabId) : [];
  // 批量条目必须显式携带代理：引擎按任务级 proxy_url 建任务，缺省会直连，
  // 而 X 等 CDN 在国内直连超时。检测不到时省略字段（沿用桌面端全局配置）。
  const detectedProxy = await getSystemProxy();
  const proxyUrl = detectedProxy.enabled ? detectedProxy.url : undefined;

  const batchItems: BatchDownloadItem[] = await Promise.all(
    items.map(async (item) => {
      const itemAuth = extractAuthFromCache(item.url);
      let cookieString = itemAuth.cookies || "";
      let extraHeaders: Record<string, string> = itemAuth.headers || {};
      if (itemAuth.cookies || itemAuth.headers) requestHeaderCache.delete(item.url);
      if (!cookieString) {
        try {
          const cookies = await Promise.race([
            browser.cookies.getAll({ url: item.url }),
            new Promise<Browser.cookies.Cookie[]>((_, reject) =>
              setTimeout(() => reject(new Error("cookies timeout")), 500),
            ),
          ]);
          cookieString = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
        } catch {
          /* timeout 或权限不足，跳过 */
        }
      }
      // 兜底：从 tab 资源恢复认证信息
      if (!cookieString || Object.keys(extraHeaders).length === 0) {
        const matched = findStoredResource(tabResources, item.url);
        const audioMatched =
          item.audioUrl && sameOrigin(item.url, item.audioUrl)
            ? findStoredResource(tabResources, item.audioUrl)
            : undefined;
        if (!cookieString) cookieString = matched?.cookies || audioMatched?.cookies || "";
        if (Object.keys(extraHeaders).length === 0) {
          extraHeaders = mergeStoredHeaders(matched?.headers, audioMatched?.headers) || {};
        }
      }
      return {
        url: item.url,
        audioUrl: item.audioUrl,
        referrer: item.referrer || "",
        filename: item.filename,
        cookies: cookieString,
        headers: withBrowserUserAgent(withRuleHeaders(item.url, item.referrer || "", extraHeaders)),
        fileSize: item.fileSize,
        mimeType: item.mimeType,
        proxyUrl,
        saveDir: await resolveSaveDir({ url: item.url, referrer: item.referrer, pageHost }),
      };
    }),
  );

  return finish(await sendBatchDownloadRequest(batchItems, channel), true);
}

/** 资源行下载：只有一条走 sendToFluxDown（可携带完整认证与请求事务），多条走批量。 */
export async function downloadResources(
  tabId: number,
  resourceIds: string[],
  channel: SendChannel | undefined,
): Promise<SendResult> {
  const wanted = new Set(resourceIds);
  const resources = getResources(tabId).filter((r) => wanted.has(r.id));
  if (resources.some(r => isPikPakThumbnailUrl(r.url) || isPikPakThumbnailUrl(r.finalUrl))) {
    return { success: false, message: t("float.pikpakThumbnail") };
  }
  if (resources.length === 0) return { success: false, message: "No items" };
  const pageUrl = getTabPageUrl(tabId);
  const pageHost = hostOf(pageUrl);

  if (resources.length === 1) {
    const r = resources[0];
    if (isIncompleteFragmentResource(r)) {
      const view = await buildTabView(tabId, { withHandoff: false });
      const fallback = findManifestFallback(view, tabId, r.url);
      if (fallback) {
        return sendCandidateVariant(tabId, view, fallback.candidate, fallback.variant, channel);
      }
      return { success: false, message: t("float.fragmentOnlyHint") };
    }
    const result = await sendToFluxDown({
      url: upgradeXImageUrl(r.url),
      referrer: r.pageUrl || pageUrl,
      filename: xMediaFilename(r.url) ?? extractCleanFilename(r.filename, r.url, r.mimeType),
      // IDM/NDM 策略：嗅探来源跳过 probe（一次性 token URL 会被 probe 消耗）。
      fileSize: r.size > 0 ? r.size : -1,
      mimeType: r.mimeType,
      storedCookies: r.cookies,
      storedHeaders: r.headers,
      channel,
      pageHost,
    });
    return { success: result.success, message: result.message, channel: result.channel };
  }
  return sendBatch(
    resources.map((r) => ({
      url: upgradeXImageUrl(r.url),
      referrer: r.pageUrl || pageUrl,
      filename: xMediaFilename(r.url) ?? r.filename,
      fileSize: r.size > 0 ? r.size : -1,
      mimeType: r.mimeType,
    })),
    tabId,
    channel,
    pageHost,
  );
}

function hostOf(url: string): string | undefined {
  try {
    return new URL(url).hostname || undefined;
  } catch {
    return undefined;
  }
}

/** 任意 URL 列表下载（快速下载输入框、链接页、磁力点击接管）。 */
export async function downloadUrls(
  urls: string[],
  referrer: string | undefined,
  tabId: number | undefined,
  channel: SendChannel | undefined,
): Promise<SendResult> {
  const unique = [...new Set(urls.map((u) => u.trim()).filter(Boolean))];
  if (unique.some(isPikPakThumbnailUrl)) return { success: false, message: t("float.pikpakThumbnail") };
  if (unique.length === 0) return { success: false, message: "No items" };
  const viewTabId = tabId !== undefined && tabId >= 0 ? tabId : null;
  const pageUrl = viewTabId !== null ? getTabPageUrl(viewTabId) : "";
  const effectiveReferrer = referrer || pageUrl || undefined;
  const pageHost = hostOf(effectiveReferrer ?? "");

  // 链接抓取 / 拖球落到链接只拿到一个地址：若它正好是「视频轨 + 独立音频轨」候选的
  // 视频地址，走候选下载才能把音频轨一并交给桌面端，否则得到无声视频。
  let view: TabView | null = null;
  if (viewTabId !== null) {
    try {
      view = await buildTabView(viewTabId, { withHandoff: false });
    } catch {
      view = null;
    }
  }
  const rows = view ? allRows(view) : [];
  const tabResources = viewTabId !== null ? getResources(viewTabId) : [];
  const paired = new Map<string, AudioPairMatch<CandidateRow>>();
  const manifestFallbacks = new Map<
    string,
    { candidate: MediaCandidate; variant: MediaCandidateVariant }
  >();
  const plain: string[] = [];
  for (const original of unique) {
    const upgraded = upgradeXImageUrl(original);
    const resource = findStoredResource(tabResources, original);
    if (isFragmentMediaUrl(original) && (!resource || isIncompleteFragmentResource(resource))) {
      const fallback = view && viewTabId !== null ? findManifestFallback(view, viewTabId, original) : null;
      if (!fallback) return { success: false, message: t("float.fragmentOnlyHint") };
      manifestFallbacks.set(`${fallback.candidate.id}\u0000${fallback.variant.id}`, fallback);
      continue;
    }
    const hit = view
      ? findAudioPair(rows, original) ?? (upgraded !== original ? findAudioPair(rows, upgraded) : null)
      : null;
    if (hit && view && viewTabId !== null) paired.set(original, hit);
    else plain.push(original);
  }

  let last: SendResult = { success: true };
  if (view && viewTabId !== null) {
    for (const hit of manifestFallbacks.values()) {
      last = await sendCandidateVariant(viewTabId, view, hit.candidate, hit.variant, channel);
      if (!last.success) return last;
    }
    for (const hit of paired.values()) {
      last = await sendCandidateVariant(viewTabId, view, hit.row.candidate, hit.variant, channel);
      if (!last.success) return last;
    }
  }
  if (plain.length === 0) return last;

  const upgraded = [...new Set(plain.map((u) => upgradeXImageUrl(u)))];
  if (upgraded.length === 1) {
    const url = upgraded[0];
    const result = await sendToFluxDown({
      url,
      referrer: effectiveReferrer,
      filename: parseP2PName(url) ?? xMediaFilename(url) ?? undefined,
      fileSize: 0,
      channel,
      pageHost,
    });
    return { success: result.success, message: result.message, channel: result.channel };
  }

  for (let i = 0; i < upgraded.length; i += BATCH_LIMIT) {
    const chunk = upgraded.slice(i, i + BATCH_LIMIT);
    last = await sendBatch(
      chunk.map((url) => ({
        url,
        referrer: effectiveReferrer,
        filename: parseP2PName(url) ?? xMediaFilename(url) ?? undefined,
        fileSize: 0,
      })),
      tabId,
      channel,
      pageHost,
    );
    if (!last.success) return last;
  }
  return last;
}

/** 把页面 URL 交给桌面端；命中解析插件时由桌面端选择清晰度。 */
export async function handoffPage(tabId: number): Promise<SendResult> {
  let pageUrl = getTabPageUrl(tabId);
  if (!pageUrl) {
    try {
      pageUrl = (await browser.tabs.get(tabId)).url ?? "";
    } catch {
      /* tab 已关闭 */
    }
  }
  if (!pageUrl) return { success: false, message: "No page url" };
  const result = await sendToFluxDown({ url: pageUrl, referrer: pageUrl, fileSize: 0 });
  return { success: result.success, message: result.message, channel: result.channel, taskId: createdTaskId(result.data) };
}


/** 本机 `download` 应答的 `data`：直接建任务时为 `{ taskId }`，进确认框时为 `{ transactionIds }`。 */
function createdTaskId(data: unknown): string | undefined {
  if (typeof data !== "object" || data === null || !("taskId" in data)) return undefined;
  const taskId = data.taskId;
  return typeof taskId === "string" && taskId ? taskId : undefined;
}
