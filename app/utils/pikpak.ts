import { parseContentDispositionFilename } from "./filename";

export interface PikPakNameMatchable {
  id: string;
  name: string;
  parentId?: string;
  thumbnailKey?: string;
  isDir?: boolean;
}

export interface PikPakHints {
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

export interface PikPakShareUrl {
  shareId: string;
  fileId?: string;
  passCode?: string;
}

export interface PikPakCredentials {
  accessToken?: string;
  userId?: string;
}

export type PikPakFetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface PikPakClientOptions {
  signal?: AbortSignal;
  deviceId: string;
  fetch?: PikPakFetch;
  now?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
  credentialsProvider?: () => PikPakCredentials | Promise<PikPakCredentials>;
  /** 仅供测试注入固定域名；生产默认 .com，网络不可用时回退 .net。 */
  apiDriveBaseUrl?: string;
  userBaseUrl?: string;
}

export interface PikPakShareInfo {
  share_status?: string;
  share_status_text?: string;
  pass_code_token?: string;
  [key: string]: unknown;
}

export interface PikPakEntry {
  id: string;
  name: string;
  kind: string;
  size?: number;
  parent_id?: string;
  hash?: string;
  thumbnailKey?: string;
}

export interface PikPakFolderPage {
  files: PikPakEntry[];
  next_page_token?: string;
}

export interface PikPakMediaLink {
  expire?: string | number;
  url?: string;
}

export interface PikPakMedia {
  media_name?: string;
  is_origin?: boolean;
  is_visible?: boolean;
  need_more_quota?: boolean;
  link?: PikPakMediaLink;
  video?: { width?: number; height?: number };
}

export interface PikPakFileInfo {
  id?: string;
  hash?: string;
  name?: string;
  size?: number | string;
  web_content_link?: string;
  medias?: PikPakMedia[];
}

export interface PikPakSelectedMedia {
  url: string;
  source: "web_content_link" | "media";
  isOriginal: boolean;
  media?: PikPakMedia;
}

export interface CheckPikPakMediaIntegrityOptions {
  signal?: AbortSignal;
  /** 原文件名。仅视频扩展名启用图片和预览检查。 */
  expectedFilename?: string;
  fetch?: PikPakFetch;
  size?: number | string;
  timeoutMs?: number;
  maxProbeBytes?: number;
}

export type CheckPikPakMediaIntegrityResult =
  | { ok: true; size: number }
  | { ok: false; reason: string; needsLogin?: boolean };

export interface PikPakShareFile extends PikPakEntry {
  relativePath: string;
  ancestorIds: string[];
}

export interface CollectPikPakShareFilesOptions {
  shareId: string;
  passCodeToken: string;
  parentId?: string;
  basePath?: string;
  maxDepth?: number;
  maxPages?: number;
}

export interface RestorePikPakFilesOptions {
  shareId: string;
  passCodeToken: string;
  fileIds: string[];
  ancestorIds?: string[];
  maxPolls?: number;
  pollIntervalMs?: number;
}

export interface DrivePage {
  files: PikPakEntry[];
  next_page_token?: string;
}

export interface PikPakApiErrorDetail {
  status?: number;
  code?: number | string;
  description?: string;
}

export class PikPakError extends Error {
  readonly status?: number;
  readonly code?: number | string;

  constructor(message: string, detail: PikPakApiErrorDetail = {}) {
    super(message);
    this.name = "PikPakError";
    this.status = detail.status;
    this.code = detail.code;
  }
}

const CLIENT_ID = "YUMx5nI8ZU8Ap8pm";
const CLIENT_VERSION = "2.0.0";
const PACKAGE_NAME = "mypikpak.com";
const API_DRIVE_BASES = [
  "https://api-drive.mypikpak.com",
  "https://api-drive.mypikpak.net",
] as const;
const USER_BASES = [
  "https://user.mypikpak.com",
  "https://user.mypikpak.net",
] as const;

function baseUrls(customBaseUrl: string | undefined, defaults: readonly string[]): readonly string[] {
  if (customBaseUrl === undefined) return defaults;
  if (typeof customBaseUrl !== "string" || !isHttpUrl(customBaseUrl)) {
    throw new PikPakError("PikPak API 域名配置无效。");
  }
  return [customBaseUrl.replace(/\/$/, "")];
}

function isNetworkError(error: unknown): boolean {
  return error instanceof TypeError
    || (error instanceof DOMException && error.name === "AbortError");
}
const CAPTCHA_SALTS = [
  "C9qPpZLN8ucRTaTiUMWYS9cQvWOE",
  "+r6CQVxjzJV6LCV",
  "F",
  "pFJRC",
  "9WXYIDGrwTCz2OiVlgZa90qpECPD6olt",
  "/750aCr4lm/Sly/c",
  "RB+DT/gZCrbV",
  "",
  "CyLsf7hdkIRxRm215hl",
  "7xHvLi2tOYP0Y92b",
  "ZGTXXxu8E/MIWaEDB+Sm/",
  "1UI3",
  "E7fP5Pfijd+7K+t6Tg/NhuLq0eEUVChpJSkrKxpO",
  "ihtqpG6FMt65+Xk+tWUH2",
  "NhXXU9rg4XXdzo7u5o",
];

function md5(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);

  const add32 = (left: number, right: number): number => (left + right) & 0xffffffff;
  const cmn = (q: number, a: number, b: number, x: number, shift: number, t: number): number => {
    const sum = add32(add32(a, q), add32(x, t));
    return add32((sum << shift) | (sum >>> (32 - shift)), b);
  };
  const ff = (a: number, b: number, c: number, d: number, x: number, shift: number, t: number): number =>
    cmn((b & c) | (~b & d), a, b, x, shift, t);
  const gg = (a: number, b: number, c: number, d: number, x: number, shift: number, t: number): number =>
    cmn((b & d) | (c & ~d), a, b, x, shift, t);
  const hh = (a: number, b: number, c: number, d: number, x: number, shift: number, t: number): number =>
    cmn(b ^ c ^ d, a, b, x, shift, t);
  const ii = (a: number, b: number, c: number, d: number, x: number, shift: number, t: number): number =>
    cmn(c ^ (b | ~d), a, b, x, shift, t);
  const cycle = (state: number[], words: number[]): void => {
    let a = state[0];
    let b = state[1];
    let c = state[2];
    let d = state[3];
    a = ff(a, b, c, d, words[0], 7, -680876936);
    d = ff(d, a, b, c, words[1], 12, -389564586);
    c = ff(c, d, a, b, words[2], 17, 606105819);
    b = ff(b, c, d, a, words[3], 22, -1044525330);
    a = ff(a, b, c, d, words[4], 7, -176418897);
    d = ff(d, a, b, c, words[5], 12, 1200080426);
    c = ff(c, d, a, b, words[6], 17, -1473231341);
    b = ff(b, c, d, a, words[7], 22, -45705983);
    a = ff(a, b, c, d, words[8], 7, 1770035416);
    d = ff(d, a, b, c, words[9], 12, -1958414417);
    c = ff(c, d, a, b, words[10], 17, -42063);
    b = ff(b, c, d, a, words[11], 22, -1990404162);
    a = ff(a, b, c, d, words[12], 7, 1804603682);
    d = ff(d, a, b, c, words[13], 12, -40341101);
    c = ff(c, d, a, b, words[14], 17, -1502002290);
    b = ff(b, c, d, a, words[15], 22, 1236535329);
    a = gg(a, b, c, d, words[1], 5, -165796510);
    d = gg(d, a, b, c, words[6], 9, -1069501632);
    c = gg(c, d, a, b, words[11], 14, 643717713);
    b = gg(b, c, d, a, words[0], 20, -373897302);
    a = gg(a, b, c, d, words[5], 5, -701558691);
    d = gg(d, a, b, c, words[10], 9, 38016083);
    c = gg(c, d, a, b, words[15], 14, -660478335);
    b = gg(b, c, d, a, words[4], 20, -405537848);
    a = gg(a, b, c, d, words[9], 5, 568446438);
    d = gg(d, a, b, c, words[14], 9, -1019803690);
    c = gg(c, d, a, b, words[3], 14, -187363961);
    b = gg(b, c, d, a, words[8], 20, 1163531501);
    a = gg(a, b, c, d, words[13], 5, -1444681467);
    d = gg(d, a, b, c, words[2], 9, -51403784);
    c = gg(c, d, a, b, words[7], 14, 1735328473);
    b = gg(b, c, d, a, words[12], 20, -1926607734);
    a = hh(a, b, c, d, words[5], 4, -378558);
    d = hh(d, a, b, c, words[8], 11, -2022574463);
    c = hh(c, d, a, b, words[11], 16, 1839030562);
    b = hh(b, c, d, a, words[14], 23, -35309556);
    a = hh(a, b, c, d, words[1], 4, -1530992060);
    d = hh(d, a, b, c, words[4], 11, 1272893353);
    c = hh(c, d, a, b, words[7], 16, -155497632);
    b = hh(b, c, d, a, words[10], 23, -1094730640);
    a = hh(a, b, c, d, words[13], 4, 681279174);
    d = hh(d, a, b, c, words[0], 11, -358537222);
    c = hh(c, d, a, b, words[3], 16, -722521979);
    b = hh(b, c, d, a, words[6], 23, 76029189);
    a = hh(a, b, c, d, words[9], 4, -640364487);
    d = hh(d, a, b, c, words[12], 11, -421815835);
    c = hh(c, d, a, b, words[15], 16, 530742520);
    b = hh(b, c, d, a, words[2], 23, -995338651);
    a = ii(a, b, c, d, words[0], 6, -198630844);
    d = ii(d, a, b, c, words[7], 10, 1126891415);
    c = ii(c, d, a, b, words[14], 15, -1416354905);
    b = ii(b, c, d, a, words[5], 21, -57434055);
    a = ii(a, b, c, d, words[12], 6, 1700485571);
    d = ii(d, a, b, c, words[3], 10, -1894986606);
    c = ii(c, d, a, b, words[10], 15, -1051523);
    b = ii(b, c, d, a, words[1], 21, -2054922799);
    a = ii(a, b, c, d, words[8], 6, 1873313359);
    d = ii(d, a, b, c, words[15], 10, -30611744);
    c = ii(c, d, a, b, words[6], 15, -1560198380);
    b = ii(b, c, d, a, words[13], 21, 1309151649);
    a = ii(a, b, c, d, words[4], 6, -145523070);
    d = ii(d, a, b, c, words[11], 10, -1120210379);
    c = ii(c, d, a, b, words[2], 15, 718787259);
    b = ii(b, c, d, a, words[9], 21, -343485551);
    state[0] = add32(a, state[0]);
    state[1] = add32(b, state[1]);
    state[2] = add32(c, state[2]);
    state[3] = add32(d, state[3]);
  };
  const block = (text: string): number[] => {
    const result: number[] = [];
    for (let index = 0; index < 64; index += 4) {
      result[index >> 2] =
        text.charCodeAt(index)
        + (text.charCodeAt(index + 1) << 8)
        + (text.charCodeAt(index + 2) << 16)
        + (text.charCodeAt(index + 3) << 24);
    }
    return result;
  };

  const state = [1732584193, -271733879, -1732584194, 271733878];
  let offset = 64;
  for (; offset <= binary.length; offset += 64) {
    cycle(state, block(binary.substring(offset - 64, offset)));
  }
  const tailSource = binary.substring(offset - 64);
  const tail = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  let index = 0;
  for (; index < tailSource.length; index += 1) {
    tail[index >> 2] |= tailSource.charCodeAt(index) << ((index % 4) << 3);
  }
  tail[index >> 2] |= 0x80 << ((index % 4) << 3);
  if (index > 55) {
    cycle(state, tail);
    for (let reset = 0; reset < 16; reset += 1) tail[reset] = 0;
  }
  tail[14] = binary.length * 8;
  cycle(state, tail);
  const hex = "0123456789abcdef";
  let output = "";
  for (const word of state) {
    for (let byteIndex = 0; byteIndex < 4; byteIndex += 1) {
      const byte = (word >>> (byteIndex * 8)) & 0xff;
      output += hex[(byte >>> 4) & 0x0f] + hex[byte & 0x0f];
    }
  }
  return output;
}

export function pikPakCaptchaSign(deviceId: string, timestamp: number): string {
  let value = `${CLIENT_ID}${CLIENT_VERSION}${PACKAGE_NAME}${deviceId}${timestamp}`;
  for (const salt of CAPTCHA_SALTS) {
    value = md5(`${value}${salt}`);
  }
  return `1.${value}`;
}

function isHttpUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 8192) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:";
  } catch {
    return false;
  }
}

function validId(value: string | undefined): boolean {
  return typeof value === "string" && value.length > 0 && value.length <= 256 && !/[\s/]/.test(value);
}

function validOptionalToken(value: string | undefined): boolean {
  return value === undefined || value === "" || (
    typeof value === "string"
    && value.length <= 4096
    && !/[\u0000-\u0020\u007f]/.test(value)
  );
}

export function parsePikPakShareUrl(value: string): PikPakShareUrl | null {
  if (typeof value !== "string" || value.length === 0 || value.length > 8192) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:") return null;
    const host = url.hostname.toLowerCase();
    const hostValid = host === "mypikpak.com" || host.endsWith(".mypikpak.com")
      || host === "mypikpak.net" || host.endsWith(".mypikpak.net");
    if (!hostValid) return null;
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts.length < 2 || parts.length > 3 || parts[0] !== "s") return null;
    if (!validId(parts[1]) || (parts.length === 3 && !validId(parts[2]))) return null;
    const passCode = url.searchParams.get("pass_code") ?? url.searchParams.get("p");
    return {
      shareId: parts[1],
      fileId: parts[2],
      passCode: passCode === null ? undefined : passCode.trim().slice(0, 128),
    };
  } catch {
    return null;
  }
}

interface JsonRecord {
  [key: string]: unknown;
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requiredString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** 只比较 PikPak 截图标识，忽略尺寸和签名。该值不得作为下载地址。 */
export function pikPakThumbnailKey(value: unknown): string | undefined {
  if (typeof value !== "string" || !value) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || !/\.mypikpak\.(com|net)$/i.test(url.hostname)) return undefined;
    return /^\/v0\/screenshot-thumbnails\/([a-z0-9_-]{1,256})(?:\/|$)/i.exec(url.pathname)?.[1];
  } catch {
    return undefined;
  }
}

function normalizeEntry(value: unknown): PikPakEntry {
  if (!isRecord(value)) throw new PikPakError("PikPak 返回了无效的文件记录。");
  const id = requiredString(value.id);
  const name = requiredString(value.name);
  if (!id || !name) throw new PikPakError("PikPak 文件缺少 ID 或名称。");
  const size = value.size;
  const normalizedSize = typeof size === "number" ? size : typeof size === "string" ? Number(size) : undefined;
  return {
    id,
    name,
    kind: requiredString(value.kind),
    size: Number.isFinite(normalizedSize) ? normalizedSize : undefined,
    parent_id: requiredString(value.parent_id) || undefined,
    hash: typeof value.hash === "string" && /^[a-f0-9]{32,128}$/i.test(value.hash) ? value.hash.toLowerCase() : undefined,
    thumbnailKey: pikPakThumbnailKey(value.thumbnail_link),
  };
}

function normalizePage(value: unknown): PikPakFolderPage {
  if (!isRecord(value)) throw new PikPakError("PikPak 返回了无效的目录数据。");
  if (!Array.isArray(value.files) || (value.next_page_token != null && typeof value.next_page_token !== "string")) {
    throw new PikPakError("PikPak 目录分页数据无效，请刷新后重试。");
  }
  const rawFiles = value.files;
  return {
    files: rawFiles.map(normalizeEntry),
    next_page_token: requiredString(value.next_page_token) || undefined,
  };
}

export function isPikPakFolder(entry: PikPakEntry): boolean {
  return entry.kind.endsWith("folder");
}

export function selectPikPakMediaCandidates(fileInfo: unknown): PikPakSelectedMedia[] {
  if (!isRecord(fileInfo)) return [];
  const medias = Array.isArray(fileInfo.medias) ? fileInfo.medias : [];
  const seen = new Set<string>();
  const output: PikPakSelectedMedia[] = [];
  const excluded = new Set<string>();
  for (const media of medias) {
    if (!isRecord(media) || !isRecord(media.link) || !isHttpUrl(media.link.url)) continue;
    if (media.is_visible === false || media.need_more_quota === true || media.is_origin === false
      || (media.is_origin !== true && requiredString(media.media_name).toLowerCase() !== "original")) {
      excluded.add(media.link.url);
    }
  }
  const push = (candidate: PikPakSelectedMedia): void => {
    if (!candidate.url || seen.has(candidate.url)) return;
    if (candidate.isOriginal) {
      const url = new URL(candidate.url);
      if (excluded.has(candidate.url) || /thumbnail/i.test(url.hostname)
        || /\/(?:screenshot-thumbnails|thumbnails|preview|segments?)\/|\.(?:m4s|mpd|m3u8)$|\/init(?:[-_.]\w+)*\.mp4$/i.test(url.pathname)) return;
    }
    seen.add(candidate.url);
    output.push(candidate);
  };

  for (const raw of medias) {
    if (!isRecord(raw) || !isRecord(raw.link) || !isHttpUrl(raw.link.url)) continue;
    if (raw.is_visible === false || raw.need_more_quota === true) continue;
    const original = raw.is_origin === true
      || (raw.is_origin === undefined && requiredString(raw.media_name).toLowerCase() === "original");
    if (!original) continue;
    push({
      url: raw.link.url,
      source: "media",
      isOriginal: true,
      media: raw as PikPakMedia,
    });
  }

  const webLink = fileInfo.web_content_link;
  if (isHttpUrl(webLink)) {
    push({ url: webLink, source: "web_content_link", isOriginal: true });
  }

  for (const raw of medias) {
    if (!isRecord(raw) || !isRecord(raw.link) || !isHttpUrl(raw.link.url)) continue;
    if (raw.is_visible === false || raw.need_more_quota === true) continue;
    push({
      url: raw.link.url,
      source: "media",
      isOriginal: false,
      media: raw as PikPakMedia,
    });
  }
  return output;
}

export function selectPikPakMedia(fileInfo: unknown): PikPakSelectedMedia | null {
  return selectPikPakMediaCandidates(fileInfo)[0] ?? null;
}

function parseMediaSize(value: number | string | undefined): number | undefined {
  const size = typeof value === "number" ? value : typeof value === "string" ? Number(value) : undefined;
  return typeof size === "number" && Number.isFinite(size) && size > 0 ? size : undefined;
}

function parseContentRange(value: string | null): { start: number; end: number; total: number } | null {
  if (typeof value !== "string") return null;
  const match = value.trim().match(/^bytes\s+(\d+)-(\d+)\/(\d+)$/i);
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = Number(match[3]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || !Number.isSafeInteger(total)) return null;
  return { start, end, total };
}

function responseErrorHeader(response: Response): string | null {
  const value = response.headers.get("x-xos-err-desc")?.trim();
  return value && value !== "0" ? value : null;
}

function identityEncoding(response: Response): boolean {
  const encoding = response.headers.get("content-encoding")?.trim().toLowerCase() ?? "";
  return encoding === "" || encoding === "identity";
}

const VIDEO_FILENAME = /\.(?:mp4|m4v|mkv|avi|mov|wmv|flv|webm|ts|m2ts|mts|m2v|mpv|mpg|mpeg|rmvb|rm|3gp|vob|ogv|asf|f4v|divx|mxf|mk3d)[.\s]*$/i;
const IMAGE_PATH = /\.(?:png|jpe?g|gif|webp|avif|bmp|svg|heic|heif|tiff?|ico|apng)\/?$/i;
const PREVIEW_PATH = /\/(?:covers?|posters?|previews?|thumbs?|thumbnails?|screenshot-thumbnails?)(?:\/|$)/i;
const PREVIEW_HOST = /(?:^|[.-])(?:covers?|posters?|previews?|thumbs?|thumbnails?)(?:[.-]|$)/i;

function isVideoPreviewUrl(value: string): boolean {
  if (!value) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  // 签名参数可能带有封面地址，只看主机名和路径。
  let path = url.pathname;
  try {
    path = decodeURIComponent(path);
  } catch {
    // 无法解码时仍检查原始路径。
  }
  return PREVIEW_HOST.test(url.hostname) || PREVIEW_PATH.test(path) || IMAGE_PATH.test(path);
}

const AUTH_CDN_ERROR_PATTERN = /login|unauthor|forbidden|permission|token|auth|expired|signature|denied/i;

async function probeRange(
  fetcher: PikPakFetch,
  url: string,
  offset: number,
  size: number,
  timeoutMs: number,
  expectVideo: boolean,
  signal?: AbortSignal,
): Promise<{ ok: true; total: number } | { ok: false; reason: string; needsLogin?: boolean }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let response: Response;
    try {
      response = await fetcher(url, {
        method: "GET",
        headers: { Range: `bytes=${offset}-${offset}` },
        signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
      });
    } catch {
      return { ok: false, reason: "无法访问媒体地址（网络错误或超时）", needsLogin: false };
    }
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel().catch(() => {});
      return { ok: false, reason: "匿名媒体地址需要登录或权限不足", needsLogin: true };
    }
    if (response.status === 408 || response.status === 425 || response.status === 429 || response.status >= 500) {
      await response.body?.cancel().catch(() => {});
      return { ok: false, reason: `媒体地址暂时不可用（HTTP ${response.status}）`, needsLogin: false };
    }
    if (response.status !== 206) {
      await response.body?.cancel().catch(() => {});
      return { ok: false, reason: `媒体地址不支持 Range 校验（HTTP ${response.status}）`, needsLogin: false };
    }
    const error = responseErrorHeader(response);
    if (error) {
      await response.body?.cancel().catch(() => {});
      return {
        ok: false,
        reason: `PikPak CDN 返回错误：${error}`,
        needsLogin: AUTH_CDN_ERROR_PATTERN.test(error),
      };
    }
    if (expectVideo && (/^image\//i.test(response.headers.get("content-type")?.trim() ?? "")
      || IMAGE_PATH.test(parseContentDispositionFilename(response.headers.get("content-disposition") ?? ""))
      || isVideoPreviewUrl(response.url))) {
      await response.body?.cancel().catch(() => {});
      return { ok: false, reason: "媒体响应为图片、封面或预览，无法确认视频原件", needsLogin: false };
    }
    if (!identityEncoding(response)) {
      await response.body?.cancel().catch(() => {});
      return { ok: false, reason: "媒体内容使用了压缩编码，无法确认完整性", needsLogin: false };
    }
    const range = parseContentRange(response.headers.get("content-range"));
    if (range === null) {
      await response.body?.cancel().catch(() => {});
      return { ok: false, reason: "媒体地址未返回有效的 Content-Range", needsLogin: false };
    }
    if (range.total !== size) {
      await response.body?.cancel().catch(() => {});
      return {
        ok: false,
        reason: "媒体地址返回的文件大小与分享不一致，可能是预览或不完整流",
        needsLogin: true,
      };
    }
    if (range.start !== offset || range.end !== offset) {
      await response.body?.cancel().catch(() => {});
      return { ok: false, reason: "媒体地址返回的 Content-Range 范围异常", needsLogin: false };
    }
    const reader = response.body?.getReader();
    if (!reader) return { ok: false, reason: "媒体地址返回了空响应体", needsLogin: false };
    let chunk: ReadableStreamReadResult<Uint8Array>;
    try {
      chunk = await reader.read();
      if (!chunk.done && (chunk.value.byteLength > 1 || !(await reader.read()).done)) {
        return { ok: false, reason: "媒体地址未按请求返回单字节范围", needsLogin: false };
      }
    } catch {
      return { ok: false, reason: "媒体地址响应体读取失败", needsLogin: false };
    } finally {
      await reader.cancel().catch(() => {});
    }
    if (chunk.done || !chunk.value || chunk.value.byteLength === 0) {
      return { ok: false, reason: "媒体地址返回了空响应体", needsLogin: false };
    }
    return { ok: true, total: range.total };
  } finally {
    clearTimeout(timer);
  }
}

export async function checkPikPakMediaIntegrity(
  url: string,
  options: CheckPikPakMediaIntegrityOptions = {},
): Promise<CheckPikPakMediaIntegrityResult> {
  const expectVideo = VIDEO_FILENAME.test(options.expectedFilename?.trim() ?? "");
  if (expectVideo && isVideoPreviewUrl(url)) {
    return { ok: false, reason: "媒体地址指向图片、封面或预览，无法确认视频原件", needsLogin: false };
  }
  const size = parseMediaSize(options.size);
  if (size === undefined) {
    return { ok: false, reason: "文件大小未知或无效，无法确认匿名直链完整性", needsLogin: true };
  }
  if (!isHttpUrl(url)) return { ok: false, reason: "媒体地址无效" };
  const fetcher = options.fetch ?? ((input, init) => fetch(input, init));
  const timeoutMs = options.timeoutMs ?? 15_000;
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1000 || timeoutMs > 120_000) {
    return { ok: false, reason: "完整性探测超时配置无效" };
  }
  const maxProbeBytes = options.maxProbeBytes ?? 3;
  if (!Number.isFinite(maxProbeBytes) || maxProbeBytes < 1 || maxProbeBytes > 1024 * 1024) {
    return { ok: false, reason: "完整性探测大小配置无效" };
  }

  const offsets = [0, Math.floor(size / 2), size - 1].filter((value, index, values) => values.indexOf(value) === index);
  for (const [index, offset] of offsets.entries()) {
    if (index + 1 > maxProbeBytes) break;
    const result = await probeRange(fetcher, url, offset, size, timeoutMs, expectVideo, options.signal);
    if (!result.ok) return result;
  }
  return { ok: true, size };
}

interface CaptchaToken {
  value: string;
  expiresAt: number;
}

function buildQuery(params: Record<string, string>): string {
  return new URLSearchParams(params).toString();
}

export class PikPakClient {
  private readonly deviceValue: string;
  private readonly fetcher: PikPakFetch;
  private readonly now: () => number;
  private readonly sleep: (milliseconds: number) => Promise<void>;
  private readonly credentialsProvider: () => PikPakCredentials | Promise<PikPakCredentials>;
  private readonly captchaTokens = new Map<string, CaptchaToken>();
  private readonly apiDriveBaseUrls: readonly string[];
  private readonly userBaseUrls: readonly string[];

  constructor(options: PikPakClientOptions) {
    if (!validId(options.deviceId)) throw new PikPakError("PikPak 设备 ID 无效。");
    this.deviceValue = options.deviceId;
    const request: PikPakFetch = options.fetch ?? ((input, init) => fetch(input, init));
    const signal = options.signal;
    this.fetcher = signal ? (input, init) => {
      signal.throwIfAborted();
      return request(input, { ...init, signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal });
    } : request;
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
    this.credentialsProvider = options.credentialsProvider ?? (() => ({}));
    this.apiDriveBaseUrls = baseUrls(options.apiDriveBaseUrl, API_DRIVE_BASES);
    this.userBaseUrls = baseUrls(options.userBaseUrl, USER_BASES);
  }

  private async credentials(): Promise<PikPakCredentials> {
    return this.credentialsProvider() ?? {};
  }

  private captchaKey(action: string, accessToken: string): string {
    return `${action}|${accessToken.slice(0, 12)}`;
  }

  private async refreshCaptcha(action: string, accessToken: string, userId: string): Promise<string> {
    const timestamp = this.now();
    let response: Response | undefined;
    let networkError: unknown;
    for (const baseUrl of this.userBaseUrls) {
      try {
        response = await this.fetcher(`${baseUrl}/v1/shield/captcha/init?client_id=${CLIENT_ID}`, {
          method: "POST",
          signal: AbortSignal.timeout(15_000),
          headers: {
            "Accept": "application/json",
            "Content-Type": "application/json",
            "X-Client-ID": CLIENT_ID,
            "X-Device-ID": this.deviceValue,
            ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
          },
          body: JSON.stringify({
            action,
            captcha_token: "",
            client_id: CLIENT_ID,
            device_id: this.deviceValue,
            meta: {
              captcha_sign: pikPakCaptchaSign(this.deviceValue, timestamp),
              client_version: CLIENT_VERSION,
              package_name: PACKAGE_NAME,
              timestamp: String(timestamp),
              user_id: userId,
            },
            redirect_uri: "xlaccsdk01://xbase.cloud/callback?state=harbor",
          }),
        });
        if (response.status < 500) break;
      } catch (error) {
        networkError = error;
        if (error instanceof DOMException && error.name === "TimeoutError") throw new PikPakError("PikPak 连接超时，请重试。");
        if (!isNetworkError(error)) throw error;
      }
    }
    if (response === undefined) throw new PikPakError("无法连接 PikPak 用户接口。");
    const data = await this.parseJson(response, "POST:/v1/shield/captcha/init");
    const token = requiredString(data.captcha_token);
    if (!token) throw new PikPakError("PikPak 未返回 captcha token。", { status: response.status });
    const expires = Number(data.expires_in);
    const ttl = Number.isFinite(expires) && expires > 0 ? Math.min(expires, 1800) : 1800;
    this.captchaTokens.set(this.captchaKey(action, accessToken), {
      value: token,
      expiresAt: this.now() + ttl * 1000,
    });
    return token;
  }

  private async captchaToken(action: string, accessToken: string, userId: string): Promise<string> {
    const key = this.captchaKey(action, accessToken);
    const cached = this.captchaTokens.get(key);
    if (cached && cached.expiresAt > this.now() + 30_000) return cached.value;
    return this.refreshCaptcha(action, accessToken, userId);
  }

  private async parseJson(response: Response, action: string): Promise<JsonRecord> {
    let value: unknown;
    try {
      value = await response.json();
    } catch (error) {
      if (error instanceof DOMException && (error.name === "TimeoutError" || error.name === "AbortError")) {
        throw new PikPakError("PikPak 响应中断或超时，请重试。");
      }
      throw new PikPakError(`PikPak 接口返回非 JSON（HTTP ${response.status}）。`, { status: response.status });
    }
    if (!isRecord(value)) {
      throw new PikPakError(`PikPak 接口返回无效 JSON（HTTP ${response.status}）。`, { status: response.status });
    }
    const errorCode = value.error_code;
    const hasErrorCode = errorCode !== undefined
      && errorCode !== null
      && errorCode !== 0
      && errorCode !== "0";
    if (!response.ok || hasErrorCode) {
      throw new PikPakError(pikPakErrorMessage(value, response.status), {
        status: response.status,
        code: errorCode as number | string | undefined,
      });
    }
    void action;
    return value;
  }

  private async request(
    method: "GET" | "POST",
    path: string,
    params: Record<string, string>,
    body?: unknown,
  ): Promise<JsonRecord> {
    const action = `${method}:${path}`;
    const send = async (captchaTokenValue: string, baseUrl: string) => this.fetcher(`${baseUrl}${path}?${buildQuery(params)}`, {
      method,
      ...(method === "GET" ? { signal: AbortSignal.timeout(20_000) } : {}),
      headers: {
        "Accept": "application/json",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        "X-Client-ID": CLIENT_ID,
        "X-Device-ID": this.deviceValue,
        "X-Captcha-Token": captchaTokenValue,
        ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

    const credentials = await this.credentials();
    const accessToken = requiredString(credentials.accessToken);
    const userId = requiredString(credentials.userId);
    let token = await this.captchaToken(action, accessToken, userId);
    let response: Response | undefined;
    for (const baseUrl of this.apiDriveBaseUrls) {
      try {
        response = await send(token, baseUrl);
        if (response.status < 500) break;
      } catch (error) {
        if (error instanceof DOMException && error.name === "TimeoutError") throw new PikPakError("PikPak 目录或文件信息请求超时，请重试。");
        if (!isNetworkError(error)) throw error;
      }
    }
    if (response === undefined) throw new PikPakError("无法连接 PikPak 网盘接口。");
    try {
      return await this.parseJson(response, action);
    } catch (error) {
      if (!(error instanceof PikPakError) || error.code !== 9) throw error;
    }

    this.captchaTokens.delete(this.captchaKey(action, accessToken));
    token = await this.refreshCaptcha(action, accessToken, userId);
    response = undefined;
    for (const baseUrl of this.apiDriveBaseUrls) {
      try {
        response = await send(token, baseUrl);
        if (response.status < 500) break;
      } catch (error) {
        if (error instanceof DOMException && error.name === "TimeoutError") throw new PikPakError("PikPak 目录或文件信息请求超时，请重试。");
        if (!isNetworkError(error)) throw error;
      }
    }
    if (response === undefined) throw new PikPakError("无法连接 PikPak 网盘接口。");
    return this.parseJson(response, action);
  }

  get deviceId(): string {
    return this.deviceValue;
  }

  async getShareInfo({ shareId, passCode = "" }: { shareId: string; passCode?: string }): Promise<PikPakShareInfo> {
    if (!validId(shareId)) throw new PikPakError("PikPak 分享 ID 无效。");
    return this.request("GET", "/drive/v1/share", {
      share_id: shareId,
      pass_code: passCode,
      thumbnail_size: "SIZE_LARGE",
      limit: "100",
    });
  }

  async listFolder({ shareId, passCodeToken, parentId = "", pageToken = "" }: {
    shareId: string;
    passCodeToken: string;
    parentId?: string;
    pageToken?: string;
  }): Promise<PikPakFolderPage> {
    if (!validId(shareId) || !validOptionalToken(passCodeToken)) {
      throw new PikPakError("PikPak 分享 ID 或提取码令牌无效。");
    }
    if (parentId !== "" && !validId(parentId)) throw new PikPakError("PikPak 目录 ID 无效。");
    const params: Record<string, string> = {
      share_id: shareId,
      pass_code_token: passCodeToken,
      thumbnail_size: "SIZE_LARGE",
      with_audit: "true",
      limit: "100",
      filters: '{"phase":{"eq":"PHASE_TYPE_COMPLETE"},"trashed":{"eq":false}}',
    };
    if (parentId) params.parent_id = parentId;
    if (pageToken) params.page_token = pageToken;
    return normalizePage(await this.request("GET", "/drive/v1/share/detail", params));
  }

  async getShareFileInfo({ shareId, fileId, passCodeToken }: {
    shareId: string;
    fileId: string;
    passCodeToken: string;
  }): Promise<PikPakFileInfo> {
    if (!validId(shareId) || !validId(fileId) || !validOptionalToken(passCodeToken)) {
      throw new PikPakError("PikPak 分享信息参数无效。");
    }
    const info = await this.request("GET", "/drive/v1/share/file_info", {
      share_id: shareId,
      file_id: fileId,
      pass_code_token: passCodeToken,
      with_audit: "true",
      thumbnail_size: "SIZE_LARGE",
    });
    return isRecord(info.file_info) ? info.file_info : info;
  }

  async getOwnFile(fileId: string): Promise<PikPakFileInfo> {
    if (!validId(fileId)) throw new PikPakError("PikPak 网盘文件 ID 无效。");
    return this.request("GET", `/drive/v1/files/${encodeURIComponent(fileId)}`, {
      _magic: "2021",
      usage: "FETCH",
      thumbnail_size: "SIZE_LARGE",
    });
  }

  async restoreFiles(options: RestorePikPakFilesOptions): Promise<Record<string, string>> {
    const { shareId, passCodeToken, fileIds, ancestorIds = [] } = options;
    if (!validId(shareId) || !validOptionalToken(passCodeToken) || fileIds.length === 0 || !fileIds.every(validId)) {
      throw new PikPakError("PikPak 转存参数无效。");
    }
    const response = await this.request("POST", "/drive/v1/share/restore", {}, {
      share_id: shareId,
      pass_code_token: passCodeToken,
      file_ids: fileIds,
      ...(ancestorIds.length > 0 ? { ancestor_ids: ancestorIds } : {}),
      params: { trace_file_ids: fileIds.join(",") },
    });
    if (response.restore_status === "RESTORE_COMPLETE") {
      const direct = extractTraceFileIds(response.params);
      return direct;
    }
    const taskId = requiredString(response.restore_task_id)
      || requiredString(response.task_id)
      || requiredString(response.id);
    if (!taskId) throw new PikPakError("PikPak 转存未返回任务 ID。");
    return this.waitForRestoreTask(taskId, options.maxPolls ?? 60, options.pollIntervalMs ?? 1000);
  }

  async waitForRestoreTask(taskId: string, maxPolls = 60, pollIntervalMs = 1000): Promise<Record<string, string>> {
    if (!validId(taskId)) throw new PikPakError("PikPak 任务 ID 无效。");
    for (let attempt = 0; attempt < maxPolls; attempt += 1) {
      const task = await this.request("GET", `/drive/v1/tasks/${encodeURIComponent(taskId)}`, {});
      const params = isRecord(task.params) ? task.params : {};
      const phase = requiredString(task.phase);
      const failedPhase = /(?:FAILED|ERROR|CANCELLED|CANCELED|ABORTED)/i.test(phase);
      if (failedPhase || requiredString(params.error_detail)) {
        throw new PikPakError(`PikPak 转存失败：${requiredString(task.message) || requiredString(params.error_detail) || task.phase}`);
      }
      if (phase === "PHASE_TYPE_COMPLETE") {
        const traceIds = extractTraceFileIds(params);
        return traceIds;
      }
      await this.sleep(pollIntervalMs);
    }
    throw new PikPakError(`PikPak 转存超时（任务 ${taskId}）。`);
  }

  async listDrive({ parentId = "", pageToken = "" }: { parentId?: string; pageToken?: string }): Promise<DrivePage> {
    const params: Record<string, string> = {
      limit: "200",
      thumbnail_size: "SIZE_MEDIUM",
      with_audit: "true",
    };
    if (parentId) params.parent_id = parentId;
    if (pageToken) params.page_token = pageToken;
    return normalizePage(await this.request("GET", "/drive/v1/files", params));
  }

  async createFolder(name: string, parentId?: string): Promise<PikPakEntry> {
    if (typeof name !== "string" || name.length === 0 || name.length > 512) {
      throw new PikPakError("PikPak 目录名称无效。");
    }
    return normalizeEntry(await this.request("POST", "/drive/v1/files", {}, {
      kind: "drive#folder",
      name,
      ...(parentId ? { parent_id: parentId } : {}),
    }));
  }

  async moveFiles(fileIds: string[], parentId: string): Promise<void> {
    if (fileIds.length === 0 || !fileIds.every(validId) || !validId(parentId)) {
      throw new PikPakError("PikPak 移动文件参数无效。");
    }
    await this.request("POST", "/drive/v1/files:batchMove", {}, {
      ids: fileIds,
      to: { parent_id: parentId },
    });
  }
}

function pikPakErrorMessage(value: JsonRecord, status: number): string {
  const code = value.error_code as number | string | undefined;
  const description = requiredString(value.error_description) || requiredString(value.error);
  if (code === 9) return `PikPak 验证码令牌失效（HTTP ${status}）。`;
  if (code === 4126 || code === 4122 || code === 16) return `PikPak 登录状态失效：${description || String(code)}`;
  if (status === 401) return `PikPak 需要登录或登录状态失效（HTTP ${status}）。`;
  if (status === 429) return `PikPak 请求过于频繁，请稍后重试（HTTP ${status}）。`;
  return `PikPak 接口失败：${description || requiredString(value.error_code) || `HTTP ${status}`}`;
}

function parseTraceFileIds(value: unknown): Record<string, string> {
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
    );
  }
  if (typeof value === "string" && value.length > 0) {
    try {
      return parseTraceFileIds(JSON.parse(value));
    } catch {
      return {};
    }
  }
  return {};
}

function extractTraceFileIds(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {};
  const trace = value.trace_file_ids;
  if (isRecord(trace)) return parseTraceFileIds(trace);
  if (typeof trace === "string" && trace.length > 0) return parseTraceFileIds(trace);
  return {};
}

export async function collectPikPakShareFiles(
  client: PikPakClient,
  options: CollectPikPakShareFilesOptions,
): Promise<PikPakShareFile[]> {
  const maxDepth = options.maxDepth ?? 32;
  const maxPages = options.maxPages ?? 10000;
  if (maxDepth < 1 || maxPages < 1) throw new PikPakError("PikPak 目录遍历限制必须大于 0。");
  const output: PikPakShareFile[] = [];
  const visitedParents = new Set<string>();

  async function walk(parentId: string, basePath: string, ancestors: string[], depth: number): Promise<void> {
    if (depth > maxDepth) throw new PikPakError("PikPak 分享目录层级过深。");
    const parentKey = parentId === "" ? "root" : parentId;
    if (visitedParents.has(parentKey)) throw new PikPakError("PikPak 分享目录存在循环引用。");
    visitedParents.add(parentKey);
    let pageToken = "";
    const seenPageTokens = new Set<string>();
    let pages = 0;
    for (;;) {
      pages += 1;
      if (pages > maxPages) throw new PikPakError("PikPak 分享目录分页过多。");
      const page = await client.listFolder({
        shareId: options.shareId,
        passCodeToken: options.passCodeToken,
        parentId,
        pageToken,
      });
      const folders: PikPakEntry[] = [];
      for (const entry of page.files) {
        if (isPikPakFolder(entry)) {
          folders.push(entry);
        } else {
          output.push({ ...entry, relativePath: joinPath(basePath, entry.name), ancestorIds: ancestors });
        }
      }
      pageToken = page.next_page_token ?? "";
      if (seenPageTokens.has(pageToken)) throw new PikPakError("PikPak 分享目录分页出现循环。");
      seenPageTokens.add(pageToken);
      for (const folder of folders) {
        await walk(folder.id, joinPath(basePath, folder.name), [...ancestors, folder.id], depth + 1);
      }
      if (!pageToken) break;
    }
  }

  await walk(options.parentId ?? "", options.basePath ?? "", [], 1);
  return output;
}

function joinPath(basePath: string, name: string): string {
  const safeName = name.replace(/[\u0000-\u001f]/g, "").replace(/^\.+$/, "_");
  return basePath ? `${basePath}/${safeName}` : safeName;
}
