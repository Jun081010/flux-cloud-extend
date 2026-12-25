import { expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { render } from "preact";
import { act } from "preact/test-utils";
import type { TabView } from "@/background/protocol";

const send = mock();
const toast = mock();
mock.module("wxt/browser", () => ({ browser: {} }));
mock.module("@/utils/messaging", () => ({ sendAction: send }));
mock.module("@/ui/components/Toast", () => ({ showToast: toast }));
mock.module("./PreviewModal", () => ({ isPreviewable: () => false, PreviewModal: () => null }));
mock.module("./QualityPicker", () => ({ QualityPicker: () => null }));
const { setLocale } = await import("@/utils/i18n");
const { ResourceList, downloadSelection } = await import("./ResourceList");
setLocale("zh-CN");

const view = {
  tabId: 7, playing: [], otherElements: [], unbound: [], counts: { archive: 2 },
  files: ["a", "b"].map(id => ({ resource: { id, type: "archive", filename: id, url: `https://example.invalid/${id}` } })),
} as TabView;
const partial = { success: false, batch: { total: 2, sent: 1, failed: 1 }, message: "成功 1 个，失败 1 个" };

test("候选项与文件合并时保留实际回执数，不按勾选数推算", async () => {
  send.mockReset().mockResolvedValueOnce({ success: true }).mockResolvedValueOnce(partial);
  const result = await downloadSelection(view, { candidateIds: ["c"], resourceIds: ["a", "b", "duplicate"] });
  expect(result).toMatchObject({ success: false, batch: { total: 3, sent: 2, failed: 1 } });
  expect(result.message).toContain("成功 2 个，失败 1 个");
  expect(send).toHaveBeenCalledTimes(2);
});

test("后续通信中断不冲掉已确认结果，不将丢失的回执算作失败", async () => {
  send.mockReset().mockResolvedValueOnce({ success: true }).mockRejectedValueOnce(new Error("disconnected"));
  const result = await downloadSelection(view, { candidateIds: ["c", "d"], resourceIds: [] });
  expect(result).toMatchObject({ success: false, deliveryUncertain: true, batch: { total: 2, sent: 1, failed: 0 } });
  expect(result.message).toContain("未确认");
  expect(send).toHaveBeenCalledTimes(2);
});

test("侧栏外置选择只移除已投递候选和无逐条映射的部分成功批次", async () => {
  const clearSubmitted = mock();
  send.mockReset().mockResolvedValueOnce({ success: false, message: "拒绝" })
    .mockResolvedValueOnce({ success: true }).mockResolvedValueOnce(partial);
  const result = await downloadSelection(view, {
    candidateIds: ["retry", "ok"], resourceIds: ["a", "b"], clearSubmitted,
  });
  expect(result).toMatchObject({ success: false, batch: { total: 4, sent: 2, failed: 2 } });
  expect(clearSubmitted).toHaveBeenCalledWith(["c:ok", "r:a", "r:b"]);
});

test("整批明确拒绝时保留选择和原始错误", async () => {
  const clearSubmitted = mock();
  const failure = { success: false, message: "拒绝" };
  send.mockReset().mockResolvedValueOnce(failure);
  expect(await downloadSelection(view, { candidateIds: [], resourceIds: ["a", "b"], clearSubmitted })).toEqual(failure);
  expect(clearSubmitted).not.toHaveBeenCalled();
});

test("点击批量下载后显示部分成功，清除缺少逐项映射的选择，避免整批重发", async () => {
  const { document, Event } = parseHTML("<html><body><main></main></body></html>");
  const root = document.querySelector("main")!;
  const previous = globalThis.document;
  globalThis.document = document;
  send.mockReset().mockResolvedValueOnce(partial);
  toast.mockClear();
  try {
    act(() => render(<ResourceList view={view} density="full" showSearch={false} />, root));
    const all = root.querySelector<HTMLInputElement>(".fd-check-all input")!;
    all.checked = true;
    act(() => all.dispatchEvent(new Event("change")));
    const button = root.querySelector<HTMLButtonElement>(".fd-batchbar .fd-btn-primary")!;
    await act(async () => {
      button.click();
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0].resourceIds).toEqual(["a", "b"]);
    expect(toast).toHaveBeenCalledWith(partial.message, "info");
    expect(root.querySelector(".fd-batchbar")).toBeNull();
  } finally {
    act(() => render(null, root));
    globalThis.document = previous;
  }
});
