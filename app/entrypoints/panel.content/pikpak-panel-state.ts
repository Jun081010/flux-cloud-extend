import type { CloudPageFile, PikPakDirectoryPage, PikPakPageRequest, PikPakPageResult } from "@/background/protocol";
import type { t } from "@/utils/i18n";
import { receiptLabel } from "./pikpak-job";
import { acceptsPage, DIRECTORY_MISMATCH } from "./pikpak-list";

// requested 保留 undefined（按分享链接定位）与 ""（显式根目录）的区别。
export interface Directory {
  phase: "idle" | "reading" | "complete" | "partial";
  requested?: string;
  folderId: string;
  parentId: string;
  path: string[];
  items: CloudPageFile[];
  pages: number;
  selected: string[];
  error?: unknown;
}

export const emptyDirectory: Directory = {
  phase: "idle", folderId: "", parentId: "", path: [], items: [], pages: 0, selected: [],
};

export type DirectoryEvent =
  | { type: "read"; folderId?: string }
  | { type: "page"; page: PikPakDirectoryPage }
  | { type: "end"; result: PikPakPageResult }
  | { type: "select"; ids: string[] }
  | { type: "submitted"; ids: string[] };

// 只有当前流的 end 能宣告完整。重开时从原请求重新读，不能用残页确认整目录。
export function updateDirectory(dir: Directory, event: DirectoryEvent): Directory {
  switch (event.type) {
    case "read":
      return { ...emptyDirectory, phase: "reading", requested: event.folderId, folderId: event.folderId ?? "" };
    case "page": {
      if (dir.phase !== "reading") return dir;
      if (!acceptsPage(event.page, dir.pages ? dir.folderId : undefined, dir.requested)) {
        return { ...dir, phase: "partial", error: DIRECTORY_MISMATCH };
      }
      const { first, folderId, parentId, path, items } = event.page;
      return first
        ? { ...dir, folderId, parentId, path, items, pages: 1, selected: [] }
        : { ...dir, pages: dir.pages + 1, items: dir.items.concat(items) };
    }
    case "end":
      if (dir.phase !== "reading") return dir;
      return event.result.ok && dir.pages
        ? { ...dir, phase: "complete" }
        : { ...dir, phase: "partial", error: event.result.error };
    case "select":
      return { ...dir, selected: event.ids };
    case "submitted": {
      const submitted = new Set(event.ids);
      return { ...dir, selected: dir.selected.filter(id => !submitted.has(id)) };
    }
  }
}

export type Outcome =
  | { kind: "consent"; text: string; request: PikPakPageRequest }
  | { kind: "denied"; text: string; error?: unknown }
  | { kind: "info"; text: string; retry?: CloudPageFile[] };

export type Transfer =
  | { phase: "idle" }
  | { phase: "running" | "stopping"; label: string }
  | { phase: "resetting" }
  | { phase: "settled"; outcome: Outcome };

export function busy(task: Transfer): boolean {
  return task.phase !== "idle" && task.phase !== "settled";
}

export function fileRequest(files: CloudPageFile[], recursive: boolean, folderId = files[0].parentId ?? ""): PikPakPageRequest {
  return { op: "download", folderId, ids: files.map(f => f.id), expected: files, recursive };
}

function retryable(result: PikPakPageResult): CloudPageFile[] | undefined {
  const files = result.rejected;
  if (!files?.length || files.length > (result.failed ?? 0) || result.deliveryUncertain || result.uncertainCount) return;
  if (new Set(files.map(f => f.id)).size !== files.length) return;
  if (files.every(f => f.id.trim() && !f.isDir && f.parentId === files[0].parentId)) return files;
}

// 停止仍需核对已在途的提交，但迟到的授权提示和重试操作不能复活。
export function outcomeFor(
  request: PikPakPageRequest, result: PikPakPageResult, stopping: boolean, translate: typeof t,
): Outcome {
  if (result.ok) {
    return {
      kind: "info",
      text: result.pendingConfirmation ? receiptLabel(result)
        : translate("panel.pikpakResult", { sent: String(result.sent ?? 0), failed: String(result.failed ?? 0) }),
    };
  }
  const stopped = stopping || result.cancelled;
  if (!stopped && !result.deliveryUncertain && !result.uncertainCount) {
    if (result.needsConsent) {
      if (result.consent === "deny") return { kind: "denied", text: translate("panel.pikpakDenied") };
      // 拖放二次授权必须使用后台已核对的快照，不能再次按名称命中另一项。
      const pending = result.picked ? fileRequest([result.picked], result.picked.isDir) : { ...request, consent: undefined };
      return { kind: "consent", text: translate("panel.pikpakConsentPrompt"), request: pending };
    }
    if (result.needsLogin) return { kind: "info", text: translate("panel.pikpakNeedsLoginDetail") };
    if (result.incompletePreview) return { kind: "info", text: translate("panel.pikpakIncompletePreview") };
  }
  const detail = result.message || result.error || "";
  const text = result.sent !== undefined
    ? receiptLabel(result) + " " + detail
    : detail || (stopped ? "已停止后续操作。" : translate("panel.cloudLoadFailed"));
  return { kind: "info", text, retry: stopped ? undefined : retryable(result) };
}
