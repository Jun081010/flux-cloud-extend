import { describe, expect, test } from "bun:test";
import { compileBundled } from "@/rules/engine";
import { SCAN_SELECTOR } from "@/page/dom-scan";
import { scanShadowResources } from "./shadow-scan";

class FakeElement {
  tagName: string;
  src = "";
  currentSrc = "";
  srcset = "";
  alt = "";
  width = 0;
  height = 0;
  parentElement = null;
  poster = "";
  href = "";
  download = "";
  naturalWidth = 1000;
  naturalHeight = 1000;
  textContent = "";
  private attrs = new Map<string, string>();
  shadowRoot: FakeShadowRoot | null = null;
  constructor(tag: string, attrs: Record<string, string> = {}) {
    this.tagName = tag.toUpperCase();
    for (const [k, v] of Object.entries(attrs)) this.attrs.set(k, v);
  }
  getAttribute(name: string): string | null { return this.attrs.get(name) ?? null; }
  hasAttribute(name: string): boolean { return this.attrs.has(name); }
  querySelectorAll(): FakeElement[] { return []; }
}
class FakeShadowRoot {
  host: FakeElement | null = null;
  children: FakeElement[] = [];
  constructor(host: FakeElement) { this.host = host; }
  querySelectorAll(selector: string): FakeElement[] {
    if (selector === "*") return this.children;
    return this.children.filter((el) => selector.includes(el.tagName.toLowerCase()));
  }
}

describe("scanShadowResources", () => {
  const engine = compileBundled({ sniffImages: true });
  const ctx = {
    classify: (url: string) => engine.classify(url),
    sniffImages: true,
    keyOf: () => undefined,
  };

  test("递归扫描开放与 closed shadow root 里的图片、视频和文件链接", () => {
    const host = new FakeElement("div");
    const shadow = new FakeShadowRoot(host);
    const img = new FakeElement("img");
    img.src = "https://pbs.twimg.com/media/abc?format=jpg&name=orig";
    const file = new FakeElement("a");
    file.href = "https://cdn.example.com/manual.pdf";
    shadow.children = [img, file];
    host.shadowRoot = shadow;
    const nestedHost = new FakeElement("div");
    const nestedShadow = new FakeShadowRoot(nestedHost);
    const video = new FakeElement("video");
    video.src = "https://cdn.example.com/v.mp4";
    nestedShadow.children = [video];
    nestedHost.shadowRoot = nestedShadow;
    shadow.children.push(nestedHost);
    shadow.querySelectorAll = (selector: string) =>
      selector === "*" ? shadow.children : shadow.children.filter((el) => selector.includes(el.tagName.toLowerCase()));
    nestedShadow.querySelectorAll = (selector: string) =>
      selector === "*" ? nestedShadow.children : nestedShadow.children.filter((el) => selector.includes(el.tagName.toLowerCase()));
    const root = { querySelectorAll: () => [host] };

    const dom = { openOrClosedShadowRoot: (el: FakeElement) => el.shadowRoot };
    const urls = scanShadowResources(root as unknown as ParentNode, SCAN_SELECTOR, ctx, dom as never).map((r) => r.url);
    expect(urls).toContain("https://cdn.example.com/manual.pdf");
    expect(urls).toContain("https://cdn.example.com/v.mp4");
  });
});
