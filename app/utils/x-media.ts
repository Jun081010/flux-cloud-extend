/**
 * X / Twitter 媒体地址解析。
 *
 * 页面标题在 X 上常常是「嵌入式视频」之类的占位文案，不能用作下载文件名。
 * 媒体 ID 在 pbs/video 两个 CDN 的路径里稳定存在，用它生成文件名既能避免
 * 同名覆盖，也不依赖页面语言或登录态。
 */

export interface XMediaInfo {
  kind: "video" | "image";
  id: string;
  extension: string;
}

const X_IMAGE_HOST = "pbs.twimg.com";
const X_VIDEO_HOST = "video.twimg.com";
const X_IMAGE_MEDIA_PATH = /^\/media\/([^/]+?)(?:\.([a-z0-9]+))?\/?$/i;
const X_CARD_IMAGE_PATH = /^\/card_img\/([^/]+)\/([^/]+?)(?:\.([a-z0-9]+))?\/?$/i;
const X_VIDEO_THUMB_PATH =
  /^\/(?:amplify_video_thumb|ext_tw_video_thumb|tweet_video_thumb)\/([^/]+)\/img\/([^/]+?)(?:\.([a-z0-9]+))?\/?$/i;
const X_VIDEO_THUMB_ID_PATH = /^\/(?:amplify_video_thumb|ext_tw_video_thumb|tweet_video_thumb)\/([^/]+)\//i;
const X_VIDEO_ID_PATH = /\/(?:amplify_video|ext_tw_video|tweet_video)\/([A-Za-z0-9_-]+)(?:\/|\.|$)/;
/**
 * DASH 初始化段：`/<媒体目录>/<媒体ID>/(vid|aud)/<codec>/0/0[/<宽x高>]/<名称>.mp4`。
 *
 * X 把「码率 0、分段 0」当作初始化段的路径。它看起来是 `.mp4`，但只有
 * `moov` 头（约 1 KB），单独下载或与分片拼接都不能播放；真正的完整媒体
 * 走 `/vid/<codec>/<码率>/<宽x高>/…`，码率不会是 0。
 */
const X_INIT_SEGMENT_PATH =
  /^\/(?:amplify_video|ext_tw_video|tweet_video)\/[^/]+\/(?:vid|aud)\/[^/]+\/0\/0(?:\/\d{2,5}x\d{2,5})?\/[^/]+\.mp4$/i;

function normalizeImageExtension(format: string | null, pathExtension: string | undefined): string {
  const raw = (format || pathExtension || "jpg").toLowerCase();
  if (raw === "jpeg") return "jpg";
  return /^[a-z0-9]{2,5}$/.test(raw) ? raw : "jpg";
}

function safeId(value: string): boolean {
  return /^[A-Za-z0-9_-]+$/.test(value) && value.length <= 80;
}

export function parseXMediaUrl(raw: string): XMediaInfo | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;

  if (url.hostname === X_IMAGE_HOST) {
    const match = X_IMAGE_MEDIA_PATH.exec(url.pathname);
    if (match && safeId(match[1])) {
      return {
        kind: "image",
        id: match[1],
        extension: normalizeImageExtension(url.searchParams.get("format"), match[2]),
      };
    }
    const card = X_CARD_IMAGE_PATH.exec(url.pathname);
    if (card && safeId(card[2])) {
      return {
        kind: "image",
        id: card[2],
        extension: normalizeImageExtension(url.searchParams.get("format"), card[3]),
      };
    }
    const thumb = X_VIDEO_THUMB_PATH.exec(url.pathname);
    if (thumb && safeId(thumb[1])) {
      return {
        kind: "image",
        id: thumb[1],
        extension: normalizeImageExtension(url.searchParams.get("format"), thumb[3]),
      };
    }
    return null;
  }

  if (url.hostname === X_VIDEO_HOST) {
    const match = X_VIDEO_ID_PATH.exec(url.pathname);
    if (!match || !safeId(match[1])) return null;
    return { kind: "video", id: match[1], extension: "mp4" };
  }

  return null;
}

/**
 * 视频封面图（pbs.twimg.com/amplify_video_thumb/<mediaId>/img/...）里的媒体 ID。
 *
 * X 的时间线在视频开始播放前只渲染封面图，页面上没有 `<video>`，此时小球
 * 只能拿到封面。用封面里的 mediaId 去匹配已嗅探到的视频流，就能把「拖到视频
 * 封面上」还原成「下载这条视频」，而不是下载一张静帧。
 */
export function xVideoThumbMediaId(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.hostname !== X_IMAGE_HOST) return null;
  const match = X_VIDEO_THUMB_ID_PATH.exec(url.pathname);
  return match && safeId(match[1]) ? match[1] : null;
}

/** 不含扩展名的稳定文件名；与 `candidateFilename` 的扩展名逻辑配合使用。 */
export function xMediaBaseName(raw: string): string | null {
  const info = parseXMediaUrl(raw);
  return info ? `x-${info.id}` : null;
}

/** 图片落盘名（含扩展名），供直接发送图片 URL 时使用。 */
export function xImageFilename(raw: string): string | null {
  const info = parseXMediaUrl(raw);
  if (!info || info.kind !== "image") return null;
  return `x-${info.id}.${info.extension}`;
}

/** 图片或视频的落盘名；视频清单（m3u8/mpd）也统一给 .mp4。 */
export function xMediaFilename(raw: string): string | null {
  const info = parseXMediaUrl(raw);
  return info ? `x-${info.id}.${info.extension}` : null;
}

/**
 * 是否为 X / Twitter 的 DASH 初始化段（不是完整视频）。
 *
 * 判定只看 URL 形态，不依赖响应体积：初始化段和完整媒体共用 `.mp4`
 * 扩展名与 `video/mp4`，只有 `/0/0/` 这一层能区分。
 */
export function isXInitSegmentUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.hostname !== X_VIDEO_HOST) return false;
  return X_INIT_SEGMENT_PATH.test(url.pathname);
}

/**
 * X / Twitter 同一帖子的稳定媒体键。
 *
 * 页面会同时出现主清单（`/pl/<id>.m3u8`）和多条完整 MP4（`/vid/avc1/<码率>/<宽x高>/…mp4`），
 * 它们共用 `/amplify_video/<mediaId>/` 前缀。用它把两者收拢成同一媒体，避免面板里
 * 同一段视频出现多行、也避免默认档位选到只有视频轨的地址。
 */
export function xMediaKey(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.hostname !== X_VIDEO_HOST) return null;
  const match = X_VIDEO_ID_PATH.exec(url.pathname);
  return match && safeId(match[1]) ? `x:${match[1]}` : null;
}

/**
 * 是否为「完整」的 X 媒体地址：清单，或 `/vid|aud/<codec>/<码率>/…` 下的完整文件。
 * 初始化段（码率 0）与 `.m4s` 分片都不算。
 */
export function isCompleteXMediaUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.hostname !== X_VIDEO_HOST) return false;
  if (isXInitSegmentUrl(raw)) return false;
  if (/\.m4s$/i.test(url.pathname)) return false;
  return /\/pl\/[^/]+\.m3u8$/i.test(url.pathname) || /\.mp4$/i.test(url.pathname);
}
