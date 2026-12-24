import { describe, expect, test } from "bun:test";
import {
  collectPikPakShareFiles,
  parsePikPakShareUrl,
  PikPakClient,
  PikPakError,
  pikPakCaptchaSign,
  pikPakThumbnailKey,
  checkPikPakMediaIntegrity,
  selectPikPakMedia,
  selectPikPakMediaCandidates,
} from "./pikpak";

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("PikPak 分享地址", () => {
  test("解析域名、文件 ID 和提取码", () => {
    expect(parsePikPakShareUrl("https://mypikpak.com/s/abc?pass_code=1234")).toEqual({
      shareId: "abc",
      fileId: undefined,
      passCode: "1234",
    });
    expect(parsePikPakShareUrl("https://www.mypikpak.net/s/abc/folder?p=x")).toEqual({
      shareId: "abc",
      fileId: "folder",
      passCode: "x",
    });
    expect(parsePikPakShareUrl("https://evil.com/s/abc")).toBeNull();
    expect(parsePikPakShareUrl("https://mypikpak.com/drive/my")).toBeNull();
  });
});

describe("PikPak 签名", () => {
  test("签名以 1. 开头且为 32 位十六进制", () => {
    expect(pikPakCaptchaSign("device", 1234567890)).toBe("1.8e3f639730a2bc4f33824212e0be80a6");
  });
});

describe("PikPak 媒体选择", () => {
  test("优先原始文件，过滤不可用流；转码流显式标记为非原文件", () => {
    expect(selectPikPakMedia({
      web_content_link: "https://cdn.example/web",
      medias: [{ media_name: "Original", is_origin: true, link: { url: "https://cdn.example/original" } }],
    })).toMatchObject({ url: "https://cdn.example/original", isOriginal: true });

    expect(selectPikPakMedia({
      web_content_link: "https://cdn.example/file",
      medias: [{ link: { url: "https://cdn.example/transcode" } }],
    })).toMatchObject({ url: "https://cdn.example/file", isOriginal: true });

    expect(selectPikPakMedia({
      medias: [
        { media_name: "original", is_origin: true, is_visible: false, link: { url: "https://cdn.example/bad" } },
        { media_name: "original", is_origin: true, need_more_quota: true, link: { url: "https://cdn.example/quota" } },
        { media_name: "1080p", is_visible: true, link: { url: "https://cdn.example/1080p" } },
      ],
    })).toMatchObject({ url: "https://cdn.example/1080p", isOriginal: false });

    expect(selectPikPakMedia({ medias: [{ need_more_quota: true, link: { url: "https://cdn.example/x" } }] })).toBeNull();
  });

  test("返回全部可用候选并按原始流、网页直链、转码流排序", () => {
    expect(selectPikPakMediaCandidates({
      web_content_link: "https://cdn.example/web",
      medias: [
        { media_name: "1080p", link: { url: "https://cdn.example/1080p" } },
        { media_name: "Original", is_origin: true, link: { url: "https://cdn.example/original" } },
        { media_name: "Original", is_origin: true, link: { url: "https://cdn.example/original" } },
      ],
    })).toMatchObject([
      { url: "https://cdn.example/original", isOriginal: true },
      { url: "https://cdn.example/web", isOriginal: true },
      { url: "https://cdn.example/1080p", isOriginal: false },
    ]);
  });
});

function rangeResponse(total: number, offset: number, headers: Record<string, string> = {}): Response {
  return new Response("x", {
    status: 206,
    headers: {
      "Content-Range": `bytes ${offset}-${offset}/${total}`,
      "Content-Encoding": "identity",
      ...headers,
    },
  });
}

describe("PikPak 视频原件校验", () => {
  const url = "https://cdn.example/download";
  const hardError = { ok: false, needsLogin: false };

  test("视频尾随点、其他视频后缀和响应中的封面文件名不能绕过校验", async () => {
    for (const expectedFilename of ["A.mp4.", "A.m2v", "A.mp4"]) {
      let calls = 0;
      const result = await checkPikPakMediaIntegrity(url, {
        expectedFilename, size: 100,
        fetch: async () => rangeResponse(100, [0, 50, 99][calls++], {
          "Content-Type": expectedFilename === "A.mp4" ? "application/octet-stream" : "image/gif",
          "Content-Disposition": "inline; filename*=UTF-8''cover%2Egif",
        }),
      });
      expect(result).toMatchObject(hardError);
      expect(calls).toBe(1);
    }
  });

  test("图片 MIME 即使三段 Range 和详情大小都匹配也立即拒绝", async () => {
    let calls = 0;
    const result = await checkPikPakMediaIntegrity(url, {
      expectedFilename: "电影.MP4",
      size: "100",
      fetch: async () => rangeResponse(100, [0, 50, 99][calls++], { "Content-Type": "Image/PNG; charset=binary" }),
    });
    expect(result).toMatchObject(hardError);
    expect(calls).toBe(1);
  });

  test("每段均检查最终地址，重定向到封面、预览或缩略图时停止", async () => {
    for (const finalUrl of [
      "https://cdn.example/assets/42.webp?token=x",
      "https://cdn.example/cover/42",
      "https://cdn.example/preview/42",
      "https://sg-thumbnail-drive.mypikpak.com/file",
      "https://cdn.example/v0/screenshot-thumbnails/42/720",
    ]) {
      let calls = 0;
      const result = await checkPikPakMediaIntegrity(url, {
        expectedFilename: "clip.mkv",
        size: 100,
        fetch: async () => {
          const response = rangeResponse(100, [0, 50, 99][calls++], { "Content-Type": "application/octet-stream" });
          if (calls === 2) {
            Object.defineProperties(response, {
              url: { value: finalUrl },
              redirected: { value: true },
            });
          }
          return response;
        },
      });
      expect(result).toMatchObject(hardError);
      expect(calls).toBe(2);
    }
  });

  test("视频的明确图片和缩略图候选在大小未知时也不发请求", async () => {
    let calls = 0;
    for (const path of ["files/42%2EJPG?sig=x", "files/42.png", "thumb/42", "thumbnail/42", "poster/42"]) {
      const result = await checkPikPakMediaIntegrity("https://cdn.example/" + path, {
        expectedFilename: "clip.mov",
        fetch: async () => rangeResponse(100, calls++),
      });
      expect(result).toMatchObject(hardError);
    }
    expect(calls).toBe(0);
  });

  test("视频地址无明确图片特征且完全缺少大小时保留原有判断", async () => {
    let calls = 0;
    const result = await checkPikPakMediaIntegrity(url, {
      expectedFilename: "clip.mp4",
      fetch: async () => rangeResponse(100, calls++),
    });
    expect(result).toMatchObject({ ok: false, needsLogin: true });
    expect(calls).toBe(0);
  });

  test("原图、未指定文件名、通用二进制和正常 MP4 重定向保留三段探测", async () => {
    for (const [expectedFilename, path, mime] of [
      ["cover.png", "cover.png", "image/png"],
      [undefined, "file", "image/png"],
      ["clip.mp4", "file?cover=poster.jpg", "application/octet-stream"],
      ["discovery.mp4", "discovery.mp4", "video/mp4"],
    ] as const) {
      let calls = 0;
      const result = await checkPikPakMediaIntegrity("https://cdn.example/" + path, {
        expectedFilename,
        size: 100,
        fetch: async () => {
          const response = rangeResponse(100, [0, 50, 99][calls++], { "Content-Type": mime });
          Object.defineProperties(response, {
            url: { value: "https://edge.example/" + path },
            redirected: { value: true },
          });
          return response;
        },
      });
      expect(result).toEqual({ ok: true, size: 100 });
      expect(calls).toBe(3);
    }
  });
});

describe("PikPak 匿名媒体完整性", () => {
  test("首段、中段和尾段 Range 均可访问且与总大小一致", async () => {
    const urls: string[] = [];
    const result = await checkPikPakMediaIntegrity("https://cdn.example/file?token=x", {
      size: 100,
      fetch: async (input) => {
        urls.push(String(input));
        return rangeResponse(100, urls.length - 1 === 0 ? 0 : urls.length === 2 ? 50 : 99);
      },
    });
    expect(result).toEqual({ ok: true, size: 100 });
    expect(urls).toHaveLength(3);
  });

  test("大小未知、压缩编码、CDN 错误、Range 不一致都会拒绝，且只在需要登录时标记 needsLogin", async () => {
    await expect(checkPikPakMediaIntegrity("https://cdn.example/file", { size: 0, fetch: async () => rangeResponse(1, 0) }))
      .resolves.toMatchObject({ ok: false, needsLogin: true });

    await expect(checkPikPakMediaIntegrity("https://cdn.example/file", {
      size: 1,
      fetch: async () => rangeResponse(1, 0, { "Content-Encoding": "br" }),
    })).resolves.toMatchObject({ ok: false, needsLogin: false });

    await expect(checkPikPakMediaIntegrity("https://cdn.example/file", {
      size: 1,
      fetch: async () => rangeResponse(1, 0, { "X-Xos-Err-Desc": "preview only" }),
    })).resolves.toMatchObject({ ok: false, needsLogin: false });

    await expect(checkPikPakMediaIntegrity("https://cdn.example/file", {
      size: 2,
      fetch: async () => rangeResponse(1, 0),
    })).resolves.toMatchObject({ ok: false, needsLogin: true });

    await expect(checkPikPakMediaIntegrity("https://cdn.example/file", {
      size: 1,
      fetch: async () => new Response(null, {
        status: 206,
        headers: {
          "Content-Range": "bytes 0-0/1",
          "Content-Encoding": "identity",
        },
      }),
    })).resolves.toMatchObject({ ok: false, reason: "媒体地址返回了空响应体", needsLogin: false });
  });

  test("X-Xos-Err-Desc 为 0 表示正常响应，非零错误仍然拒绝", async () => {
    await expect(checkPikPakMediaIntegrity("https://cdn.example/file", {
      size: 100,
      fetch: async (_input, init) => {
        const header = new Headers(init?.headers).get("Range") ?? "";
        const offset = Number(/bytes=(\d+)-/.exec(header)?.[1] ?? 0);
        return rangeResponse(100, offset, { "X-Xos-Err-Desc": " 0 " });
      },
    })).resolves.toEqual({ ok: true, size: 100 });

    await expect(checkPikPakMediaIntegrity("https://cdn.example/file", {
      size: 100,
      fetch: async () => rangeResponse(100, 0, { "X-Xos-Err-Desc": "12" }),
    })).resolves.toMatchObject({ ok: false, needsLogin: false });
  });

  test("网络故障与临时错误不标记需要登录，401/403 与 CDN 鉴权错误才标记", async () => {
    await expect(checkPikPakMediaIntegrity("https://cdn.example/file", {
      size: 100,
      fetch: async () => {
        throw new TypeError("Failed to fetch");
      },
    })).resolves.toMatchObject({ ok: false, needsLogin: false });

    await expect(checkPikPakMediaIntegrity("https://cdn.example/file", {
      size: 100,
      fetch: async () => new Response("unavailable", { status: 503 }),
    })).resolves.toMatchObject({ ok: false, needsLogin: false, reason: "媒体地址暂时不可用（HTTP 503）" });

    await expect(checkPikPakMediaIntegrity("https://cdn.example/file", {
      size: 100,
      fetch: async () => new Response("forbidden", { status: 403 }),
    })).resolves.toMatchObject({ ok: false, needsLogin: true });

    await expect(checkPikPakMediaIntegrity("https://cdn.example/file", {
      size: 100,
      fetch: async () => rangeResponse(100, 0, { "X-Xos-Err-Desc": "signature expired" }),
    })).resolves.toMatchObject({ ok: false, needsLogin: true });
  });
});

function createClient(responses: Response[], requests: Request[] = []) {
  return new PikPakClient({
    deviceId: "device",
    now: () => 1234567890,
    sleep: async () => {},
    credentialsProvider: () => ({ accessToken: "access-token", userId: "user-id" }),
    fetch: async (input, init) => {
      const request = new Request(input, init);
      requests.push(request);
      const response = responses.shift();
      if (response === undefined) throw new Error("unexpected request");
      return response;
    },
  });
}

function createFailoverClient(responses: Array<Response | Error>, requests: Request[] = []) {
  return new PikPakClient({
    deviceId: "device",
    now: () => 1234567890,
    sleep: async () => {},
    credentialsProvider: () => ({ accessToken: "access-token", userId: "user-id" }),
    fetch: async (input, init) => {
      const request = new Request(input, init);
      requests.push(request);
      const response = responses.shift();
      if (response === undefined) throw new Error("unexpected request");
      if (response instanceof Error) throw response;
      return response;
    },
  });
}

describe("PikPakClient", () => {
  test("按 action 获取并缓存 captcha token", async () => {
    const requests: Request[] = [];
    const client = createClient([
      jsonResponse({ captcha_token: "share-captcha", expires_in: 1800 }),
      jsonResponse({ pass_code_token: "share-token" }),
      jsonResponse({ pass_code_token: "ok" }),
    ], requests);

    await client.getShareInfo({ shareId: "share" });
    await client.getShareInfo({ shareId: "share" });
    expect(requests).toHaveLength(3);
    expect(requests[0].url).toBe("https://user.mypikpak.com/v1/shield/captcha/init?client_id=YUMx5nI8ZU8Ap8pm");
    expect(requests[1].url).toContain("https://api-drive.mypikpak.com/drive/v1/share?");
    expect(requests[2].headers.get("X-Captcha-Token")).toBe("share-captcha");
  });

  test("error_code 9 时只刷新当前 action 并重试一次", async () => {
    const requests: Request[] = [];
    const client = createClient([
      jsonResponse({ captcha_token: "old" }),
      jsonResponse({ error_code: 9, error_description: "captcha" }, 400),
      jsonResponse({ captcha_token: "new" }),
      jsonResponse({ pass_code_token: "ok" }),
    ], requests);

    await client.getShareInfo({ shareId: "share" });
    expect(requests).toHaveLength(4);
    expect(requests[3].headers.get("X-Captcha-Token")).toBe("new");
  });

  test("接口错误映射为 PikPakError", async () => {
    const client = createClient([
      jsonResponse({ captcha_token: "token" }),
      jsonResponse({ error_code: 4126, error_description: "invalid grant" }, 400),
    ]);
    await expect(client.getShareInfo({ shareId: "share" })).rejects.toBeInstanceOf(PikPakError);
  });

  test("error_code 为 0 时视为成功", async () => {
    const client = createClient([
      jsonResponse({ captcha_token: "token" }),
      jsonResponse({ error_code: 0, share_status: "OK", pass_code_token: "p" }),
    ]);
    await expect(client.getShareInfo({ shareId: "share" })).resolves.toMatchObject({
      share_status: "OK",
    });
  });

  test("file_info 支持 file_info 包装和直接对象", async () => {
    const wrapped = createClient([
      jsonResponse({ captcha_token: "token" }),
      jsonResponse({ file_info: { id: "1", name: "a.mp4" } }),
    ]);
    await expect(wrapped.getShareFileInfo({ shareId: "s", fileId: "1", passCodeToken: "p" })).resolves.toEqual({
      id: "1",
      name: "a.mp4",
    });

    const direct = createClient([
      jsonResponse({ captcha_token: "token" }),
      jsonResponse({ id: "1", name: "a.mp4" }),
    ]);
    await expect(direct.getShareFileInfo({ shareId: "s", fileId: "1", passCodeToken: "p" })).resolves.toEqual({
      id: "1",
      name: "a.mp4",
    });
  });

  test("公开分享允许空的 pass_code_token", async () => {
    const client = createClient([
      jsonResponse({ captcha_token: "token" }),
      jsonResponse({ files: [{ id: "1", name: "a.mp4", kind: "drive#file" }] }),
      jsonResponse({ captcha_token: "token-2" }),
      jsonResponse({ file_info: { id: "1", name: "a.mp4" } }),
      jsonResponse({ captcha_token: "token-3" }),
      jsonResponse({
        restore_status: "RESTORE_COMPLETE",
        params: { trace_file_ids: "{\"1\":\"own-1\"}" },
      }),
    ]);
    await expect(client.listFolder({ shareId: "s", passCodeToken: "" })).resolves.toMatchObject({
      files: [{ id: "1", name: "a.mp4" }],
    });
    await expect(client.getShareFileInfo({ shareId: "s", fileId: "1", passCodeToken: "" })).resolves.toEqual({
      id: "1",
      name: "a.mp4",
    });
    await expect(client.restoreFiles({ shareId: "s", passCodeToken: "", fileIds: ["1"] })).resolves.toEqual({
      "1": "own-1",
    });
  });

  test("pass_code_token 允许 URL 安全字符之外的不透明 Base64 字符", async () => {
    const requests: Request[] = [];
    const client = createClient([
      jsonResponse({ captcha_token: "token" }),
      jsonResponse({ files: [] }),
    ], requests);
    await expect(client.listFolder({
      shareId: "share",
      passCodeToken: "abc+/def==",
    })).resolves.toEqual({ files: [], next_page_token: undefined });
    expect(new URL(requests[1].url).searchParams.get("pass_code_token")).toBe("abc+/def==");
  });
});

describe("PikPak API 域名回退", () => {
  test("网络不可用时先使用 .com 再回退 .net，不重试 4xx", async () => {
    const requests: Request[] = [];
    const client = createFailoverClient([
      jsonResponse({ captcha_token: "token" }),
      new TypeError("fetch failed"),
      jsonResponse({ files: [] }),
    ], requests);
    await expect(client.listFolder({ shareId: "s", passCodeToken: "p" })).resolves.toEqual({ files: [] });
    expect(requests[1].url).toContain("https://api-drive.mypikpak.com/drive/v1/share/detail");
    expect(requests[2].url).toContain("https://api-drive.mypikpak.net/drive/v1/share/detail");
  });

  test("API 返回 404 时直接解析错误，不回退 .net", async () => {
    const requests: Request[] = [];
    const client = createFailoverClient([
      jsonResponse({ captcha_token: "token" }),
      new Response("not found", { status: 404 }),
    ], requests);
    await expect(client.listFolder({ shareId: "s", passCodeToken: "p" })).rejects.toBeInstanceOf(PikPakError);
    expect(requests).toHaveLength(2);
  });
});

describe("PikPak 分享目录递归", () => {
  test("串行递归并保留相对路径与祖先目录", async () => {
    const responses: Response[] = [
      jsonResponse({ captcha_token: "token" }),
      jsonResponse({ files: [
        { id: "folder", name: "Season 1", kind: "drive#folder" },
        { id: "root-file", name: "root.mp4", kind: "drive#file", size: "100" },
      ] }),
      jsonResponse({ files: [{ id: "child", name: "a.mp4", kind: "drive#file", size: 200 }] }),
    ];
    const client = createClient(responses);
    const files = await collectPikPakShareFiles(client, { shareId: "share", passCodeToken: "pass" });
    expect(files).toEqual([
      { id: "root-file", name: "root.mp4", kind: "drive#file", size: 100, relativePath: "root.mp4", ancestorIds: [] },
      {
        id: "child",
        name: "a.mp4",
        kind: "drive#file",
        size: 200,
        relativePath: "Season 1/a.mp4",
        ancestorIds: ["folder"],
      },
    ]);
  });

  test("重复 page token 被拒绝", async () => {
    const page = { files: [], next_page_token: "same" };
    const client = createClient([
      jsonResponse({ captcha_token: "token" }),
      jsonResponse(page),
      jsonResponse(page),
    ]);
    await expect(collectPikPakShareFiles(client, { shareId: "s", passCodeToken: "p" }))
      .rejects.toThrow("PikPak 分享目录分页出现循环");
  });
});

describe("PikPak 转存任务", () => {
  test("restore 直接完成时解析 trace_file_ids", async () => {
    const client = createClient([
      jsonResponse({ captcha_token: "token" }),
      jsonResponse({
        restore_status: "RESTORE_COMPLETE",
        params: { trace_file_ids: "{\"share-file\":\"own-file\"}" },
      }),
    ]);
    await expect(client.restoreFiles({ shareId: "s", passCodeToken: "p", fileIds: ["share-file"] }))
      .resolves.toEqual({ "share-file": "own-file" });
  });

  test("restore 返回任务时轮询并解析对象映射", async () => {
    const client = createClient([
      jsonResponse({ captcha_token: "token" }),
      jsonResponse({ restore_task_id: "task" }),
      jsonResponse({ captcha_token: "task-token" }),
      jsonResponse({ phase: "PHASE_TYPE_COMPLETE", params: { trace_file_ids: { "share-file": "own-file" } } }),
    ]);
    await expect(client.restoreFiles({ shareId: "s", passCodeToken: "p", fileIds: ["share-file"] }))
      .resolves.toEqual({ "share-file": "own-file" });
  });

  test("直接完成和任务完成但缺 trace_file_ids 时返回空映射", async () => {
    const direct = createClient([
      jsonResponse({ captcha_token: "token" }),
      jsonResponse({ restore_status: "RESTORE_COMPLETE", params: {} }),
    ]);
    await expect(direct.restoreFiles({ shareId: "s", passCodeToken: "p", fileIds: ["share-file"] }))
      .resolves.toEqual({});

    const task = createClient([
      jsonResponse({ captcha_token: "token" }),
      jsonResponse({ task_id: "task" }),
      jsonResponse({ captcha_token: "task-token" }),
      jsonResponse({ phase: "PHASE_TYPE_COMPLETE", params: {} }),
    ]);
    await expect(task.restoreFiles({ shareId: "s", passCodeToken: "p", fileIds: ["share-file"] }))
      .resolves.toEqual({});
  });

  test("restore 任务失败状态和错误详情都会被拒绝", async () => {
    const failed = createClient([
      jsonResponse({ captcha_token: "token" }),
      jsonResponse({ task_id: "task-1" }),
      jsonResponse({ captcha_token: "task-token" }),
      jsonResponse({ phase: "PHASE_TYPE_FAILED", message: "quota exceeded" }),
    ]);
    await expect(failed.restoreFiles({ shareId: "s", passCodeToken: "p", fileIds: ["share-file"] }))
      .rejects.toThrow("quota exceeded");
  });
});

test("封面只取标识，忽略签名、尺寸及不可信域名", () => {
  expect(pikPakThumbnailKey("https://sg-thumbnail-drive.mypikpak.com/v0/screenshot-thumbnails/abc/720?x=example")).toBe("abc");
  expect(pikPakThumbnailKey("https://notmypikpak.com/v0/screenshot-thumbnails/abc/720")).toBeUndefined();
});

test("原始标记冲突、预览流别名、封面和初始化段均不算原件", () => {
  const preview = "https://cdn.mypikpak.com/video";
  const candidates = selectPikPakMediaCandidates({
    web_content_link: preview,
    medias: [{ is_origin: false, media_name: "Original", link: { url: preview } }],
  });
  expect(candidates.some((entry) => entry.isOriginal)).toBe(false);
  for (const path of ["screenshot-thumbnails/image", "init.mp4", "track.m4s", "playlist.m3u8"]) {
    expect(selectPikPakMediaCandidates({ web_content_link: "https://cdn.mypikpak.com/" + path })).toEqual([]);
  }
});

test("单字节 Range 响应体超长时停止", async () => {
  const result = await checkPikPakMediaIntegrity("https://cdn.example/file", {
    size: 10,
    fetch: async () => new Response("xx", { status: 206, headers: { "Content-Range": "bytes 0-0/10" } }),
  });
  expect(result).toMatchObject({ ok: false, needsLogin: false });
});

test("目录类型或分页令牌异常时不返回不完整列表", async () => {
  for (const page of [{ files: {} }, { files: [], next_page_token: 1 }]) {
    const client = createClient([jsonResponse({ captcha_token: "fixture" }), jsonResponse(page)]);
    await expect(client.listFolder({ shareId: "s", passCodeToken: "" })).rejects.toThrow(/分页/);
  }
});

test("停止浏览会取消当前目录网络请求，且不会再发起备用请求", async () => {
  const controller = new AbortController();
  const calls: string[] = [];
  const client = new PikPakClient({
    deviceId: "1".repeat(32),
    signal: controller.signal,
    fetch: async (url, init) => {
      calls.push(new URL(url).pathname);
      if (url.includes("captcha/init")) return jsonResponse({ captcha_token: "test" });
      controller.abort();
      init!.signal!.throwIfAborted();
      throw new Error("未收到取消");
    },
  });
  await expect(client.listFolder({ shareId: "share", passCodeToken: "" })).rejects.toThrow();
  expect(calls).toEqual(["/v1/shield/captcha/init", "/drive/v1/share/detail"]);
});
