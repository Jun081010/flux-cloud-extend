/** 悬浮球（拖动 / 贴边吸附 / 位置记忆）+ 资源面板（ResourceList compact）。 */
import type { JSX } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { browser } from "wxt/browser";
import { startJob, progressLabel, receiptLabel } from "./pikpak-job";
import { PIKPAK_JOB_PORT, PIKPAK_LIST_PORT, type CloudPageFile, type PikPakPageRequest, type PikPakPageResult, type TabView } from "@/background/protocol";
import type { PageConfig } from "@/page/bridge";
import { mediaElementKey } from "@/page/media-keys";
import { saveSiteProfile, DEFAULT_SITE_PROFILE } from "@/utils/site-profiles";
import { sendAction } from "@/utils/messaging";
import {
  CLOUD_AUTO_SHARE_STORAGE_KEY,
  cloudAutoShareMatches,
  cloudVendorForPage,
  isCloudSharePageUrl,
  supportsCloudShareAutoDownload,
} from "@/utils/cloud-sites";
import { Icon } from "@/ui/components/Icon";
import { IconButton } from "@/ui/components/IconButton";
import { showToast, ToastHost } from "@/ui/components/Toast";
import { formatBytes } from "@/ui/format";
import { ResourceList } from "@/ui/features/ResourceList";
import { useTabView } from "@/ui/hooks/useTabView";
import { useT } from "@/ui/i18n";
import { useThemeAttr } from "@/ui/theme";
import {
  cloudShareUrl,
  matchPikPakItem,
  resolveDropTargetAt,
  selectDropCandidate,
  type DropTarget,
} from "./drop-target";

import { readDirectory } from "./pikpak-list";
import { CloudFiles } from "./CloudFiles";

const DOT_POS_KEY = "fluxdown_dot_pos";
const DOT_SIZE = 36;
const CORE_SIZE = 14;
const CORE_DRAW_THRESHOLD = 4;
const CORE_RETURN_RADIUS = 28;
const PANEL_H = 460;

type Side = "left" | "right";
type DropFeedback = {
  x: number;
  y: number;
  width: number;
  height: number;
  kind: string;
  target: DropTarget;
};

type PikPakRequestSpec = PikPakPageRequest;

type PikPakOutcome = {
  kind: "info" | "consent" | "denied" | "login" | "incomplete";
  text: string;
} | null;

/**
 * 扩展更新 / 重载后，旧内容脚本的扩展上下文会失效，页面里只剩 DOM。
 * 这类错误统一改成可操作的提示，并提供一键刷新。
 */
const STALE_CONTEXT_PATTERN = /Extension context invalidated|Receiving end does not exist|message port closed|扩展已更新|桥接已失效/i;
/**
 * 下载发送失败时，background 会把底层原因原样放在 message 里（如 port disconnected）。
 * 面板 toast 直接展示这些 message 会让用户看到英文底层错误，这里统一翻成可操作中文。
 * 注意：不确定是否送达的失败不能自动重发，只提示去任务列表确认，避免重复下载。
 */
const DELIVERY_UNCERTAIN_TEXT =
  "下载桥已断开或响应超时，任务是否送达无法确认。为避免重复任务，本次未自动重发；请检查 FluxDown 任务列表后再手动重试。";

function normalizeUserFacingError(value: unknown): string {
  const text = value instanceof Error ? value.message : typeof value === "string" ? value : "";
  if (!text) return "";
  const lower = text.toLowerCase();
  if (
    lower === "port disconnected" ||
    lower === "native_delivery_uncertain_port_disconnected" ||
    lower === "native_delivery_uncertain_timeout" ||
    lower === "native_delivery_uncertain_app_not_running" ||
    /^native_delivery_uncertain_/.test(lower) ||
    lower === "timeout" ||
    lower === "app_not_running"
  ) {
    return DELIVERY_UNCERTAIN_TEXT;
  }
  return normalizeCloudError(text);
}

function normalizeCloudError(value: unknown): string {
  const text = value instanceof Error ? value.message : typeof value === "string" ? value : "";
  if (STALE_CONTEXT_PATTERN.test(text)) return "扩展已更新或重新加载，当前页面里的桥接已失效。请刷新此页面后重试。";
  return text;
}

function isStaleContext(value: unknown): boolean {
  const text = value instanceof Error ? value.message : typeof value === "string" ? value : "";
  return STALE_CONTEXT_PATTERN.test(text);
}

/** 百度分享页：悬浮球直接和 MAIN world 的 baidu-page.js 通信，绕开后台 scripting.executeScript。 */
type BaiduPageResult = {
  ok: boolean;
  items?: CloudPageFile[];
  path?: string[];
  canUp?: boolean;
  url?: string;
  filename?: string;
  size?: number;
  headers?: Record<string, string>;
  error?: string;
};

function baiduPageRequest(op: "list" | "open" | "up" | "download", id?: string): Promise<BaiduPageResult> {
  return new Promise((resolve) => {
    const requestId = `fd-baidu-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    let settled = false;
    const finish = (result: BaiduPageResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      window.removeEventListener("message", onMessage);
      resolve(result);
    };
    const onMessage = (event: MessageEvent) => {
      if (event.source !== window || event.origin !== window.location.origin) return;
      const data = event.data as { __fluxdownBaiduPageResponse?: number; requestId?: string; result?: BaiduPageResult } | null;
      if (!data || data.__fluxdownBaiduPageResponse !== 1 || data.requestId !== requestId) return;
      finish(data.result && typeof data.result === "object" ? data.result : { ok: false, error: "百度页面返回了无效数据" });
    };
    const timeoutMs = op === "download" ? 120_000 : 20_000;
    const timer = setTimeout(() => finish({ ok: false, error: "百度页面响应超时，请刷新页面后重试" }), timeoutMs);
    window.addEventListener("message", onMessage);
    try {
      window.postMessage({ __fluxdownBaiduPageRequest: 1, requestId, op, id }, window.location.origin);
    } catch {
      finish({ ok: false, error: "无法与百度页面通信，请刷新页面后重试" });
    }
  });
}

/** 徽标数 = 候选可见行（variants 数，至少 1）+ 文件数，与 background 的徽标口径一致。 */
function badgeCount(view: TabView | null): number {
  if (!view) return 0;
  let n = view.files.length;
  for (const r of [...view.playing, ...view.otherElements, ...view.unbound]) {
    n += Math.max(r.candidate.variants.length, 1);
  }
  return n;
}

export function PanelApp(props: { host: HTMLElement }): JSX.Element | null {
  const t = useT();
  useThemeAttr(props.host);
  const view = useTabView("sender").value;
  const cloudVendor = cloudVendorForPage(location.href);
  const cloudSharePage = isCloudSharePageUrl(location.href);
  const cloudShareAuto = cloudVendor ? supportsCloudShareAutoDownload(cloudVendor.id) : false;
  const currentShareUrl = cloudSharePage ? cloudShareUrl(location.href) : null;
  const isPikPakPage = cloudVendor?.id === "pikpak";
  const pikpakShare = isPikPakPage && cloudSharePage;
  const cloudBrowsable = (cloudVendor?.id === "pan123" || cloudVendor?.id === "baidu" || isPikPakPage) && cloudSharePage;

  const [config, setConfig] = useState<PageConfig | null>(null);
  const [open, setOpen] = useState(false);
  const [cloudItems, setCloudItems] = useState<CloudPageFile[]>([]);
  const [cloudPath, setCloudPath] = useState<string[]>([]);
  const [cloudCanUp, setCloudCanUp] = useState(false);
  const [cloudLoading, setCloudLoading] = useState(false);
  const [cloudError, setCloudError] = useState<string | null>(null);
  // 失败的是某个文件下载时，错误条上的“重试”必须重跑下载本身；
  // 只重新 list 会让用户以为“登录后仍然失败”（登录态已恢复但下载没重发）。
  const [cloudRetryFile, setCloudRetryFile] = useState<CloudPageFile | null>(null);
  const [cloudBusyId, setCloudBusyId] = useState<string | null>(null);
  const [cloudStale, setCloudStale] = useState(false);
  const [pikpakFolderId, setPikpakFolderId] = useState("");
  const [pikpakParentId, setPikpakParentId] = useState<string | null>(null);
  const [pikpakRecursive, setPikpakRecursive] = useState(true);
  const [pikpakSelected, setPikpakSelected] = useState<string[]>([]);
  const [pikpakDownloading, setPikpakDownloading] = useState(false);
  const [pikpakOutcome, setPikpakOutcome] = useState<PikPakOutcome>(null);
  const [pikpakPending, setPikpakPending] = useState<PikPakRequestSpec | null>(null);
  const [side, setSide] = useState<Side>("right");
  const [y, setY] = useState(() => Math.round(window.innerHeight * 0.4));
  const [dragLeft, setDragLeft] = useState<number | null>(null);
  const [core, setCore] = useState<{ x: number; y: number } | null>(null);
  const [dropFeedback, setDropFeedback] = useState<DropFeedback | null>(null);
  const dotRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const coreRef = useRef<HTMLDivElement>(null);
  const drag = useRef({ active: false, moved: 0, startX: 0, startY: 0, startLeft: 0, startTop: 0, didDrag: false });
  const coreDrag = useRef({
    active: false,
    shift: false,
    moved: 0,
    startX: 0,
    startY: 0,
    x: 0,
    y: 0,
    pinned: false,
    grabDx: CORE_SIZE / 2,
    grabDy: CORE_SIZE / 2,
    lastX: 0,
    lastY: 0,
  });
  const lastCoreRelease = useRef(0);
  const cloudHintShown = useRef(false);
  const cloudLoaded = useRef(false);
  const pikpakBusy = useRef(false);
  const activeJob = useRef<ReturnType<typeof startJob> | null>(null);
  const [jobLabel, setJobLabel] = useState("");
  const [stopping, setStopping] = useState(false);
  const [retryFiles, setRetryFiles] = useState<CloudPageFile[]>([]);
  const stopJob = () => {
    setStopping(true);
    activeJob.current?.stop();
  };
  useEffect(() => {
    const stop = () => activeJob.current?.stop();
    window.addEventListener("pagehide", stop);
    return () => {
      window.removeEventListener("pagehide", stop);
      stop();
    };
  }, []);
  const cancelListing = useRef<(() => void) | null>(null);
  const requestedFolder = useRef<string | undefined>(undefined);
  const [directoryComplete, setDirectoryComplete] = useState(false);
  const [pageCount, setPageCount] = useState(0);
  const [connection, setConnection] = useState<"idle" | "checking" | "connected" | "disconnected">("idle");
  const openManager = async (pane: "tasks" | "diagnostics") => {
    const result = await sendAction({ action: "openManager", pane }).catch(() => null);
    if (!result?.ok) showToast("请从扩展工具栏打开任务或诊断页。", "error");
  };
  const checkConnection = async () => {
    setConnection("checking");
    const status = await Promise.race([
      sendAction<"getHostStatus">({ action: "getHostStatus" }).catch(() => null),
      new Promise<null>(resolve => setTimeout(() => resolve(null), 8000)),
    ]);
    setConnection(status?.connected ? "connected" : "disconnected");
  };
  const pikpakLocation = useRef(location.href);
  const pikpakAutoSent = useRef(false);

  const applyCloudResult = (res: { ok: boolean; items?: CloudPageFile[]; path?: string[]; canUp?: boolean; error?: string } | null) => {
    if (!res?.ok) {
      setCloudError(normalizeCloudError(res?.error) || t("panel.cloudLoadFailed"));
      setCloudStale(isStaleContext(res?.error));
      return false;
    }
    setCloudStale(false);
    setCloudItems(res.items ?? []);
    setCloudPath(res.path ?? []);
    setCloudCanUp(!!res.canUp);
    return true;
  };

  const runCloudAction = async <T,>(task: () => Promise<T>): Promise<T | null> => {
    try {
      return await task();
    } catch (error) {
      const text = normalizeCloudError(error);
      if (text) {
        setCloudError(text);
        setCloudStale(isStaleContext(error));
      }
      return null;
    }
  };

  const loadCloudDir = async (op: "list" | "up"): Promise<void> => {
    if (!cloudBrowsable) return;
    if (isPikPakPage) {
      if (op === "up") goPikPakUp();
      else loadPikPakFolder();
      return;
    }
    setCloudLoading(true);
    setCloudError(null);
    setCloudRetryFile(null);
    const res = await runCloudAction(() => cloudVendor?.id === "baidu"
      ? baiduPageRequest(op)
      : sendAction<"cloudPage">({ action: "cloudPage", op }));
    setCloudLoading(false);
    applyCloudResult(res);
  };

  const openCloudFolder = async (file: CloudPageFile): Promise<void> => {
    if (!cloudBrowsable) return;
    if (isPikPakPage) {
      loadPikPakFolder(file.id);
      return;
    }
    setCloudBusyId(file.id);
    setCloudError(null);
    const res = await runCloudAction(() => cloudVendor?.id === "baidu"
      ? baiduPageRequest("open", file.id)
      : sendAction<"cloudPage">({ action: "cloudPage", op: "open", id: file.id }));
    setCloudBusyId(null);
    applyCloudResult(res);
  };

  const downloadCloudFile = async (file: CloudPageFile): Promise<void> => {
    if (!cloudBrowsable) return;
    if (isPikPakPage) {
      await runPikPakDownload({ op: "download", folderId: pikpakFolderId, ids: [file.id], expected: [file], recursive: false });
      return;
    }
    setCloudBusyId(file.id);
    setCloudError(null);
    setCloudRetryFile(null);
    const baidu = cloudVendor?.id === "baidu";
    const pageRes = await runCloudAction(() => baidu
      ? baiduPageRequest("download", file.id)
      : sendAction<"cloudPage">({ action: "cloudPage", op: "download", id: file.id }));
    setCloudBusyId(null);
    if (!baidu) {
      if (pageRes?.ok) showToast(t("list.sent"), "success");
      else {
        if (pageRes?.error) {
          setCloudError(normalizeCloudError(pageRes.error));
          setCloudStale(isStaleContext(pageRes.error));
        } else {
          setCloudError(t("list.sendFailed"));
        }
        setCloudRetryFile(file);
      }
      return;
    }
    if (!pageRes?.ok || typeof pageRes.url !== "string" || pageRes.url.length === 0) {
      if (pageRes?.error) {
        setCloudError(normalizeCloudError(pageRes.error));
        setCloudStale(isStaleContext(pageRes.error));
      } else {
        setCloudError(t("list.sendFailed"));
      }
      setCloudRetryFile(file);
      return;
    }
    const pageUrl = pageRes.url;
    const send = await runCloudAction(() => sendAction<"cloudDownload">({
      action: "cloudDownload",
      items: [{
        url: pageUrl,
        filename: typeof pageRes.filename === "string" ? pageRes.filename : undefined,
        size: typeof pageRes.size === "number" ? pageRes.size : undefined,
        headers: pageRes.headers && typeof pageRes.headers === "object" ? pageRes.headers : undefined,
        referrer: location.href,
      }],
    }));
    if (send?.ok && send.success && send.failed === 0) showToast(t("list.sent"), "success");
    else if (send && !send.ok) {
      setCloudError(normalizeCloudError(send.error) || t("list.sendFailed"));
      setCloudStale(isStaleContext(send.error));
      setCloudRetryFile(file);
    } else if (send && !send.success) {
      setCloudError(normalizeCloudError(send.message) || t("list.sendFailed"));
      setCloudStale(isStaleContext(send.message));
      setCloudRetryFile(file);
    } else {
      setCloudError(t("list.sendFailed"));
      setCloudRetryFile(file);
    }
  };

  const pikpakPageRequest = async (request: PikPakRequestSpec): Promise<PikPakPageResult | null> => {
    try {
      return await sendAction<"pikpakPage">({ action: "pikpakPage", ...request });
    } catch (error) {
      setCloudError(normalizeCloudError(error) || t("panel.cloudLoadFailed"));
      setCloudStale(isStaleContext(error));
      return null;
    }
  };

  const applyPikPakResult = (result: PikPakPageResult | null): boolean => {
    if (!result) return false;
    setCloudError(result.error ? normalizeCloudError(result.error) : null);
    setCloudStale(isStaleContext(result?.error));
    if (result?.ok) {
      setCloudItems(result.items ?? []);
      setCloudPath(result.path ?? []);
      setCloudCanUp(!!result.canUp);
      setPikpakFolderId(result.folderId ?? "");
      setPikpakParentId(result.parentId ?? null);
      setPikpakSelected([]);
      return true;
    }
    return false;
  };

  const clearPikPakAutoMarker = async (): Promise<void> => {
    const url = new URL(location.href);
    if (url.searchParams.has("fluxdown_auto")) {
      url.searchParams.delete("fluxdown_auto");
      window.history.replaceState(null, "", url.href);
      pikpakLocation.current = location.href;
    }
  };

  const stopListing = () => {
    cancelListing.current?.();
    cancelListing.current = null;
  };

  const loadPikPakFolder = (folderId?: string): void => {
    if (!isPikPakPage) return;
    stopListing();
    const startUrl = location.href;
    requestedFolder.current = folderId;
    setCloudLoading(true);
    setCloudError(null);
    setCloudStale(false);
    setCloudRetryFile(null);
    setCloudItems([]);
    setPikpakSelected([]);
    setDirectoryComplete(false);
    setPageCount(0);
    try {
      const port = browser.runtime.connect({ name: PIKPAK_LIST_PORT });
      cancelListing.current = readDirectory(port, folderId, page => {
        if (startUrl !== location.href) return;
        if (page.first) {
          setCloudPath(page.path);
          setCloudCanUp(!!page.folderId);
          setPikpakFolderId(page.folderId);
          setPikpakParentId(page.parentId);
          setPikpakSelected([]);
        }
        setPageCount(n => page.first ? 1 : n + 1);
        setCloudItems(previous => page.first ? page.items : previous.concat(page.items));
      }, result => {
        if (location.href !== startUrl) return;
        setCloudLoading(false);
        setDirectoryComplete(result.ok);
        if (!result.ok) {
          setCloudError(normalizeCloudError(result.error) || t("panel.cloudLoadFailed"));
          setCloudStale(isStaleContext(result.error));
        }
      });
    } catch (error) {
      setCloudError(normalizeCloudError(error) || t("panel.cloudLoadFailed"));
      setCloudStale(isStaleContext(error));
      setCloudLoading(false);
    }
  };

  const goPikPakUp = (): void => {
    if (!isPikPakPage || !cloudCanUp) return;
    loadPikPakFolder(pikpakParentId ?? "");
  };

  const runPikPakDownload = async (request: PikPakRequestSpec): Promise<PikPakPageResult | null> => {
    if (pikpakBusy.current || pikpakLocation.current !== location.href || pikpakDownloading) {
      showToast(t("float.pikpakBusy"), "info");
      return null;
    }
    const startUrl = location.href;
    pikpakBusy.current = true;
    setPikpakDownloading(true);
    setPikpakOutcome(null);
    setPikpakPending(null);
    setRetryFiles([]);
    setStopping(false);
    setJobLabel("正在读取分享目录");
    const job = startJob(() => browser.runtime.connect({ name: PIKPAK_JOB_PORT }), request, p => {
      if (location.href !== startUrl) activeJob.current?.stop();
      else setJobLabel(progressLabel(p));
    });
    activeJob.current = job;
    const result = await job.result;
    if (activeJob.current !== job) return null;
    activeJob.current = null;
    setJobLabel("");
    pikpakBusy.current = false;
    setPikpakDownloading(false);
    if (location.href !== startUrl) return null;
    if (request.ids && (result.ok || result.sent || result.deliveryUncertain)) {
      const submitted = new Set(request.ids);
      setPikpakSelected(previous => previous.filter(id => !submitted.has(id)));
    }
    if (result?.ok) {
      setPikpakOutcome({
        kind: "info",
        text: result.pendingConfirmation ? receiptLabel(result) : t("panel.pikpakResult", { sent: String(result.sent ?? 0), failed: String(result.failed ?? 0) }),
      });
      setPikpakPending(null);
      if ((result.sent ?? 0) > 0) showToast(t("list.sent"), "success");
      if (request.op === "auto") await clearPikPakAutoMarker();
      return result;
    }
    if (result.picked) {
      const file = result.picked;
      request = { op: "download", folderId: file.parentId ?? "", ids: [file.id], expected: [file], recursive: file.isDir };
    }
    const rejected = result.rejected;
    if (!result.deliveryUncertain && rejected?.length &&
        rejected.every(f => !f.isDir && f.parentId === rejected[0].parentId)) {
      setRetryFiles(rejected);
    }
    if (result?.needsConsent && result.consent === "deny") {
      setPikpakPending(request.consent ? { ...request, consent: undefined } : request);
      setPikpakOutcome({
        kind: "denied",
        text: t("panel.pikpakDenied"),
      });
      if (request.op === "auto") await clearPikPakAutoMarker();
      return result;
    }
    if (result?.needsConsent) {
      setPikpakPending(request.consent ? { ...request, consent: undefined } : request);
      setPikpakOutcome({
        kind: "consent",
        text: t("panel.pikpakConsentPrompt"),
      });
      if (request.op === "auto") setOpen(true);
      return result;
    }
    setPikpakPending(null);
    if (result?.needsLogin) {
      setPikpakOutcome({
        kind: "login",
        text: t("panel.pikpakNeedsLoginDetail"),
      });
    } else if (result?.incompletePreview) {
      setPikpakOutcome({ kind: "incomplete", text: t("panel.pikpakIncompletePreview") });
    } else {
      setPikpakOutcome({
        kind: "info",
        text: result?.sent !== undefined
          ? receiptLabel(result)
            + " " + (result.message || result.error || "")
          : result?.message || result?.error || t("panel.cloudLoadFailed"),
      });
    }
    if (request.op === "auto") {
      setOpen(true);
      await clearPikPakAutoMarker();
    }
    if (result?.items) applyPikPakResult({ ...result, ok: true });
    return result;
  };

  const downloadPikPakSelection = async (ids: string[], expected: CloudPageFile[]): Promise<void> => {
    if (!ids.length) return;
    await runPikPakDownload({ op: "download", folderId: pikpakFolderId, ids, expected, recursive: pikpakRecursive });
  };

  const downloadPikPakFolder = async (): Promise<void> => {
    if (!directoryComplete || cloudLoading) return;
    await runPikPakDownload({ op: "download", folderId: pikpakFolderId, recursive: pikpakRecursive });
  };

  const resetPikPakConsent = async (): Promise<void> => {
    const result = await pikpakPageRequest({ op: "consent-reset" });
    if (result?.ok) {
      setCloudError(null);
      setPikpakPending(null);
      setPikpakOutcome({ kind: "info", text: t("panel.pikpakConsentReset") });
      loadPikPakFolder(pikpakFolderId);
    } else {
      setCloudError(result?.error || t("panel.cloudLoadFailed"));
    }
  };

  // PageConfig：自己拉取并跟随 pageConfigChanged（不在内容脚本里加载完整 settings）
  useEffect(() => {
    let alive = true;
    const load = () =>
      void sendAction({ action: "getPageConfig", pageUrl: location.href })
        .then((c) => {
          const next = c as PageConfig | undefined;
          if (alive && next && typeof next.pageDot === "boolean" && typeof next.sniff === "boolean") setConfig(next);
        })
        .catch(() => {});
    load();
    const onMessage = (msg: unknown) => {
      if ((msg as { action?: string } | null)?.action === "pageConfigChanged") load();
    };
    browser.runtime.onMessage.addListener(onMessage);
    return () => {
      alive = false;
      browser.runtime.onMessage.removeListener(onMessage);
    };
  }, []);

  // 单页导航后丢弃旧目录、选择和待授权请求，避免跨分享复用。
  useEffect(() => {
    if (!isPikPakPage) return;
    const sync = () => {
      if (pikpakLocation.current === location.href) return;
      pikpakLocation.current = location.href;
      activeJob.current?.stop();
      activeJob.current = null;
      pikpakBusy.current = false;
      setPikpakDownloading(false);
      setJobLabel("");
      setRetryFiles([]);
      stopListing();
      setDirectoryComplete(false);
      setCloudItems([]);
      setCloudPath([]);
      setCloudCanUp(false);
      setCloudLoading(false);
      setCloudError(null);
      setPikpakFolderId("");
      setPikpakParentId(null);
      setPikpakPending(null);
      setPikpakSelected([]);
      setPikpakOutcome(null);
      if (open && isCloudSharePageUrl(location.href)) loadPikPakFolder();
    };
    sync();
    const timer = window.setInterval(sync, 500);
    return () => window.clearInterval(timer);
  }, [open, isPikPakPage]);

  // 每次打开 PikPak 面板都按当前页面刷新，其余站点保留原有行为。
  useEffect(() => {
    if (!open || !cloudBrowsable || (!pikpakShare && cloudLoaded.current)) return;
    if (pikpakShare && activeJob.current && directoryComplete) return;
    cloudLoaded.current = true;
    void loadCloudDir("list");
    if (isPikPakPage) return stopListing;
  }, [open, cloudBrowsable]);

  // PikPak 自动分享：每页只触发一次；登录/授权时打开面板等待用户处理。
  useEffect(() => {
    if (!isPikPakPage || !cloudSharePage || pikpakAutoSent.current) return;
    const url = new URL(location.href);
    const storageKey = `cloud.linkswift:pikpak:${CLOUD_AUTO_SHARE_STORAGE_KEY}`;
    const run = async (): Promise<void> => {
      // 网址参数本身不能代表用户的下载操作。只消费扩展刚保存的同一分享记录。
      const stored = await browser.storage.local.get(storageKey).catch(() => ({}) as Record<string, unknown>);
      if (url.href !== location.href || pikpakAutoSent.current || !cloudAutoShareMatches(stored[storageKey], url.href)) return;
      pikpakAutoSent.current = true;
      try {
        await browser.storage.local.remove(storageKey);
      } catch {
        return;
      }
      if (url.href !== location.href) return;
      const result = await runPikPakDownload({ op: "auto", recursive: true });
      if (result?.ok) return;
      if (result?.needsLogin || result?.needsConsent) {
        loadPikPakFolder(pikpakFolderId);
      }
    };
    void run();
  }, [isPikPakPage, cloudSharePage]);

  // 位置记忆
  useEffect(() => {
    browser.storage.local
      .get(DOT_POS_KEY)
      .then((r) => {
        const pos = r[DOT_POS_KEY] as { y?: unknown; side?: unknown } | undefined;
        if (!pos) return;
        if (typeof pos.y === "number" && pos.y > 0) setY(Math.min(pos.y, window.innerHeight - 56));
        if (pos.side === "left" || pos.side === "right") setSide(pos.side);
      })
      .catch(() => {});
  }, []);

  // background 转发的 openPanel
  useEffect(() => {
    const onMessage = (msg: unknown) => {
      if ((msg as { action?: string } | null)?.action === "openPanel") setOpen(true);
    };
    browser.runtime.onMessage.addListener(onMessage);
    return () => browser.runtime.onMessage.removeListener(onMessage);
  }, []);

  // 视口变化（旋转 / 地址栏收放 / 软键盘）：重算面板与圆点位置
  const [, setViewportTick] = useState(0);
  useEffect(() => {
    const bump = () => setViewportTick((n) => n + 1);
    window.addEventListener("resize", bump);
    window.visualViewport?.addEventListener("resize", bump);
    return () => {
      window.removeEventListener("resize", bump);
      window.visualViewport?.removeEventListener("resize", bump);
    };
  }, []);

  // Esc / 点击外部（composedPath 穿透 Shadow DOM）关闭
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    const onClick = (e: MouseEvent) => {
      const path = e.composedPath();
      if (path.includes(panelRef.current as EventTarget) || path.includes(dotRef.current as EventTarget)) return;
      // 预览弹层属于面板内部（fixed 渲染，不在 panelEl 的 DOM 子树外），composedPath 已覆盖
      setOpen(false);
    };
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("click", onClick);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("click", onClick);
    };
  }, [open]);

  const profile = view?.site.profile ?? DEFAULT_SITE_PROFILE;
  // 悬浮球可见性：pageDot 已含 settings.showPageDot 与站点配置；嗅探开关只控制资源检测
  const visible = !!config && config.pageDot;

  // openPanel（浮钮菜单）不受球可见性约束：只要有视图就允许打开面板
  if (!view) return null;

  const count = pikpakShare ? cloudItems.length : badgeCount(view);
  const dragHint = dropFeedback?.target.kind === "pikpak" ? dropFeedback.target : null;
  const dragFile = dragHint?.fileId && directoryComplete
    ? matchPikPakItem(dragHint.nameHint, cloudItems, dragHint)
    : null;

  const onPointerDown = (e: PointerEvent) => {
    if (e.button !== 0 || !dotRef.current) return;
    const rect = dotRef.current.getBoundingClientRect();
    if (e.shiftKey) {
      e.preventDefault();
      coreDrag.current = {
        active: true,
        shift: true,
        moved: 0,
        startX: e.clientX,
        startY: e.clientY,
        x: e.clientX - CORE_SIZE / 2,
        y: e.clientY - CORE_SIZE / 2,
        pinned: false,
        grabDx: CORE_SIZE / 2,
        grabDy: CORE_SIZE / 2,
        lastX: e.clientX,
        lastY: e.clientY,
      };
      try {
        dotRef.current.setPointerCapture(e.pointerId);
      } catch {
        /* 合成指针（自动化测试）可能没有可捕获的 pointerId */
      }
      setDropFeedback(null);
      return;
    }
    drag.current = {
      active: true,
      moved: 0,
      startX: e.clientX,
      startY: e.clientY,
      startLeft: rect.left,
      startTop: rect.top,
      didDrag: false,
    };
    dotRef.current.setPointerCapture(e.pointerId);
  };

  const clampCore = (x: number, y: number) => ({
    x: Math.max(2, Math.min(window.innerWidth - CORE_SIZE - 2, x)),
    y: Math.max(2, Math.min(window.innerHeight - CORE_SIZE - 2, y)),
  });

  // 拖动中实时解析落点：可下载目标给出高亮框坐标，小球同步变色
  const updateDropFeedback = (pointer: { x: number; y: number }) => {
    const target = resolveDropTargetAt(pointer.x, pointer.y);
    if (target.kind === "none") {
      setDropFeedback(null);
      return;
    }
    const rect = target.element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      setDropFeedback(null);
      return;
    }
    setDropFeedback({ x: rect.left, y: rect.top, width: rect.width, height: rect.height, kind: target.kind, target });
  };

  const handleDrop = async (target: DropTarget): Promise<boolean> => {
    if (target.kind === "none") return false;
    const sendUrls = async (url: string) => {
      const res = await sendAction({ action: "downloadUrls", urls: [url], referrer: location.href }).catch(() => null);
      if (res?.success) showToast(t("list.sent"), "success");
      else showToast(normalizeUserFacingError(res?.message) || t("list.sendFailed"), "error");
      return !!res?.success;
    };
    if (target.kind === "share") {
      if (target.code) {
        try {
          await navigator.clipboard.writeText(target.code);
        } catch {
          /* 复制失败不阻断流程：页面内仍会自动带出 pwd 参数 */
        }
      }
      const res = await sendAction<"openShareUrl">({ action: "openShareUrl", url: target.url }).catch(() => null);
      if (res?.ok) {
        showToast(
          target.code ? t("float.shareOpened", { code: target.code }) : t("float.shareOpenedNoCode"),
          "success",
        );
      } else {
        const detail = res?.message && res.message !== "not a cloud share url" ? res.message : "";
        showToast(normalizeUserFacingError(detail) || t("float.shareOpenFailed"), "error");
      }
      return !!res?.ok;
    }
    if (target.kind === "pikpak") {
      if (pikpakBusy.current) {
        showToast(t("float.pikpakBusy"), "info");
        return false;
      }
      const startUrl = location.href;
      const { fileId, parentId, nameHint, thumbnailKey, routeId } = target;
      const result = await runPikPakDownload({
        op: "download", drop: { fileId, parentId, nameHint, thumbnailKey, routeId },
      });
      if (!result?.ok && location.href === startUrl && !result?.cancelled) setOpen(true);
      return !!result?.ok && (result.sent ?? 0) > 0;
    }
    if (target.kind === "file") return sendUrls(target.url);

    // 拖到视频缩略图/预览图上：先尝试匹配已嗅探到的视频候选（保留音频轨与清单合并），
    // 只有确实不是视频时才按图片下载。这样 X/微博/B站等把封面做成普通 <img> 的站点
    // 也能在未播放、未打开帖子的情况下直接下载完整视频，而不是一张静帧。
    if (target.kind === "image") {
      const imageElementKey = mediaElementKey(target.element);
      const videoCandidate = selectDropCandidate(
        view,
        target.url,
        imageElementKey,
        target.mediaId,
        false,
      );
      if (videoCandidate?.reason === null) {
        const res = await sendAction({
          action: "downloadCandidate",
          tabId: view.tabId,
          candidateId: videoCandidate.row.candidate.id,
          variantId: videoCandidate.variantId ?? undefined,
        }).catch(() => null);
        if (res?.success) showToast(t("list.sent"), "success");
        else showToast(normalizeUserFacingError(res?.message) || t("list.sendFailed"), "error");
        return !!res?.success;
      }
      if (videoCandidate?.reason) {
        showToast(
          videoCandidate.reason === "protected" ? t("float.protectedHint") : t("float.browserOnlyHint"),
          "error",
        );
        return false;
      }
      return sendUrls(target.url);
    }

    const direct = target.url && target.url !== "blob:" ? target.url : null;
    const elementKey = target.kind === "media" ? mediaElementKey(target.element) : null;
    const mediaId = target.kind === "media" ? target.mediaId : null;
    // 拖到 video/audio 上：优先匹配嗅探候选，走 downloadCandidate 保留音频轨（桌面端负责 mux 合并）
    const mediaCandidate = direct ? selectDropCandidate(view, direct, elementKey, mediaId) : null;
    if (target.kind === "media" && mediaCandidate && mediaCandidate.reason === null) {
      const res = await sendAction({
        action: "downloadCandidate",
        tabId: view.tabId,
        candidateId: mediaCandidate.row.candidate.id,
        variantId: mediaCandidate.variantId ?? undefined,
      }).catch(() => null);
      if (res?.success) showToast(t("list.sent"), "success");
      else showToast(normalizeUserFacingError(res?.message) || t("list.sendFailed"), "error");
      return !!res?.success;
    }
    if (direct) {
      const ok = await sendUrls(direct);
      if (ok) return true;
    }
    const picked = selectDropCandidate(view, null, elementKey, mediaId);
    if (!picked) {
      if (mediaId) showToast(t("float.videoNeedPlayHint"), "error");
      else if (!direct) showToast(t("notify.videoSourceUnavailableTitle"), "error");
      return false;
    }
    if (picked.reason === "protected" || picked.reason === "browserOnly") {
      showToast(picked.reason === "protected" ? t("float.protectedHint") : t("float.browserOnlyHint"), "error");
      return false;
    }
    const res = await sendAction({
      action: "downloadCandidate",
      tabId: view.tabId,
      candidateId: picked.row.candidate.id,
      variantId: picked.variantId ?? undefined,
    }).catch(() => null);
    if (res?.success) showToast(t("list.sent"), "success");
    else showToast(normalizeUserFacingError(res?.message) || t("list.sendFailed"), "error");
    return !!res?.success;
  };

  const openCurrentShare = async () => {
    if (!currentShareUrl) return;
    const res = await sendAction<"openShareUrl">({ action: "openShareUrl", url: currentShareUrl }).catch(() => null);
    if (res?.ok) {
      showToast(cloudShareAuto ? t("float.shareOpenedNoCode") : t("panel.cloudShareOpenedManual"), "success");
    } else {
    showToast(normalizeUserFacingError(res?.message) || t("float.shareOpenFailed"), "error");
    }
  };

  const finishCore = (e: PointerEvent | null) => {
    const d = coreDrag.current;
    if (!d.active) return;
    setDropFeedback(null);
    lastCoreRelease.current = performance.now();
    const pointer = e ? { x: e.clientX, y: e.clientY } : { x: d.lastX, y: d.lastY };
    if ((d.shift && !d.pinned) || (!d.shift && d.moved <= 2)) {
      d.active = false;
      setCore(null);
      return;
    }
    d.active = false;
    const dotRect = dotRef.current?.getBoundingClientRect();
    if (
      dotRect &&
      Math.hypot(pointer.x - (dotRect.left + DOT_SIZE / 2), pointer.y - (dotRect.top + DOT_SIZE / 2)) < CORE_RETURN_RADIUS
    ) {
      setCore(null);
      return;
    }
    // PikPak 只认松手时的实际落点。不能从空白、遮罩或已复用节点回退到旧卡片。
    const fresh = resolveDropTargetAt(pointer.x, pointer.y);
    const feedbackTarget = dropFeedback?.target;
    const target = fresh.kind !== "none" || pikpakShare || feedbackTarget?.kind === "pikpak"
      ? fresh
      : feedbackTarget && feedbackTarget.kind !== "none"
        ? feedbackTarget
        : fresh;
    if (target.kind === "none") {
      if (target.reason !== "no-element") showToast(t("notify.videoSourceUnavailableTitle"), "error");
      return;
    }
    void handleDrop(target).then((ok) => {
      if (ok) setCore(null);
    });
  };

  const onCorePointerDown = (e: PointerEvent) => {
    if (e.button !== 0 || !coreRef.current) return;
    e.preventDefault();
    setDropFeedback(null);
    const rect = coreRef.current.getBoundingClientRect();
    coreDrag.current = {
      active: true,
      shift: false,
      moved: 0,
      startX: e.clientX,
      startY: e.clientY,
      x: rect.left,
      y: rect.top,
      pinned: true,
      grabDx: e.clientX - rect.left,
      grabDy: e.clientY - rect.top,
      lastX: e.clientX,
      lastY: e.clientY,
    };
    try {
      coreRef.current.setPointerCapture(e.pointerId);
    } catch {
      /* 同上 */
    }
  };

  const onCorePointerUp = (e: PointerEvent) => {
    e.preventDefault();
    finishCore(e);
  };

  const onPointerMove = (e: PointerEvent) => {
    const cd = coreDrag.current;
    if (cd.active) {
      cd.moved++;
      cd.lastX = e.clientX;
      cd.lastY = e.clientY;
      if (cd.shift) {
        if (!cd.pinned && cd.moved > 2 && Math.hypot(e.clientX - cd.startX, e.clientY - cd.startY) > CORE_DRAW_THRESHOLD) {
          cd.pinned = true;
        }
        if (cd.pinned) {
          const next = clampCore(e.clientX - CORE_SIZE / 2, e.clientY - CORE_SIZE / 2);
          cd.x = next.x;
          cd.y = next.y;
          setCore(next);
          updateDropFeedback({ x: e.clientX, y: e.clientY });
        }
      } else if (cd.pinned) {
        const next = clampCore(e.clientX - cd.grabDx, e.clientY - cd.grabDy);
        cd.x = next.x;
        cd.y = next.y;
        setCore(next);
        updateDropFeedback({ x: e.clientX, y: e.clientY });
      }
      return;
    }
    const d = drag.current;
    if (!d.active) return;
    d.moved++;
    if (d.moved < 3) return;
    if (!d.didDrag) {
      d.didDrag = true;
      setOpen(false); // 拖动是重新定位，面板碍事
    }
    // 拖动后必须完整留在视口内，否则用户会点不到悬浮球
    setDragLeft(
      Math.max(2, Math.min(window.innerWidth - DOT_SIZE - 2, d.startLeft + (e.clientX - d.startX))),
    );
    setY(Math.max(20, Math.min(window.innerHeight - 56, d.startTop + (e.clientY - d.startY))));
  };

  const endDrag = (event: PointerEvent) => {
    if (coreDrag.current.active) {
      finishCore(event);
      return;
    }
    const d = drag.current;
    if (!d.active) return;
    d.active = false;
    if (!d.didDrag) return;
    const rect = dotRef.current?.getBoundingClientRect();
    const nextSide: Side = (rect?.left ?? 0) + DOT_SIZE / 2 < window.innerWidth / 2 ? "left" : "right";
    const nextY = Math.round(rect?.top ?? y);
    setSide(nextSide);
    setY(nextY);
    setDragLeft(null);
    void browser.storage.local.set({ [DOT_POS_KEY]: { y: nextY, side: nextSide } });
  };

  const cancelDrag = (event: PointerEvent) => {
    if (!coreDrag.current.active) return endDrag(event);
    coreDrag.current.active = false;
    setCore(null);
    setDropFeedback(null);
  };

  const hideDot = () => {
    setOpen(false);
    // #862：只关当前站点的悬浮球，不动全局开关；写到命中的配置 key（无命中则新建当前 host）
    const key = view.site.profileKey ?? view.site.host;
    if (!key) return;
    void saveSiteProfile(key, { ...profile, pageDot: false, updatedAt: Date.now() });
  };

  // 面板高度不超过视口（矮视口 / 横屏）；窄屏的横向定位由 panel.css 的媒体查询覆盖
  const panelH = Math.min(cloudBrowsable ? 610 : PANEL_H, window.innerHeight - 20);
  let panelTop = y - 20;
  if (panelTop + panelH > window.innerHeight - 10) panelTop = window.innerHeight - panelH - 10;
  if (panelTop < 10) panelTop = 10;
  const panelStyle =
    side === "left"
      ? { top: `${panelTop}px`, left: "52px", maxHeight: `${panelH}px` }
      : { top: `${panelTop}px`, right: "52px", maxHeight: `${panelH}px` };
  // 旋转 / 缩放视口后圆点不能落到视口外
  const dotTop = Math.max(0, Math.min(y, window.innerHeight - 56));

  return (
    <>
      {visible && !open && jobLabel && (
        <button key="pikpak-progress" type="button" class="fd-job-badge" style={{ top: dotTop + 4, [side]: 54 }}
          onClick={() => setOpen(true)}>{stopping ? "正在停止…" : jobLabel}</button>
      )}
      {visible ? <button
        key="download-dot"
        ref={dotRef}
        type="button"
        class={`fluxdown-dot ${side}${open ? " active" : ""}${dragLeft !== null ? " dragging" : ""}${dropFeedback ? " can-drop" : ""}`}
        style={{ top: `${dotTop}px`, left: dragLeft !== null ? `${dragLeft}px` : undefined }}
        title={pikpakShare ? "单击浏览目录 · Shift + 拖动选择文件" : "FluxDown"}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={cancelDrag}
        onClick={() => {
          if (performance.now() - lastCoreRelease.current < 300) return;
          if (!drag.current.didDrag) {
            const next = !open;
            setOpen(next);
            if (next && cloudVendor && !pikpakShare && !cloudHintShown.current) {
              cloudHintShown.current = true;
              showToast(
                cloudSharePage
                  ? (cloudShareAuto ? t("float.cloudShareDetected") : t("float.cloudShareDetectedManual"))
                  : t("float.cloudDetected"),
                "success",
              );
            }
          }
          drag.current.didDrag = false;
        }}
      >
        <span class="fluxdown-core" />
        <span class={`dot-badge${count > 0 ? " show" : ""}`}>{count > 99 ? "99+" : count}</span>
      </button> : null}

      {dropFeedback ? (
        <div
          class={`fd-drop-ring fd-drop-${dropFeedback.kind}`}
          style={{
            top: `${dropFeedback.y}px`,
            left: `${dropFeedback.x}px`,
            width: `${dropFeedback.width}px`,
            height: `${dropFeedback.height}px`,
          }}
        />
      ) : null}

      {dropFeedback && dragHint ? (
        <div class={`fd-drag-caption${dragFile ? " matched" : ""}`} style={{
          left: Math.max(8, Math.min(dropFeedback.x, innerWidth - 276)),
          top: Math.max(8, Math.min(innerHeight - 76, dropFeedback.y > 78
            ? dropFeedback.y - 72 : dropFeedback.y + dropFeedback.height + 8)),
        }}>
          <strong dir="auto">{dragFile?.name || dragHint.nameHint || "PikPak 文件"}</strong>
          <span>{dragFile?.isDir ? "文件夹 · " : dragFile?.size ? formatBytes(dragFile.size) + " · " : ""}
            松开后核对原件再下载</span>
        </div>
      ) : null}

      {core ? (() => {
        const pos = clampCore(core.x, core.y);
        return (
          <div
            ref={coreRef}
            class={`fluxdown-core-free${coreDrag.current.active ? " dragging" : ""}${dropFeedback ? " can-drop" : ""}`}
            style={{ top: `${pos.y}px`, left: `${pos.x}px` }}
            onPointerDown={onCorePointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onCorePointerUp}
            onPointerCancel={cancelDrag}
          />
        );
      })() : null}

      <div ref={panelRef} class={`fluxdown-panel ${cloudBrowsable ? "cloud-mode" : ""} ${side}${open ? " visible" : ""}`} style={panelStyle} aria-hidden={!open}>
        <div class="panel-header">
          <Icon name="logo" size={16} class="logo" />
          <span class="title">FluxDown{pikpakShare ? " " + browser.runtime.getManifest().version : ""}</span>
          <span class="resource-count">{count > 0 ? `${count} ${t("panel.resources")}` : ""}</span>
          {!pikpakShare && <IconButton
            icon="trash"
            label={t("panel.clearResourcesTitle")}
            size={14}
            onClick={() => void sendAction<"clearResources">({ action: "clearResources" })}
          />}
          <IconButton icon="eyeOff" label={t("panel.hideDot")} size={14} onClick={hideDot} />
          <IconButton icon="close" label={t("panel.collapse")} size={14} onClick={() => setOpen(false)} />
        </div>
        <div class="panel-body">
          {open && cloudBrowsable ? (
            <div class="fd-cloud-browser">
              <div class="fd-cloud-browser-head">
                <span class="fd-cloud-browser-title">{pikpakShare ? "PikPak" : t("panel.cloudFilesTitle")}</span>
                <div class="fd-cloud-browser-actions">
                  <button type="button" class={`fd-link-${connection}`} disabled={connection === "checking"}
                    title="检查 FluxDown 桌面端连接" onClick={() => void checkConnection()}>
                    {connection === "idle" ? "检测连接" : connection === "checking" ? "检测中…" :
                      connection === "connected" ? "已连接" : "未连接"}
                  </button>
                  {connection === "disconnected" &&
                    <button type="button" onClick={() => void openManager("diagnostics")}>诊断</button>}
                  <button type="button" onClick={() => void openManager("tasks")}>下载任务</button>
                  {cloudCanUp ? (
                    <button type="button" disabled={isPikPakPage ? pikpakDownloading : cloudLoading} onClick={() => void (isPikPakPage ? goPikPakUp() : loadCloudDir("up"))}>
                      {t("panel.cloudBack")}
                    </button>
                  ) : null}
                  <button type="button" disabled={cloudLoading || pikpakDownloading} onClick={() => void (isPikPakPage ? loadPikPakFolder(directoryComplete ? pikpakFolderId : requestedFolder.current) : loadCloudDir("list"))}>
                    {t("panel.cloudRefresh")}
                  </button>
                </div>
              </div>
              {cloudPath.length > 0 ? <div class="fd-cloud-path">{cloudPath.join(" / ")}</div> : null}
              {cloudLoading ? (
                <div class="fd-cloud-status fd-cloud-progress" role="status">
                  <span>{isPikPakPage && pageCount
                    ? `已读取 ${cloudItems.length} 项 · 第 ${pageCount} 页，正在继续读取…`
                    : t("panel.cloudLoading")}</span>
                  {isPikPakPage && <button type="button" onClick={() => {
                    stopListing();
                    setCloudLoading(false);
                    setCloudError("已停止读取，目录尚未读完。");
                  }}>停止</button>}
                </div>
              ) : null}
              {cloudError ? (
                <div class="fd-cloud-status fd-cloud-error">
                  <span>{cloudError}{pikpakShare && !directoryComplete && cloudItems.length > 0 ? ` 仅显示已读取的 ${cloudItems.length} 项。` : ""}</span>
                  {cloudStale ? (
                    <button type="button" onClick={() => window.location.reload()}>
                      {t("panel.cloudReload")}
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => void (isPikPakPage ? loadPikPakFolder(requestedFolder.current) : cloudRetryFile ? downloadCloudFile(cloudRetryFile) : loadCloudDir("list"))}
                    >
                      {t("panel.cloudRetry")}
                    </button>
                  )}
                </div>
              ) : null}
              {isPikPakPage && jobLabel && (
                <div class="fd-cloud-status fd-cloud-progress fd-job">
                  <span role="status">{stopping ? "正在停止，等待当前操作回执…" : jobLabel}</span>
                  <button type="button" disabled={stopping} onClick={stopJob}>停止</button>
                </div>
              )}
              {isPikPakPage && pikpakOutcome ? (
                <div class={`fd-cloud-status${retryFiles.length || pikpakOutcome.kind === "consent" || pikpakOutcome.kind === "denied" ? " fd-pikpak-consent" : " fd-pikpak-info"}`}>
                  <span role="status">{pikpakOutcome.text}</span>
                  {retryFiles.length > 0 && (
                    <button type="button" disabled={pikpakDownloading} onClick={() => void runPikPakDownload({
                      op: "download", folderId: retryFiles[0].parentId ?? "", ids: retryFiles.map(f => f.id),
                      expected: retryFiles, recursive: false,
                    })}>仅重试失败的 {retryFiles.length} 项</button>
                  )}
                  {pikpakOutcome.kind === "consent" && pikpakPending ? (
                    <>
                      <button
                        type="button"
                        disabled={pikpakDownloading}
                        onClick={() => void runPikPakDownload({
                          ...pikpakPending,
                          consent: "allow",
                        })}
                      >
                        {t("panel.pikpakAllow")}
                      </button>
                      <button
                        type="button"
                        disabled={pikpakDownloading}
                        onClick={() => void runPikPakDownload({
                          ...pikpakPending,
                          consent: "deny",
                        })}
                      >
                        {t("panel.pikpakDeny")}
                      </button>
                    </>
                  ) : null}
                  {pikpakOutcome.kind === "denied" ? (
                    <button type="button" onClick={() => void resetPikPakConsent()}>{t("panel.pikpakResetConsent")}</button>
                  ) : null}
                </div>
              ) : null}
              {!cloudLoading && cloudItems.length === 0 && !cloudError ? (
                <div class="fd-cloud-status">{t("panel.cloudEmpty")}</div>
              ) : null}
              <CloudFiles
                key={pikpakShare ? pikpakFolderId : JSON.stringify(cloudPath)}
                items={cloudItems}
                busyId={cloudBusyId}
                disabled={pikpakDownloading || (!pikpakShare && cloudLoading)}
                incomplete={pikpakShare && !directoryComplete}
                onOpenFolder={openCloudFolder}
                onDownloadFile={downloadCloudFile}
                selectedIds={pikpakShare ? pikpakSelected : undefined}
                onSelectionChange={pikpakShare ? setPikpakSelected : undefined}
                onDownloadSelected={pikpakShare ? downloadPikPakSelection : undefined}
                recursive={pikpakShare ? pikpakRecursive : undefined}
                onRecursiveChange={pikpakShare ? setPikpakRecursive : undefined}
                onDownloadFolder={pikpakShare ? downloadPikPakFolder : undefined}
              />
            </div>
          ) : null}
          {open && cloudVendor && !cloudBrowsable ? (
            <div class="fd-cloud-hint">
              <div>{cloudSharePage ? t("panel.cloudUnsupported") : t("panel.cloudHint")}</div>
              {currentShareUrl ? (
                <div class="fd-cloud-share">
                  <div class="fd-cloud-share-url" title={currentShareUrl}>{currentShareUrl}</div>
                  <button class="fd-cloud-share-action" type="button" onClick={() => void openCurrentShare()}>
                    {cloudShareAuto ? t("panel.cloudShareParse") : t("panel.cloudShareOpenManual")}
                  </button>
                </div>
              ) : null}
            </div>
          ) : null}
          {open && !pikpakShare ? <ResourceList view={view} density="compact" showSearch={false} /> : null}
        </div>
      </div>
      <ToastHost />
    </>
  );
}
