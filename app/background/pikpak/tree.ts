import { isPikPakFolder, type PikPakFolderPage } from "@/utils/pikpak";
import { MAX_DEPTH, MAX_PAGES, MAX_TREE_ENTRIES, type ShareTreeFolder, type ShareTree, type ShareContext, type DownloadJob, type PikPakRequestContext, PikPakServiceError, validId, directoryItem, joinPath } from "./model.ts";

export async function getTree(
  share: ShareContext,
  { directory, selected, recursive, fileId, scopeId, listing, job }: {
    job?: DownloadJob;
    listing?: PikPakRequestContext["listing"];
    directory?: string;
    selected?: ReadonlySet<string>;
    recursive?: boolean;
    fileId?: string;
    scopeId?: string;
  },
): Promise<ShareTree> {
  // 列表、快照和提交都重新验证分享归属，不能沿用上次读取的目录。
  const tree: ShareTree = { folders: [], files: [] };
  const visitedFolders = new Set<string>();
  let totalEntries = 0;
  const entryIds = new Set<string>();
  let pages = 0;
  const lookup = directory ?? fileId;
  let deferredError: unknown;

  const walk = async (
    parentId: string,
    ancestorIds: string[],
    ancestorNames: string[],
    basePath: string,
    depth: number,
  ): Promise<void> => {
    if (depth > MAX_DEPTH) throw new PikPakServiceError("PikPak 分享目录层级过深。");
    const key = parentId;
    if (visitedFolders.has(key)) throw new PikPakServiceError("PikPak 分享目录存在循环。");
    visitedFolders.add(key);
    let pageToken = "";
    const seenTokens = new Set<string>();
    const folders: ShareTreeFolder[] = [];
    const inScope = directory !== undefined && (directory === parentId || ancestorIds.includes(directory));
    const stream = listing && directory === parentId;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      job?.signal.throwIfAborted();
      listing?.signal.throwIfAborted();
      let result: PikPakFolderPage;
      try {
        result = await share.client.listFolder({
          shareId: share.shareId,
          passCodeToken: share.passCodeToken,
          parentId,
          pageToken,
        });
      } catch (error) {
        // 深层链接没有完整路径时，允许继续搜索其他分支。目标层或已读部分分页失败必须停止。
        if (!lookup || inScope || !parentId || parentId === scopeId || page > 0) throw error;
        deferredError ??= error;
        return;
      }
      job?.signal.throwIfAborted();
      listing?.signal.throwIfAborted();
      for (const entry of result.files) {
        totalEntries += 1;
        if (totalEntries > MAX_TREE_ENTRIES) {
          throw new PikPakServiceError("PikPak 分享项目过多，无法完整读取目录。");
        }
        if (!validId(entry.id) || entryIds.has(entry.id) || !["drive#folder", "drive#file"].includes(entry.kind)) {
          throw new PikPakServiceError("PikPak 分享条目标识重复或类型无效，请刷新后重试。");
        }
        if (parentId && entry.parent_id && entry.parent_id !== parentId) {
          throw new PikPakServiceError("PikPak 返回了其他目录中的项目，请刷新后重试。");
        }
        entryIds.add(entry.id);
        if (stream) continue;
        const relativePath = joinPath(basePath, entry.name);
        if (isPikPakFolder(entry)) {
          const folder: ShareTreeFolder = {
            ...entry, kind: "drive#folder",
            relativePath,
            ancestorIds: [...ancestorIds],
            ancestorNames: [...ancestorNames],
            parentId,
          };
          tree.folders.push(folder);
          folders.push(folder);
        } else {
          tree.files.push({
            ...entry, kind: "drive#file",
            relativePath,
            ancestorIds: [...ancestorIds],
            ancestorNames: [...ancestorNames],
            parentId,
          });
        }
      }
      job?.progress({ stage: "directory", done: ++pages });
      if (stream && listing) {
        listing.publish({
          first: page === 0, folderId: parentId, parentId: ancestorIds.at(-2) ?? "",
          path: ancestorNames, items: result.files.map(entry => directoryItem(entry, parentId)),
        });
      }
      // 只读浏览已经找到目标目录时无需等上层剩余分页。下载和快照不走此分支。
      if (listing && !stream && directory && folders.some(folder => folder.id === directory)) break;
      pageToken = result.next_page_token ?? "";
      if (!pageToken) break;
      if (seenTokens.has(pageToken)) throw new PikPakServiceError("PikPak 分享目录分页出现循环。");
      seenTokens.add(pageToken);
      if (page + 1 >= MAX_PAGES) throw new PikPakServiceError("PikPak 分享目录分页过多。");
    }
    // 读完本层的全部分页后才可结束。选文件只读到所在层，选目录才按递归选项展开。
    if (fileId && entryIds.has(fileId)) return;
    const branch = !inScope && folders.find(folder => folder.id === (directory ?? scopeId));
    for (const folder of folders) {
      if (branch && branch !== folder) continue;
      if (inScope) {
        if (directory === parentId && selected?.size) {
          if (!selected.has(folder.id)) continue;
        } else if (!recursive) continue;
      } else if (lookup && !branch && entryIds.has(lookup)) break;
      await walk(
        folder.id,
        [...ancestorIds, folder.id],
        [...ancestorNames, folder.name],
        folder.relativePath,
        depth + 1,
      );
    }
  };
  await walk("", [], [], "", 1);
  if (lookup && !entryIds.has(lookup) && deferredError) throw deferredError;
  return tree;
}
