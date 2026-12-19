/**
 * 资源入库策略：分类型大小阈值、置信度与「是否值得展示」。
 *
 * 噪音 / API 判断由规则引擎（`builtin.noise.*`）负责，blob/data 过滤在入库前完成；
 * 这里只保留大小与置信度逻辑。
 */
import type {
  ConfidenceLevel,
  DetectedResource,
  DetectionMethod,
  ResourceType,
} from "@/utils/resource-types";

/** 分类型最低大小阈值（字节），-1 表示不限。低于阈值的资源被认为是噪音（预加载片段、缩略图等）。 */
export const SIZE_THRESHOLDS: Record<ResourceType, number> = {
  video: 500 * 1024,
  audio: 100 * 1024,
  document: -1,
  archive: -1,
  image: 32 * 1024,
  executable: -1,
  torrent: -1,
  stream: -1,
  subtitle: -1,
  magnet: -1,
  other: 50 * 1024,
};

/**
 * 根据资源属性计算可信度：
 * - high：attachment、stream manifest、torrent/executable/subtitle/magnet、已知类型且超过阈值；
 * - medium：已知类型但大小未知、图片超过阈值、> 1MB 的未知类型；
 * - low：小文件、无法归类或其余噪音。
 *
 * `api-scan` 只接收能明确归类为媒体 / 清单 / 图片 / 文档 / 压缩包等资源的 URL，且是“不打开条目
 * 也能看到并下载”的主要来源，因此按已知类型给 medium；无法归类的地址在扫描阶段已排除。
 */
export function computeConfidence(
  type: ResourceType,
  size: number,
  detectedBy: DetectionMethod,
  isAttachment?: boolean,
): ConfidenceLevel {
  if (isAttachment) return "high";
  if (detectedBy === "api-scan") return type === "other" ? "low" : "medium";
  if (type === "stream") return "high";
  if (type === "torrent" || type === "executable" || type === "subtitle" || type === "magnet") {
    return "high";
  }

  const threshold = SIZE_THRESHOLDS[type];
  if (type !== "other" && type !== "image") {
    // 阈值 -1（文档 / 压缩包）= 不设下限：大小已知即为 high，而不是落进「低于阈值」。
    if (size > 0 && (threshold <= 0 || size >= threshold)) return "high";
    if (size <= 0) return "medium"; // 大小未知，但类型明确
    return "low";
  }

  if (type === "image") {
    if (size > 0 && size >= (threshold > 0 ? threshold : 32 * 1024)) return "medium";
    // DOM 扫描到的图片拿不到响应头大小（0 表示未知），不应据此归为「不值得展示」：
    // 尺寸门槛已在扫描端用 naturalWidth 卡住小图标。
    if (size <= 0) return "medium";
    return "low";
  }

  if (size > 0 && size >= 1024 * 1024) return "medium";
  return "low";
}

/**
 * 判断资源是否值得入库：分类型大小阈值（attachment 豁免）与小图标过滤。
 *
 * 小于阈值的音视频照样入库（可信度为 low）：它们常是 MSE 分片，是把播放元素关联到清单候选的
 * 证据；未关联到元素的 low 候选由视图默认隐藏，所以预览短片 / 广告片段不会冒出来。
 */
export function isWorthShowing(resource: DetectedResource): boolean {
  if (resource.type === "magnet") return true;
  if (resource.type === "video" || resource.type === "audio" || resource.type === "stream") return true;

  if (resource.size > 0) {
    const threshold = SIZE_THRESHOLDS[resource.type];
    if (threshold > 0 && resource.size < threshold && !resource.isAttachment) {
      return false;
    }
  }

  // 图片：< 8KB 的明显是小图标。
  if (resource.type === "image" && resource.size > 0 && resource.size < 8 * 1024) {
    return false;
  }

  return true;
}
