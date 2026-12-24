import type { Browser } from "wxt/browser";
import type { PikPakDirectoryPage, PikPakListMessage, PikPakPageResult } from "@/background/protocol";

/** 每次打开、刷新或进入目录只允许一个活动读取。连续收到非空页面才延长等待。 */
export function readDirectory(
  port: Browser.runtime.Port,
  folderId: string | undefined,
  publish: (page: PikPakDirectoryPage) => void,
  finish: (result: PikPakPageResult) => void,
  idleMs = 25_000,
): () => void {
  let closed = false;
  let received = false;
  let timer: ReturnType<typeof setTimeout>;
  const close = (result?: PikPakPageResult) => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    port.onMessage.removeListener(onMessage);
    port.onDisconnect.removeListener(onDisconnect);
    try { port.disconnect(); } catch { /* 扩展重载 */ }
    if (result) finish(result);
  };
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => close({ ok: false, error: "PikPak 目录读取超时，请检查网络后重试。" }), idleMs);
  };
  const onDisconnect = () => close({ ok: false, error: "目录连接已断开，请重试或刷新分享页。" });
  const onMessage = (message: PikPakListMessage) => {
    if (closed) return;
    if (message.type === "end") {
      close(message.result.ok && !received ? { ok: false, error: "未收到目录数据，请重试。" } : message.result);
      return;
    }
    if (message.type !== "page") return;
    received = true;
    if (message.page.items.length) arm();
    publish(message.page);
  };
  port.onDisconnect.addListener(onDisconnect);
  port.onMessage.addListener(onMessage);
  arm();
  try { port.postMessage({ folderId }); } catch { onDisconnect(); }
  return () => close();
}
