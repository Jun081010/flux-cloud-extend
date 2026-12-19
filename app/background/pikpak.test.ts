import { describe, expect, test } from "bun:test";
import {
  extractPikPakCredentials,
  handlePikPakPageCore as handlePikPakPage,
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
