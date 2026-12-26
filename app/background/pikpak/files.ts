import type { PikPakFileInfo } from "@/utils/pikpak";
import { type ShareTreeFile, PikPakServiceError } from "./model.ts";

export function verifyFileInfo(info: PikPakFileInfo, id: string, size?: number, name?: string, hash?: string): number | undefined {
  if (info.id !== id || (name !== undefined && info.name !== undefined && info.name !== name)
    || (hash && info.hash && hash.toLowerCase() !== info.hash.toLowerCase())
    || (size !== undefined && info.size !== undefined && Number(info.size) !== size)) {
    throw new PikPakServiceError("无法确认 PikPak 文件的 ID、名称、大小或摘要，已停止下载。");
  }
  const detailSize = Number(info.size);
  return size ?? (Number.isSafeInteger(detailSize) && detailSize > 0 ? detailSize : undefined);
}

export function verifyRestoredFile(info: PikPakFileInfo, ownId: string, target: ShareTreeFile): number | undefined {
  if (!info.name || !sameRestoredName(info.name, target.name)) {
    throw new PikPakServiceError("转存文件名称与所选原件不符，已停止操作。");
  }
  return verifyFileInfo(info, ownId, target.size, undefined, target.hash);
}

export function sameRestoredName(left: string, right: string): boolean {
  const normalize = (name: string): string =>
    name.replace(/(?: \(\d+\))(?=\.[^.]+$|$)/, "");
  return left === right || normalize(left) === normalize(right);
}
