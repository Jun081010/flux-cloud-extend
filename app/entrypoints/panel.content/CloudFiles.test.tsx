import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { render } from "preact";
import { act } from "preact/test-utils";
import type { CloudPageFile } from "@/background/protocol";
import { CloudFiles, type CloudFilesProps } from "./CloudFiles";
import { filterCloudFiles, selectionSummary, sortCloudFiles } from "./cloud-files";

const file = (id: string, size = 1024, isDir = false): CloudPageFile =>
  ({ id, name: id, size, isDir });
const folder = file("资料.mp4", 99, true);
const first = file("第2集.mp4", 2048);
const last = file("第10集.MP4");
const items = [last, folder, file("字幕.srt", 0), first];

test("默认原序不复制或重排流式追加的目录", () => {
  expect(sortCloudFiles(filterCloudFiles(items, "", "all"), "original")).toBe(items);
});

test("组合筛选、数字自然序、大小双向排序和原序互不影响", () => {
  expect(filterCloudFiles(items, " MP4 ", "video")).toEqual([last, first]);
  expect(filterCloudFiles(items, "", "folder")).toEqual([folder]);
  expect(sortCloudFiles(items, "name").filter(f => f.name.toLowerCase().endsWith("mp4")))
    .toEqual([folder, first, last]);
  expect(sortCloudFiles(items, "largest")).toEqual([first, last, folder, items[2]]);
  expect(sortCloudFiles(items, "smallest")).toEqual([last, first, folder, items[2]]);
  expect(sortCloudFiles(items, "original").map(f => f.id))
    .toEqual(["第10集.MP4", "资料.mp4", "字幕.srt", "第2集.mp4"]);
});

test("文件夹和未知大小不折算成零字节", () => {
  expect(selectionSummary([folder])).toBe("已选 1 项 · 1 个文件夹");
  expect(selectionSummary([folder, first, file("a", NaN), file("b", -1), file("c", 0)]))
    .toBe("已选 5 项 · 已知 2.00 KB · 1 个文件夹 · 3 个文件大小未知");
  expect(selectionSummary([first, last])).toBe("已选 2 项 · 3.00 KB");
});

const dom = parseHTML("<html><body><main></main></body></html>");
const root = dom.document.querySelector("main")!;
const previous = globalThis.document;
beforeEach(() => { globalThis.document = dom.document; });
afterEach(() => {
  act(() => render(null, root));
  globalThis.document = previous;
});

function mount(props: Partial<CloudFilesProps> = {}) {
  const callbacks = { onOpenFolder: mock(), onDownloadFile: mock() };
  act(() => render(<CloudFiles items={items} {...callbacks} {...props} />, root));
  return callbacks;
}

function button(text: string) {
  return [...root.querySelectorAll("button")].find(b => b.textContent === text)!;
}

function click(el: Element, shiftKey = false) {
  act(() => { el.dispatchEvent(Object.assign(new dom.Event("click"), { shiftKey })); });
}

function search(text: string) {
  const input = root.querySelector<HTMLInputElement>('input[type="search"]')!;
  input.value = text;
  act(() => { input.dispatchEvent(new dom.Event("input")); });
}

const checks = () => [...root.querySelectorAll<HTMLInputElement>(".fd-cloud-check-input")];

test("普通网盘打开文件夹、单文件下载和忙碌态", () => {
  const { onOpenFolder, onDownloadFile } = mount({ items: [first, folder] });
  expect(checks()).toHaveLength(0);
  click(button("打开"));
  click(button("下载"));
  expect(onOpenFolder).toHaveBeenCalledWith(folder);
  expect(onDownloadFile).toHaveBeenCalledWith(first);
  mount({ busyId: first.id });
  expect(button("…").disabled).toBe(true);
  expect(button("打开").disabled).toBe(true);
});

test("连续选取、反选、清除和已选快照限于筛选结果", () => {
  const batch = mock();
  mount({ onDownloadSelected: batch, recursive: true });
  click(checks()[0]);
  click(checks()[3], true);
  expect(root.textContent).toContain("已选 4 项");
  click(checks()[1], true);
  expect(root.textContent).toContain("已选 1 项");
  click(button("全选结果"));
  search("第");
  expect(root.textContent).toContain("已选 2 项");
  search("");
  click(button("下载所选"));
  expect(batch).toHaveBeenCalledWith([last.id, first.id], [last, first]);
  click(button("清除"));
  expect(button("下载所选").disabled).toBe(true);
  click(button("下载所选"));
  expect(batch).toHaveBeenCalledTimes(1);
});

test("流式追加保留查询和勾选，未读完、筛选中、已有勾选和忙碌时禁用整目录", () => {
  const onDownloadFolder = mock();
  const props = { onDownloadFolder, recursive: true, onDownloadSelected: mock() };
  mount({ ...props, items: [last, folder], incomplete: true });
  expect(root.textContent).toContain("搜索和批量选择仅限已读");
  expect(button("下载整个目录").disabled).toBe(true);
  search("第");
  click(button("全选结果"));
  mount({ ...props, incomplete: true });
  expect(checks()).toHaveLength(2);
  // LinkeDOM 不实现原生 checked 属性，核对选中行以及实际回调中的文件快照。
  expect(root.querySelectorAll(".is-selected")).toHaveLength(1);
  expect(root.querySelector(".is-selected .fd-cloud-name")?.textContent).toBe(last.name);
  expect(root.querySelector(".fd-cloud-name")?.textContent).toBe(last.name);
  click(button("下载所选"));
  expect(props.onDownloadSelected).toHaveBeenCalledWith([last.id], [last]);
  mount(props);
  expect(root.textContent).toContain("已选 1 项");
  expect(button("下载整个目录").disabled).toBe(true);
  click(button("清除"));
  expect(button("下载整个目录").disabled).toBe(true);
  search("");
  mount({ ...props, disabled: true });
  expect(button("下载整个目录").disabled).toBe(true);
  mount(props);
  click(button("下载整个目录"));
  expect(onDownloadFolder).not.toHaveBeenCalled();
  mount({ ...props, incomplete: true });
  expect(button("确认下载")).toBeUndefined();
  mount(props);
  click(button("下载整个目录"));
  click(button("确认下载"));
  expect(onDownloadFolder).toHaveBeenCalledTimes(1);
});

test("受控勾选排除过期、重复和空白 ID，递归选项回传", () => {
  const onDownloadSelected = mock();
  const onSelectionChange = mock();
  const onRecursiveChange = mock();
  mount({ items: [first, folder, last, { ...last, name: "同 ID" }, file(" ")],
    selectedIds: ["missing", " ", last.id, first.id], recursive: false,
    onSelectionChange, onDownloadSelected, onRecursiveChange });
  click(button("下载所选"));
  expect(onDownloadSelected).toHaveBeenCalledWith([first.id], [first]);
  click(button("全选结果"));
  expect(onSelectionChange).toHaveBeenCalledWith([first.id, folder.id]);
  const recursive = root.querySelector<HTMLInputElement>(".fd-cloud-check input")!;
  recursive.checked = true;
  act(() => { recursive.dispatchEvent(new dom.Event("change")); });
  expect(onRecursiveChange).toHaveBeenCalledWith(true);
});

test("万行目录只渲染一页，翻页保留勾选，筛选回到第一页", () => {
  const onDownloadSelected = mock();
  const many = Array.from({ length: 10001 }, (_, i) => file(`f${i}.txt`));
  mount({ items: many, onDownloadSelected });
  expect(root.querySelectorAll(".fd-cloud-row")).toHaveLength(50);
  click(button("全选本页"));
  click(button("下一页"));
  expect(root.querySelector(".fd-cloud-name")?.textContent).toBe("f50.txt");
  click(checks()[0]);
  click(button("下载所选"));
  expect(onDownloadSelected.mock.calls[0][0]).toEqual(many.slice(0, 51).map(f => f.id));
  search("f10000");
  expect(checks()).toHaveLength(1);
  expect(button("下载所选").disabled).toBe(true);
  search("无此文件");
  expect(root.textContent).toContain("没有匹配项");
  click(button("重置筛选"));
  expect(root.querySelector(".fd-cloud-name")?.textContent).toBe("f0.txt");
});
