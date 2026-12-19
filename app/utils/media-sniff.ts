/**
 * 媒体资源嗅探纯函数（无 chrome / wxt / DOM 依赖；仅依赖纯规则模块）。
 *
 * 设计为可在两处复用：
 *   1. MAIN world 页面钩子 page/hooks.ts（读页面响应体判定清单 / 深扫 JSON 内嵌媒体 URL）
 *   2. bun 单元测试（零浏览器依赖，可直接 import 测试）
 *
 * 归属（License）：
 *   - `scanForMediaUrls` 的「字段级媒体 URL 判定」思路移植自 cat-catch（GPL-3.0）
 *     catch-script/search.js:59-131 (findMedia)；其递归控制（深度 / 节点数 / 字符串长度三重预算）
 *     为 FluxDown 重写，cat-catch 原版仅有深度守卫、无宽度 / 长度预算。
 *   - 其余函数为 FluxDown 自研，检测思路受 cat-catch 启发，不含 cat-catch 代码。
 *   - cat-catch: https://github.com/xifangczy/cat-catch （GPL-3.0）
 *   本文件随 FluxDown 以 AGPL-3.0 分发。
 */

import { compileBundled } from "@/rules/engine";
import { isStreamingUrl, type ResourceType } from "./resource-types";

/**
 * 仅随包规则的分类器（无 MIME，与页面上下文无关）；调用方可传入用户实际生效的 classifier 取代。
 *
 * 扫描器的职责是找出所有可下载资源，是否展示图片由调用方按 `sniffImages` 设置过滤，
 * 因此这里必须启用图片规则（否则 X 的 `pbs.twimg.com/media/...` 无扩展名地址会被判成 other）。
 */
const bundledClassify = (url: string): ResourceType =>
  compileBundled({ sniffImages: true }).classify(url);

/** 仅 http(s)：挡 blob: / data: / 页面 URL 被上报（引擎无法 fetch 非 http 资源）。 */
export function isHttpUrl(url: string): boolean {
  return url.startsWith("http://") || url.startsWith("https://");
}

/**
 * 明确无需嗅探响应体的 Content-Type（图片 / 字体 / 样式 / 脚本）。
 * 用于响应体嗅探的前置闸门，省成本 + 降噪。
 */
export function isSkippableCt(ct: string): boolean {
  const lower = ct.toLowerCase();
  return (
    lower.startsWith("image/") ||
    lower.startsWith("font/") ||
    lower.startsWith("text/css") ||
    lower.startsWith("text/javascript") ||
    lower.startsWith("application/javascript") ||
    lower.startsWith("application/x-javascript")
  );
}

/**
 * 判断响应体前缀是否为 HLS / DASH 清单。
 *
 * HLS 规范要求 `#EXTM3U` 为文件首行 → 用严格前缀判定（比全串扫描更快也更符合规范）。
 * DASH MPD 有 XML 序言（`<?xml ...?>`）→ 用有界（前 300 字符）`<MPD` includes 判定。
 *
 * @param text 响应体（或其前缀切片）
 * @returns 命中的清单哨兵字符串（下游 mapFetchEventType 映射为 ResourceType:"stream"），否则 null
 */
export function sniffManifestMagic(
  text: string,
): "hls-manifest" | "dash-manifest" | null {
  if (!text) return null;
  const head = text.trimStart();
  if (head.slice(0, 7).toUpperCase() === "#EXTM3U") return "hls-manifest";
  if (head.slice(0, 300).toUpperCase().includes("<MPD")) return "dash-manifest";
  return null;
}

/** 响应体是否像 JSON（据此决定是否 JSON.parse 后深扫内嵌媒体 URL）。 */
export function looksLikeJson(contentType: string, text: string): boolean {
  if (contentType && contentType.toLowerCase().includes("json")) return true;
  const first = text.trimStart()[0];
  return first === "{" || first === "[";
}

/** 递归深扫预算 —— cat-catch 原版仅有深度守卫，此处补齐宽度 / 长度预算防扁平大数组 / 大字段炸开销。 */
const MAX_SCAN_DEPTH = 20; // 沿用 cat-catch search.js:98 已验证常量
const MAX_SCAN_NODES = 20000; // 节点访问上限（宽度守卫，cat-catch 无；结果数另有 500 上限）
const MAX_STRING_LEN = 4096; // 超长字符串跳过语义判定（内联 base64 / HTML / bundle）
const MAX_SNIFF_RESULTS = 500;
/** 分窗扫描：长 JSON / 内联状态不只看开头，按重叠窗口扫完全部内容。 */
const SNIFF_WINDOW_CHARS = 2 * 1024 * 1024;
const SNIFF_WINDOW_OVERLAP = 64 * 1024;
const MAX_SNIFF_CHARS = 32 * 1024 * 1024;
const MAX_TEXT_SCAN_LEN = 2 * 1024 * 1024;
/** 内联状态脚本（SSR / Next / Nuxt / X 初始状态）允许解析与文本扫描的更大上限。 */
const MAX_INLINE_PARSE_LEN = 4 * 1024 * 1024;

/** 一个绝对 URL 是否指向可下载媒体：清单（.m3u8/.mpd/manifest/playlist）或规则可识别的扩展名（排除 image/other）。 */
function isMediaUrl(absUrl: string, classify: (url: string) => ResourceType): boolean {
  if (isStreamingUrl(absUrl)) return true;
  const type = classify(absUrl);
  return type !== "other" && type !== "image";
}

/** 可信的 JSON 资源：媒体、清单、文档、压缩包、图片、安装包、字幕、种子；仍排除无法分类的 other。 */
function isSniffableResource(absUrl: string, classify: (url: string) => ResourceType): boolean {
  if (isStreamingUrl(absUrl)) return true;
  return classify(absUrl) !== "other";
}

function scanParsedUrls(
  root: unknown,
  baseUrl: string,
  classify: (url: string) => ResourceType,
  accept: (url: string, classify: (url: string) => ResourceType) => boolean,
): string[] {
  const found = new Set<string>();
  let nodes = 0;

  const visit = (value: unknown, depth: number): void => {
    if (depth > MAX_SCAN_DEPTH || found.size >= MAX_SNIFF_RESULTS) return;
    if (++nodes > MAX_SCAN_NODES) return;

    if (typeof value === "string") {
      if (value.length > MAX_STRING_LEN) return;
      // 不含路径分隔符的裸文件名/字符串不解析成 sibling URL，避免捏造不存在的地址。
      if (!value.includes("/")) return;
      try {
        const abs = new URL(value, baseUrl).href;
        if (isHttpUrl(abs) && accept(abs, classify)) found.add(abs);
      } catch {
        /* 非 URL 字符串，忽略 */
      }
      return;
    }

    if (Array.isArray(value)) {
      for (const item of value) {
        if (nodes > MAX_SCAN_NODES || found.size >= MAX_SNIFF_RESULTS) return;
        visit(item, depth + 1);
      }
      return;
    }

    if (value && typeof value === "object") {
      for (const key in value as Record<string, unknown>) {
        if (nodes > MAX_SCAN_NODES || found.size >= MAX_SNIFF_RESULTS) return;
        visit((value as Record<string, unknown>)[key], depth + 1);
      }
    }
  };

  try {
    visit(root, 0);
  } catch {
    /* 深扫异常绝不冒泡 */
  }
  return Array.from(found);
}

/**
 * 递归扫描已解析的 JSON 对象，提取内嵌的媒体 URL（相对 URL 用 baseUrl 绝对化 + 去重）。
 *
 * 三重预算：深度 ≤ MAX_SCAN_DEPTH、节点访问 ≤ MAX_SCAN_NODES、字符串 > MAX_STRING_LEN 直接跳过。
 * 全函数 + 每个 `new URL` 均包 try/catch，异常绝不冒泡（不干扰页面）。
 * 绝不附带任何凭证：只返回 URL 字符串；cookies/headers 一律留给下载时按目标 URL 现查
 * （延续 background 现状「检测时不挂凭证」，杜绝跨域凭证泄露）。
 *
 * @param root     JSON.parse 的结果（或 responseType==="json" 的 xhr.response）
 * @param baseUrl  该响应的绝对 URL（用于解析内嵌相对路径）
 * @param classify 类型判定；页面上下文传入用户实际生效的 classifier，缺省仅随包规则
 * @returns 去重后的绝对媒体 URL 列表
 */
export function scanForMediaUrls(
  root: unknown,
  baseUrl: string,
  classify: (url: string) => ResourceType = bundledClassify,
): string[] {
  return scanParsedUrls(root, baseUrl, classify, isMediaUrl);
}

/**
 * 扫描已解析 JSON 中所有「可信可下载资源」。
 *
 * 与 {@link scanForMediaUrls} 的区别是包含图片、PDF、压缩包等完整文件，供“不打开条目也能下载”
 * 的列表/API 嗅探使用。无法归类为已知资源类型的普通字符串仍排除，避免推荐流字段名称等假地址爆发。
 */
export function scanForSniffUrls(
  root: unknown,
  baseUrl: string,
  classify: (url: string) => ResourceType = bundledClassify,
): string[] {
  return scanParsedUrls(root, baseUrl, classify, isSniffableResource);
}

/**
 * 对可能被截断的 JSON / 内联脚本文本做有界 URL 提取。
 *
 * X 等站点的响应会把 `/`、`&`、`?`、`=` 转成 `\u002F` 等 JSON 转义。先还原常见转义，
 * 再只接受带明确路径的绝对 http(s) 资源 URL。它不解析整段 JSON，因此响应超过读体预算、
 * 只读到前半截时仍能拿到已经出现的媒体地址。
 */
export function scanTextForSniffUrls(
  text: string,
  baseUrl: string,
  classify: (url: string) => ResourceType = bundledClassify,
  maxLength: number = MAX_SNIFF_CHARS,
): string[] {
  if (!text) return [];
  const found = new Set<string>();
  const limit = Math.min(text.length, maxLength);
  for (let start = 0; start < limit && found.size < MAX_SNIFF_RESULTS; start += SNIFF_WINDOW_CHARS - SNIFF_WINDOW_OVERLAP) {
    const end = Math.min(limit, start + SNIFF_WINDOW_CHARS);
    let window = text.slice(start, end);
    // 窗口边界可能切在 URL 中间：退到最近的引号 / 空白边界，避免上报半截地址。
    if (end < text.length) {
      const cut = Math.max(
        window.lastIndexOf('"'),
        window.lastIndexOf("'"),
        window.lastIndexOf(" "),
        window.lastIndexOf("\n"),
        window.lastIndexOf("\t"),
      );
      if (cut > SNIFF_WINDOW_CHARS / 2) window = window.slice(0, cut);
    }
    const decoded = window.replace(
      /\\(?:u002[fF]|\/)|\\u0026|\\u003[dD]|\\u003[fF]/g,
      (escape) => {
        switch (escape) {
          case "\\/":
          case "\\u002F":
          case "\\u002f":
            return "/";
          case "\\u0026":
            return "&";
          case "\\u003D":
          case "\\u003d":
            return "=";
          case "\\u003F":
          case "\\u003f":
            return "?";
          default:
            return escape;
        }
      },
    );

    for (const match of decoded.matchAll(/https?:\/\/[^\s"'<>\\]+/gi)) {
      const candidate = match[0].replace(/[),.;\]}]+$/g, "");
      try {
        const abs = new URL(candidate, baseUrl).href;
        if (isHttpUrl(abs) && acceptTextUrl(abs, classify)) found.add(abs);
      } catch {
        /* 文本里的不完整 URL，忽略 */
      }
      if (found.size >= MAX_SNIFF_RESULTS) break;
    }
    if (end >= limit) break;
  }
  return Array.from(found);
}

/**
 * 扫描页面内联脚本里的完整可下载资源（图片原图、视频 / 清单、PDF、压缩包等）。
 *
 * JSON 脚本先尝试结构化解析；截断 / 转义 / 普通 JS 初始状态退回有界文本提取。
 * 输入长度设有上限，调用方应按脚本内容签名去重，避免重复扫描。
 */
export function scanInlineScriptUrls(
  text: string,
  scriptType: string,
  baseUrl: string,
  classify: (url: string) => ResourceType = bundledClassify,
): string[] {
  if (!text) return [];
  const jsonType = /\b(?:ld\+)?json\b/i.test(scriptType);
  if (jsonType && text.length <= MAX_INLINE_PARSE_LEN) {
    try {
      return scanForSniffUrls(JSON.parse(text), baseUrl, classify);
    } catch {
      /* 伪 JSON / HTML 注释包裹的 JSON：退回文本提取 */
    }
  }
  return scanTextForSniffUrls(text, baseUrl, classify, MAX_SNIFF_CHARS);
}

function acceptTextUrl(absUrl: string, classify: (url: string) => ResourceType): boolean {
  if (isStreamingUrl(absUrl)) return true;
  if (!absUrl.includes("/")) return false;
  return classify(absUrl) !== "other";
}
