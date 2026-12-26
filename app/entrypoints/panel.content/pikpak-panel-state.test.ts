import { expect, test } from "bun:test";
import type { CloudPageFile, PikPakPageResult } from "@/background/protocol";
import { emptyDirectory, fileRequest, outcomeFor, updateDirectory } from "./pikpak-panel-state";

const t = (key: string) => key;
const a: CloudPageFile = { id: "a", parentId: "p", name: "video.mp4", isDir: false, size: 123 };
const b = { ...a, id: "b" };

test("授权只沿用已核对的落点，不能再次按名称猜测或保留上一次的选择", () => {
  const drop = { op: "download", drop: { nameHint: a.name } } as const;
  const outcome = outcomeFor(drop, { ok: false, needsConsent: true, picked: a }, false, t);
  expect(outcome).toEqual({
    kind: "consent", text: "panel.pikpakConsentPrompt",
    request: { op: "download", folderId: "p", ids: ["a"], expected: [a], recursive: false },
  });
  const request = { ...fileRequest([b], true), consent: "allow" as const };
  const again = outcomeFor(request, { ok: false, needsConsent: true }, false, t);
  expect(again.kind === "consent" && again.request.consent).toBeUndefined();
  expect(request.consent).toBe("allow");
});

test("不会根据失败数反推重投范围，拒绝目录、混合父目录、重复或未知的回执", () => {
  const cases: Partial<PikPakPageResult>[] = [
    {}, { rejected: [a, b], failed: 1 }, { rejected: [a, a] }, { rejected: [{ ...a, id: " " }] },
    { rejected: [a, { ...b, parentId: "other" }] }, { rejected: [{ ...b, isDir: true }] },
    { rejected: [a], deliveryUncertain: true }, { rejected: [a], uncertainCount: 1 },
    { rejected: [a], cancelled: true }, { rejected: [a], pendingConfirmation: 1, sent: 1, failed: 0 },
  ];
  for (const result of cases) {
    const outcome = outcomeFor(fileRequest([a, b], false), { ok: false, failed: 2, ...result }, false, t);
    expect(outcome.kind === "info" && outcome.retry).toBeUndefined();
  }
});

test("非完整目录不可整批确认，重复首包不能替换旧页，正常续页保留选择", () => {
  const reading = updateDirectory(emptyDirectory, { type: "read" });
  expect(updateDirectory(reading, { type: "end", result: { ok: true } }).phase).toBe("partial");
  const page = { folderId: "p", parentId: "", path: ["p"], first: true, items: [a] };
  const first = updateDirectory(reading, { type: "page", page });
  const selected = updateDirectory(first, { type: "select", ids: [a.id] });
  const second = updateDirectory(selected, { type: "page", page: { ...page, first: false, items: [b] } });
  expect(second).toMatchObject({ phase: "reading", items: [a, b], selected: ["a"], pages: 2 });
  const duplicate = updateDirectory(second, { type: "page", page });
  expect(duplicate).toMatchObject({ phase: "partial", items: [a, b], selected: ["a"], pages: 2 });
  expect(updateDirectory(duplicate, { type: "end", result: { ok: true } })).toBe(duplicate);
  const partial = updateDirectory(second, { type: "end", result: { ok: false } });
  expect(updateDirectory(partial, { type: "end", result: { ok: true } })).toBe(partial);
  expect(updateDirectory(partial, { type: "page", page })).toBe(partial);
  expect(updateDirectory(partial, { type: "read", folderId: "" }).requested).toBe("");
  expect(reading.requested).toBeUndefined();
});
