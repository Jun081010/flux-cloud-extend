import { expect, test } from "bun:test";
import { Semaphore } from "async-mutex";
import { expiry, prepareLinks, type VerifiedItem } from "./links";
import type { PikPakServiceDeps, ShareContext, ShareTreeFile } from "./model";

const link = (path: string) => "https://cdn.mypikpak.com/share/" + path;
const page = "https://mypikpak.com/s/fixture";
const base = 1700000000000;
function scenario() {
  let time = base;
  let lookups = 0;
  let probes = 0;
  const file: ShareTreeFile = {
    parentId: "", name: "a.mp4", id: "a", kind: "drive#file", hash: "a".repeat(40), size: 12,
    ancestorNames: [], ancestorIds: [], relativePath: "a.mp4",
  };
  const item: VerifiedItem = { url: link("a.mp4"), size: 12, expiresAt: base + 60000 };
  const info = { ...file, web_content_link: link("fresh.mp4?expire=1700000900") };
  const share = { client: { async getShareFileInfo() { lookups++; return info; } } } as unknown as ShareContext;
  const deps = { now: () => time, async checkIntegrity() { probes++; return { ok: true, size: 12 }; } } as unknown as PikPakServiceDeps;
  const prepare = prepareLinks(deps, { share, checks: new Semaphore(1) },
    [item, { url: link("b.mp4"), size: 12 }], [file, { ...file, id: "b", hash: "b".repeat(40) }], page);
  return { info, prepare, counts: () => [lookups, probes], advance(ms: number) { time += ms; } };
}

test("同一项排队进入临期区，两次并发只刷新并校验一次，第二次过期不再尝试", async () => {
  const f = scenario();
  expect(await f.prepare(0)).toBe(link("a.mp4"));
  f.advance(50000);
  expect(await Promise.all([f.prepare(0), f.prepare(0)])).toEqual([f.info.web_content_link, f.info.web_content_link]);
  f.advance(900000);
  await expect(f.prepare(0)).rejects.toThrow();
  expect(f.counts()).toEqual([1, 1]);
});

test("候选中的明确截止时间取最早值，无标记时不猜有效期", () => {
  const noTime = { isOriginal: true, source: "media" as const, url: link("a.mp4") };
  expect(expiry(noTime)).toBeUndefined();
  expect(expiry({ ...noTime, url: link("a.mp4?expire=1700000500&expire=1700000600"),
    media: { link: { expire: new Date(base).toISOString() } } })).toBe(base);
});

for (const [reason, patch] of Object.entries({
  "错误身份": { id: "b" },
  "过期": { web_content_link: link("expired?expire=1699999900") },
  "新的内容冲突": { web_content_link: link("b.mp4") },
  "缩略图": { web_content_link: link("thumbnails/still.jpg") },
  "地址跨站": { web_content_link: "https://unrelated.invalid/changed" },
})) test("续取失败关闭提交并抑制重复请求 " + reason, async () => {
  const f = scenario();
  f.advance(60000);
  Object.assign(f.info, patch);
  await expect(f.prepare(0)).rejects.toThrow();
  await expect(f.prepare(0)).rejects.toThrow();
  expect(f.counts()[0]).toBe(1);
});
