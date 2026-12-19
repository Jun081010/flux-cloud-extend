import { describe, expect, test } from "bun:test";
import { isHighValueResource, isSegmentLikeUrl } from "./resource-priority";

describe("资源价值判定", () => {
  test("完整视频、清单、文档、压缩包都算高价值", () => {
    expect(
      isHighValueResource({
        url: "https://video.twimg.com/amplify_video/1/vid/avc1/960x720/full.mp4",
        type: "video",
      }),
    ).toBe(true);
    expect(
      isHighValueResource({
        url: "https://video.twimg.com/amplify_video/1/pl/abc.m3u8",
        type: "stream",
      }),
    ).toBe(true);
    expect(isHighValueResource({ url: "https://example.com/a.pdf", type: "document" })).toBe(true);
    expect(isHighValueResource({ url: "https://example.com/a.zip", type: "archive" })).toBe(true);
  });

  test("分片与 X 初始化段不算完整资源", () => {
    expect(isSegmentLikeUrl("https://video.twimg.com/a/1.m4s")).toBe(true);
    expect(
      isSegmentLikeUrl(
        "https://video.twimg.com/amplify_video/2130173987808567296/vid/avc1/0/0/1280x1200/VOq5rAER2W8y_Mfd.mp4",
      ),
    ).toBe(true);
    expect(isSegmentLikeUrl("https://example.com/pl/abc.m3u8")).toBe(false);
    expect(
      isHighValueResource({
        url: "https://video.twimg.com/amplify_video/1/vid/avc1/0/0/1280x1200/init.mp4",
        type: "video",
      }),
    ).toBe(false);
    expect(
      isHighValueResource({ url: "https://video.twimg.com/a/1.m4s", type: "video" }),
    ).toBe(false);
  });

  test("图片只有原图 / 大图格式才算高价值，头像缩略图不算", () => {
    expect(
      isHighValueResource({
        url: "https://pbs.twimg.com/media/HXVEogqbMAATWOY?format=jpg&name=orig",
        type: "image",
      }),
    ).toBe(true);
    expect(
      isHighValueResource({
        url: "https://pbs.twimg.com/profile_images/1/avatar?format=jpg&name=small",
        type: "image",
      }),
    ).toBe(false);
    expect(
      isHighValueResource({
        url: "https://pbs.twimg.com/media/HXVEogqbMAATWOY?format=jpg&name=900x900",
        type: "image",
      }),
    ).toBe(false);
    expect(
      isHighValueResource({
        url: "https://pbs.twimg.com/media/HXVEogqbMAATWOY?format=png",
        type: "image",
      }),
    ).toBe(true);
  });
});
