import { useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import type { CloudPageFile } from "@/background/protocol";
import { Icon } from "@/ui/components/Icon";
import { formatBytes } from "@/ui/format";
import {
  cloudOrders, cloudTypes, filterCloudFiles, knownSize, selectableIds, selectionSummary,
  sortCloudFiles, toggleRange, type CloudOrder, type CloudType,
} from "./cloud-files";
import "./cloud-files.css";

export interface CloudFilesProps {
  items: readonly CloudPageFile[];
  busyId?: string | null;
  disabled?: boolean;
  incomplete?: boolean;
  onOpenFolder: (item: CloudPageFile) => void;
  onDownloadFile: (item: CloudPageFile) => void;
  selectedIds?: readonly string[];
  onSelectionChange?: (ids: string[]) => void;
  onDownloadSelected?: (ids: string[], expected: CloudPageFile[]) => void;
  recursive?: boolean;
  onRecursiveChange?: (recursive: boolean) => void;
  onDownloadFolder?: () => void;
}

const PAGE_SIZE = 50;

// 同一目录追加新页时保持组件挂载，切换目录时由父层更换 key。
export function CloudFiles({
  items, busyId, disabled, incomplete, onOpenFolder, onDownloadFile,
  selectedIds, onSelectionChange, onDownloadSelected, recursive, onRecursiveChange, onDownloadFolder,
}: CloudFilesProps) {
  const [query, setQuery] = useState("");
  const [type, setType] = useState<CloudType>("all");
  const [order, setOrder] = useState<CloudOrder>("original");
  const [page, setPage] = useState(0);
  const [localIds, setLocalIds] = useState<string[]>([]);
  const [confirmFolder, setConfirmFolder] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  const anchor = useRef<string | null>(null);
  const locked = disabled || busyId != null;
  const filtered = !!query.trim() || type !== "all";
  const allowFolders = recursive !== undefined;
  const results = useMemo(() => sortCloudFiles(filterCloudFiles(items, query, type), order),
    [items, query, type, order]);
  const pages = Math.max(1, Math.ceil(results.length / PAGE_SIZE));
  const current = Math.min(page, pages - 1);
  const rows = useMemo(() => results.slice(current * PAGE_SIZE, (current + 1) * PAGE_SIZE), [results, current]);
  const ids = selectedIds ?? localIds;
  const allowed = useMemo(() => selectableIds(items, allowFolders, [...ids, ...rows.map(item => item.id)]),
    [items, allowFolders, ids, rows]);
  const selected = useMemo(() => {
    if (!ids.length) return [];
    const wanted = new Set(ids);
    return results.filter(item => allowed.has(item.id) && wanted.has(item.id));
  }, [results, allowed, ids]);
  const checked = new Set(selected.map(item => item.id));
  const canDownloadFolder = !locked && !incomplete && !filtered && !ids.length && items.length > 0;

  useLayoutEffect(() => {
    if (list.current) list.current.scrollTop = 0;
    anchor.current = null;
  }, [query, type, order, current]);

  useLayoutEffect(() => {
    setConfirmFolder(false);
  }, [items, recursive, canDownloadFolder]);

  function select(next: string[]) {
    if (selectedIds === undefined) setLocalIds(next);
    onSelectionChange?.(next);
  }

  function filter(text: string, kind: CloudType) {
    setQuery(text);
    setType(kind);
    setPage(0);
    // 收窄筛选时同步移除隐藏项，清空检索词不会重新勾上它们。
    if (ids.length) {
      const remaining = filterCloudFiles(selected, text, kind);
      if (remaining.length !== ids.length) select(remaining.map(item => item.id));
    }
  }

  function selectPage() {
    anchor.current = null;
    const next = new Set(checked);
    for (const item of rows) if (allowed.has(item.id)) next.add(item.id);
    select([...next]);
  }

  if (!items.length) return null;

  return (
    <section class="fd-cloud-files" data-incomplete={incomplete || undefined} aria-label="网盘文件">
      <div class="fd-cloud-filters">
        <label class="fd-cloud-search">
          <Icon name="search" size={15} />
          <input type="search" aria-label="搜索文件名" placeholder="搜索文件名" value={query}
            onInput={e => filter(e.currentTarget.value, type)} />
        </label>
        <select aria-label="文件类型" value={type} onChange={e => filter(query, e.currentTarget.value as CloudType)}>
          {Object.entries(cloudTypes).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select>
        <select aria-label="排序" value={order} onChange={e => {
          setOrder(e.currentTarget.value as CloudOrder);
          setPage(0);
        }}>
          {Object.entries(cloudOrders).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select>
      </div>

      {incomplete && <div class="fd-cloud-note" role="status">
        目录未读完，搜索{onDownloadSelected && "和批量选择"}仅限已读项
      </div>}
      {onDownloadSelected && (
        <div class="fd-cloud-select">
          <button type="button" disabled={locked || !rows.some(item => allowed.has(item.id) && !checked.has(item.id))}
            onClick={selectPage}>{pages > 1 ? "全选本页" : "全选结果"}</button>
          <button type="button" disabled={locked || !ids.length} onClick={() => {
            anchor.current = null;
            select([]);
          }}>清除</button>
          {allowFolders && onRecursiveChange && (
            <label class="fd-cloud-check" title="下载所选文件夹时包含所有下级目录">
              <input type="checkbox" checked={recursive} disabled={locked}
                onChange={e => onRecursiveChange(e.currentTarget.checked)} />
              包含子目录
            </label>
          )}
          <button type="button" class="fd-cloud-primary" disabled={locked || !selected.length}
            onClick={() => {
              if (!locked && selected.length) onDownloadSelected(selected.map(item => item.id), selected);
            }}>下载所选</button>
        </div>
      )}
      {(onDownloadSelected || onDownloadFolder) && (
        <div class="fd-cloud-summary">
          {onDownloadSelected && <span aria-live="polite">{selectionSummary(selected)}</span>}
          {onDownloadFolder && (
            <button type="button" disabled={!canDownloadFolder} onClick={() => setConfirmFolder(true)}
              title={incomplete ? "目录未读完" : filtered || ids.length ? "请先清除筛选和勾选" : undefined}>
              下载整个目录
            </button>
          )}
        </div>
      )}
      {confirmFolder && canDownloadFolder && onDownloadFolder && (
        <div class="fd-cloud-confirm" role="group" aria-label="确认下载整个目录">
          <span>下载当前目录{recursive ? "及全部子目录" : "下的文件"}？</span>
          <button type="button" onClick={() => setConfirmFolder(false)}>取消</button>
          <button type="button" onClick={() => {
            setConfirmFolder(false);
            onDownloadFolder();
          }}>确认下载</button>
        </div>
      )}

      <div class="fd-cloud-list" ref={list}>
        {!rows.length && (
          <div class="fd-cloud-empty">
            没有匹配项
            <button type="button" onClick={() => filter("", "all")}>重置筛选</button>
          </div>
        )}
        {rows.map((item, index) => {
          const size = knownSize(item);
          const active = checked.has(item.id);
          const action = item.isDir ? "打开" : "下载";
          return (
            <div class={`fd-cloud-row${active ? " is-selected" : ""}`} key={item.id}>
              {onDownloadSelected && (
                <input class="fd-cloud-check-input" type="checkbox" aria-label={`选择 ${item.name}`}
                  title="按住 Shift 连续选择" disabled={locked || !allowed.has(item.id)}
                  checked={active} onClick={e => {
                    const start = e.shiftKey ? rows.findIndex(row => row.id === anchor.current) : index;
                    select(toggleRange(rows, allowed, checked, start < 0 ? index : start, index));
                    anchor.current = item.id;
                  }} />
              )}
              {item.isDir ? <Icon name="folder" class="fd-cloud-folder" size={18} /> : <Icon fileName={item.name} size={18} />}
              <span class="fd-cloud-name" title={item.name} dir="auto">{item.name}</span>
              <span class="fd-cloud-meta">{item.isDir ? "文件夹" : size === null ? "大小未知" : formatBytes(size)}</span>
              <button type="button" class="fd-cloud-row-action" disabled={locked || !item.id.trim()}
                aria-label={`${action} ${item.name}`}
                onClick={() => item.isDir ? onOpenFolder(item) : onDownloadFile(item)}>
                {busyId === item.id ? "…" : action}
              </button>
            </div>
          );
        })}
      </div>
      <div class="fd-cloud-pages">
        <span>{filtered ? `匹配 ${results.length} / ${items.length} 项` : `共 ${items.length} 项`}</span>
        {pages > 1 && <>
          <button type="button" disabled={!current} onClick={() => setPage(current - 1)}>上一页</button>
          <span aria-live="polite">{current + 1} / {pages}</span>
          <button type="button" disabled={current === pages - 1} onClick={() => setPage(current + 1)}>下一页</button>
        </>}
      </div>
    </section>
  );
}
