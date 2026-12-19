import { describe, expect, test } from "bun:test";
import {
  isXInitSegmentUrl,
  parseXMediaUrl,
  xImageFilename,
  xMediaBaseName,
  xMediaFilename,
  xVideoThumbMediaId,
  extractXTextResources,
  extractXTimelineResources,
  isCompleteXMediaUrl,
} from "./x-media";

describe("X 媒体地址", () => {
  test("pbs 图片按 format 查询补正确扩展名", () => {
    expect(
      parseXMediaUrl("https://pbs.twimg.com/media/HXVEogqbMAATWOY?format=jpg&name=orig"),
    ).toEqual({ kind: "image", id: "HXVEogqbMAATWOY", extension: "jpg" });
    expect(
      parseXMediaUrl("https://pbs.twimg.com/media/HXVEogqbMAATWOY?format=png&name=large"),
    ).toEqual({ kind: "image", id: "HXVEogqbMAATWOY", extension: "png" });
    expect(xImageFilename("https://pbs.twimg.com/media/HXVEogqbMAATWOY?format=jpeg")).toBe(
      "x-HXVEogqbMAATWOY.jpg",
    );
  });

  test("pbs 路径扩展名作为 format 缺失时的备选", () => {
    expect(parseXMediaUrl("https://pbs.twimg.com/media/AbC.jpeg")).toEqual({
      kind: "image",
      id: "AbC",
      extension: "jpg",
    });
  });

  test("链接预览图与视频封面也使用稳定媒体 ID，避免落到页面标题", () => {
    expect(parseXMediaUrl("https://pbs.twimg.com/card_img/123/AbCdEf?format=jpg&name=small")).toEqual({
      kind: "image",
      id: "AbCdEf",
      extension: "jpg",
    });
    expect(parseXMediaUrl("https://pbs.twimg.com/amplify_video_thumb/2123221745079668737/img/AbC.jpg")).toEqual({
      kind: "image",
      id: "2123221745079668737",
      extension: "jpg",
    });
  });

  test("amplify_video / ext_tw_video / tweet_video 统一取媒体 ID", () => {
    const expected = { kind: "video", id: "2123221745079668737", extension: "mp4" };
    expect(
      parseXMediaUrl(
        "https://video.twimg.com/amplify_video/2123221745079668737/pl/DM1piJWrb6oO556h.m3u8?tag=14",
      ),
    ).toEqual(expected);
    expect(
      parseXMediaUrl("https://video.twimg.com/ext_tw_video/2123221745079668737/pu/vid/720x978/a.mp4"),
    ).toEqual(expected);
    expect(
      parseXMediaUrl("https://video.twimg.com/tweet_video/2123221745079668737.mp4"),
    ).toEqual(expected);
    expect(xMediaBaseName("https://video.twimg.com/amplify_video/2123221745079668737/pl/a.m3u8")).toBe(
      "x-2123221745079668737",
    );
    expect(
      xMediaFilename("https://video.twimg.com/amplify_video/2123221745079668737/pl/a.m3u8"),
    ).toBe("x-2123221745079668737.mp4");
  });

  test("非 /media/ 图片与伪装域名不命中", () => {
    expect(parseXMediaUrl("https://pbs.twimg.com/profile_images/1/AbC?name=large")).toBeNull();
    expect(parseXMediaUrl("https://pbs.twimg.com.evil.test/media/AbC?format=jpg")).toBeNull();
    expect(parseXMediaUrl("https://video.twimg.com.evil.test/amplify_video/1/pl/a.m3u8")).toBeNull();
    expect(parseXMediaUrl("https://example.com/media/AbC?format=jpg")).toBeNull();
  });

  test("视频封面解析出媒体 ID，用于匹配已嗅探的视频流", () => {
    expect(
      xVideoThumbMediaId("https://pbs.twimg.com/amplify_video_thumb/2123221745079668737/img/AbC?name=small"),
    ).toBe("2123221745079668737");
    expect(
      xVideoThumbMediaId("https://pbs.twimg.com/ext_tw_video_thumb/12345/pu/img/AbC.jpg"),
    ).toBe("12345");
    expect(xVideoThumbMediaId("https://pbs.twimg.com/tweet_video_thumb/999/img/x.jpg")).toBe("999");
    expect(xVideoThumbMediaId("https://pbs.twimg.com/media/AbC?format=jpg&name=orig")).toBeNull();
    expect(xVideoThumbMediaId("https://pbs.twimg.com.evil.test/amplify_video_thumb/1/img/a.jpg")).toBeNull();
  });

  test("识别 /0/0/ 下的 DASH 初始化段，不把完整视频误判", () => {
    expect(
      isXInitSegmentUrl(
        "https://video.twimg.com/amplify_video/2130173987808567296/vid/avc1/0/0/1280x1200/VOq5rAER2W8y_Mfd.mp4",
      ),
    ).toBe(true);
    expect(
      isXInitSegmentUrl(
        "https://video.twimg.com/amplify_video/2130185628356927489/aud/mp4a/0/0/1EPiyt8QwZR_Lxl5.mp4",
      ),
    ).toBe(true);
    // 完整媒体走 /<码率>/ 目录，码率不为 0
    expect(
      isXInitSegmentUrl(
        "https://video.twimg.com/amplify_video/2130185628356927489/vid/avc1/832000/1280x720/RgFf9wQNAwEA6ADj.mp4",
      ),
    ).toBe(false);
    expect(isXInitSegmentUrl("https://video.twimg.com/amplify_video/1/pl/a.m3u8")).toBe(false);
    expect(
      isXInitSegmentUrl("https://video.twimg.com.evil.test/amplify_video/1/vid/avc1/0/0/x.mp4"),
    ).toBe(false);
  });

  test("完整媒体地址接受 HLS 与 DASH 清单", () => {
    expect(
      isCompleteXMediaUrl("https://video.twimg.com/ext_tw_video/1/pl/main.m3u8?tag=1"),
    ).toBe(true);
    expect(
      isCompleteXMediaUrl("https://video.twimg.com/ext_tw_video/1/pl/main.mpd?tag=1"),
    ).toBe(true);
    expect(
      isCompleteXMediaUrl("https://video.twimg.com/ext_tw_video/1/manifest.m3u8"),
    ).toBe(false);
  });
});

describe("extractXTimelineResources", () => {
  test("从真实时间线结构提取帖子媒体并排除头像、分片和初始化段", () => {
    const timeline = {
      data: {
        threaded_conversation_with_injections_v2: {
          instructions: [
            {
              type: "TimelineAddEntries",
              entries: [
                {
                  content: {
                    entryType: "TimelineTimelineItem",
                    itemContent: {
                      itemType: "TimelineTweet",
                      tweet_results: {
                        result: {
                          legacy: {
                            extended_entities: {
                              media: [
                                {
                                  media_url_https:
                                    "https://pbs.twimg.com/media/HXVEogqbMAATWOY?format=jpg&name=small",
                                  video_info: {
                                    variants: [
                                      {
                                        content_type: "application/x-mpegURL",
                                        url:
                                          "https://video.twimg.com/amplify_video/123/pl/main.m3u8?tag=1",
                                      },
                                      {
                                        content_type: "video/mp4",
                                        url:
                                          "https://video.twimg.com/amplify_video/123/vid/avc1/832000/720x1280/full.mp4",
                                      },
                                      {
                                        content_type: "application/dash+xml",
                                        url:
                                          "https://video.twimg.com/amplify_video/123/pl/main.mpd?tag=1",
                                      },
                                      {
                                        content_type: "video/mp4",
                                        url:
                                          "https://video.twimg.com/amplify_video/123/vid/avc1/0/0/720x1280/init.mp4",
                                      },
                                      {
                                        content_type: "video/mp4",
                                        url:
                                          "https://video.twimg.com/amplify_video/123/vid/avc1/0/3000/720x1280/segment.m4s",
                                      },
                                    ],
                                  },
                                },
                              ],
                            },
                            entities: {
                              media: [
                                {
                                  media_url_https:
                                    "https://pbs.twimg.com/profile_images/1/avatar?name=small",
                                },
                              ],
                            },
                          },
                        },
                      },
                    },
                  },
                },
              ],
            },
          ],
        },
      },
    };

    expect(extractXTimelineResources(timeline)).toEqual([
      "https://pbs.twimg.com/media/HXVEogqbMAATWOY?format=jpg&name=orig",
      "https://video.twimg.com/amplify_video/123/pl/main.m3u8?tag=1",
      "https://video.twimg.com/amplify_video/123/vid/avc1/832000/720x1280/full.mp4",
      "https://video.twimg.com/amplify_video/123/pl/main.mpd?tag=1",
    ]);
  });

  test("同一图片的缩略图与原图只返回一次 orig", () => {
    const mediaUrl = "https://pbs.twimg.com/media/AbC?format=jpg&name=small";
    const root = {
      entries: [
        { legacy: { extended_entities: { media: [{ media_url_https: mediaUrl }] } } },
        { legacy: { extended_entities: { media: [{ media_url_https: mediaUrl.replace("small", "orig") }] } } },
        { legacy: { entities: { media: [{ media_url_https: mediaUrl }] } } },
      ],
    };

    expect(extractXTimelineResources(root)).toEqual([
      "https://pbs.twimg.com/media/AbC?format=jpg&name=orig",
    ]);
  });

  test("只接受 X CDN 的帖子图片，忽略相对地址与非 X 站点", () => {
    expect(
      extractXTimelineResources(
        {
          extended_entities: {
            media: [
              { media_url_https: "/media/relative?format=jpg&name=small" },
              { media_url_https: "https://cdn.example.com/media/AbC?format=jpg&name=small" },
              { video_info: { variants: [{ url: "https://cdn.example.com/video/full.mp4" }] } },
            ],
          },
        },
        "https://x.com/i/api/graphql/timeline",
      ),
    ).toEqual([]);
  });

  test("结构化遍历有节点预算，超大输入不会继续下钻", () => {
    const root = {
      entries: Array.from({ length: 260_000 }, () => ({ text: "x" })),
      late: {
        extended_entities: { media: [{ media_url_https: "https://pbs.twimg.com/media/late?format=jpg" }] },
      },
    };

    expect(extractXTimelineResources(root)).toEqual([]);
  });

  test("链接卡片与 unified_card 里的原图和视频也能提取", () => {
    const root = {
      card: {
        binding_values: {
          thumbnail_image: {
            image: {
              url: "https://pbs.twimg.com/card_img/123/thumb?format=jpg&name=small",
            },
          },
          player_stream: {
            video: {
              variants: [
                { url: "https://video.twimg.com/amplify_video/456/pl/card.m3u8?tag=1" },
                { url: "https://video.twimg.com/amplify_video/456/vid/avc1/0/0/init.mp4" },
              ],
            },
          },
        },
      },
      unified_card: {
        media_entities: {
          "1": {
            media_url_https: "https://pbs.twimg.com/media/CardPhoto?format=jpg&name=small",
            video_info: {
              variants: [
                { url: "https://video.twimg.com/amplify_video/789/vid/avc1/1280x720/full.mp4" },
              ],
            },
          },
        },
      },
    };

    expect(extractXTimelineResources(root)).toEqual([
      "https://pbs.twimg.com/card_img/123/thumb?format=jpg&name=orig",
      "https://video.twimg.com/amplify_video/456/pl/card.m3u8?tag=1",
      "https://pbs.twimg.com/media/CardPhoto?format=jpg&name=orig",
      "https://video.twimg.com/amplify_video/789/vid/avc1/1280x720/full.mp4",
    ]);
  });
});

describe("extractXTextResources", () => {
  test("从转义且截断的内联 JSON 提取原图与完整视频清单", () => {
    const payload = {
      media: [
        {
          media_url_https: "https://pbs.twimg.com/media/HXVEogqbMAATWOY?format=jpg&name=small",
          video_info: {
            variants: [
              { url: "https://video.twimg.com/amplify_video/123/pl/main.m3u8?tag=1" },
              { url: "https://video.twimg.com/amplify_video/123/pl/main.mpd?tag=1" },
            ],
          },
        },
      ],
    };
    const text =
      JSON.stringify(payload)
        .replaceAll("/", "\\/")
        .replaceAll("&", "\\u0026")
        .replaceAll("=", "\\u003D")
        .replaceAll("?", "\\u003F")
        .slice(0, -1) + ',"truncated":';

    expect(extractXTextResources(text, "https://x.com/home")).toEqual([
      "https://pbs.twimg.com/media/HXVEogqbMAATWOY?format=jpg&name=orig",
      "https://video.twimg.com/amplify_video/123/pl/main.m3u8?tag=1",
      "https://video.twimg.com/amplify_video/123/pl/main.mpd?tag=1",
    ]);
  });

  test("文本扫描同样排除头像、初始化段、分片与非 X CDN", () => {
    const text = [
      "https://pbs.twimg.com/profile_images/1/avatar?name=small",
      "https://video.twimg.com/amplify_video/123/vid/avc1/0/0/720x1280/init.mp4",
      "https://video.twimg.com/amplify_video/123/vid/avc1/0/3000/720x1280/segment.m4s",
      "https://video.twimg.com.evil.test/amplify_video/123/pl/main.m3u8",
      "https://cdn.example.com/media/AbC?format=jpg&name=small",
      "/media/relative?format=jpg&name=small",
    ].join(" ");

    expect(extractXTextResources(text, "https://x.com/home")).toEqual([]);
  });
});
