import { describe, expect, test } from "bun:test";
import {
  cloudVendorForPage,
  isAllowedDownloadUrlForPage,
  isAllowedFetchUrlForPage,
  cloudAutoShareMatches,
  isCloudSharePageUrl,
  supportsCloudShareAutoDownload,
} from "./cloud-sites";

describe("isCloudSharePageUrl", () => {
  test("识别各网盘真实分享路径", () => {
    expect(isCloudSharePageUrl("https://pan.baidu.com/s/abc?pwd=1234")).toBe(true);
    expect(isCloudSharePageUrl("https://1814931019.share.123pan.cn/123pan/yPpeVv-WCTWh")).toBe(true);
    expect(isCloudSharePageUrl("https://cloud.189.cn/web/share?code=VbAnmuiq6Bfm")).toBe(true);
    expect(isCloudSharePageUrl("https://cloud.189.cn/t/AbCdEf123")).toBe(true);
    expect(isCloudSharePageUrl("https://yun.139.com/shareweb/#/w/i/2yA8y7Ni6Kz7i")).toBe(true);
    expect(isCloudSharePageUrl("https://yun.139.com/w/#/share?linkId=abc")).toBe(true);
    expect(isCloudSharePageUrl("https://mypikpak.com/s/abc123/file456?p=xyz4")).toBe(true);
    expect(isCloudSharePageUrl("https://www.mypikpak.net/s/abc123?pass_code=xyz4")).toBe(true);
  });

  test("拒绝网盘首页与普通文件页", () => {
    expect(isCloudSharePageUrl("https://pan.baidu.com/")).toBe(false);
    expect(isCloudSharePageUrl("https://cloud.189.cn/web/main")).toBe(false);
    expect(isCloudSharePageUrl("https://1814931019.share.123pan.cn/")).toBe(false);
    expect(isCloudSharePageUrl("https://mypikpak.com/drive/my")).toBe(false);
    expect(isCloudSharePageUrl("https://mypikpak.com/s/")).toBe(false);
    expect(isCloudSharePageUrl("https://pikpak.me/s/abc")).toBe(false);
  });
});

describe("PikPak 边界", () => {
  test("识别页面厂商与 API / 下载域名策略", () => {
    expect(cloudVendorForPage("https://mypikpak.com/s/abc")?.id).toBe("pikpak");
    expect(cloudVendorForPage("https://www.mypikpak.net/s/abc")?.id).toBe("pikpak");
    expect(cloudVendorForPage("https://pikpak.me/s/abc")).toBeUndefined();

    const pageUrl = "https://mypikpak.com/s/abc";
    expect(isAllowedFetchUrlForPage(pageUrl, "https://user.mypikpak.com/v1/shield")).toBe(true);
    expect(isAllowedFetchUrlForPage(pageUrl, "https://api-drive.mypikpak.net/drive/v1/share")).toBe(true);
    expect(isAllowedDownloadUrlForPage(pageUrl, "https://cdn.pikpakdrive.com/file.mp4")).toBe(true);
    expect(isAllowedDownloadUrlForPage(pageUrl, "https://example.com/file.mp4")).toBe(false);
    expect(isAllowedFetchUrlForPage(pageUrl, "https://example.com/api")).toBe(false);
  });
});

describe("cloudAutoShareMatches", () => {
  test("跳转丢失 query 后仍按 origin + pathname 匹配", () => {
    const now = Date.now();
    expect(cloudAutoShareMatches({ url: "https://pan.baidu.com/s/abc?fluxdown_auto=1", at: now }, "https://pan.baidu.com/s/abc")).toBe(true);
    expect(cloudAutoShareMatches({ url: "https://pan.baidu.com/s/abc", at: now }, "https://pan.baidu.com/s/other")).toBe(false);
    expect(cloudAutoShareMatches({ url: "https://pan.baidu.com/s/abc", at: now - 11 * 60 * 1000 }, "https://pan.baidu.com/s/abc")).toBe(false);
    expect(cloudAutoShareMatches({ url: "http://pan.baidu.com/s/abc", at: now }, "http://pan.baidu.com/s/abc")).toBe(false);
  });
});

describe("supportsCloudShareAutoDownload", () => {
  test("仅对已验证可自动提链的厂商开启", () => {
    expect(supportsCloudShareAutoDownload("pan123")).toBe(true);
    expect(supportsCloudShareAutoDownload("baidu")).toBe(true);
    expect(supportsCloudShareAutoDownload("tcloud")).toBe(false);
    expect(supportsCloudShareAutoDownload("mcloud")).toBe(false);
    expect(supportsCloudShareAutoDownload("pikpak")).toBe(true);
  });
});
