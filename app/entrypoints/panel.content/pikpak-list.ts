import type { Browser } from "wxt/browser";
import type { PikPakDirectoryPage, PikPakListMessage, PikPakPageResult } from "@/background/protocol";

// 同一端口无法区分重复首包和匿名失败后的登录重读。中止本流，只有新端口能重新开始。
export const DIRECTORY_MISMATCH = "PikPak 目录分页不一致，请刷新目录。";
export function acceptsPage(page: PikPakDirectoryPage, received: string | undefined, requested?: string): boolean {
  const expected = received ?? requested;
  return page.first === (received === undefined) && typeof page.folderId === "string" &&
    (expected === undefined || page.folderId === expected);
}

/** 每次打开、刷新或进入目录只允许一个活动读取。连续收到非空页面才延长等待。 */
export function readDirectory(
  port: Browser.runtime.Port,
  folderId: string | undefined,
  publish: (page: PikPakDirectoryPage) => void,
  finish: (result: PikPakPageResult) => void,
  idleMs = 25_000,
): () => void {
  let closed = false;
  let receivedFolder: string | undefined;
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
  const mismatch = () => close({ ok: false, error: DIRECTORY_MISMATCH });
  const onMessage = (message: PikPakListMessage) => {
    if (closed) return;
    if (message.type === "end") {
      const { result } = message;
      if (result.ok && receivedFolder === undefined) return close({ ok: false, error: "未收到目录数据，请重试。" });
      if (result.ok && result.folderId !== undefined && result.folderId !== receivedFolder) return mismatch();
      return close(result);
    }
    if (message.type !== "page") return;
    const { page } = message;
    if (!acceptsPage(page, receivedFolder, folderId)) return mismatch();
    receivedFolder = page.folderId;
    if (page.items.length) arm();
    publish(page);
  };
  port.onDisconnect.addListener(onDisconnect);
  port.onMessage.addListener(onMessage);
  arm();
  try { port.postMessage({ folderId }); } catch { onDisconnect(); }
  return () => close();
}
