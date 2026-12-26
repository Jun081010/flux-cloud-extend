import { isPikPakFolder, type DrivePage, type PikPakCredentials, type PikPakEntry, type PikPakFileInfo, type PikPakFolderPage, type PikPakShareInfo } from "@/utils/pikpak";
import type { CloudDownloadItem, CloudDownloadTaskResult, CloudPageFile, PikPakConsent, PikPakDirectoryPage, PikPakProgress } from "../protocol";

export const MAX_DEPTH = 32;
export const MAX_PAGES = 10_000;
export const MAX_TREE_ENTRIES = 50_000;
export const DOWNLOAD_CHUNK_SIZE = 100;
export const LOGIN_MESSAGE = "请先在 mypikpak.com 登录，或刷新页面后重试。";
export const CONSENT_MESSAGE = "下载完整文件需要先转存到你的 PikPak 网盘 /FluxDown。是否允许自动转存？";

export interface PikPakClientLike {
  getShareInfo(input: { shareId: string; passCode?: string }): Promise<PikPakShareInfo>;
  listFolder(input: {
    shareId: string;
    passCodeToken: string;
    parentId?: string;
    pageToken?: string;
  }): Promise<PikPakFolderPage>;
  getShareFileInfo(input: {
    shareId: string;
    fileId: string;
    passCodeToken: string;
  }): Promise<PikPakFileInfo>;
  restoreFiles(input: {
    shareId: string;
    passCodeToken: string;
    fileIds: string[];
    ancestorIds?: string[];
  }): Promise<Record<string, string>>;
  getOwnFile(fileId: string): Promise<PikPakFileInfo>;
  listDrive(input: { parentId?: string; pageToken?: string }): Promise<DrivePage>;
  createFolder(name: string, parentId?: string): Promise<PikPakEntry>;
  moveFiles(fileIds: string[], parentId: string): Promise<void>;
}

interface ShareTreeEntry extends PikPakEntry {
  relativePath: string;
  ancestorIds: string[];
  ancestorNames: string[];
  parentId: string;
}

export type ShareTreeFolder = ShareTreeEntry & { kind: "drive#folder" };
export type ShareTreeFile = ShareTreeEntry & { kind: "drive#file" };

export interface ShareTree {
  folders: ShareTreeFolder[];
  files: ShareTreeFile[];
}

export interface DriveTreeFile extends PikPakEntry {
  relativePath: string;
  ancestorIds: string[];
  parentId: string;
}

export interface ShareContext {
  client: PikPakClientLike;
  shareId: string;
  passCodeToken: string;
  authenticated: boolean;
  accountId?: string;
}

export type DownloadJob = { signal: AbortSignal; current?: (index: number, url: string) => boolean; beforeSend?: (index: number) => Promise<string | void>; progress(update: PikPakProgress): void };

export interface PikPakRequestContext {
  job?: DownloadJob;
  pageUrl: string;
  tabId: number;
  /** 仅用于面板浏览。下载和快照始终要求一次完整的归属核对。 */
  listing?: { signal: AbortSignal; publish(page: PikPakDirectoryPage): void };
}

export interface PikPakIntegrityResult {
  ok: boolean;
  size?: number;
  reason?: string;
  needsLogin?: boolean;
}

export interface PikPakServiceDeps {
  createClient(credentials?: PikPakCredentials, signal?: AbortSignal): PikPakClientLike;
  readCredentials(tabId: number): Promise<PikPakCredentials>;
  getConsent(): Promise<PikPakConsent>;
  setConsent(consent: PikPakConsent): Promise<void>;
  checkIntegrity(url: string, size?: number, expectedFilename?: string, signal?: AbortSignal): Promise<PikPakIntegrityResult>;
  download(items: CloudDownloadItem[], context: PikPakRequestContext): Promise<CloudDownloadTaskResult>;
  sleep(milliseconds: number): Promise<void>;
  now?(): number;
}

export class PikPakServiceError extends Error {
  readonly needsLogin: boolean;
  readonly retryAuth: boolean;

  constructor(message: string, options: { needsLogin?: boolean; retryAuth?: boolean } = {}) {
    super(message);
    this.name = "PikPakServiceError";
    this.needsLogin = options.needsLogin === true;
    this.retryAuth = options.retryAuth === true;
  }
}

export function validId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256 && !/[\s/\\]/.test(value);
}

export function directoryItem(entry: PikPakEntry, parentId: string): CloudPageFile {
  return {
    id: entry.id, parentId, thumbnailKey: entry.thumbnailKey, ...(entry.hash ? { hash: entry.hash } : {}),
    name: entry.name, size: entry.size ?? 0, isDir: isPikPakFolder(entry),
  };
}

export function cleanSegment(value: string): string {
  const hadPathSeparator = /[/\\]/.test(value);
  const cleaned = value
    .normalize("NFC")
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "")
    .replace(/[/\\]/g, "_")
    .trim()
    .replace(/[ .]+$/g, "");
  const safe = hadPathSeparator ? cleaned.replace(/^\.+/, "") : cleaned;
  return safe && safe !== "." && safe !== ".." ? safe : "_";
}

export function joinPath(base: string, name: string): string {
  const segment = cleanSegment(name);
  return base ? `${base}/${segment}` : segment;
}

export function splitRelativePath(value: string): { filename: string; relativePath?: string } {
  const parts = value.split("/").filter(Boolean);
  const filename = parts.pop() || value;
  return {
    filename,
    ...(parts.length > 0 ? { relativePath: parts.join("/") } : {}),
  };
}
export function addCacheKey<T>(map: Map<string, T>, key: string, value: T, maxSize: number): void {
  map.set(key, value);
  if (map.size <= maxSize) return;
  const oldest = map.keys().next().value;
  if (oldest !== undefined) map.delete(oldest);
}
