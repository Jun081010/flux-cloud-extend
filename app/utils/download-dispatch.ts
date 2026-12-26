/**
 * 下载投递路由层
 *
 * 职责：根据用户设置的 remoteMode，在 NMH（桌面 App，Native Messaging）与
 * 远程 HTTP 下载源（fluxdown_server）之间路由下载请求 / 可用性探测，对上层
 * （background.ts、popup）暴露与 native-messaging.ts 完全同名同签名的 5 个
 * 导出函数——调用方只需换 import 源，函数名、参数、返回值形状不变。
 *
 * === 路由策略（FluxDownSettings.remoteMode） ===
 *
 *   - "off"（默认）：直透 NMH，行为与远程功能上线前完全一致。
 *   - "always"：直透远程 HTTP；warmupNativeHost 变为 no-op（远程通道无冷启动
 *     问题，无需预热），checkFluxDownAvailable* 改为 remotePing。
 *   - "fallback"：优先本机。批量只在确认本机不可达或 Android 无法承载时改投。
 *     部分送达、回执不明或批量调用抛错时不整批重送。可用性探测取
 *     "NMH ping 或 remote ping 任一成功"。
 *
 * remoteUrl 未配置或当前地址/token 未验证时，远程通道视为不可用，路由退化为
 * "off"。需要远程且凭据齐全时先自动补验；失败后 30 秒内不重复等待网络超时，
 * 仅本次退回桌面通道，保留所选远程模式以便连接恢复后自动继续投递。
 *
 * 「本机」通道在桌面是 NMH；Android 版浏览器没有 Native Messaging，本机通道改为 Intent 唤起
 * FluxDown Android App（background/android-handoff.ts），可用性探测恒为可达。
 *
 * === 设置读取策略：缓存 + storage.onChanged 失效 ===
 *
 * 与 background.ts 自身的设置缓存策略一致：缓存永不主动过期，只在
 * storage.sync 的 settings 或 storage.local 的远程配置变化时失效。
 *
 * 选择缓存而非"每次读取"的关键原因是 warmupNativeHost：它是同步触发的
 * fire-and-forget 优化（见 native-messaging.ts 对应函数文档），调用后必须
 * 立即发出 NMH warmup ping、不等待任何异步 I/O，让 App 冷启动与后续 cookie
 * 收集并行——插入一次 loadSettings() 的 await 会拖慢这一时序，在默认的
 * "off" 模式下也会引入原版没有的延迟，不满足"remoteMode=off 时行为与改动前
 * 完全一致"的验收要求。缓存未命中（Service Worker 刚冷启动，尚未发生过
 * 任何设置读取）时按 "off" 保守处理——无条件同步调用 nmh.nmhWarmupNativeHost()，
 * 与原版行为完全一致；随后异步补一次缓存填充，供后续调用使用真实值。
 */

import * as nmh from "./native-messaging";
import { aggregateBatchResponses, readDeliveryReceipt } from "./delivery-receipt";
import {
  getCachedSettings,
  peekCachedSettings,
} from "@/background/settings-cache";
import type {
  ApiResponse,
  DownloadRequest,
  BatchDownloadItem,
} from "./native-messaging";
import {
  remoteSendDownloadRequest,
  remoteSendBatchDownloadRequest,
  remotePing,
} from "./remote-server";
import type { RemoteServerConfig } from "./remote-server";
import { ensureRemoteSettingsVerified } from "./settings";
import type { FluxDownSettings, RemoteMode } from "./settings";
import { isAndroidPlatform, peekAndroidPlatform } from "./platform";
import {
  ANDROID_UNSUPPORTED_MESSAGES,
  androidSendBatchDownloadRequest,
  androidSendDownloadRequest,
} from "@/background/android-handoff";

export { isUnreachableFailure } from "./delivery-receipt";

// ──────────────────────────────────────────────────────────────
// 本机通道：桌面 = NMH；Android（浏览器没有 Native Messaging）= Intent 唤起 FluxDown App。
// ──────────────────────────────────────────────────────────────

/** Android 的 Intent 通道无法探测 App 是否安装，视为始终可投递。 */
async function localAvailable(withRetry: boolean): Promise<boolean> {
  if (await isAndroidPlatform()) return true;
  return withRetry ? nmh.nmhCheckFluxDownAvailableWithRetry() : nmh.nmhCheckFluxDownAvailable();
}

/** 下载回执是否未确认。连接探测的不可达状态由 isUnreachableFailure 单独报告。 */
export function isDeliveryUncertainFailure(response: ApiResponse): boolean {
  return readDeliveryReceipt(response, response.channel ?? "local", response.batch?.total).kind === "uncertain";
}

// ──────────────────────────────────────────────────────────────
// 设置读取：与 background 共用 settings-cache（单一缓存，见该模块说明）
// ──────────────────────────────────────────────────────────────

async function getRoutingSettings(): Promise<FluxDownSettings> {
  return ensureRemoteSettingsVerified(await getCachedSettings());
}

/** 当前设置下的实际路由模式（remoteUrl 未配置或未验证时为 "off"）。 */
export async function effectiveRemoteMode(): Promise<RemoteMode> {
  return effectiveMode(toRoutingConfig(await getRoutingSettings()));
}

interface RoutingConfig {
  mode: RemoteMode;
  remote: RemoteServerConfig;
}

function remoteConfigOf(settings: FluxDownSettings): RemoteServerConfig {
  return {
    remoteUrl: settings.remoteUrl?.trim() ?? "",
    remoteToken: settings.remoteToken ?? "",
  };
}

function toRoutingConfig(settings: FluxDownSettings): RoutingConfig {
  return {
    mode: settings.remoteVerified ? settings.remoteMode : "off",
    remote: remoteConfigOf(settings),
  };
}

/** remoteUrl 为空则远程通道不可用，等价于 "off"（见文件头说明）。 */
function effectiveMode(cfg: RoutingConfig): RemoteMode {
  return cfg.remote.remoteUrl ? cfg.mode : "off";
}

/** 显式指定通道时（UI 的「发到本机 / 发到远程」）绕过 remoteMode 路由。 */
export type DispatchChannel = "local" | "remote";

/** 单条、批量和显式选路共用同一出口。异常只能说明缺回执，不能据此再发一次。 */
async function routeDownload(
  channel: DispatchChannel | undefined,
  local: (android: boolean) => Promise<ApiResponse>,
  remote: (config: RemoteServerConfig) => Promise<ApiResponse>,
  batchSize?: number,
): Promise<ApiResponse> {
  async function sendOnce(target: DispatchChannel, send: () => Promise<ApiResponse>) {
    try {
      return readDeliveryReceipt(await send(), target, batchSize);
    } catch {
      return readDeliveryReceipt(undefined, target, batchSize);
    }
  }

  const cfg = channel === "local" ? undefined : toRoutingConfig(await getRoutingSettings());
  const mode = cfg ? effectiveMode(cfg) : "off";
  async function sendRemote() {
    if (!cfg?.remote.remoteUrl) return { success: false, channel: "remote" as const, message: "remote_not_configured" };
    return (await sendOnce("remote", () => remote(cfg.remote))).response;
  }
  if (channel === "remote" || mode === "always") return sendRemote();

  let android = false;
  const receipt = await sendOnce("local", async () => {
    android = await isAndroidPlatform();
    return local(android);
  });
  const { response } = receipt;
  // 只有本机未写入或 Android 在发出 Intent 前判明不支持时可以整批改投。
  const unsupported = android && receipt.kind === "rejected" && ANDROID_UNSUPPORTED_MESSAGES.has(response.message ?? "");
  if (mode === "fallback" && !response.batch && (receipt.kind === "prewrite" || unsupported)) return sendRemote();
  return response;
}

export function sendDownloadRequest(
  request: DownloadRequest,
  channel?: DispatchChannel,
): Promise<ApiResponse> {
  return routeDownload(
    channel,
    android => android ? androidSendDownloadRequest(request) : nmh.nmhSendDownloadRequest(request),
    cfg => remoteSendDownloadRequest(request, cfg),
  );
}

/**
 * 固定并发度分批执行一组异步任务，返回结果顺序与输入顺序一致。用于给
 * `remoteSendBatchPreservingAudio` 的音轨条目逐条 POST 加并发闸门——批量
 * 入口对条数唯一的约束是 NMH 侧的 1000（`MAX_BATCH_ITEMS`），远程路径此前
 * 没有任何闸门，用户「全选」多清晰度面板会瞬间发起数十~上百条并发连接，
 * 容易撞连接数/限流并让 `DOWNLOAD_TIMEOUT_MS` 虚假超时。
 */
async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  async function worker(): Promise<void> {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]);
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, () => worker()),
  );
  return results;
}

const TRACK_PAIR_FANOUT_CONCURRENCY = 6;

/**
 * 服务端 /download/batch 把整批 URL 共用「首个非空」的 cookies/referrer/headers，
 * 且丢弃 filename/fileSize/mimeType/method/body/audioUrl。因此只有上下文完全相同、
 * 且不带这些逐条字段的条目才能安全合并为一次批量 POST；其余逐条 POST /download，
 * 避免 A 站的 Cookie/Authorization 被发往批内其他主机。
 */
function batchContextKey(item: BatchDownloadItem): string | null {
  if (
    item.audioUrl ||
    item.filename ||
    item.mimeType ||
    item.method ||
    item.body ||
    (item.fileSize !== undefined && item.fileSize > 0)
  ) {
    return null;
  }
  return JSON.stringify([
    item.cookies ?? "",
    item.referrer ?? "",
    Object.entries(item.headers ?? {}).sort(([a], [b]) => (a < b ? -1 : 1)),
  ]);
}

async function remoteSendBatchPreservingAudio(
  items: BatchDownloadItem[],
  cfg: RemoteServerConfig,
): Promise<ApiResponse> {
  const groups = new Map<string, BatchDownloadItem[]>();
  const singles: BatchDownloadItem[] = [];
  for (const item of items) {
    const key = batchContextKey(item);
    if (key === null) {
      singles.push(item);
      continue;
    }
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  // 单条成组没有合并收益，走单条端点（保留 filename 之外的全部字段）。
  const units: Array<{ size: number; run: () => Promise<ApiResponse> }> = [];
  for (const group of groups.values()) {
    if (group.length === 1) singles.push(group[0]);
    else
      units.push({
        size: group.length,
        run: () => remoteSendBatchDownloadRequest(group, cfg),
      });
  }
  for (const item of singles) {
    units.push({ size: 1, run: () => remoteSendDownloadRequest(item, cfg) });
  }

  // 各单元互相独立，受统一并发闸门约束（见 mapWithConcurrency）。
  const results = await mapWithConcurrency(
    units,
    TRACK_PAIR_FANOUT_CONCURRENCY,
    async (unit): Promise<ApiResponse> => {
      try {
        return await unit.run();
      } catch {
        // 其余单元可能已经送达。只标记本次回执缺失，不让异常触发整批重试。
        return { success: false, data: { deliveryUncertain: true } };
      }
    },
  );
  return aggregateBatchResponses(results, units.map(unit => unit.size), "remote");
}

export function sendBatchDownloadRequest(
  items: BatchDownloadItem[],
  channel?: DispatchChannel,
): Promise<ApiResponse> {
  return routeDownload(
    channel,
    android => android ? androidSendBatchDownloadRequest(items) : nmh.nmhSendBatchDownloadRequest(items),
    cfg => remoteSendBatchPreservingAudio(items, cfg),
    items.length,
  );
}

/**
 * 预热链路（同步 fire-and-forget，见文件头缓存策略说明）。
 * 远程 HTTP 通道无冷启动问题，仅当已确认 "always" 模式时才 no-op；
 * 缓存未命中或 "off"/"fallback" 一律照常预热 NMH。
 */
export function warmupNativeHost(): void {
  const cached = peekCachedSettings();
  const cfg = cached ? toRoutingConfig(cached) : null;
  if (cfg && effectiveMode(cfg) === "always") return;
  // Android 没有 Native Messaging，本机通道是 Intent，无需预热。
  if (peekAndroidPlatform() === true) return;

  nmh.nmhWarmupNativeHost();

  // 缓存尚未填充（SW 冷启动后首次调用）时顺带异步预热一次，不阻塞本次调用，
  // 让后续调用（以及本函数下次调用）尽快用上真实设置值。
  if (!cached) void getCachedSettings().catch(() => {});
}

export async function checkFluxDownAvailable(): Promise<boolean> {
  const cfg = toRoutingConfig(await getRoutingSettings());
  const mode = effectiveMode(cfg);

  if (mode === "off") {
    return localAvailable(false);
  }
  if (mode === "always") {
    const result = await remotePing(cfg.remote);
    return result.success === true;
  }

  // fallback：本机或 remote 任一可达即视为可用。
  const [nmhUp, remoteUp] = await Promise.all([
    localAvailable(false).catch(() => false),
    remotePing(cfg.remote)
      .then((r) => r.success === true)
      .catch(() => false),
  ]);
  return nmhUp || remoteUp;
}

/** 远程通道（已配置且已验证、remoteMode 非 off）当前是否可达；不探测 NMH。 */
export async function checkRemoteAvailable(): Promise<boolean> {
  const cfg = toRoutingConfig(await getRoutingSettings());
  if (effectiveMode(cfg) === "off") return false;
  const result = await remotePing(cfg.remote);
  return result.success === true;
}

/**
 * 带一次重连重试的可用性探测（NMH 侧沿用原重试语义）。
 * fallback 模式同样取"NMH 或 remote 任一可达"。
 */
export async function checkFluxDownAvailableWithRetry(): Promise<boolean> {
  const cfg = toRoutingConfig(await getRoutingSettings());
  const mode = effectiveMode(cfg);

  if (mode === "off") {
    return localAvailable(true);
  }
  if (mode === "always") {
    const result = await remotePing(cfg.remote);
    return result.success === true;
  }

  const [nmhUp, remoteUp] = await Promise.all([
    localAvailable(true).catch(() => false),
    remotePing(cfg.remote)
      .then((r) => r.success === true)
      .catch(() => false),
  ]);
  return nmhUp || remoteUp;
}
