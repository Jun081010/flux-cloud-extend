import { useLayoutEffect, useRef } from "preact/hooks";
import { useSignal } from "@preact/signals";
import { browser } from "wxt/browser";
import { PIKPAK_JOB_PORT, PIKPAK_LIST_PORT, type CloudPageFile, type PikPakPageRequest } from "@/background/protocol";
import { showToast } from "@/ui/components/Toast";
import { useT } from "@/ui/i18n";
import { CLOUD_AUTO_SHARE_STORAGE_KEY, cloudAutoShareMatches, isCloudSharePageUrl } from "@/utils/cloud-sites";
import { sendAction } from "@/utils/messaging";
import { progressLabel, startJob } from "./pikpak-job";
import { readDirectory } from "./pikpak-list";
import { busy, emptyDirectory, fileRequest, outcomeFor, updateDirectory, type Transfer } from "./pikpak-panel-state";

const autoKey = `cloud.linkswift:pikpak:${CLOUD_AUTO_SHARE_STORAGE_KEY}`;

interface Visit {
  id: number;
  href: string;
  open: boolean;
  openings: number;
  cancelRead?: () => void;
  job?: ReturnType<typeof startJob>;
}

function clearAutoMarker(page: Visit) {
  const url = new URL(page.href);
  if (!url.searchParams.has("fluxdown_auto")) return;
  url.searchParams.delete("fluxdown_auto");
  // replaceState 可能同步发出 currententrychange。这次只清参数，不能销毁当前回执。
  page.href = url.href;
  try { window.history.replaceState(null, "", url.href); } catch { page.href = location.href; }
}

/** 只在 PikPak 站点监听单页导航。每次到访独占端口，A → B → A 也不复用身份。 */
export function usePikPakPanel(enabled: boolean, open: boolean, setOpen: (open: boolean) => void) {
  const t = useT();
  const sequence = useRef(0);
  const visit = useSignal<Visit | null>(null);
  const directory = useSignal(emptyDirectory);
  const transfer = useSignal<Transfer>({ phase: "idle" });
  const recursive = useSignal(true);
  const page = visit.value;
  const dir = directory.value;
  const task = transfer.value;
  function changePage(href?: string) {
    const old = visit.peek();
    if (old?.href === href) return;
    if (old) {
      visit.value = null;
      old.cancelRead?.();
      old.job?.dispose();
      directory.value = emptyDirectory;
      transfer.value = { phase: "idle" };
    }
    if (href && isCloudSharePageUrl(href)) {
      visit.value = { id: ++sequence.current, href, open: false, openings: 0 };
    }
  }

  function current() {
    if (!page || visit.peek() !== page) return false;
    if (page.href === location.href) return true;
    // 某些浏览器没有导航事件。回调先发现切页时也要结束旧访问，不能留下永久忙碌态。
    changePage(location.href);
    return false;
  }

  useLayoutEffect(() => {
    if (!enabled) return;
    let hidden = false;
    const sync = () => { if (!hidden) changePage(location.href); };
    const hide = () => { hidden = true; changePage(); };
    const show = () => { hidden = false; sync(); };
    const navigation = (window as Window & { navigation?: EventTarget }).navigation;
    navigation?.addEventListener("currententrychange", sync);
    window.addEventListener("popstate", sync);
    window.addEventListener("hashchange", sync);
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", show);
    const timer = window.setInterval(sync, 500);
    sync();
    return () => {
      window.clearInterval(timer);
      navigation?.removeEventListener("currententrychange", sync);
      window.removeEventListener("popstate", sync);
      window.removeEventListener("hashchange", sync);
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", show);
      changePage();
    };
  }, [enabled]);

  function read(folderId?: string) {
    if (!page?.open || !current()) return;
    const previous = directory.peek();
    if (previous.phase === "reading" && previous.requested === folderId) return;
    page.cancelRead?.();
    directory.value = updateDirectory(previous, { type: "read", folderId });
    try {
      const port = browser.runtime.connect({ name: PIKPAK_LIST_PORT });
      page.cancelRead = readDirectory(port, folderId, next => {
        if (current()) directory.value = updateDirectory(directory.peek(), { type: "page", page: next });
      }, result => {
        if (current()) directory.value = updateDirectory(directory.peek(), { type: "end", result });
      });
    } catch (error) {
      directory.value = { ...directory.peek(), phase: "partial", error };
    }
  }

  // 展开和切页共用唯一的自动读取入口。收起只取消列表，任务及其回执属于本次到访。
  useLayoutEffect(() => {
    if (!page || !open || !current()) return;
    page.open = true;
    page.openings++;
    const last = directory.peek();
    const active = transfer.peek();
    if (active.phase !== "resetting" && !(last.phase === "complete" && busy(active))) {
      read(last.phase === "complete" ? last.folderId : last.requested);
    }
    return () => {
      page.open = false;
      page.cancelRead?.();
      page.cancelRead = undefined;
      if (visit.peek() === page && directory.peek().phase === "reading") {
        directory.value = { ...directory.peek(), phase: "partial" };
      }
    };
  }, [page, open]);

  // 进度或分页与点击可能在同一帧。按端口身份停止，不能要求渲染快照完全相同。
  const reading = page?.cancelRead;
  function stopReading() {
    if (!current() || !reading || reading !== page?.cancelRead || directory.peek().phase !== "reading") return;
    reading();
    directory.value = updateDirectory(directory.peek(), { type: "end", result: { ok: false, error: "已停止读取，目录尚未读完。" } });
  }

  function browse(folderId?: string) {
    if (!current() || dir !== directory.peek() || busy(transfer.peek())) return;
    transfer.value = { phase: "idle" };
    read(folderId);
  }

  // 信号同步占位，同一帧的双击、授权、拖放、自动分享和重试不能各自启动任务。
  async function run(request: PikPakPageRequest): Promise<boolean> {
    if (!page || !current()) return false;
    if (busy(transfer.peek()) || task !== transfer.peek()) {
      showToast(t("float.pikpakBusy"), "info");
      return false;
    }
    const reveal = !page.open && (request.op === "auto" || !!request.drop);
    const openings = page.openings;
    transfer.value = { phase: "running", label: "正在读取分享目录" };
    const job = startJob(() => browser.runtime.connect({ name: PIKPAK_JOB_PORT }), request, progress => {
      if (!current()) page.job?.stop();
      else if (transfer.peek().phase === "running") {
        transfer.value = { phase: "running", label: progressLabel(progress) };
      }
    });
    page.job = job;
    const result = await job.result;
    if (!current() || page.job !== job) return false;
    page.job = undefined;
    const stopped = transfer.peek().phase === "stopping" || !!result.cancelled;
    const outcome = outcomeFor(request, result, stopped, t);
    transfer.value = { phase: "settled", outcome };
    if (request.ids && (result.ok || result.sent || result.deliveryUncertain || result.uncertainCount)) {
      directory.value = updateDirectory(directory.peek(), { type: "submitted", ids: request.ids });
    }
    if (request.op === "auto" && outcome.kind !== "consent") clearAutoMarker(page);
    if (stopped) return false;
    if (reveal && page.openings === openings && !result.ok && (request.drop || outcome.kind !== "denied")) setOpen(true);
    const sent = result.ok && (result.sent ?? 0) > 0;
    if (sent) showToast(t("list.sent"), "success");
    return sent;
  }

  const running = page?.job;
  function stopJob() {
    const latest = transfer.peek();
    if (!current() || !running || running !== page?.job || latest.phase !== "running") return;
    transfer.value = { ...latest, phase: "stopping" };
    running.stop();
  }

  useLayoutEffect(() => {
    if (!page || !current()) return;
    // 参数本身不表示授权。存储读取期间若用户已操作，即使任务已结束也不再自动提交。
    async function auto() {
      const stored = await browser.storage.local.get(autoKey);
      if (!current() || !cloudAutoShareMatches(stored[autoKey], location.href)) return;
      await browser.storage.local.remove(autoKey);
      if (current() && transfer.peek() === task) await run({ op: "auto", recursive: true });
    }
    void auto().catch(() => { /* 无法消费扩展的分享记录时不自动提交 */ });
  }, [page]);

  const outcome = task.phase === "settled" ? task.outcome : null;
  const retryFiles = outcome?.kind === "info" ? outcome.retry : undefined;
  async function resetConsent() {
    if (!page || !current() || outcome?.kind !== "denied" || task !== transfer.peek()) return;
    transfer.value = { phase: "resetting" };
    try {
      const result = await sendAction<"pikpakPage">({ action: "pikpakPage", op: "consent-reset" });
      if (!current()) return;
      if (!result?.ok) throw new Error(result?.error || t("panel.cloudLoadFailed"));
      transfer.value = { phase: "settled", outcome: { kind: "info", text: t("panel.pikpakConsentReset") } };
      const last = directory.peek();
      if (last.phase !== "reading") read(last.phase === "complete" ? last.folderId : last.requested);
    } catch (error) {
      if (current()) transfer.value = { phase: "settled", outcome: { ...outcome, error } };
    }
  }

  function changeSelection(ids: string[]) {
    if (!current() || dir !== directory.peek()) return;
    directory.value = updateDirectory(dir, { type: "select", ids });
    if (outcome?.kind === "consent" && task === transfer.peek()) transfer.value = { phase: "idle" };
  }

  function download(files: CloudPageFile[], includeFolders: boolean) {
    if (page?.open && dir === directory.peek() && files.length) void run(fileRequest(files, includeFolders, dir.folderId));
  }

  return {
    dir,
    directoryKey: `${page?.id}:${dir.folderId}`,
    complete: dir.phase === "complete",
    loading: dir.phase === "reading",
    error: outcome?.kind === "denied" && outcome.error ? outcome.error
      : dir.phase === "partial" ? dir.error || t("panel.cloudLoadFailed") : null,
    stopReading,
    up: () => { if (dir.folderId) browse(dir.parentId); },
    refresh: () => browse(dir.phase === "complete" ? dir.folderId : dir.requested),
    busy: busy(task),
    label: task.phase === "running" || task.phase === "stopping" ? task.label : "",
    stopping: task.phase === "stopping",
    stopJob, outcome, resetConsent,
    consent: (choice: "allow" | "deny") => {
      if (outcome?.kind === "consent") void run({ ...outcome.request, consent: choice });
    },
    retryFiles: retryFiles ?? [],
    retry: () => { if (retryFiles) void run(fileRequest(retryFiles, false)); },
    drop: ({ fileId, parentId, nameHint, thumbnailKey, routeId }: NonNullable<PikPakPageRequest["drop"]>) =>
      run({ op: "download", drop: { fileId, parentId, nameHint, thumbnailKey, routeId } }),
    files: {
      onOpenFolder: (file: CloudPageFile) => browse(file.id),
      onDownloadFile: (file: CloudPageFile) => download([file], false),
      selectedIds: dir.selected,
      onSelectionChange: changeSelection,
      onDownloadSelected: (_ids: string[], files: CloudPageFile[]) => download(files, recursive.peek()),
      recursive: recursive.value,
      onRecursiveChange: (value: boolean) => {
        if (!current() || busy(transfer.peek())) return;
        recursive.value = value;
        if (outcome?.kind === "consent" && task === transfer.peek()) transfer.value = { phase: "idle" };
      },
      onDownloadFolder: () => {
        if (page?.open && dir === directory.peek() && dir.phase === "complete" && dir.items.length && !dir.selected.length) {
          void run({ op: "download", folderId: dir.folderId, recursive: recursive.peek() });
        }
      },
    },
  };
}
