import type { PikPakCredentials } from "@/utils/pikpak";
import type { PikPakConsent } from "../protocol";
import { addCacheKey, type ShareTreeFile, PikPakServiceError } from "./model.ts";

function manifest(targets: ShareTreeFile[]) {
  return targets.map(t => [t.id, t.parentId, t.name, t.size, t.hash, t.ancestorIds]);
}

// 分享目录的排序可能变化，身份集合不能扩大、缩小或替换。
export function verifyManifest(original: ShareTreeFile[], current: ShareTreeFile[]) {
  const entries = new Map(manifest(original).map(row => [row[0], JSON.stringify(row)]));
  if (original.length !== current.length ||
      manifest(current).some(row => entries.get(row[0]) !== JSON.stringify(row))) {
    throw new PikPakServiceError("登录后所选文件或目录内容已变化，请重新选择。");
  }
}

async function fingerprint(credentials: PikPakCredentials, targets: ShareTreeFile[]) {
  const account = credentials.userId ? ["user", credentials.userId] : ["session", credentials.accessToken];
  const data = new TextEncoder().encode(JSON.stringify([account, manifest(targets)]));
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", data))).join(".");
}

// 后台只保存一次性确认摘要，不缓存凭据或直链。消费时先移除，拒绝、重置后旧弹窗失效。
export class RestorePrompts {
  private readonly pending = new Map<string, string>();
  private generation = 0;

  reset() {
    this.generation++;
    this.pending.clear();
  }

  async remember(key: string, credentials: PikPakCredentials, targets: ShareTreeFile[], signal?: AbortSignal) {
    const generation = this.generation;
    const value = await fingerprint(credentials, targets);
    signal?.throwIfAborted();
    if (generation !== this.generation) throw new PikPakServiceError("授权请求已重置，请重新选择。");
    addCacheKey(this.pending, key, value, 64);
  }

  async consume(key: string, credentials: PikPakCredentials, targets: ShareTreeFile[], choice?: PikPakConsent) {
    const generation = this.generation;
    const binding = this.pending.get(key);
    this.pending.delete(key);
    if (choice && (!binding || binding !== await fingerprint(credentials, targets) || this.generation !== generation)) {
      throw new PikPakServiceError("登录账号已变化或授权请求已失效，请重新选择。");
    }
  }
}
