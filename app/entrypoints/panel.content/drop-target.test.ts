import { describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import type { CandidateRow, TabView } from "@/background/protocol";
import { DEFAULT_SITE_PROFILE } from "@/utils/site-profiles";
import type { MediaCandidate } from "@/utils/media-candidates";
import {
  cloudShareUrl,
  isPikPakShareDocument,
  matchPikPakItem,
  normalizeHttpUrl,
  pickImageUrl,
  resolveDropTargetAt,
  selectDropCandidate,
  upgradeImageUrl,
} from "./drop-target";

function candidate(id: string, videoUrl: string, overrides: Partial<MediaCandidate> = {}): MediaCandidate {
  return {
    id,
    title: id,
    type: "video",
    source: "direct",
    pageUrl: "https://example.com/watch",
    variants: [{ id: `${id}-v`, label: "1080p", videoUrl }],
    rawResourceIds: [],
    fragmentCount: 0,
    downloadable: true,
    ...overrides,
  };
}

function row(
  id: string,
  videoUrl: string,
  options: { elementKey?: string | null; playingVariantId?: string | null; audioUrl?: string } = {},
): CandidateRow {
  const media = candidate(id, videoUrl, options.audioUrl ? {} : {});
  if (options.audioUrl) media.variants[0].audioUrl = options.audioUrl;
  return {
    candidate: media,
    elementKey: options.elementKey ?? null,
    playingVariantId: options.playingVariantId ?? null,
    binding: "exact",
    ruleIds: [],
  };
}

function view(rows: CandidateRow[], activeElementKey: string | null = null): TabView {
  return {
    tabId: 7,
    pageUrl: "https://example.com/watch",
    pageTitle: "Test",
    version: 1,
    activeElementKey,
    playing: [],
    otherElements: [],
    unbound: rows,
    files: [],
    hiddenLowConfidence: 0,
    counts: {},
    handoff: { kind: "no-match", installed: 0 },
    site: { host: "example.com", profileKey: null, profile: DEFAULT_SITE_PROFILE },
    probe: "live",
  };
}

describe("normalizeHttpUrl", () => {
  test("接受 http/https 绝对地址并按 base 解析相对地址", () => {
    expect(normalizeHttpUrl("https://cdn.example.com/a.mp4")).toBe("https://cdn.example.com/a.mp4");
    expect(normalizeHttpUrl("/video/b.mp4?x=1", "https://example.com/watch")).toBe("https://example.com/video/b.mp4?x=1");
  });

  test("拒绝危险协议、空值、纯同页锚点及同页 URL", () => {
    expect(normalizeHttpUrl("javascript:alert(1)")).toBeNull();
    expect(normalizeHttpUrl("mailto:a@example.com")).toBeNull();
    expect(normalizeHttpUrl("data:video/mp4,AAAA")).toBeNull();
    expect(normalizeHttpUrl("blob:https://example.com/uuid")).toBeNull();
    expect(normalizeHttpUrl("")).toBeNull();
    expect(normalizeHttpUrl("#section")).toBeNull();
    expect(normalizeHttpUrl("https://example.com/watch#section", "https://example.com/watch")).toBeNull();
  });
});

describe("pickImageUrl", () => {
  const BASE = "https://example.com/page";

  function fakeImg(
    attrs: Record<string, string>,
    options: { currentSrc?: string; closest?: (selector: string) => Element | null } = {},
  ): HTMLImageElement {
    const el = {
      getAttribute: (name: string) => attrs[name] ?? null,
      closest: options.closest ?? (() => null),
      ownerDocument: { baseURI: BASE },
      currentSrc: options.currentSrc ?? "",
    };
    return el as unknown as HTMLImageElement;
  }

  function fakeSource(attrs: Record<string, string>): Element {
    return { getAttribute: (name: string) => attrs[name] ?? null } as unknown as Element;
  }

  function fakePicture(source: Element | null): Element {
    return { querySelector: () => source } as unknown as Element;
  }

  test("currentSrc 优先，相对地址按页面解析", () => {
    expect(pickImageUrl(fakeImg({}, { currentSrc: "https://cdn.example.com/a.png" }))).toBe(
      "https://cdn.example.com/a.png",
    );
    expect(pickImageUrl(fakeImg({ src: "/x/y.jpg" }))).toBe("https://example.com/x/y.jpg");
  });

  test("srcset 无 currentSrc/src 时选最大宽度档", () => {
    expect(pickImageUrl(fakeImg({ srcset: "a.png 320w, b.png 640w, c.png 640w" }))).toBe(
      "https://example.com/b.png",
    );
    expect(pickImageUrl(fakeImg({ srcset: "only.png" }))).toBe("https://example.com/only.png");
  });

  test("blob: currentSrc 回退到 picture source 与懒加载属性", () => {
    const img = fakeImg(
      { "data-src": "/lazy.png" },
      {
        currentSrc: "blob:https://example.com/uuid",
        closest: (selector) => (selector === "picture" ? fakePicture(fakeSource({ srcset: "p1.png 480w, p2.png 960w" })) : null),
      },
    );
    expect(pickImageUrl(img)).toBe("https://example.com/p2.png");
    expect(pickImageUrl(fakeImg({ "data-src": "/lazy.png" }, { currentSrc: "blob:https://example.com/uuid" }))).toBe(
      "https://example.com/lazy.png",
    );
  });

  test("外层 a[href] 指向图片时兜底，非图片扩展名不误发", () => {
    const img = fakeImg(
      {},
      {
        closest: (selector) => (selector === "a[href]" ? fakeSource({ href: "/pic.png" }) : null),
      },
    );
    expect(pickImageUrl(img)).toBe("https://example.com/pic.png");
    const other = fakeImg(
      {},
      {
        closest: (selector) => (selector === "a[href]" ? fakeSource({ href: "/detail" }) : null),
      },
    );
    expect(pickImageUrl(other)).toBeNull();
  });

  test("X 图片取原图：name 尺寸参数统一替换为 orig", () => {
    expect(upgradeImageUrl("https://pbs.twimg.com/media/HXVEogqbMAATWOY?format=jpg&name=900x900")).toBe(
      "https://pbs.twimg.com/media/HXVEogqbMAATWOY?format=jpg&name=orig",
    );
    expect(upgradeImageUrl("https://pbs.twimg.com/media/AbC?name=small")).toBe(
      "https://pbs.twimg.com/media/AbC?format=jpg&name=orig",
    );
    expect(
      pickImageUrl(fakeImg({}, { currentSrc: "https://pbs.twimg.com/media/HXVEogqbMAATWOY?format=jpg&name=900x900" })),
    ).toBe("https://pbs.twimg.com/media/HXVEogqbMAATWOY?format=jpg&name=orig");
  });

  test("X 原图升级覆盖帖子预览图，其它地址不误改", () => {
    const other = "https://pbs.twimg.com/profile_images/123/AbC?name=large";
    expect(upgradeImageUrl(other)).toBe(other);
    const cdn = "https://cdn.example.com/media/a.jpg?name=small";
    expect(upgradeImageUrl(cdn)).toBe(cdn);
    expect(upgradeImageUrl("https://pbs.twimg.com/card_img/1/AbC?name=small")).toBe(
      "https://pbs.twimg.com/card_img/1/AbC?format=jpg&name=orig",
    );
    expect(upgradeImageUrl("https://pbs.twimg.com/media/AbC")).toBe(
      "https://pbs.twimg.com/media/AbC?format=jpg&name=orig",
    );
  });
});

describe("resolveDropTargetAt", () => {
  const rect = (left: number, top: number, width: number, height: number): DOMRect =>
    ({ left, top, right: left + width, bottom: top + height, width, height, x: left, y: top }) as DOMRect;

  function fakeElement(options: {
    localName: string;
    attrs?: Record<string, string>;
    currentSrc?: string;
    rect: DOMRect;
    parent?: Element | null;
  }): Element {
    const attrs = options.attrs ?? {};
    return {
      localName: options.localName,
      shadowRoot: null,
      currentSrc: options.currentSrc ?? "",
      getAttribute: (name: string) => attrs[name] ?? null,
      hasAttribute: (name: string) => name in attrs,
      closest: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
      parentElement: options.parent ?? null,
      ownerDocument: { baseURI: "https://x.com/a/status/1" },
      getBoundingClientRect: () => options.rect,
    } as unknown as Element;
  }

  function fakeDoc(
    element: Element,
    media: Element[],
    images: Element[] = [],
    href = "https://x.com/a/status/1",
    extra: Record<string, Element[]> = {},
  ) {
    return {
      elementFromPoint: () => element,
      querySelectorAll: (selector: string) => {
        if (selector === "video,audio") return media;
        if (selector === "img") return images;
        return extra[selector] ?? [];
      },
      location: { href },
      baseURI: href,
    } as unknown as Document;
  }

  test("视频被透明控制层覆盖时仍按矩形命中 video", () => {
    const overlay = {
      localName: "div",
      shadowRoot: null,
      closest: () => null,
      getBoundingClientRect: () => rect(0, 0, 640, 360),
    } as unknown as Element;
    const video = {
      localName: "video",
      currentSrc: "blob:https://x.com/123",
      getAttribute: () => null,
      ownerDocument: { baseURI: "https://x.com/a/status/1" },
      getBoundingClientRect: () => rect(0, 0, 640, 360),
    } as unknown as HTMLVideoElement;
    const target = resolveDropTargetAt(320, 180, fakeDoc(overlay, [video]));
    expect(target.kind).toBe("media");
    expect(target.element).toBe(video);
    expect(target.kind === "media" ? target.url : null).toBe("blob:");
  });

  test("大图被覆盖层挡住时仍返回升级后的原图地址", () => {
    const overlay = {
      localName: "div",
      shadowRoot: null,
      closest: () => null,
      getBoundingClientRect: () => rect(0, 0, 600, 400),
    } as unknown as Element;
    const img = {
      localName: "img",
      currentSrc: "https://pbs.twimg.com/card_img/123/abc?format=jpg&name=small",
      getAttribute: () => null,
      closest: () => null,
      ownerDocument: { baseURI: "https://x.com/a/status/1" },
      getBoundingClientRect: () => rect(0, 0, 600, 400),
    } as unknown as HTMLImageElement;
    const target = resolveDropTargetAt(300, 200, fakeDoc(overlay, [], [img]));
    expect(target.kind).toBe("image");
    expect(target.kind === "image" ? target.url : null).toBe(
      "https://pbs.twimg.com/card_img/123/abc?format=jpg&name=orig",
    );
  });

  test("X 视频未播放时拖到封面，按封面 mediaId 还原为视频落点", () => {
    const overlay = {
      localName: "div",
      shadowRoot: null,
      closest: () => null,
      getBoundingClientRect: () => rect(0, 0, 600, 400),
    } as unknown as Element;
    const img = {
      localName: "img",
      currentSrc: "https://pbs.twimg.com/amplify_video_thumb/2123221745079668737/img/AbC?format=jpg&name=small",
      getAttribute: () => null,
      closest: () => null,
      ownerDocument: { baseURI: "https://x.com/a/status/1" },
      getBoundingClientRect: () => rect(0, 0, 600, 400),
    } as unknown as HTMLImageElement;
    const target = resolveDropTargetAt(300, 200, fakeDoc(overlay, [], [img]));
    expect(target.kind).toBe("media");
    expect(target.kind === "media" ? target.mediaId : null).toBe("2123221745079668737");
    expect(target.kind === "media" ? target.url : "unexpected").toBeNull();
  });

  test("文本节点能同时识别 PikPak 链接与提取码", () => {
    const textElement = {
      localName: "span",
      shadowRoot: null,
      closest: () => null,
      textContent: "PikPak 链接：mypikpak.com/s/abc123/file456 提取码：xyz4",
    } as unknown as Element;
    const target = resolveDropTargetAt(10, 10, fakeDoc(textElement, []));
    expect(target.kind).toBe("share");
    expect(target.kind === "share" ? target.url : null).toBe("https://mypikpak.com/s/abc123/file456");
    expect(target.kind === "share" ? target.code : null).toBe("xyz4");
  });

  test("video 元素的 poster 也能提供媒体 ID", () => {
    const overlay = {
      localName: "div",
      shadowRoot: null,
      closest: () => null,
      getBoundingClientRect: () => rect(0, 0, 640, 360),
    } as unknown as Element;
    const video = {
      localName: "video",
      currentSrc: "",
      getAttribute: (name: string) =>
        name === "poster" ? "https://pbs.twimg.com/amplify_video_thumb/555/img/x.jpg" : null,
      ownerDocument: { baseURI: "https://x.com/a/status/1" },
      getBoundingClientRect: () => rect(0, 0, 640, 360),
    } as unknown as HTMLVideoElement;
    const target = resolveDropTargetAt(320, 180, fakeDoc(overlay, [video]));
    expect(target.kind).toBe("media");
    expect(target.kind === "media" ? target.mediaId : null).toBe("555");
  });

  test("X 视频缩略图被 button 点击层覆盖时仍命中视频落点", () => {
    const button = fakeElement({
      localName: "button",
      rect: rect(0, 0, 600, 400),
    });
    const img = fakeElement({
      localName: "img",
      attrs: {},
      currentSrc: "https://pbs.twimg.com/amplify_video_thumb/2123221745079668737/img/AbC?format=jpg&name=small",
      rect: rect(0, 0, 600, 400),
    });
    const target = resolveDropTargetAt(300, 200, fakeDoc(button, [], [img]));
    expect(target.kind).toBe("media");
    expect(target.kind === "media" ? target.mediaId : null).toBe("2123221745079668737");
  });

  test("CSS background-image 视频封面也能还原为视频落点", () => {
    const overlay = fakeElement({ localName: "div", rect: rect(0, 0, 600, 400) });
    const card = fakeElement({
      localName: "div",
      attrs: {
        style:
          "background-image: url('https://pbs.twimg.com/ext_tw_video_thumb/777/img/x.jpg?name=small')",
      },
      rect: rect(0, 0, 600, 400),
    });
    const doc = fakeDoc(overlay, [], [], "https://x.com/a/status/1", {
      "[style*='background-image'], [data-bg], [data-background]": [card],
    });
    const target = resolveDropTargetAt(300, 200, doc);
    expect(target.kind).toBe("media");
    expect(target.kind === "media" ? target.mediaId : null).toBe("777");
  });

  test("缩略图在带文件直链的卡片里时识别为文件而不是图片", () => {
    const link = fakeElement({
      localName: "a",
      attrs: { href: "https://cdn.example.com/files/movie.mp4" },
      rect: rect(0, 0, 600, 400),
    });
    const img = fakeElement({
      localName: "img",
      attrs: {},
      currentSrc: "https://cdn.example.com/thumbs/movie.jpg",
      rect: rect(0, 0, 600, 400),
      parent: link,
    });
    const target = resolveDropTargetAt(300, 200, fakeDoc(img, [], [img]));
    expect(target.kind).toBe("file");
    expect(target.kind === "file" ? target.url : null).toBe("https://cdn.example.com/files/movie.mp4");
  });

  test("卡片内有唯一 video 时封面图优先还原为视频", () => {
    const card = fakeElement({ localName: "div", rect: rect(0, 0, 600, 400) });
    const video = {
      localName: "video",
      currentSrc: "https://cdn.example.com/v.mp4",
      getAttribute: () => null,
      querySelector: () => null,
      ownerDocument: { baseURI: "https://x.com/a/status/1" },
      getBoundingClientRect: () => rect(0, 0, 600, 400),
    } as unknown as HTMLVideoElement;
    card.querySelectorAll = (() => [video]) as unknown as Element["querySelectorAll"];
    const img = fakeElement({
      localName: "img",
      attrs: {},
      currentSrc: "https://cdn.example.com/thumbs/movie.jpg",
      rect: rect(0, 0, 600, 400),
      parent: card,
    });
    const target = resolveDropTargetAt(300, 200, fakeDoc(img, [], [img]));
    expect(target.kind).toBe("media");
    expect(target.kind === "media" ? target.url : null).toBe("https://cdn.example.com/v.mp4");
  });
});

describe("cloudShareUrl", () => {
  test("识别网盘厂商域名 + /s/ 分享路径，保留提取码 query", () => {
    expect(cloudShareUrl("https://pan.baidu.com/s/19yEaTn2saNsXxEhqjFqSLw?pwd=ju56")).toBe(
      "https://pan.baidu.com/s/19yEaTn2saNsXxEhqjFqSLw?pwd=ju56",
    );
    expect(cloudShareUrl("https://pan.quark.cn/s/abc123")).toBe("https://pan.quark.cn/s/abc123");
    expect(cloudShareUrl("https://mypikpak.com/s/abc123/file456?p=xyz4")).toBe(
      "https://mypikpak.com/s/abc123/file456?p=xyz4",
    );
    expect(cloudShareUrl("https://www.mypikpak.net/s/abc123?pass_code=xyz4")).toBe(
      "https://www.mypikpak.net/s/abc123?pass_code=xyz4",
    );
  });

  test("识别 123 / 天翼 / 移动云盘的真实分享路径", () => {
    expect(cloudShareUrl("https://1814931019.share.123pan.cn/123pan/yPpeVv-WCTWh")).toBe(
      "https://1814931019.share.123pan.cn/123pan/yPpeVv-WCTWh",
    );
    expect(cloudShareUrl("https://cloud.189.cn/web/share?code=VbAnmuiq6Bfm")).toBe(
      "https://cloud.189.cn/web/share?code=VbAnmuiq6Bfm",
    );
    expect(cloudShareUrl("https://yun.139.com/shareweb/#/w/i/2yA8y7Ni6Kz7i")).toBe(
      "https://yun.139.com/shareweb/#/w/i/2yA8y7Ni6Kz7i",
    );
    expect(cloudShareUrl("https://yun.139.com/w/#/share?linkId=abc")).toBe(
      "https://yun.139.com/w/#/share?linkId=abc",
    );
  });

  test("非厂商域名、非分享路径、危险协议一律拒绝", () => {
    expect(cloudShareUrl("https://example.com/s/abc")).toBeNull();
    expect(cloudShareUrl("https://pan.baidu.com/watch/abc")).toBeNull();
    expect(cloudShareUrl("https://pan.baidu.com/")).toBeNull();
    expect(cloudShareUrl("https://cloud.189.cn/web/main")).toBeNull();
    expect(cloudShareUrl("https://1814931019.share.123pan.cn/")).toBeNull();
    expect(cloudShareUrl("https://mypikpak.com/drive/my")).toBeNull();
    expect(cloudShareUrl("https://pikpak.me/s/abc")).toBeNull();
    expect(cloudShareUrl("javascript:alert(1)")).toBeNull();
    expect(cloudShareUrl("not a url")).toBeNull();
  });
});

describe("selectDropCandidate", () => {
  test("优先匹配 videoUrl 与 audioUrl，并使用播放中清晰度", () => {
    const matched = row("matched", "https://cdn.example.com/v.mp4", { playingVariantId: "matched-v" });
    const audioMatched = row("audio", "https://cdn.example.com/other.mp4", { audioUrl: "https://cdn.example.com/a.m4a" });
    const active = row("active", "https://cdn.example.com/active.mp4", { elementKey: "active" });
    const result = selectDropCandidate(view([active, matched, audioMatched], "active"), "https://cdn.example.com/a.m4a");
    expect(result?.row.candidate.id).toBe("audio");
    expect(result?.variantId).toBe("audio-v");
    expect(result?.reason).toBeNull();
  });

  test("URL 不匹配时回退到当前活动元素对应行", () => {
    const active = row("active", "https://cdn.example.com/active.mp4", { elementKey: "active" });
    const first = row("first", "https://cdn.example.com/first.mp4");
    const result = selectDropCandidate(view([first, active], "active"), "blob:");
    expect(result?.row.candidate.id).toBe("active");
    expect(result?.variantId).toBe("active-v");
  });

  test("活动元素无对应行时退到第一个可下载候选", () => {
    const first = row("first", "https://cdn.example.com/first.mp4");
    const second = row("second", "https://cdn.example.com/second.mp4");
    expect(selectDropCandidate(view([first, second], "missing"), null)?.row.candidate.id).toBe("first");
  });

  test("优先使用小球落到的元素 key，而不是当前活动元素", () => {
    const active = row("active", "https://cdn.example.com/active.mp4", { elementKey: "active" });
    const hovered = row("hovered", "https://cdn.example.com/hovered.mp4", { elementKey: "hovered" });
    const result = selectDropCandidate(view([active, hovered], "active"), "blob:", "hovered");
    expect(result?.row.candidate.id).toBe("hovered");
  });

  test("无候选返回 null", () => {
    expect(selectDropCandidate(view([]), "blob:")).toBeNull();
    expect(selectDropCandidate(null, "blob:")).toBeNull();
  });

  test("protected / browserOnly 候选不会被选中下载", () => {
    const protectedRow = row("protected", "https://cdn.example.com/protected.mp4");
    protectedRow.candidate.protected = true;
    const browserOnlyRow = row("browser", "https://cdn.example.com/browser.mp4");
    browserOnlyRow.candidate.browserOnly = true;
    const unusable = row("fragments", "https://cdn.example.com/fragments.mp4");
    unusable.candidate.downloadable = false;
    const result = selectDropCandidate(view([unusable, protectedRow, browserOnlyRow]), "blob:");
    expect(result?.row.candidate.id).toBe("protected");
    expect(result?.reason).toBe("protected");

    const resultWithoutProtected = selectDropCandidate(view([unusable, browserOnlyRow]), "blob:");
    expect(resultWithoutProtected?.row.candidate.id).toBe("browser");
    expect(resultWithoutProtected?.reason).toBe("browserOnly");
    expect(selectDropCandidate(view([unusable]), "blob:")).toBeNull();
  });

  test("封面 mediaId 精确匹配对应视频流，匹配不到不误下其它视频", () => {
    const first = row("first", "https://video.twimg.com/amplify_video/111/pl/a.m3u8");
    const second = row("second", "https://video.twimg.com/ext_tw_video/222/pu/vid/1.mp4");
    const result = selectDropCandidate(view([first, second], "first"), "blob:", null, "222");
    expect(result?.row.candidate.id).toBe("second");
    expect(selectDropCandidate(view([first, second], "first"), "blob:", null, "333")).toBeNull();
  });

  test("唯一可下载候选允许 mediaId 兜底", () => {
    const only = row("only", "https://cdn.example.com/only.mp4");
    const result = selectDropCandidate(view([only]), null, null, "999");
    expect(result?.row.candidate.id).toBe("only");
  });

  test("X 封面 mediaId 匹配不到时，唯一候选属于其它 X 媒体也不兜底", () => {
    const other = row("other", "https://video.twimg.com/amplify_video/111/pl/a.m3u8");
    expect(selectDropCandidate(view([other]), null, null, "999")).toBeNull();
  });

  test("图片落点禁用兜底：普通图片不误判为视频", () => {
    const first = row("first", "https://video.twimg.com/amplify_video/111/pl/a.m3u8");
    const second = row("second", "https://video.twimg.com/amplify_video/222/pl/b.m3u8");
    // 图片 URL 与任何视频候选都不匹配，且不允许兜底 → null，调用方按图片下载。
    expect(
      selectDropCandidate(view([first, second]), "https://pbs.twimg.com/media/abc?format=jpg&name=orig", null, null, false),
    ).toBeNull();
    // 只有唯一候选、但图片与候选无关时也不能强行当视频。
    expect(
      selectDropCandidate(view([first]), "https://pbs.twimg.com/media/abc?format=jpg&name=orig", null, null, false),
    ).toBeNull();
  });

  test("图片落点按封面 mediaId 命中对应视频候选", () => {
    const first = row("first", "https://video.twimg.com/amplify_video/111/pl/a.m3u8");
    const second = row("second", "https://video.twimg.com/amplify_video/222/pl/b.m3u8");
    const result = selectDropCandidate(
      view([first, second]),
      "https://pbs.twimg.com/amplify_video_thumb/222/img/x.jpg?name=orig",
      null,
      "222",
      false,
    );
    expect(result?.row.candidate.id).toBe("second");
  });
});

describe("PikPak 分享页落点", () => {
  function node(
    tag: string,
    attrs: Record<string, string>,
    options: {
      text?: string;
      rect?: { left: number; top: number; width: number; height: number };
      parent?: Element | null;
      children?: Element[];
    } = {},
  ): Element {
    const r = options.rect ?? { left: 0, top: 0, width: 0, height: 0 };
    const children = options.children ?? [];
    const self = {
      localName: tag,
      shadowRoot: null,
      currentSrc: attrs.src ?? "",
      className: attrs.class ?? "",
      textContent: options.text ?? "",
      parentElement: options.parent ?? null,
      ownerDocument: { baseURI: "https://mypikpak.com/s/abc" },
      getAttribute: (name: string) => attrs[name] ?? null,
      hasAttribute: (name: string) => name in attrs,
      matches: (selector: string) => selector.split(",").some((part) => {
        const s = part.trim();
        if (s.startsWith(".")) return (attrs.class ?? "").split(/\s+/).includes(s.slice(1));
        if (s.startsWith("[") && s.endsWith("]")) return s.slice(1, -1) in attrs;
        return s === tag;
      }),
      closest: () => null,
      querySelector: (selector: string) => {
        for (const child of children) {
          const hit = (child as unknown as { matches?: (s: string) => boolean }).matches?.(selector);
          if (hit) return child;
          const nested = child.querySelector(selector);
          if (nested) return nested;
        }
        return null;
      },
      querySelectorAll: () => [],
      getBoundingClientRect: () => ({
        left: r.left,
        top: r.top,
        right: r.left + r.width,
        bottom: r.top + r.height,
        width: r.width,
        height: r.height,
        x: r.left,
        y: r.top,
      }) as DOMRect,
    };
    return self as unknown as Element;
  }

  function pikPakDoc(element: Element, images: Element[] = [], href = "https://mypikpak.com/s/VP6O2WzaLvfItCYr0gr8J-pso2") {
    return {
      elementFromPoint: () => element,
      querySelectorAll: (selector: string) => (selector === "img" ? images : []),
      location: { href },
      baseURI: href,
    } as unknown as Document;
  }

  test("识别 PikPak 分享页，不把普通页面当 PikPak", () => {
    expect(isPikPakShareDocument({ location: { href: "https://mypikpak.com/s/abc" } } as Document)).toBe(true);
    expect(isPikPakShareDocument({ location: { href: "https://www.mypikpak.net/s/abc/file1" } } as Document)).toBe(true);
    expect(isPikPakShareDocument({ location: { href: "https://mypikpak.com/drive/my" } } as Document)).toBe(false);
    expect(isPikPakShareDocument({ location: { href: "https://x.com/a/status/1" } } as Document)).toBe(false);
  });

  test("拖到单文件预览封面：返回文件名提示而不是下载 screenshot 缩略图", () => {
    const card = node("div", { class: "single file-item" });
    const nameBox = node("div", { class: "name-box", title: "电影 2026_HD.mp4" }, { parent: card });
    (card as unknown as { querySelector: (s: string) => Element | null }).querySelector = (selector: string) =>
      selector.includes("name-box") ? nameBox : null;
    const img = node(
      "img",
      {
        class: "el-image__inner",
        alt: "电影 2026_HD.mp4",
        src: "https://sg-thumbnail-drive.mypikpak.com/v0/screenshot-thumbnails/ABC/720/2048",
      },
      { rect: { left: 0, top: 0, width: 900, height: 500 }, parent: card },
    );
    const target = resolveDropTargetAt(300, 200, pikPakDoc(img, [img]));
    expect(target.kind).toBe("pikpak");
    expect(target.kind === "pikpak" ? target.nameHint : null).toBe("电影 2026_HD.mp4");
    expect(target.element).toBe(card);
  });

  test("多文件网格：只取拖到卡片的文件名，不拿整页文本", () => {
    const firstCard = node("div", { class: "file-item" });
    const secondCard = node("div", { class: "file-item" });
    const firstImg = node("img", { alt: "a.mp4", src: "https://cdn.example.com/a-thumb.jpg" }, { parent: firstCard });
    const secondImg = node("img", { alt: "b.mp4", src: "https://cdn.example.com/b-thumb.jpg" }, { parent: secondCard });
    (firstCard as unknown as { querySelector: (s: string) => Element | null }).querySelector = (selector: string) =>
      selector.includes("img") ? firstImg : null;
    (secondCard as unknown as { querySelector: (s: string) => Element | null }).querySelector = (selector: string) =>
      selector.includes("img") ? secondImg : null;
    const target = resolveDropTargetAt(300, 200, pikPakDoc(secondImg, [firstImg, secondImg]));
    expect(target.kind).toBe("pikpak");
    expect(target.kind === "pikpak" ? target.nameHint : null).toBe("b.mp4");
    expect(target.element).toBe(secondCard);
  });

  test("真实 PikPak DOM：缩略图容器不是卡片，向上找到 .file-item 并从 name-box 取名", () => {
    const card = node("div", { class: "single file-item" });
    const nameBox = node("div", { class: "name-box", title: "合集 2026_HD.mp4" }, { parent: card });
    (card as unknown as { querySelector: (s: string) => Element | null }).querySelector = (selector: string) =>
      selector.includes("name-box") ? nameBox : null;
    const cover = node("div", { class: "el-image" }, { parent: card });
    const fileCover = node("div", { class: "file-cover" }, { parent: cover });
    const thumbnail = node("div", { class: "thumbnail media-file" }, { parent: fileCover });
    const wrap = node("div", { class: "thumbnail-wrap", "data-file-event": "" }, { parent: thumbnail });
    const img = node(
      "img",
      {
        class: "el-image__inner",
        alt: "封面图",
        src: "https://sg-thumbnail-drive.mypikpak.com/v0/screenshot-thumbnails/ABC/720/2048",
      },
      { rect: { left: 0, top: 0, width: 640, height: 360 }, parent: wrap },
    );
    const target = resolveDropTargetAt(300, 200, pikPakDoc(img, [img]));
    expect(target.kind).toBe("pikpak");
    expect(target.kind === "pikpak" ? target.nameHint : null).toBe("合集 2026_HD.mp4");
    // 高亮框必须是整张卡片，而不是只框住缩略图
    expect(target.element).toBe(card);
  });

  test("只有 data-file-event 容器时退回该容器，但仍能取到文件名", () => {
    const wrap = node("div", { class: "thumbnail-wrap", "data-file-event": "" });
    const nameBox = node("div", { class: "name-box", title: "单文件.mkv" }, { parent: wrap });
    (wrap as unknown as { querySelector: (s: string) => Element | null }).querySelector = (selector: string) =>
      selector.includes("name-box") ? nameBox : null;
    const img = node(
      "img",
      { alt: "", src: "https://sg-thumbnail-drive.mypikpak.com/v0/screenshot-thumbnails/ABC/720/2048" },
      { rect: { left: 0, top: 0, width: 640, height: 360 }, parent: wrap },
    );
    const target = resolveDropTargetAt(300, 200, pikPakDoc(img, [img]));
    expect(target.kind).toBe("pikpak");
    expect(target.kind === "pikpak" ? target.nameHint : null).toBe("单文件.mkv");
    expect(target.element).toBe(wrap);
  });

  test("网格和列表读取外层 li 的文件 ID，同名同封面也只命中指向的那一行", () => {
    for (const layout of ["grid", "list"]) {
      const row = node("li", { class: layout + " row", id: "b", "data-encoded-id": "b",
        "data-file-event": "", "aria-label": "01.mp4" });
      const title = node("a", { class: "name" }, { text: "01.mp4" });
      const card = node("div", { class: layout + " file-item" }, { parent: row, children: [title] });
      const wrap = node("div", { class: "thumbnail-wrap", "data-file-event": "" }, { parent: card });
      const overlay = node("div", { class: "disable-drag" }, { parent: wrap });
      const target = resolveDropTargetAt(10, 20, pikPakDoc(overlay));
      if (target.kind !== "pikpak") throw Error("没有识别网格卡片");
      expect(target.fileId).toBe("b");
      const items = ["a", "b"].map(id => ({ id, name: "01.mp4" }));
      expect(matchPikPakItem(target.nameHint, items, target)?.id).toBe("b");
      expect(matchPikPakItem(target.nameHint, items.slice(0, 1), target)).toBeNull();
    }
  });

  test("瀑布流使用标题和视频封面，跳过前面的文件类型图标", () => {
    const row = node("li", { class: "flow row", id: "b", "data-file-event": "", "aria-label": "片段.mp4" });
    const icon = node("img", { alt: "icon.png" });
    const title = node("div", { class: "header-info-box__name" }, { text: "片段.mp4" });
    const pic = node("img", { src: "https://sg-thumbnail-drive.mypikpak.com/v0/screenshot-thumbnails/b/720" });
    const cover = node("div", { class: "file-cover" }, { children: [pic] });
    const card = node("div", { class: "file-item-flow" }, { parent: row, children: [icon, title, cover] });
    const overlay = node("div", { class: "disable-drag" }, { parent: card });
    const target = resolveDropTargetAt(15, 45, pikPakDoc(overlay));
    expect(target).toMatchObject({ kind: "pikpak", fileId: "b", nameHint: "片段.mp4", thumbnailKey: "b" });
  });

  test("虚拟列表复用中的旧 ID 与新 ID 冲突，禁止按名称改选", () => {
    const row = node("li", { class: "row", id: "old", "data-encoded-id": "new", "data-file-event": "" });
    const card = node("div", { class: "file-item" }, { parent: row, text: "01.mp4" });
    expect(resolveDropTargetAt(20, 30, pikPakDoc(card)).kind).toBe("none");
  });

  const cover = '<img src="https://sg-thumbnail-drive.mypikpak.com/v0/screenshot-thumbnails/bridge/720">';
  const article = `<article>${cover}<p>Bridge.mkv</p></article>`;

  function gridDrop(html: string, selector = "img", href?: string) {
    const { document } = parseHTML(`<html><body>${html}</body></html>`);
    const hit = document.querySelector(selector);
    if (!hit) throw Error("夹具缺少落点");
    return resolveDropTargetAt(10, 20, pikPakDoc(hit, Array.from(document.querySelectorAll("img")), href));
  }

  test("无 ID 网格只取命中封面所属 article 的可见文件名，保留封面约束", () => {
    const target = gridDrop(`<article><img src="a.jpg"><p>A.mp4</p></article>${article}`, "article:last-child img");
    expect(target).toMatchObject({ kind: "pikpak", tag: "article", nameHint: "Bridge.mkv", thumbnailKey: "bridge" });
    if (target.kind !== "pikpak") throw Error("没有识别封面");
    const item = { id: "b", name: "Bridge.mkv", thumbnailKey: "bridge" };
    expect(matchPikPakItem(target.nameHint, [item], target)).toBe(item);
    expect(matchPikPakItem(target.nameHint, [{ ...item, thumbnailKey: "other" }], target)).toBeNull();
    expect(matchPikPakItem(target.nameHint, [item, { ...item, id: "c" }], target)).toBeNull();
  });

  test("无 ID 封面拒绝广告、隐藏或多个名称、多图及标识冲突", () => {
    for (const html of [
      `<div class="ad">${article}</div>`,
      `<article>${cover}<p>广告</p></article>`,
      `<article>${cover}<p hidden>Bridge.mkv</p></article>`,
      `<article>${cover}<p style="display:none">Bridge.mkv</p></article>`,
      `<article>${cover}<p>A.mp4</p><p>Bridge.mkv</p></article>`,
      `<article>${cover}<p>A.mp4 Bridge.mkv</p></article>`,
      `<article>${cover}${cover}<p>Bridge.mkv</p></article>`,
      `<article>${cover}<p data-file-id="old">Bridge.mkv</p></article>`,
      `<li class="row" data-file-event id="old" data-encoded-id="new">${article}</li>`,
      `<main>${cover}<p>Bridge.mkv</p></main>`,
    ]) expect(gridDrop(html).kind).toBe("none");
  });

  test("无封面键时仍返回完整可见名，保留父目录和路由限制", () => {
    const target = gridDrop(
      '<article data-parent-id="dir"><img src="cover.jpg"><p> Bridge 2.mkv </p></article>',
      "img", "https://mypikpak.com/s/abc/dir",
    );
    expect(target).toMatchObject({ kind: "pikpak", nameHint: "Bridge 2.mkv", parentId: "dir", routeId: "dir" });
    if (target.kind !== "pikpak") throw Error("没有识别封面");
    expect(target.fileId).toBeUndefined();
    expect(target.thumbnailKey).toBeUndefined();
    const dir = { id: "dir", name: "合集", isDir: true };
    const item = { id: "b", name: "Bridge 2.mkv", parentId: "dir" };
    expect(matchPikPakItem(target.nameHint, [dir, item], target)).toBe(item);
    expect(matchPikPakItem(target.nameHint, [item], target)).toBeNull();
    expect(matchPikPakItem(target.nameHint, [dir, { ...item, parentId: "other" }], target)).toBeNull();
  });

  test("广告卡片、标点分隔的多个文件名和图片残留 ID 均不按标题回退", () => {
    expect(gridDrop(`<article class="ad-card">${cover}<p>Bridge.mkv</p></article>`).kind).toBe("none");
    expect(gridDrop(`<article>${cover}<p>A.mp4、Bridge.mkv</p></article>`).kind).toBe("none");
    expect(gridDrop('<article><img src="a.jpg" data-encoded-id="old"><p>Bridge.mkv</p></article>').kind).toBe("none");
    expect(gridDrop('<article><img src="a.jpg" alt="Other.mp4"><p>Bridge.mkv</p></article>').kind).toBe("none");
  });

  test("无 ID 网格不穿透遮罩，也不从空白处取名", () => {
    expect(gridDrop(`${article}<div class="mask"></div>`, ".mask").kind).toBe("none");
    expect(gridDrop(article, "article").kind).toBe("none");
    expect(gridDrop(article, "body").kind).toBe("none");
  });

  test("PikPak 页面空白处不返回 pikpak 落点", () => {
    const blank = node("div", { class: "page-background" }, { rect: { left: 0, top: 0, width: 1200, height: 800 } });
    const target = resolveDropTargetAt(600, 400, pikPakDoc(blank, []));
    expect(target.kind).toBe("none");
  });

  test("标题与显示名称冲突、名称被截断、隐藏或没有线索时不提交唯一文件", () => {
    for (const body of [
      '<span class="name-box" title="A.mp4">B.mp4</span>',
      '<span class="name-box" title="合集">B.mp4</span>',
      '<span class="name" hidden>A.mp4</span><span class="name">B.mp4</span>',
      "A.mp4 notes", "",
    ]) expect(gridDrop(`<div class="file-item"><img src="icon.png">${body}</div>`).kind).toBe("none");
    expect(gridDrop('<aside><article class="file-item"><img src="icon.png"></article></aside>').kind).toBe("none");
    expect(gridDrop('<div class="file-item" data-file-id="A"><img src="icon.png"></div>')).toMatchObject({ kind: "pikpak", fileId: "A" });
  });

  test("按名称精确匹配 PikPak 快照条目；多候选或无提示时绝不猜", () => {
    const items = [
      { id: "f1", name: "奇迹梦之队.mp4", isDir: false },
      { id: "f2", name: "奇迹梦之队2.mp4", isDir: false },
      { id: "d1", name: "合集", isDir: true },
    ];
    expect(matchPikPakItem("奇迹梦之队.mp4", items)?.id).toBe("f1");
    expect(matchPikPakItem("奇迹梦之队2.mp4", items)?.id).toBe("f2");
    expect(matchPikPakItem("合集", items)?.id).toBe("d1");
    expect(matchPikPakItem("", items)).toBeNull();
    expect(matchPikPakItem(null, items)).toBeNull();
    expect(matchPikPakItem("不存在的文件.mp4", items)).toBeNull();
    // 唯一候选且没有提示（单文件页只拖到卡片空白处）时允许唯一匹配
    expect(matchPikPakItem(null, [items[0]])?.id).toBe("f1");
    // 同名两条不能猜
    expect(matchPikPakItem("同名.mp4", [
      { id: "x1", name: "同名.mp4", isDir: false },
      { id: "x2", name: "同名.mp4", isDir: false },
    ])).toBeNull();
  });
});

describe("PikPak 定位边界", () => {
  const items = [
    { id: "a", parentId: "first", name: "01.mp4", thumbnailKey: "cover-a" },
    { id: "b", parentId: "second", name: "01.mp4", thumbnailKey: "cover-b" },
    { id: "c", parentId: "first", name: "101.mp4" },
  ];
  test("用 ID、父目录或唯一封面区分同名文件", () => {
    expect(matchPikPakItem("01.mp4", items, { fileId: "b" })?.id).toBe("b");
    expect(matchPikPakItem("01.mp4", items, { parentId: "first" })?.id).toBe("a");
    expect(matchPikPakItem(null, items, { thumbnailKey: "cover-b" })?.id).toBe("b");
    expect(matchPikPakItem("01.mp4", items)).toBeNull();
  });
  test("过期、冲突、子串和跨目录线索均不得回退到其他目标", () => {
    expect(matchPikPakItem("101.mp4", [items[2]], { thumbnailKey: "stale" })).toBeNull();
    expect(matchPikPakItem("01.mp4", [items[2]])).toBeNull();
    expect(matchPikPakItem("01.mp4", [items[0]], { thumbnailKey: "stale" })).toBeNull();
    expect(matchPikPakItem("101.mp4", items, { fileId: "a" })).toBeNull();
    expect(matchPikPakItem("101.mp4", items, { fileId: "gone" })).toBeNull();
    expect(matchPikPakItem("101.mp4", items, { parentId: "second" })).toBeNull();
    expect(matchPikPakItem("01.mp4", items, { fileId: "a", thumbnailKey: "cover-b" })).toBeNull();
    expect(matchPikPakItem(null, items, { parentId: "second" })).toBeNull();
  });
});
