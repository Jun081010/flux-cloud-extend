import { checkElement, type ScanContext } from "@/page/dom-scan";
import type { ResourceMessagePayload } from "@/utils/resource-types";

/** 可读的 shadow root：内容脚本能用 openOrClosedShadowRoot 读 closed root。 */
function shadowRootOfElement(el: Element, dom?: { openOrClosedShadowRoot?: (host: HTMLElement) => ShadowRoot | null }): ShadowRoot | null {
  try {
    if (dom && typeof dom.openOrClosedShadowRoot === "function") {
      const root = dom.openOrClosedShadowRoot(el as HTMLElement);
      if (root) return root;
    }
  } catch {
    /* 非 shadow host 或权限不足时退回 open root */
  }
  return el.shadowRoot ?? null;
}

/**
 * 递归扫描 root 下所有 shadow root 里的媒体 / 图片 / 文件元素。
 * 不依赖 MAIN world 改写 attachShadow，避免页面非法调用 attachShadow 时把异常归到扩展。
 */
export function scanShadowResources(
  root: ParentNode,
  selector: string,
  ctx: ScanContext,
  dom?: { openOrClosedShadowRoot?: (host: HTMLElement) => ShadowRoot | null },
): ResourceMessagePayload[] {
  const out: ResourceMessagePayload[] = [];
  const seenRoots = new Set<ShadowRoot>();
  const visit = (parent: ParentNode): void => {
    for (const el of parent.querySelectorAll("*")) {
      const shadow = shadowRootOfElement(el, dom);
      if (!shadow || seenRoots.has(shadow)) continue;
      seenRoots.add(shadow);
      for (const node of shadow.querySelectorAll(selector)) {
        out.push(...checkElement(node, "dom-scan", ctx));
      }
      visit(shadow);
    }
  };
  try {
    visit(root);
  } catch {
    /* 单个 shadow root 异常不影响其他资源 */
  }
  return out;
}
