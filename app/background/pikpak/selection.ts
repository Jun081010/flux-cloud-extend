import { isPikPakFolder, matchPikPakItem, parsePikPakShareUrl } from "@/utils/pikpak";
import type { CloudPageFile, PikPakPageRequest } from "../protocol";
import { type ShareTreeFile, type ShareTree, type ShareContext, type DownloadJob, PikPakServiceError, directoryItem } from "./model.ts";
import { getTree } from "./tree.ts";

/** 在同一份新鲜目录中核对拖放线索和下载目标，不跨操作复用。 */
export async function resolveDrop(
  share: ShareContext, drop: NonNullable<PikPakPageRequest["drop"]>, recursive: boolean, scopeId?: string, job?: DownloadJob,
): Promise<{ picked: CloudPageFile; targets: ShareTreeFile[] }> {
  if (!drop.fileId && !drop.nameHint?.trim() && !drop.thumbnailKey && !drop.routeId) {
    throw new PikPakServiceError("无法确认拖放目标，请在面板中勾选。");
  }
  let tree = await getTree(share, { fileId: drop.fileId, scopeId: drop.fileId ? scopeId : undefined, job });
  let full = !drop.fileId;
  // 局部缺封面时仍必须排除跨目录冲突。
  if (drop.fileId && drop.thumbnailKey) {
    const original = [...tree.files, ...tree.folders].find(entry => entry.id === drop.fileId);
    if (!original) throw new PikPakServiceError("找不到拖放文件，请刷新后重新选择。");
    if (!original.thumbnailKey) {
      tree = await getTree(share, { job });
      verifySelection(tree, [original.id], [directoryItem(original, original.parentId)], true);
      full = true;
    }
  }
  if (scopeId && drop.routeId && scopeId !== drop.routeId) {
    throw new PikPakServiceError("分享页面已切换，请重新选择。");
  }
  const entry = matchPikPakItem(drop.nameHint, [...tree.folders, ...tree.files].map(e => directoryItem(e, e.parentId)), { ...drop, routeId: scopeId ?? drop.routeId });
  if (!entry) throw new PikPakServiceError("无法唯一匹配目标，请打开对应目录并勾选原文件。");
  // 目录会展开为多个下载。只有同一卡片的 ID 和名称都匹配时才允许直接展开。
  if (entry.isDir && (!drop.fileId || !drop.nameHint?.trim())) {
    throw new PikPakServiceError("拖放文件夹需要同时核对名称和 ID，请在面板中勾选该文件夹。");
  }
  if (entry.isDir && !full) {
    tree = await getTree(share, { directory: entry.parentId, selected: new Set([entry.id]), recursive, job });
    verifySelection(tree, [entry.id], [entry], true);
  }
  return { picked: entry, targets: selectTargets(tree, [entry.id], entry.parentId ?? "", entry.isDir && recursive) };
}

export function verifySelection(tree: ShareTree, ids: string[], expected: CloudPageFile[] | undefined, recursive: boolean): void {
  if (!ids.length && expected === undefined) return;
  const mismatch = new PikPakServiceError("所选文件的身份、类型或目录已变化，请刷新后重新选择。");
  if (expected === undefined) {
    // 兼容旧面板的单文件操作，不能把一个文件请求展开成目录。
    if (!recursive && ids.length === 1 && tree.folders.some(folder => folder.id === ids[0])) throw mismatch;
    return;
  }
  if (!Array.isArray(expected) || !ids.length || expected.length !== ids.length) throw mismatch;
  const remaining = new Set(ids);
  const current = new Map([...tree.files, ...tree.folders].map(entry => [entry.id, entry]));
  for (const before of expected) {
    const entry = current.get(before?.id);
    if (!entry || !remaining.delete(before.id) || before.name !== entry.name || before.isDir !== isPikPakFolder(entry)
      || (before.parentId !== undefined && before.parentId !== entry.parentId)
      || (before.hash && before.hash !== entry.hash)
      || (before.thumbnailKey && before.thumbnailKey !== entry.thumbnailKey)
      || (!before.isDir && before.size > 0 && before.size !== entry.size)) throw mismatch;
  }
}

export function resolveTargets(
  parsed: NonNullable<ReturnType<typeof parsePikPakShareUrl>>,
  tree: ShareTree,
  ids: string[],
  requestedFolderId: string | undefined,
  recursive: boolean,
): ShareTreeFile[] {
  if (ids.length > 0) {
    if (requestedFolderId !== undefined) {
      const children = new Set([...tree.files, ...tree.folders]
        .filter((entry) => entry.parentId === requestedFolderId).map((entry) => entry.id));
      if (ids.some((id) => !children.has(id))) throw new PikPakServiceError("所选项目不在当前目录，请刷新后重新选择。");
    }
    return selectTargets(tree, ids, requestedFolderId ?? "", recursive);
  }
  if (requestedFolderId !== undefined) {
    return selectTargets(tree, [], requestedFolderId, recursive);
  }
  if (parsed.fileId) {
    if (tree.files.some((entry) => entry.id === parsed.fileId)) {
      return selectTargets(tree, [parsed.fileId], "", recursive);
    }
    if (tree.folders.some((entry) => entry.id === parsed.fileId)) {
      return selectTargets(tree, [], parsed.fileId, recursive);
    }
    throw new PikPakServiceError("指定的 PikPak 文件或目录已失效，未提交下载。");
  }
  return selectTargets(tree, [], "", recursive);
}

export function selectTargets(
  tree: ShareTree,
  ids: string[],
  folderId: string,
  recursive: boolean,
): ShareTreeFile[] {
  if (ids.length > 0) {
    const selectedFolders = new Set<string>();
    const foldersById = new Set(tree.folders.map(entry => entry.id));
    const filesById = new Map(tree.files.map(entry => [entry.id, entry]));
    const files: ShareTreeFile[] = [];
    for (const id of ids) {
      const file = filesById.get(id);
      if (file) {
        files.push(file);
        continue;
      }
      if (foldersById.has(id)) {
        selectedFolders.add(id);
        continue;
      }
      throw new PikPakServiceError("所选 PikPak 文件或文件夹已不在分享中，请刷新目录。");
    }
    if (selectedFolders.size) {
      for (const file of tree.files) {
        if (recursive ? file.ancestorIds.some(id => selectedFolders.has(id)) : selectedFolders.has(file.parentId)) files.push(file);
      }
    }
    const unique = new Map<string, ShareTreeFile>();
    for (const file of files) unique.set(file.id, file);
    if (unique.size === 0) throw new PikPakServiceError("所选目录中没有可下载文件。");
    return [...unique.values()];
  }

  if (folderId && !tree.folders.some((entry) => entry.id === folderId)) {
    throw new PikPakServiceError("未找到当前 PikPak 文件夹，请刷新目录。");
  }
  const files = tree.files.filter((file) => {
    if (!folderId) return recursive || file.parentId === "";
    return recursive ? file.ancestorIds.includes(folderId) : file.parentId === folderId;
  });
  if (files.length === 0) throw new PikPakServiceError("当前目录中没有可下载文件。");
  return files;
}
