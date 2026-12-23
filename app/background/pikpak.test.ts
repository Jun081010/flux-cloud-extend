import { describe, expect, test } from "bun:test";
import {
  extractPikPakCredentials,
  handlePikPakPageCore as handlePikPakPage,
  handlePikPakSnapshotCore as handlePikPakSnapshot,
  pikPakCreateClient,
  setPikPakAdapterDeps,
  setPikPakAdapterDownload,
} from "./pikpak-core";

type Sender = Parameters<typeof handlePikPakPage>[1];

function sender(pageUrl: string): Sender {
  return {
    frameId: 0,
    url: pageUrl,
    tab: { id: 7, url: pageUrl },
  } as Sender;
}

setPikPakAdapterDeps({
  getStorage: async () => ({ fluxdown_pikpak_device_id: "a".repeat(32) }),
  setStorage: async () => {},
  executeReadCredentials: async () => undefined,
});
setPikPakAdapterDownload(async () => ({ success: true, sent: 0, failed: 0 }));

describe("PikPak background adapter", () => {
  test("lazy production client awaits initialization before invoking a method", async () => {
    const originalFetch = globalThis.fetch;
    const calls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      calls.push(url);
      if (url.includes("/v1/shield/captcha/init")) {
        return new Response(JSON.stringify({
          captcha_token: "captcha-token",
          expires_in: 3600,
        }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({
        share_status: "OK",
        pass_code_token: "pass-token",
      }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;
    try {
      const client = pikPakCreateClient(undefined);
      await expect(client.getShareInfo({ shareId: "share-1" })).resolves.toMatchObject({
        share_status: "OK",
        pass_code_token: "pass-token",
      });
      expect(calls.some((url) => url.includes("/drive/v1/share?"))).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("rejects non-top frames and non-PikPak pages", async () => {
    await expect(handlePikPakPage({ op: "status" }, { ...sender("https://mypikpak.com/s/abc"), frameId: 1 } as Sender))
      .resolves.toMatchObject({ ok: false, error: "top frame required" });
    await expect(handlePikPakPage({ op: "status" }, sender("https://example.com/s/abc")))
      .resolves.toMatchObject({ ok: false, error: "unsupported page" });
    await expect(handlePikPakPage({ op: "status" }, sender("https://mypikpak.com/drive/my")))
      .resolves.toMatchObject({ ok: false, error: "not a PikPak share page" });
  });

  test("rejects cross-origin sender and tab URLs", async () => {
    const crossOrigin = {
      frameId: 0,
      url: "https://mypikpak.com/s/abc",
      tab: { id: 7, url: "https://mypikpak.net/s/abc" },
    } as Sender;
    await expect(handlePikPakPage({ op: "status" }, crossOrigin))
      .resolves.toMatchObject({ ok: false, error: "sender origin mismatch" });
  });

  test("同源但标签已换到另一分享时拒绝旧快照请求", async () => {
    const stale = { frameId: 0, url: "https://mypikpak.com/s/abc", tab: { id: 7, url: "https://mypikpak.com/s/def" } };
    await expect(handlePikPakSnapshot(stale as Sender)).resolves.toMatchObject({ ok: false });
  });

  test("snapshot is read-only, requires top-frame PikPak share page and never leaks credentials", async () => {
    await expect(handlePikPakSnapshot({ ...sender("https://mypikpak.com/s/abc"), frameId: 1 } as Sender))
      .resolves.toMatchObject({ ok: false, error: "top frame required" });
    await expect(handlePikPakSnapshot(sender("https://example.com/s/abc")))
      .resolves.toMatchObject({ ok: false, error: "unsupported page" });
    await expect(handlePikPakSnapshot(sender("https://mypikpak.com/drive/my")))
      .resolves.toMatchObject({ ok: false, error: "not a PikPak share page" });
  });

  test("extracts only the current access token and user id", () => {
    const credentials = extractPikPakCredentials({
      credentials: {
        access_token: "a".repeat(24),
        sub: "user_123",
        refresh_token: "must-not-leave-the-page",
        password: "must-not-leave-the-page",
      },
    });
    expect(credentials).toEqual({
      accessToken: "a".repeat(24),
      userId: "user_123",
    });
    expect(JSON.stringify(credentials)).not.toContain("must-not-leave-the-page");
  });

  test("rejects malformed credentials", () => {
    expect(extractPikPakCredentials({
      access_token: "short",
      sub: "user-1",
    })).toEqual({});
    expect(extractPikPakCredentials({
      access_token: "a".repeat(24),
      sub: "user id with spaces",
    })).toEqual({});
  });
});
