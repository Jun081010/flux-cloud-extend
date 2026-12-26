import { test, expect } from "bun:test";
import { readDirectory } from "./pikpak-list";
import type { PikPakListMessage, PikPakPageResult } from "@/background/protocol";

function event<T>() {
  const listeners = new Set<(x: T) => void>();
  return {
    addListener: (fn: (x: T) => void) => listeners.add(fn),
    removeListener: (fn: (x: T) => void) => listeners.delete(fn),
    fire: (x: T) => listeners.forEach(fn => fn(x)),
  };
}

function fixture(idle = 3000) {
  const onMessage = event<PikPakListMessage>();
  const onDisconnect = event<void>();
  let closed = 0;
  const results: PikPakPageResult[] = [];
  const pages: string[] = [];
  const port = { onMessage, onDisconnect, disconnect: () => closed++, postMessage: () => {} };
  const stop = readDirectory(port as unknown as Parameters<typeof readDirectory>[0], undefined,
    page => pages.push(page.folderId), result => results.push(result), idle);
  const publish = () => onMessage.fire({ type: "page", page: {
    first: true, folderId: "A", parentId: "", path: ["A"], items: [],
  } });
  const end = () => onMessage.fire({ type: "end", result: { ok: true } });
  return { stop, publish, end, onMessage, onDisconnect, results, pages, closed: () => closed };
}

test("目录无响应时释放端口，忽略超时后到达的数据", async () => {
  const f = fixture(10);
  await new Promise(resolve => setTimeout(resolve, 40));
  f.publish(); f.end();
  expect(f.closed()).toBe(1);
  expect(f.results[0]?.error).toContain("超时");
  expect(f.pages).toEqual([]);
});
test("切换目录取消旧连接，不向新目录发布错误或文件", () => {
  const f = fixture();
  f.stop(); f.publish(); f.end(); f.onDisconnect.fire();
  expect(f.pages).toEqual([]);
  expect(f.results).toEqual([]);
  expect(f.closed()).toBe(1);
});
test("有页后断连不伪报完整，空目录也必须收到一页", () => {
  const f = fixture();
  f.publish(); f.onDisconnect.fire(); f.end();
  expect(f.results[0].ok).toBe(false);
  expect(f.pages).toEqual(["A"]);
  const empty = fixture();
  empty.publish(); empty.end();
  expect(empty.results[0].ok).toBe(true);
  const missing = fixture();
  missing.end();
  expect(missing.results[0].ok).toBe(false);
});

test("不能用非首页开流、拼入别的目录或用别的目录的结束消息确认完整", () => {
  const late = fixture();
  late.onMessage.fire({ type: "page", page: { first: false, folderId: "A", parentId: "", path: [], items: [] } });
  late.end();
  expect(late.pages).toEqual([]);
  expect(late.results[0].ok).toBe(false);
  const mixed = fixture();
  mixed.publish();
  mixed.onMessage.fire({ type: "page", page: { first: false, folderId: "B", parentId: "", path: [], items: [] } });
  mixed.end();
  expect(mixed.pages).toEqual(["A"]);
  expect(mixed.results[0].ok).toBe(false);
  const wrong = fixture();
  wrong.publish();
  wrong.onMessage.fire({ type: "end", result: { ok: true, folderId: "B" } });
  expect(wrong.results[0].ok).toBe(false);
});

test("匿名已发布数据后不能在同一流重发首包，未发过页则允许正常首包和续页", () => {
  const duplicate = fixture();
  duplicate.publish();
  duplicate.publish();
  duplicate.end();
  expect(duplicate.pages).toEqual(["A"]);
  expect(duplicate.results).toEqual([{ ok: false, error: "PikPak 目录分页不一致，请刷新目录。" }]);
  expect(duplicate.closed()).toBe(1);
  const next = fixture();
  next.publish();
  next.onMessage.fire({ type: "page", page: { first: false, folderId: "A", parentId: "", path: [], items: [] } });
  next.end();
  expect(next.pages).toEqual(["A", "A"]);
  expect(next.results).toEqual([{ ok: true }]);
});
