import type { CloudPageFile } from "@/background/protocol";
import { formatBytes } from "@/ui/format";
import { fileIconKind } from "@/utils/file-icons";

export const cloudTypes = {
  all: "全部类型", folder: "文件夹", video: "视频", audio: "音频", image: "图片",
  document: "文档", archive: "压缩包", subtitle: "字幕", torrent: "种子",
  disc: "镜像", executable: "程序", mobile: "应用", file: "其他",
};
export type CloudType = keyof typeof cloudTypes;
export const cloudOrders = {
  original: "原始顺序", name: "自然排序", largest: "从大到小", smallest: "从小到大",
};
export type CloudOrder = keyof typeof cloudOrders;

const names = new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" });

// PikPak 的快照也用 0 表示缺失，不能据此推断文件为空。
export function knownSize(item: CloudPageFile): number | null {
  return !item.isDir && Number.isFinite(item.size) && item.size > 0 ? item.size : null;
}

export function filterCloudFiles(items: readonly CloudPageFile[], query: string, type: CloudType) {
  const term = query.trim().toLowerCase();
  if (!term && type === "all") return items;
  return items.filter(item =>
    (!term || item.name.toLowerCase().includes(term)) &&
    (type === "all" || type === (item.isDir ? "folder" : fileIconKind(item.name)))
  );
}

export function sortCloudFiles(items: readonly CloudPageFile[], order: CloudOrder) {
  if (order === "original") return items;
  return [...items].sort((a, b) => {
    if (order === "name") return Number(b.isDir) - Number(a.isDir) || names.compare(a.name, b.name);
    const left = knownSize(a);
    const right = knownSize(b);
    if (left === null || right === null) return Number(left === null) - Number(right === null);
    return order === "largest" ? right - left : left - right;
  });
}

export function selectionSummary(items: readonly CloudPageFile[]): string {
  let bytes = 0;
  let folders = 0;
  let unknown = 0;
  for (const item of items) {
    const size = knownSize(item);
    if (item.isDir) folders++;
    else if (size === null) unknown++;
    else bytes += size;
  }
  const parts = [`已选 ${items.length} 项`];
  if (bytes) parts.push((folders || unknown ? "已知 " : "") + formatBytes(bytes));
  if (folders) parts.push(`${folders} 个文件夹`);
  if (unknown) parts.push(`${unknown} 个文件大小未知`);
  return parts.join(" · ");
}

// 同一 ID 指向多行时无法明确下载目标，即使筛选后只剩一行也不能选中。
export function selectableIds(items: readonly CloudPageFile[], allowFolders: boolean, candidates: readonly string[]) {
  const pending = new Set(candidates);
  const ids = new Set<string>();
  for (const item of items) {
    if (!pending.has(item.id)) continue;
    if (ids.has(item.id) || !item.id.trim() || (!allowFolders && item.isDir)) {
      ids.delete(item.id);
      pending.delete(item.id);
    } else ids.add(item.id);
  }
  return ids;
}

export function toggleRange(
  page: readonly CloudPageFile[], allowed: ReadonlySet<string>, selected: ReadonlySet<string>,
  anchor: number, index: number,
) {
  const next = new Set(selected);
  const add = !next.has(page[index].id);
  for (let i = Math.min(anchor, index); i <= Math.max(anchor, index); i++) {
    const id = page[i].id;
    if (!allowed.has(id)) continue;
    if (add) next.add(id);
    else next.delete(id);
  }
  return [...next];
}
