import type { Browser } from "wxt/browser";
import {
  cloudVendorForPage,
  isCloudPageUrl,
  isCloudSharePageUrl,
} from "@/utils/cloud-sites";
import type { PikPakCredentials } from "@/utils/pikpak";
import {
  PikPakDownloadService,
  type PikPakIntegrityResult,
  type PikPakRequestContext,
} from "./pikpak-service";
import type {
  CloudDownloadItem,
  CloudDownloadTaskResult,
  PikPakConsent,
  PikPakPageRequest,
  PikPakPageResult,
} from "./protocol";

type Sender = Browser.runtime.MessageSender;

export const PIKPAK_DEVICE_STORAGE_KEY = "fluxdown_pikpak_device_id";
export const PIKPAK_CONSENT_STORAGE_KEY = "fluxdown_pikpak_transfer_consent";
const ACCESS_TOKEN_PATTERN = /^[A-Za-z0-9_-]{20,8192}$/;
const USER_ID_PATTERN = /^[A-Za-z0-9_-]{1,256}$/;

export interface PikPakAdapterDeps {
  getStorage(keys: string[]): Promise<Record<string, unknown>>;
  setStorage(values: Record<string, unknown>): Promise<void>;
  executeReadCredentials(tabId: number): Promise<PikPakCredentials | undefined>;
}

let service: PikPakDownloadService | undefined;
let downloadFunction: (
  items: CloudDownloadItem[],
  context: PikPakRequestContext,
) => Promise<CloudDownloadTaskResult> = async () => ({ success: false, sent: 0, failed: 0 });
let adapterDeps: PikPakAdapterDeps | undefined;

export function senderPikPakPage(
  sender: Sender,
): { ok: true; tabId: number; pageUrl: string } | { ok: false; error: string } {
  const tabId = sender.tab?.id;
  if (typeof tabId !== "number" || tabId < 0) return { ok: false, error: "invalid sender tab" };
  if (sender.frameId !== 0) return { ok: false, error: "top frame required" };
  const pageUrl = sender.url;
  const tabUrl = sender.tab?.url;
  if (typeof pageUrl !== "string" || typeof tabUrl !== "string") return { ok: false, error: "invalid sender url" };
  if (!isCloudPageUrl(pageUrl) || !isCloudPageUrl(tabUrl)) return { ok: false, error: "unsupported page" };
  if (cloudVendorForPage(pageUrl)?.id !== "pikpak" || cloudVendorForPage(tabUrl)?.id !== "pikpak") {
    return { ok: false, error: "unsupported page" };
  }
  if (!isCloudSharePageUrl(pageUrl) || !isCloudSharePageUrl(tabUrl)) {
    return { ok: false, error: "not a PikPak share page" };
  }
  try {
    if (new URL(pageUrl).origin !== new URL(tabUrl).origin) {
      return { ok: false, error: "sender origin mismatch" };
    }
    if (new URL(pageUrl).pathname !== new URL(tabUrl).pathname) {
      return { ok: false, error: "PikPak 分享页面已切换，请重新选择文件。" };
    }
  } catch {
    return { ok: false, error: "invalid sender url" };
  }
  return { ok: true, tabId, pageUrl };
}

function randomDeviceId(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return [...bytes].map((value) => value.toString(16).padStart(2, "0")).join("");
}

async function readDeviceId(): Promise<string> {
  const stored = await deps().getStorage([PIKPAK_DEVICE_STORAGE_KEY]);
  const value = stored[PIKPAK_DEVICE_STORAGE_KEY];
  if (typeof value === "string" && /^[0-9a-f]{32}$/.test(value)) return value;
  const deviceId = randomDeviceId();
  await deps().setStorage({ [PIKPAK_DEVICE_STORAGE_KEY]: deviceId });
  return deviceId;
}

function validAccessToken(value: unknown): value is string {
  return typeof value === "string" && ACCESS_TOKEN_PATTERN.test(value);
}

function validUserId(value: unknown): value is string | undefined {
  return value === undefined || (typeof value === "string" && USER_ID_PATTERN.test(value));
}

export function extractPikPakCredentials(raw: unknown): PikPakCredentials {
  let value = raw;
  for (let depth = 0; depth < 4 && value !== null && typeof value === "object"; depth += 1) {
    const record = value as Record<string, unknown>;
    if (validAccessToken(record.access_token)) {
      if (!validUserId(record.sub)) return {};
      return { accessToken: record.access_token, ...(record.sub ? { userId: record.sub } : {}) };
    }
    const nested = record.credentials ?? record.data ?? record.value;
    if (nested === null || typeof nested !== "object" || Array.isArray(nested)) break;
    value = nested;
  }
  return {};
}

function deps(): PikPakAdapterDeps {
  if (adapterDeps === undefined) throw new Error("PikPak adapter dependencies are not configured.");
  return adapterDeps;
}

export function setPikPakAdapterDeps(value: PikPakAdapterDeps): void {
  adapterDeps = value;
}

async function readPageCredentials(tabId: number): Promise<PikPakCredentials> {
  return (await deps().executeReadCredentials(tabId)) ?? {};
}

async function getConsent(): Promise<PikPakConsent> {
  const stored = await deps().getStorage([PIKPAK_CONSENT_STORAGE_KEY]);
  const value = stored[PIKPAK_CONSENT_STORAGE_KEY];
  return value === "allow" || value === "deny" ? value : "unknown";
}

async function setConsent(consent: PikPakConsent): Promise<void> {
  await deps().setStorage({ [PIKPAK_CONSENT_STORAGE_KEY]: consent });
}

export function setPikPakAdapterDownload(
  value: (items: CloudDownloadItem[], context: PikPakRequestContext) => Promise<CloudDownloadTaskResult>,
): void {
  downloadFunction = value;
}

export function pikPakCreateClient(
  credentials: PikPakCredentials | undefined,
  signal?: AbortSignal,
): import("@/utils/pikpak").PikPakClient {
  const captured = credentials ? { ...credentials } : undefined;
  const clientPromise = readDeviceId().then((deviceId) => import("@/utils/pikpak").then(({ PikPakClient }) => new PikPakClient({
    deviceId,
    signal,
    credentialsProvider: () => captured ?? {},
  })));
  const lazyClient = {} as import("@/utils/pikpak").PikPakClient;
  for (const method of [
    "getShareInfo",
    "listFolder",
    "getShareFileInfo",
    "restoreFiles",
    "getOwnFile",
    "createFolder",
    "listDrive",
    "moveFiles",
  ] as const) {
    Object.defineProperty(lazyClient, method, {
      value: async (...args: unknown[]) => {
        const client = await clientPromise;
        const invoke = client[method] as unknown as (...input: unknown[]) => Promise<unknown>;
        return invoke.apply(client, args);
      },
      enumerable: true,
    });
  }
  return lazyClient;
}

async function checkIntegrity(url: string, size?: number, expectedFilename?: string, signal?: AbortSignal): Promise<PikPakIntegrityResult> {
  const { checkPikPakMediaIntegrity } = await import("@/utils/pikpak");
  const result = await checkPikPakMediaIntegrity(url, { size, expectedFilename, signal });
  return result.ok
    ? { ok: true, size: result.size }
    : {
      ok: false,
      reason: result.reason,
      ...(result.needsLogin !== undefined ? { needsLogin: result.needsLogin } : {}),
    };
}

async function download(
  items: CloudDownloadItem[],
  context: PikPakRequestContext,
): Promise<CloudDownloadTaskResult> {
  return downloadFunction(items, context);
}

export function getService(): PikPakDownloadService {
  if (service === undefined) {
    service = new PikPakDownloadService({
      createClient: pikPakCreateClient,
      readCredentials: readPageCredentials,
      getConsent,
      setConsent,
      checkIntegrity,
      download,
      sleep: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
    });
  }
  return service;
}

export async function handlePikPakPageCore(
  request: unknown,
  sender: Sender,
  listing?: PikPakRequestContext["listing"],
  job?: PikPakRequestContext["job"],
): Promise<PikPakPageResult> {
  const page = senderPikPakPage(sender);
  if (!page.ok) return { ok: false, error: page.error };
  return getService().handle(request as PikPakPageRequest, {
    tabId: page.tabId,
    pageUrl: page.pageUrl,
    listing,
    job,
  });
}

/**
 * 只读快照：供页面内悬浮球把「拖到的卡片/缩略图」精确对应到真实文件 ID。
 * 不转存、不下载、不返回凭证；仅允许当前 PikPak 分享页的顶层 frame 调用。
 */
export async function handlePikPakSnapshotCore(
  sender: Sender,
): Promise<PikPakPageResult> {
  const page = senderPikPakPage(sender);
  if (!page.ok) return { ok: false, error: page.error };
  const result = await getService().handle(
    { op: "snapshot" },
    { tabId: page.tabId, pageUrl: page.pageUrl },
  );
  if (!result.ok) return result;
  return { ok: true, items: result.items ?? [] };
}
