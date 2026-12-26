import { describe, expect, test } from "bun:test";
import { normalizeSniffResponse } from "./sniff-response";

const url = "https://cdn.example.test/sample.mp4?track=2";
const range = (value: string) => ({ name: "cOnTent-RaNge", value });
const length = (value: string) => ({ name: "Content-Length", value });
const mime = (value: string) => ({ name: "content-type", value });
const disposition = (value: string) => ({ name: "content-disposition", value });
const check = (statusCode: number, ...responseHeaders: { name: string; value: string }[]) =>
  normalizeSniffResponse({ url, method: "GET", statusCode, responseHeaders }, false);

describe("响应证据", () => {
  test("规则读取原值，MIME 与附件标记独立归一，保留 Firefox 字节语义", () => {
    const value = " Video/MP4 ; codecs=avc1";
    const text = ' AtTaChMeNt ; filename="output.mp4"';
    const responseHeaders = [
      mime(value), disposition(text), { name: "X-Example", value: "AbC" },
      { name: "__proto__", value: "fixture" },
    ];
    const event = { url, method: "GET", statusCode: 200, responseHeaders };
    const original = structuredClone(event);
    const response = normalizeSniffResponse(event, true);
    expect(response).toMatchObject({
      ok: true, contentType: "video/mp4", contentLength: -1, isAttachment: true,
      disposition: { text, byteCarrier: true },
      headers: { "content-type": value, "x-example": "AbC" },
    });
    if (!response.ok) throw new Error(response.reason);
    expect(Object.getPrototypeOf(response.headers)).toBeNull();
    expect(normalizeSniffResponse(event, false)).toMatchObject({ disposition: { byteCarrier: false } });
    expect(event).toEqual(original);
    expect(check(200, disposition("attachment-preview; filename=a.mp4"))).toMatchObject({ isAttachment: false });
  });

  test("只有成功实体响应可以提供文件证据", () => {
    for (const code of [0, NaN, 100, 101, 103, 200.5, 202, 204, 205, 207, 226, 300, 302, 304, 308, 401, 500]) {
      expect(check(code)).toEqual({ ok: false, reason: "status" });
    }
    for (const code of [200, 201, 203]) expect(check(code).ok).toBe(true);
    expect(normalizeSniffResponse({
      url: "blob:https://example.test/local", method: "GET", statusCode: 200, responseHeaders: [mime("video/mp4")],
    }, false)).toEqual({ ok: false, reason: "request" });
  });

  test("200 忽略不适用的 Content-Range，长度只能取完整十进制安全整数", () => {
    expect(check(200, range("bytes 0-1/9000000000"))).toMatchObject({ ok: true, contentLength: -1 });
    expect(check(200, length(" 4294967297 "), range("bytes 0-1/9000000000")))
      .toMatchObject({ ok: true, contentLength: 4_294_967_297 });
    expect(check(200, length("01, 1"), length("1"))).toMatchObject({ ok: true, contentLength: 1 });
    for (const value of ["", "0", "-1", "1x", "1e6", "3.5", "+5", "1,2", "9007199254740992"]) {
      expect(check(200, length(value))).toEqual({ ok: false, reason: "length" });
      expect(check(206, range("bytes 0-0/9"), length(value))).toEqual({ ok: false, reason: "length" });
    }
  });

  test("同名标头冲突时不能按排列顺序挑出一个可下载响应", () => {
    for (const [status, fields, reason] of [
      [200, [mime("text/html"), mime("video/mp4")], "headers"],
      [200, [mime("video/mp4, text/html")], "headers"],
      [200, [length("1"), length("2")], "length"],
      [200, [disposition("inline"), disposition("attachment")], "headers"],
      [200, [disposition("attachment; filename=A.zip"), disposition("attachment; filename=B.zip")], "headers"],
      [200, [disposition("attachment; filename=A.zip, inline")], "headers"],
      [200, [disposition("inline, attachment; filename=B.zip")], "headers"],
      [206, [range("bytes 0-0/1"), range("bytes 0-0/2")], "range"],
      [206, [mime("multipart/byteranges; boundary=test"), range("bytes 0-0/1")], "range"],
    ] as const) {
      expect(check(status, ...fields)).toEqual({ ok: false, reason });
      expect(check(status, ...fields.toReversed())).toEqual({ ok: false, reason });
    }
  });

  test("一致的重复附件声明、引号内逗号与转义引号可用，字节头冲突仍拒绝", () => {
    const text = 'attachment; filename="a\\\", inline, b.zip"';
    expect(check(200, disposition(text), disposition(text))).toMatchObject({ ok: true, isAttachment: true });
    const binary = { name: "Content-Disposition", binaryValue: new TextEncoder().encode(text).buffer };
    const inline = disposition("inline");
    for (const responseHeaders of [[inline, binary], [binary, inline]]) {
      expect(normalizeSniffResponse({ url, method: "GET", statusCode: 200, responseHeaders }, true))
        .toEqual({ ok: false, reason: "headers" });
    }
  });
});

describe("206 范围一致性", () => {
  test("首段、中段、最后一个字节和最大安全总长均不截成 32 位", () => {
    for (const total of [1, 4_294_967_297, 9_000_000_001, Number.MAX_SAFE_INTEGER]) {
      for (const start of [0, Math.floor(total / 2), total - 1]) {
        const end = Math.min(start + 1023, total - 1);
        const span = end - start + 1;
        const bytes = range(" Bytes " + start + "-" + end + "/" + total + " ");
        for (const fields of [[bytes], [bytes, length(String(span))], [length(String(span)), bytes]]) {
          expect(check(206, ...fields)).toMatchObject({ ok: true, contentLength: total });
        }
        expect(check(206, bytes, length(String(span + 1)))).toEqual({ ok: false, reason: "range" });
      }
    }
  });

  test("总长星号仍校验区间与本段长度，不能把本段报成总长", () => {
    const bytes = range("bytes 100-199/*");
    expect(check(206, length("100"), bytes)).toMatchObject({ ok: true, contentLength: -1 });
    expect(check(206, bytes, length("101"))).toEqual({ ok: false, reason: "range" });
    expect(check(206, range("bytes 10-8/*"))).toEqual({ ok: false, reason: "range" });
  });

  test("不接受任意单位、尾随字符、未满足范围、越界和超精度数字", () => {
    for (const value of [
      "items 0-10/11", "bytes 0-10/11x", "bytes */11", "bytes 0-1/0", "bytes 0-1/1",
      "bytes 0--1/11", "bytes 1-0/2", "bytes 0-1/2, 2-3/4", "bytes 0-1/9007199254740992",
      "bytes 9007199254740992-9007199254740993/*", "bytes 0-9007199254740992/*",
    ]) expect(check(206, range(value))).toEqual({ ok: false, reason: "range" });
  });
});
