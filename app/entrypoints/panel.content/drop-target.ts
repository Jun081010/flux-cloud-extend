import type { CandidateRow, TabView } from "@/background/protocol";
import { pikPakThumbnailKey } from "@/utils/pikpak";
import { isCloudSharePageUrl } from "@/utils/cloud-sites";
import { isP2PLink } from "@/utils/link-protocols";
import { bestCandidateVariant } from "@/utils/media-candidates";
import { upgradeXImageUrl } from "@/utils/x-image";
import { xVideoThumbMediaId } from "@/utils/x-media";

export type DropTarget =
  | { kind: "media"; url: string | null; tag: string; element: Element; mediaId: string | null }
  | { kind: "image"; url: string; tag: string; element: Element; mediaId: string | null }
  | { kind: "file"; url: string; tag: string; element: Element }
  | { kind: "share"; url: string; code: string | null; tag: string; element: Element }
  | ({ kind: "pikpak"; nameHint: string | null; tag: string; element: Element } & PikPakHints)
  | { kind: "none"; reason: string };

export interface DropCandidate {
  row: CandidateRow;
  variantId: string | null;
  reason: "protected" | "browserOnly" | null;
}

const FILE_PAGE_PATTERN = /\.(?:pdf|docx?|xlsx?|pptx?|txt|csv|rtf|epub|mobi|azw3?|zip|rar|7z|gz|bz2|xz|tar|iso|dmg|apk|exe|msi|deb|rpm|mp3|m4a|aac|flac|wav|ogg|opus|mp4|m4v|mov|webm|mkv|avi|torrent)(?:$|[?#])/i;
const LINK_FILE_PATTERN = /\.(?:pdf|docx?|xlsx?|pptx?|txt|csv|rtf|epub|mobi|azw3?|zip|rar|7z|gz|bz2|xz|tar|iso|dmg|apk|exe|msi|deb|rpm|mp3|m4a|aac|flac|wav|ogg|opus|mp4|m4v|mov|webm|mkv|avi|torrent|m3u8?|mpd)(?:$|[?#])/i;
const IMAGE_URL_PATTERN = /\.(?:png|jpe?g|gif|webp|avif|bmp|svg|ico)(?:$|[?#])/i;
const LAZY_IMAGE_ATTRS = ["data-src", "data-original", "data-lazy-src"] as const;
const CODE_QUERY_KEYS = ["pwd", "passcode", "codes", "p", "pass_code"] as const;
const CODE_TEXT_PATTERN = /(?:提取码|提取碼|访问码|訪問碼|访问密码|密码|密碼)\s*[:：]?\s*([0-9a-zA-Z]{4,16})/;
const TEXT_SCAN_LIMIT = 4000;

/** 仅接受可交给下载引擎的 http(s) 绝对地址；相对地址按 base 解析。 */
export function normalizeHttpUrl(raw: string | null | undefined, base?: string): string | null {
  const value = raw?.trim();
  if (!value || value.startsWith("#")) return null;
  let parsed: URL;
  try {
    parsed = base ? new URL(value, base) : new URL(value);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (!parsed.hostname) return null;
  if (base) {
    const page = new URL(base);
    if (page.protocol === "http:" || page.protocol === "https:") {
      if (parsed.href.split("#")[0] === page.href.split("#")[0]) return null;
    }
  }
  return parsed.href;
}

function allRows(view: TabView | null): CandidateRow[] {
  if (!view) return [];
  return [...view.playing, ...view.otherElements, ...view.unbound];
}

function isDownloadable(row: CandidateRow): boolean {
  const candidate = row.candidate;
  return candidate.downloadable === true && candidate.protected !== true && candidate.browserOnly !== true;
}

function blocker(row: CandidateRow): "protected" | "browserOnly" | null {
  if (row.candidate.protected === true) return "protected";
  if (row.candidate.browserOnly === true) return "browserOnly";
  return null;
}

function defaultVariantId(row: CandidateRow): string | null {
  return row.playingVariantId ?? bestCandidateVariant(row.candidate)?.id ?? null;
}

function urlsMatch(a: string, b: string): boolean {
  try {
    const left = new URL(a);
    const right = new URL(b);
    return left.origin === right.origin && left.pathname === right.pathname;
  } catch {
    return a === b;
  }
}

function rowMatchesMedia(row: CandidateRow, mediaUrl: string): boolean {
  return row.candidate.variants.some(
    (variant) =>
      urlsMatch(variant.videoUrl, mediaUrl) ||
      (variant.audioUrl ? urlsMatch(variant.audioUrl, mediaUrl) : false),
  );
}

const X_VIDEO_PATH_ID = /\/(?:amplify_video|ext_tw_video|tweet_video)\/([A-Za-z0-9_-]+)(?:\/|\.|$)/;

function variantMediaId(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.hostname !== "video.twimg.com") return null;
    return X_VIDEO_PATH_ID.exec(url.pathname)?.[1] ?? null;
  } catch {
    return null;
  }
}

/** 候选的任一视频/音频轨是否属于该 X 媒体 ID。 */
function rowMatchesMediaId(row: CandidateRow, mediaId: string): boolean {
  return row.candidate.variants.some(
    (variant) => variantMediaId(variant.videoUrl) === mediaId || variantMediaId(variant.audioUrl) === mediaId,
  );
}

function pickRow(view: TabView | null, filter: (row: CandidateRow) => boolean): CandidateRow | null {
  return allRows(view).find(filter) ?? null;
}

/**
 * 为媒体落点选择候选：先按 videoUrl / audioUrl 匹配，再按活动元素，最后退到第一个可下载候选。
 * 全部候选都不可下载时返回第一个受保护 / 仅限浏览器的候选，供 UI 显示对应提示。
 */
export function selectDropCandidate(
  view: TabView | null,
  mediaUrl: string | null,
  elementKey: string | null = null,
  mediaIdHint: string | null = null,
  allowFallback = true,
): DropCandidate | null {
  const rows = allRows(view);
  if (rows.length === 0) return null;
  const downloadable = rows.filter(isDownloadable);
  // 封面图落点：只接受 mediaId 精确匹配，宁可提示「先播放」，也不下错视频。
  const byMediaId = mediaIdHint ? downloadable.filter((row) => rowMatchesMediaId(row, mediaIdHint)) : [];
  if (mediaIdHint) {
    if (byMediaId[0]) return { row: byMediaId[0], variantId: defaultVariantId(byMediaId[0]), reason: null };
    const blocked = rows.find((item) => rowMatchesMediaId(item, mediaIdHint) && blocker(item) !== null);
    if (blocked) return { row: blocked, variantId: defaultVariantId(blocked), reason: blocker(blocked) };
    // 封面 mediaId 匹配不到时，只在「唯一可下载视频且它不属于其它 X 媒体」时兜底。
    // X 视频的 mediaId 精确对应一条视频，匹配失败说明该候选属于别的视频，绝不能下错。
    if (allowFallback && downloadable.length === 1 && !variantMediaId(downloadable[0].candidate.variants[0]?.videoUrl)) {
      return { row: downloadable[0], variantId: defaultVariantId(downloadable[0]), reason: null };
    }
    return null;
  }
  const byUrl = mediaUrl && mediaUrl !== "blob:" ? downloadable.filter((row) => rowMatchesMedia(row, mediaUrl)) : [];
  const exact = elementKey ? downloadable.filter((row) => row.elementKey === elementKey) : [];
  const activeKey = view?.activeElementKey;
  const active = activeKey ? downloadable.filter((row) => row.elementKey === activeKey) : [];
  // 有些站点（例如未播放的 X 视频）只有封面 mediaId，没有可用的 video.currentSrc。
  // 精确匹配不到时，只有「页面上唯一可下载的视频」才允许兜底；多视频网格里宁可提示，
  // 也不能把用户拖到 A 封面上的动作下载成 B 视频。
  const uniqueFallback = allowFallback && mediaIdHint && downloadable.length === 1 ? downloadable[0] : null;
  const row =
    byMediaId[0] ??
    byUrl[0] ??
    exact[0] ??
    (allowFallback ? active[0] : null) ??
    uniqueFallback ??
    (allowFallback && !mediaIdHint ? downloadable[0] : null) ??
    null;
  if (row) return { row, variantId: defaultVariantId(row), reason: null };
  const blocked = rows.find((item) => blocker(item) !== null);
  if (!blocked) return null;
  return { row: blocked, variantId: defaultVariantId(blocked), reason: blocker(blocked) };
}

function isFluxDownHost(element: Element | null): boolean {
  return element?.localName === "fluxdown-panel";
}

function deepElementAt(x: number, y: number, doc: Document): Element | null {
  let root: Document | ShadowRoot = doc;
  let element: Element | null = null;
  for (let depth = 0; depth < 32; depth += 1) {
    const next: Element | null = root.elementFromPoint(x, y);
    if (!next) return element;
    if (isFluxDownHost(next)) return null;
    element = next;
    if (!next.shadowRoot) return element;
    root = next.shadowRoot;
  }
  return element;
}

function closestTarget(element: Element | null): Element | null {
  return element?.closest("video, audio, img, a[href], iframe[src], embed[src], object[data]") ?? null;
}

function containsPoint(rect: DOMRect, x: number, y: number): boolean {
  return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
}

/**
 * 指针下的媒体元素：按矩形命中，而不是只看 `elementFromPoint` 的祖先链。
 * X / 微博 / 多数视频站都会在 `<video>` 上盖一层透明的控制层或点击层，
 * `elementFromPoint` 返回的是覆盖层，`closest()` 又走不到兄弟节点里的 video，
 * 小球就会把「拖到视频上」判成无效落点。
 */
function mediaAtPoint(x: number, y: number, doc: Document): HTMLMediaElement | null {
  let best: { el: HTMLMediaElement; area: number } | null = null;
  for (const el of doc.querySelectorAll("video,audio")) {
    const media = el as HTMLMediaElement;
    const rect = media.getBoundingClientRect();
    if (rect.width < 40 || rect.height < 30 || !containsPoint(rect, x, y)) continue;
    const area = rect.width * rect.height;
    if (!best || area < best.area) best = { el: media, area };
  }
  return best?.el ?? null;
}

interface ImageHit {
  element: Element;
  url: string;
}

/** 从内联 style / data 属性里取 CSS 背景图地址（支持 url("...") 与 url('...')）。 */
function cssBackgroundUrl(element: Element): string | null {
  const style = element.getAttribute("style") ?? "";
  const attr = element.getAttribute("data-bg") ?? element.getAttribute("data-background") ?? "";
  const raw = style || attr;
  if (!raw) return null;
  const match = /url\(\s*(['"]?)(.*?)\1\s*\)/i.exec(raw);
  if (!match || !match[2]) return null;
  const value = match[2].trim();
  if (value.startsWith("data:") || value.startsWith("blob:")) return null;
  return normalizeHttpUrl(value, element.ownerDocument.baseURI);
}

/**
 * 被覆盖层挡住的大图（帖内预览图、卡片图、视频封面）。
 * 小图标不参与，避免抢走链接落点；X 视频封面优先于普通图片，避免卡片上的角标图片被选中。
 */
function imageAtPoint(x: number, y: number, doc: Document): ImageHit | null {
  const hits: { hit: ImageHit; area: number; video: boolean }[] = [];
  const consider = (element: Element, url: string | null) => {
    if (!url) return;
    const rect = element.getBoundingClientRect();
    if (rect.width < 48 || rect.height < 48 || !containsPoint(rect, x, y)) return;
    hits.push({
      hit: { element, url },
      area: rect.width * rect.height,
      video: xVideoThumbMediaId(url) !== null,
    });
  };
  for (const el of doc.querySelectorAll("img")) {
    const img = el as HTMLImageElement;
    consider(img, pickImageUrl(img));
  }
  for (const el of doc.querySelectorAll("[style*='background-image'], [data-bg], [data-background]")) {
    consider(el, cssBackgroundUrl(el));
  }
  hits.sort((a, b) => {
    if (a.video !== b.video) return a.video ? -1 : 1;
    return a.area - b.area;
  });
  return hits[0]?.hit ?? null;
}

function mediaUrl(element: HTMLMediaElement): string | null {
  const source = element.querySelector?.("source[src]")?.getAttribute("src");
  const raw =
    element.currentSrc ||
    element.getAttribute("src") ||
    source ||
    element.getAttribute("data-src") ||
    "";
  const normalized = normalizeHttpUrl(raw, element.ownerDocument.baseURI);
  return normalized ?? (raw.trim().startsWith("blob:") ? "blob:" : null);
}

/** 媒体元素及其封面里可用的 X 媒体 ID（未播放的 X 视频只有封面）。 */
function mediaDropTarget(element: HTMLMediaElement): DropTarget {
  const poster = element.getAttribute("poster");
  return {
    kind: "media",
    url: mediaUrl(element),
    tag: element.localName,
    element,
    mediaId: poster ? xVideoThumbMediaId(poster) : null,
  };
}

/** 图片落点：X 视频封面不当作图片，转成对应视频的落点。 */
function imageDropTarget(url: string, element: Element): DropTarget {
  const mediaId = xVideoThumbMediaId(url);
  if (mediaId) return { kind: "media", url: null, tag: element.localName, element, mediaId };
  return { kind: "image", url, tag: element.localName, element, mediaId: null };
}

/** 缩略图所在卡片里唯一的 `<video>`：用于封面图/覆盖层与播放器分离的站点。 */
function nearestVideo(element: Element): HTMLMediaElement | null {
  let current: Element | null = element;
  for (let depth = 0; depth < 7 && current; depth += 1) {
    if (typeof current.querySelectorAll === "function") {
      const videos = current.querySelectorAll("video");
      if (videos.length === 1) return videos[0] as HTMLMediaElement;
      if (videos.length > 1) return null;
    }
    current = current.parentElement ?? null;
  }
  return null;
}

const CARD_FILE_ATTRS = [
  "data-video-url",
  "data-media-url",
  "data-file-url",
  "data-download-url",
  "data-href",
  "data-url",
  "data-src",
] as const;

/** 卡片/文件行自身携带的直链属性（懒加载站点常把真实文件地址放在 data-* 上）。 */
function cardFileUrl(element: Element): string | null {
  if (typeof element.getAttribute !== "function") return null;
  for (const attr of CARD_FILE_ATTRS) {
    const raw = element.getAttribute(attr);
    const url = normalizeHttpUrl(raw, element.ownerDocument.baseURI);
    if (url && LINK_FILE_PATTERN.test(url)) return url;
  }
  return null;
}

/**
 * 从落点元素向上找卡片级文件链接。
 * 文件列表/视频网格的缩略图通常包在 `<a href="...mp4">` 或带 data-* 的卡片里，
 * 只按图片处理会下载缩略图，而不是用户拖到的真实文件。
 */
function fileTargetFromContext(element: Element, start: Element | null): DropTarget | null {
  let current: Element | null = start ?? element;
  for (let depth = 0; depth < 7 && current; depth += 1) {
    const direct = cardFileUrl(current);
    if (direct) return { kind: "file", url: direct, tag: current.localName, element: current };
    if (current.localName === "a") {
      const href = attributeUrl(current, "href");
      if (href) {
        const shareUrl = cloudShareUrl(href);
        if (shareUrl) {
          const code = extractShareCode(shareUrl, current.textContent ?? "");
          return { kind: "share", url: shareUrl, code, tag: "a", element: current };
        }
        if (LINK_FILE_PATTERN.test(href) || current.hasAttribute("download")) {
          return { kind: "file", url: href, tag: "a", element: current };
        }
      }
    }
    current = current.parentElement ?? null;
  }
  return null;
}

function attributeUrl(element: Element, name: string): string | null {
  return normalizeHttpUrl(element.getAttribute(name), element.ownerDocument.baseURI);
}

/** 从 srcset 候选里选最大宽度档；无 w 描述符按 0 宽参与比较。 */
function largestSrcsetUrl(raw: string | null | undefined, base?: string): string | null {
  if (!raw) return null;
  let best: { url: string; width: number } | null = null;
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const [url, ...descriptors] = trimmed.split(/\s+/);
    let width = 0;
    for (const descriptor of descriptors) {
      if (descriptor.endsWith("w")) {
        const parsed = Number.parseFloat(descriptor);
        if (Number.isFinite(parsed)) width = Math.max(width, parsed);
      }
    }
    if (!best || width > best.width) best = { url, width };
  }
  return best ? normalizeHttpUrl(best.url, base) : null;
}

export const upgradeImageUrl = upgradeXImageUrl;

/** 图片地址解析：currentSrc/src → srcset 最大档 → picture source → 懒加载属性 → 外层 a 的图片链接。 */
export function pickImageUrl(img: HTMLImageElement): string | null {
  const raw = pickRawImageUrl(img);
  return raw ? upgradeImageUrl(raw) : null;
}

function pickRawImageUrl(img: HTMLImageElement): string | null {
  const base = img.ownerDocument.baseURI;
  // srcset 描述符是页面声明的清晰度，优先取最大档（currentSrc 可能只是首屏小图）。
  const imgSrcset = largestSrcsetUrl(img.getAttribute("srcset"), base);
  if (imgSrcset) return imgSrcset;
  const source = img.closest("picture")?.querySelector("source[srcset]");
  const sourceSrcset = largestSrcsetUrl(source?.getAttribute("srcset"), base);
  if (sourceSrcset) return sourceSrcset;
  for (const attr of LAZY_IMAGE_ATTRS) {
    const lazy = normalizeHttpUrl(img.getAttribute(attr), base);
    if (lazy) return lazy;
  }
  const direct = normalizeHttpUrl(img.currentSrc || img.getAttribute("src"), base);
  if (direct) return direct;
  const lazySrcset = largestSrcsetUrl(img.getAttribute("data-srcset"), base);
  if (lazySrcset) return lazySrcset;
  const href = normalizeHttpUrl(img.closest("a[href]")?.getAttribute("href"), base);
  return href && IMAGE_URL_PATTERN.test(href) ? href : null;
}

function extractShareCode(url: string, text: string): string | null {
  try {
    const query = new URL(url).searchParams;
    for (const key of CODE_QUERY_KEYS) {
      const value = query.get(key);
      if (value && /^[0-9a-zA-Z]{4,8}$/.test(value)) return value;
    }
  } catch {
    return null;
  }
  return text.match(CODE_TEXT_PATTERN)?.[1] ?? null;
}

/** 网盘分享链接：厂商域名 + 该厂商真实分享路径。 */
export function cloudShareUrl(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (!isCloudSharePageUrl(url.href)) return null;
    return url.origin + url.pathname + url.search + url.hash;
  } catch {
    return null;
  }
}

/** 文本里的链接可能没有协议头（网盘分享常见），这里补上再解析。 */
const TEXT_URL_PATTERN = /(?:https?:\/\/)?(?:[\w-]+\.)+[a-z]{2,}(?::\d+)?\/[^\s"'<>）)】]+/gi;
const P2P_TEXT_PATTERNS = [
  /magnet:\?[^\s"'<>）)】]+/i,
  /ed2k:\/\/\|file\|[^|\s]+\|\d+\|[0-9a-f]{32}\|\/?/i,
  /thunder:\/\/[A-Za-z0-9+/=_-]+/i,
  /115:\/\/[^\s"'<>）)】]+/i,
] as const;

/** 从元素文本里找第一条网盘分享链接及其提取码。 */
function shareFromText(element: Element): { url: string; code: string | null } | null {
  const text = (element.textContent ?? "").slice(0, TEXT_SCAN_LIMIT);
  for (const match of text.matchAll(TEXT_URL_PATTERN)) {
    const candidate = match[0].replace(/[.,;:：，。；、)）\]】]+$/, "");
    const url = cloudShareUrl(/^https?:\/\//i.test(candidate) ? candidate : `https://${candidate}`);
    if (url) return { url, code: extractShareCode(url, text) };
  }
  return null;
}

/** 从元素文本里找第一条 magnet / ed2k / thunder / 115 链接。 */
function p2pFromText(element: Element): string | null {
  const text = (element.textContent ?? "").slice(0, TEXT_SCAN_LIMIT);
  for (const pattern of P2P_TEXT_PATTERNS) {
    const match = pattern.exec(text);
    if (match) return match[0];
  }
  return null;
}

function isSamePageFilePage(doc: Document): boolean {
  const href = normalizeHttpUrl(doc.location?.href);
  return href !== null && FILE_PAGE_PATTERN.test(href);
}

/** 当前文档是否 PikPak 分享页：该站点没有真实文件直链，必须按文件卡片匹配后端快照。 */
export function isPikPakShareDocument(doc: Document = document): boolean {
  const raw = doc.location?.href;
  if (!raw) return false;
  try {
    const url = new URL(raw);
    const host = url.hostname.toLowerCase();
    const isPikPak = host === "mypikpak.com" || host.endsWith(".mypikpak.com")
      || host === "mypikpak.net" || host.endsWith(".mypikpak.net");
    return isPikPak && /^\/s\/[a-z0-9_-]+/i.test(url.pathname);
  } catch {
    return false;
  }
}

export interface PikPakNameMatchable {
  id: string;
  name: string;
  parentId?: string;
  thumbnailKey?: string;
  isDir?: boolean;
}

interface PikPakHints {
  fileId?: string;
  parentId?: string;
  thumbnailKey?: string;
  routeId?: string;
}

/** 只在本次快照中求交集。失效 ID、冲突线索和同名多候选都不能猜。 */
export function matchPikPakItem<T extends PikPakNameMatchable>(
  nameHint: string | null,
  items: readonly T[],
  hints: PikPakHints = {},
): T | null {
  let pool = items;
  const route = hints.routeId ? items.find((item) => item.id === hints.routeId) : undefined;
  if (hints.routeId && !route) return null;
  if (route?.isDir) pool = pool.filter((item) => item.parentId === route.id);
  else if (route) pool = [route];
  if (hints.parentId !== undefined) pool = pool.filter((item) => item.parentId === hints.parentId);
  if (hints.fileId) pool = pool.filter((item) => item.id === hints.fileId);
  const cover = hints.thumbnailKey;
  const knownCover = cover && items.some((item) => item.thumbnailKey === cover);
  // 有可比的封面元数据时，旧卡片不能靠重名匹配到新文件。
  if (cover && !knownCover && pool.some((item) => item.thumbnailKey)) return null;
  if (knownCover) pool = pool.filter((item) => item.thumbnailKey === cover);
  const name = nameHint?.trim();
  if (name) {
    pool = pool.filter((item) => item.name.trim() === name);
    if (!hints.fileId && !route && hints.parentId === undefined && !knownCover
      && pool.some(item => item.parentId)) return null;
  } else if (!hints.fileId && !knownCover && (route ? route.isDir : items.length !== 1 || items[0].isDir)) {
    return null;
  }
  return pool.length === 1 ? pool[0] : null;
}

const PIKPAK_FILE_NAME_PATTERN = /\.(?:mp4|mkv|avi|mov|wmv|flv|webm|m4v|ts|m2ts|mp3|m4a|flac|wav|ape|ogg|pdf|docx?|xlsx?|pptx?|txt|epub|mobi|zip|rar|7z|tar|gz|iso|apk|exe|msi)(?:\s|$)/i;
const PIKPAK_CARD_SELECTOR = ".file-item, .file-item-flow, .fileItem, .FileItem, .file-card, .fileCard, .FileCard, .file-row, .file-preview, .preview-dialog, [role='dialog'], [data-file-id]";
const PIKPAK_VARIANT_SELECTOR = "[class*='file-item'], [class*='fileItem'], [class*='file-card'], [class*='fileCard'], [class*='FileCard'], [class*='FileItem']";
/** 缩略图容器的兜底选择器：只有找不到真正的卡片时才退到这里。 */
const PIKPAK_FALLBACK_CARD_SELECTOR = "[data-file-event]";
const PIKPAK_FILE_NAME_CAPTURE = new RegExp(
  `([^\\n]{1,300}?\\.(?:mp4|mkv|avi|mov|wmv|flv|webm|m4v|ts|m2ts|mp3|m4a|flac|wav|ape|ogg|pdf|docx?|xlsx?|pptx?|txt|epub|mobi|zip|rar|7z|tar|gz|iso|apk|exe|msi)(?=\\s|$))`,
  "i",
);

function cleanFileName(value: string | null | undefined): string | null {
  const text = (value ?? "").trim();
  if (!text || text.length > 400) return null;
  return text;
}

/** 无站点标记时只认直接命中的单图和同级纯文本标题，不从遮罩、空白或外层网格找图。 */
function pikPakArticleHint(element: Element) {
  const card = element.parentElement;
  if (element.localName !== "img" || !element.getAttribute("src")?.trim() || card?.localName !== "article") return null;
  if (card.childElementCount !== 2 || card.parentElement?.closest("article")) return null;
  const title = card.querySelector("p");
  if (!title || title.childElementCount || title.textContent?.trim() !== card.textContent?.trim()) return null;
  if (element.closest("a, aside, dialog, [data-ad], [data-ad-slot], [data-encoded-id]")) return null;
  if (title.closest("[hidden], [aria-hidden='true'], [inert], [data-encoded-id], [data-file-id]")) return null;
  for (let node: Element | null = element; node; node = node.parentElement) {
    const markers = `${node.id} ${node.className}`;
    if (/(?:^|[\s_-])(?:ads?|advertisement|sponsored|promo|mask|overlay)(?:[\s_-]|$)/i.test(markers)) return null;
  }
  if (title.style.display === "none" || title.style.visibility === "hidden" ||
      title.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) === false) return null;

  const name = cleanFileName(title.textContent);
  // 首个文件名必须占满标题，不能从多文件文本或附加说明中截取。
  if (!name) return null;
  const normalized = name.replace(/[,，、;；|/]/g, " ");
  if (normalized.match(PIKPAK_FILE_NAME_CAPTURE)?.[1] !== normalized) return null;
  for (const node of [card, element, title]) {
    for (const attr of ["title", "aria-label", "alt"]) {
      const label = node.getAttribute(attr)?.trim();
      if (label && label !== name) return null;
    }
  }
  return { name, card, found: true };
}

/**
 * PikPak 分享页的文件卡片可能没有文件 ID 或真实直链（封面是 screenshot 缩略图）。
 * 这里只收集「用户拖到的那个卡片」的文件名线索：优先取标题属性，其次取卡片里的
 * `.name-box` / `.name`，最后才退到卡片文本；多文件网格里绝不能拿整页文本。
 */
function pikPakNameHint(element: Element): { name: string | null; card: Element; found: boolean } {
  let card: Element | null = null;
  let variant: Element | null = null;
  let fallbackCard: Element | null = null;
  let nameAnchor: Element | null = null;
  let current: Element | null = element;
  for (let depth = 0; depth < 12 && current; depth += 1) {
    if (!card && current.matches?.(PIKPAK_CARD_SELECTOR)) card = current;
    if (!variant && current.matches?.(PIKPAK_VARIANT_SELECTOR)) variant = current;
    if (!fallbackCard && current.matches?.(PIKPAK_FALLBACK_CARD_SELECTOR)) fallbackCard = current;
    if (card) break;
    // 预览态：指针下的节点本身或近层祖先可能就在 name-box 里（文件名/标题条），
    // 此时即使还没走到整张卡片，也能直接拿到文件名。
    if (!nameAnchor && current.matches?.(".name-box, .name, [class*='name-box'], [class*='file-name']")) {
      nameAnchor = current;
    }
    current = current.parentElement ?? null;
  }
  card ??= variant;
  const scope: Element = card ?? fallbackCard ?? nameAnchor ?? element;
  if (!card && !fallbackCard && !nameAnchor) {
    return pikPakArticleHint(element) ?? { name: null, card: scope, found: false };
  }
  if ((scope.querySelectorAll?.(".file-item, .file-card, [data-file-id]")?.length ?? 0) > 1) {
    return { name: null, card: scope, found: false };
  }
  if ((scope.querySelectorAll?.(".name-box")?.length ?? 0) > 1) return { name: null, card: scope, found: false };
  const titleNode = scope.querySelector?.(
    ".name-box[title], [class*='name-box'][title], .name[title], [class*='file-name'][title], [class*='fileName'][title]",
  );
  const title = cleanFileName(titleNode?.getAttribute("title") ?? scope.getAttribute?.("title"));
  const nameNode = scope.querySelector?.(".header-info-box__name, .name-box, .name, .file-name, [class*='file-name'], [class*='fileName']");
  const nodeText = cleanFileName(nameNode?.textContent ?? (scope.matches?.(".name-box, .name") ? scope.textContent : ""));
  const labels = scope.querySelectorAll?.(".header-info-box__name, .name-box, .name, .file-name") ?? [];
  if (nameNode?.closest?.("[hidden], [aria-hidden='true'], [inert]")
    || nameNode?.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) === false
    || (title && nodeText && title !== nodeText)
    || Array.from(labels).some(label => cleanFileName(label.textContent) !== nodeText)) {
    return { name: null, card: scope, found: false };
  }
  if (title) return { name: title, card: scope, found: true };
  if (nodeText && nodeText.length <= 400) return { name: nodeText, card: scope, found: true };
  const imgAlt = cleanFileName(scope.querySelector?.("img[alt]")?.getAttribute("alt"));
  if (imgAlt && /\.[a-z0-9]{1,12}$/i.test(imgAlt)) return { name: imgAlt, card: scope, found: true };
  const text = cleanFileName(scope.textContent);
  if (text && PIKPAK_FILE_NAME_PATTERN.test(text)) {
    const match = text.match(PIKPAK_FILE_NAME_CAPTURE);
    if (!match || match[1] !== text) {
      return { name: null, card: scope, found: false };
    }
    return { name: cleanFileName(match[1]), card: scope, found: true };
  }
  return { name: null, card: scope, found: card !== null || fallbackCard !== null || nameAnchor !== null };
}

/** 按媒体 → 图片 → 文件链接 → 当前文件页的顺序识别落点；递归穿透开放 Shadow DOM。 */
export function resolveDropTargetAt(x: number, y: number, doc: Document = document): DropTarget {
  const element = deepElementAt(x, y, doc);
  if (!element) return { kind: "none", reason: "no-element" };
  const target = closestTarget(element);
  const tag = target?.localName ?? element.localName;

  // PikPak 分享页：先于通用媒体/图片判断。封面图是 screenshot 缩略图、播放器可能只是
  // 预览流，都不能当作真实文件下载；只返回卡片级文件名提示，由面板用后端快照精确匹配。
  if (isPikPakShareDocument(doc)) {
    if (element.closest?.("aside, [data-ad], [data-ad-slot], .advertisement, .sponsored")) {
      return { kind: "none", reason: "no-target" };
    }
    // 以指针命中的卡片或对话框为边界，不能穿透预览遮罩去找背景网格。
    const hint = pikPakNameHint(element);
    if (!hint.found) return { kind: "none", reason: "no-target" };
    const card = hint.card;
    const routeId = new URL(doc.location.href).pathname.split("/")[3] || undefined;
    const parentId = card.closest?.("[data-parent-id]")?.getAttribute("data-parent-id") ?? undefined;
    const explicitId = card.closest?.("[data-file-id]")?.getAttribute("data-file-id")
      || card.getAttribute("data-file-id") || undefined;
    // PikPak 的网格和列表把原文件 ID 放在 .file-item 外层的 li.row 上。
    // 只认本行，不向对话框外或相邻卡片取 ID。行复用期间拒绝冲突的标识。
    const parent = card.parentElement;
    const row = card.localName === "li" ? card : parent;
    const isFileRow = row?.localName === "li" && row.matches(".row") && row.hasAttribute("data-file-event");
    const rowId = isFileRow ? row.getAttribute("id") : null;
    const encodedId = isFileRow ? row.getAttribute("data-encoded-id") : null;
    if (rowId && encodedId && rowId !== encodedId && encodeURIComponent(rowId) !== encodedId) {
      return { kind: "none", reason: "no-target" };
    }
    const id = rowId || encodedId;
    if (id && explicitId && id !== explicitId) return { kind: "none", reason: "no-target" };
    const fileId = explicitId || id || undefined;
    const label = isFileRow ? cleanFileName(row.getAttribute("aria-label")) : null;
    if (label && hint.name && label !== hint.name) return { kind: "none", reason: "no-target" };
    // 瀑布流首图是文件类型图标，实际视频截图位于 .file-cover。
    const img = card.querySelector?.(".file-cover")?.querySelector("img") ?? card.querySelector?.("img");
    const thumbnailKey = pikPakThumbnailKey(img?.currentSrc || img?.getAttribute("src"));
    if (!fileId && !label && !hint.name && !thumbnailKey) return { kind: "none", reason: "no-target" };
    return { kind: "pikpak", nameHint: label || hint.name, tag: card.localName, element: card,
      fileId, parentId, routeId, thumbnailKey };
  }

  if (target?.localName === "video" || target?.localName === "audio") {
    return mediaDropTarget(target as HTMLMediaElement);
  }

  // 覆盖层命中的情况：先找指针矩形内的视频，再找大图，最后才按普通链接处理。
  const coveredMedia = mediaAtPoint(x, y, doc);
  if (coveredMedia) {
    // video 若已挂在卡片里，优先使用卡片自身的文件链接（例如带下载按钮的预览卡片）。
    const fileTarget = fileTargetFromContext(coveredMedia, target ?? coveredMedia);
    return fileTarget ?? mediaDropTarget(coveredMedia);
  }

  // 缩略图外层常是 <button>/<div> 点击层（X 的视频卡片就是这种结构）。
  // 不能因为最上层是按钮就跳过图片命中，否则整个卡片都会变成 unsafe-link。
  const coveredImage = imageAtPoint(x, y, doc);
  if (coveredImage) {
    const fileTarget = fileTargetFromContext(coveredImage.element, target);
    if (fileTarget) return fileTarget;
    // 视频缩略图优先还原成同一卡片里的 video，保留音轨/清单匹配能力。
    const video = nearestVideo(coveredImage.element);
    if (video) return mediaDropTarget(video);
    return imageDropTarget(coveredImage.url, coveredImage.element);
  }

  if (target?.localName === "img") {
    const img = target as HTMLImageElement;
    const url = pickImageUrl(img);
    if (!url) return { kind: "none", reason: "unsafe-image-url" };
    const fileTarget = fileTargetFromContext(img, target);
    if (fileTarget) return fileTarget;
    const video = nearestVideo(img);
    if (video) return mediaDropTarget(video);
    return imageDropTarget(url, img);
  }

  // 缩略图/预览被按钮或 div 覆盖，但卡片本身带文件链接或 data-* 直链。
  const contextFile = fileTargetFromContext(element, target);
  if (contextFile) return contextFile;

  if (target) {
    const rawHref = (target.getAttribute("href") ?? "").trim();
    if (target.localName === "a" && isP2PLink(rawHref)) {
      return { kind: "file", url: rawHref, tag: "a", element: target };
    }
    const rawName = target.localName === "a" ? "href" : target.localName === "object" ? "data" : "src";
    const url = attributeUrl(target, rawName);
    if (target.localName === "a" && url) {
      const shareUrl = cloudShareUrl(url);
      if (shareUrl) {
        const code = extractShareCode(shareUrl, target.textContent ?? "");
        return { kind: "share", url: shareUrl, code, tag: "a", element: target };
      }
    }
    if (url && (LINK_FILE_PATTERN.test(url) || target.hasAttribute("download"))) {
      return { kind: "file", url, tag: target.localName, element: target };
    }
    return { kind: "none", reason: "unsafe-link" };
  }

  const fromText = shareFromText(element);
  if (fromText) return { kind: "share", url: fromText.url, code: fromText.code, tag: "text", element };

  const p2p = p2pFromText(element);
  if (p2p) return { kind: "file", url: p2p, tag: "text", element };

  const page = normalizeHttpUrl(doc.location?.href);
  if (page && isSamePageFilePage(doc)) return { kind: "file", url: page, tag: "page", element };
  return { kind: "none", reason: "no-target" };
}
