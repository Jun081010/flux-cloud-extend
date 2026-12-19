/**
 * 资源价值判定：区分「完整可下载资源」与「噪声 / 分片」。
 *
 * sensor 上报配额与 background 淘汰策略必须用同一套判定，否则会出现
 * 「sensor 认为高价值、background 却先淘汰它」的不一致。
 */
import type { ResourceType } from "./resource-types";

/** 这些类型本身就是用户想下载的完整资源（分片除外）。 */
const HIGH_VALUE_TYPES: ReadonlySet<ResourceType> = new Set<ResourceType>([
  "video",
  "audio",
  "stream",
  "document",
  "archive",
  "executable",
  "torrent",
  "subtitle",
  "magnet",
]);

const SEGMENT_EXT_RE = /\.(?:m4s|ts|m4v|m4a|cmfv|cmfa|aac)(?:[?#]|$)/i;
const MANIFEST_RE = /\.(?:m3u8|mpd)(?:[?#]|$)/i;

/** X / Twitter 的 DASH 初始化段（/vid|aud/<codec>/0/0/...）：只有 moov，不是完整视频。 */
const X_INIT_SEGMENT_RE = /\/(?:vid|aud)\/[^/]+\/0\/0(?:\/[^/]*)?\/[^/?#]+\.mp4(?:[?#]|$)/i;

/** 是否媒体分片 / 初始化段（不能单独作为完整文件下载）。 */
export function isSegmentLikeUrl(url: string): boolean {
  if (MANIFEST_RE.test(url)) return false;
  return SEGMENT_EXT_RE.test(url) || X_INIT_SEGMENT_RE.test(url);
}

/**
 * 是否「高价值可下载资源」：完整视频 / 音频 / 清单 / 文档 / 压缩包 / 原图。
 *
 * 图片只把原图 / 大图算高价值：X 的 name=orig、其它站点的 original/full/raw 路径，
 * 以及 png / webp / tiff 这类通常不是头像缩略图的格式。
 */
export function isHighValueResource(item: {
  url: string;
  type: ResourceType;
}): boolean {
  if (HIGH_VALUE_TYPES.has(item.type)) {
    // 清单（m3u8 / mpd）即使没有扩展名也保留；分片与初始化段不算完整资源。
    return item.type === "stream" || !isSegmentLikeUrl(item.url);
  }
  if (item.type !== "image") return false;
  // X 的图片规格由 name 参数决定：只有 name=orig（或无 name）才是原图；
  // 900x900 / small / medium / large 都是缩略图规格，即使 format=png 也不算高价值。
  let host = "";
  let name = "";
  try {
    const parsed = new URL(item.url);
    host = parsed.hostname.toLowerCase();
    name = (parsed.searchParams.get("name") || "").toLowerCase();
  } catch {
    /* 非标准 URL 走下面的通用规则 */
  }
  if (host === "pbs.twimg.com") return name === "" || name === "orig";
  return (
    /[?&]name=orig(?:[&#]|$)/i.test(item.url) ||
    /[?&]format=(?:png|webp|tiff?)(?:[&#]|$)/i.test(item.url) ||
    /(?:^|[/_.-])(?:original|orig|full|raw)(?:[/_.-]|$)/i.test(item.url) ||
    /\.(?:png|webp|tiff?)(?:[?#]|$)/i.test(item.url)
  );
}
