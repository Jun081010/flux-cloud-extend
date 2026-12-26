/** 只检查当前一跳的响应证据，不读取设置、规则或缓存。 */
import type { Browser } from "wxt/browser";
import { readDispositionHeader, type DispositionHeader } from "@/utils/filename";
import { isFragmentMediaUrl } from "@/utils/media-candidates";
import { isReplayableUrl } from "@/utils/download-source";

type ResponseInput = Pick<Browser.webRequest.OnHeadersReceivedDetails,
  "url" | "method" | "statusCode" | "responseHeaders">;

type SniffResponse =
  | { ok: false; reason: "status" | "request" | "headers" | "body" | "length" | "range" }
  | {
      ok: true;
      contentType: string;
      /** 整个实体的字节数，-1 表示未知。 */
      contentLength: number;
      disposition?: DispositionHeader;
      isAttachment: boolean;
      /** 普通 XML 只有被规则识别成清单时才能入库。 */
      requiresStreamRule: boolean;
      /** 规则按小写头名匹配原值，不用于重放请求。 */
      headers: Record<string, string>;
    };

/** 浏览器可能把多行声明折叠到一行。引号内的逗号属于文件名。 */
function hasJoinedDisposition(text: string): boolean {
  if (!text.includes(",")) return false;
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    if (quoted && text[i] === "\\") i++;
    else if (text[i] === '"') quoted = !quoted;
    else if (!quoted && text[i] === "," && /^\s*(?:inline|attachment)\s*(?:;|,|$)/i.test(text.slice(i + 1))) {
      return true;
    }
  }
  return false;
}

/** 只接受单段 bytes。多段响应的各段范围在正文里，仅凭响应头无法验证。 */
function rangeTotal(range: string, partLength: number): number | null {
  const match = /^bytes[ \t]+(\d+)-(\d+)\/(\d+|\*)$/i.exec(range.trim());
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end) return null;
  if (partLength !== -1 && partLength !== end - start + 1) return null;
  if (match[3] === "*") return -1;
  const total = Number(match[3]);
  return Number.isSafeInteger(total) && end < total ? total : null;
}

export function normalizeSniffResponse(
  { url, method, statusCode, responseHeaders }: ResponseInput,
  isFirefox: boolean,
): SniffResponse {
  // 只处理能代表目标实体的成功响应，跳过 202 受理回执、204/205、重定向与错误等。
  if (![200, 201, 203, 206].includes(statusCode)) return { ok: false, reason: "status" };
  if (method === "HEAD" || method === "OPTIONS" || !isReplayableUrl(url)) {
    return { ok: false, reason: "request" };
  }
  if (!responseHeaders) return { ok: false, reason: "headers" };

  const headers: Record<string, string> = Object.create(null);
  let contentType = "";
  let length = -1;
  let range: string | undefined;
  let disposition: DispositionHeader | undefined;
  for (const h of responseHeaders) {
    const name = h.name.toLowerCase();
    if (h.value) headers[name] = h.value;
    if (name === "content-type") {
      const mime = h.value?.split(";", 1)[0].trim().toLowerCase();
      if (!mime || mime.includes(",") || (contentType && contentType !== mime)) {
        return { ok: false, reason: "headers" };
      }
      contentType = mime;
    } else if (name === "content-length") {
      // 重复或合并的 Content-Length 只有在所有十进制值一致时才可信。
      for (const field of (h.value ?? "").split(",")) {
        const digits = field.trim();
        const n = Number(digits);
        if (!/^\d+$/.test(digits) || !Number.isSafeInteger(n) || n === 0 || (length !== -1 && length !== n)) {
          return { ok: false, reason: "length" };
        }
        length = n;
      }
    } else if (name === "content-range" && statusCode === 206) {
      if (range !== undefined) return { ok: false, reason: "range" };
      range = h.value ?? "";
    } else if (name === "content-disposition") {
      const next = readDispositionHeader(
        { value: h.value, binaryValue: h.binaryValue ? new Uint8Array(h.binaryValue) : undefined },
        isFirefox,
      );
      // 附件意图、文件名和字节解码均不能由响应头排列顺序决定。
      if (!next || hasJoinedDisposition(next.text) ||
          (disposition && (next.text !== disposition.text || next.byteCarrier !== disposition.byteCarrier))) {
        return { ok: false, reason: "headers" };
      }
      disposition = next;
    } else if (name === "x-xos-err-desc" && h.value?.trim() && h.value.trim() !== "0") {
      // 与网盘原件校验一致，HTTP 成功也可能携带显式错误。
      return { ok: false, reason: "body" };
    }
  }

  const isAttachment = /^\s*attachment\s*(?:;|$)/i.test(disposition?.text ?? "");
  // 网页和显式错误优先于文件后缀、站点规则和附件声明。普通 JSON、XML 可以是下载导出。
  const json = contentType === "application/json" || contentType === "text/json" || contentType.endsWith("+json");
  const requiresStreamRule = !isAttachment && (contentType === "application/xml" || contentType === "text/xml");
  if (
    contentType === "text/html" || contentType === "application/xhtml+xml" ||
    contentType === "application/problem+json" || contentType === "application/problem+xml" ||
    (!isAttachment && json) || (requiresStreamRule && isFragmentMediaUrl(url))
  ) return { ok: false, reason: "body" };

  // 206 的 Content-Length 只用于校验本段；普通 200 不能用无关的 Content-Range 冒充总长。
  if (statusCode === 206) {
    const total = rangeTotal(range ?? "", length);
    if (total === null || contentType === "multipart/byteranges") return { ok: false, reason: "range" };
    length = total;
  }
  return { ok: true, contentType, contentLength: length, disposition, isAttachment, requiresStreamRule, headers };
}
