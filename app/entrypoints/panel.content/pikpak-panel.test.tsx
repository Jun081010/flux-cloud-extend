import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { render } from "preact";
import { act } from "preact/test-utils";
import {
  PIKPAK_JOB_PORT, PIKPAK_LIST_PORT, type CloudPageFile, type PikPakJobMessage,
  type PikPakListMessage, type PikPakPageRequest, type PikPakPageResult,
} from "@/background/protocol";
import { CLOUD_AUTO_SHARE_STORAGE_KEY } from "@/utils/cloud-sites";

function channel<T>() {
  const listeners = new Set<(message: T) => void>();
  return {
    addListener: (fn: (message: T) => void) => listeners.add(fn),
    removeListener: (fn: (message: T) => void) => listeners.delete(fn),
    emit: (message: T) => listeners.forEach(fn => fn(message)),
  };
}

function port() {
  const sent: { type?: string; request?: PikPakPageRequest; folderId?: string }[] = [];
  const onMessage = channel<PikPakJobMessage | PikPakListMessage>();
  const onDisconnect = channel<void>();
  return {
    onMessage, onDisconnect, sent,
    postMessage: (msg: typeof sent[number]) => sent.push(msg),
    disconnect: mock(() => onDisconnect.emit()),
    end: (result: PikPakPageResult) => onMessage.emit({ type: "end", result }),
    publish: (items: CloudPageFile[], folderId = "", first = true) => onMessage.emit({
      type: "page", page: { first, items, folderId, parentId: "", path: folderId ? [folderId] : [] },
    }),
  };
}

const lists: ReturnType<typeof port>[] = [];
const jobs: typeof lists = [];
const messages = channel<{ action: string }>();
const autoKey = `cloud.linkswift:pikpak:${CLOUD_AUTO_SHARE_STORAGE_KEY}`;
const getAuto = mock();
const remove = mock();
const reset = mock();
const toast = mock();
mock.module("wxt/browser", () => ({ browser: {
  storage: { local: { get: async (key: string) => key === autoKey ? getAuto() : {}, remove }, onChanged: channel() },
  runtime: {
    onMessage: messages,
    getManifest: () => ({ version: "fixture" }),
    connect({ name }: { name: string }) {
      const p = port();
      if (name === PIKPAK_LIST_PORT) lists.push(p);
      else if (name === PIKPAK_JOB_PORT) jobs.push(p);
      else throw new Error(name);
      return p;
    },
    async sendMessage(message: { action: string; op?: string }) {
      if (message.action === "getPageConfig") return { pageDot: true, sniff: true };
      if (message.action === "pikpakPage" && message.op === "consent-reset") return reset();
      throw new Error(message.action);
    },
  },
} }));
mock.module("@/ui/components/Toast", () => ({ showToast: toast, ToastHost: () => null }));
mock.module("@/ui/hooks/useTabView", () => ({ useTabView: () => ({
  value: { site: {}, files: [], playing: [], otherElements: [], unbound: [] },
}) }));
mock.module("@/ui/features/ResourceList", () => ({ ResourceList: () => null }));
const { setLocale } = await import("@/utils/i18n");
const { PanelApp } = await import("./PanelApp");
setLocale("zh-CN");

const dom = parseHTML("<html><body><main></main></body></html>");
const root = dom.document.querySelector("main")!;
const url = "https://mypikpak.com/s/test-A?fluxdown_auto=1";
const file = (id: string, parentId = ""): CloudPageFile => ({ id, parentId, name: id, isDir: false, size: 8 });
const a = file("a");
const b = file("b");
const folder = { ...file("folder"), isDir: true };
const original = { window: globalThis.window, document: globalThis.document, location: globalThis.location };
const navigation = new dom.EventTarget();
function navigate(href: string) {
  location.href = href;
  navigation.dispatchEvent(new dom.Event("currententrychange"));
}
beforeEach(() => {
  jobs.length = lists.length = 0;
  toast.mockClear();
  reset.mockReset().mockResolvedValue({ ok: true });
  remove.mockReset().mockResolvedValue(undefined);
  getAuto.mockReset().mockResolvedValue({});
  const location = { href: url };
  const window = Object.assign(new dom.EventTarget(), {
    location, navigation, innerHeight: 900, setInterval, clearInterval,
    history: { replaceState: (_: unknown, _title: string, href: string) => navigate(href) },
  });
  Object.assign(globalThis, { window, document: dom.document, location });
});
afterEach(() => {
  act(() => render(null, root));
  Object.assign(globalThis, original);
});

async function flush(action: () => void) {
  await act(async () => {
    action();
    await new Promise(resolve => setTimeout(resolve, 0));
  });
}
const open = () => messages.emit({ action: "openPanel" });
async function mount(expand = true) {
  act(() => render(<PanelApp host={root} />, root));
  await flush(() => { if (expand) open(); });
}
function button(text: string) {
  const el = [...root.querySelectorAll("button")].find(b => b.textContent === text || b.getAttribute("aria-label") === text);
  if (!el) throw new Error(`未找到 ${text}，面板内容 ${root.textContent}`);
  return el;
}
function click(text: string, times = 1) {
  const el = button(text);
  expect(el.disabled).toBe(false);
  act(() => {
    for (let i = 0; i < times; i++) el.dispatchEvent(new dom.Event("click"));
  });
}
function loaded(items = [a, b], folderId = "") {
  act(() => {
    lists.at(-1)!.publish(items, folderId);
    lists.at(-1)!.end({ ok: true });
  });
}

test("自动授权只展开并读取一次，同帧重复确认只提交一次，清参数不另起会话", async () => {
  getAuto.mockResolvedValue({ [autoKey]: { url, at: Date.now() } });
  await mount(false);
  expect(lists).toHaveLength(0);
  expect(jobs[0].sent).toEqual([{ type: "start", request: { op: "auto", recursive: true } }]);
  await flush(() => jobs[0].end({ ok: false, needsConsent: true }));
  expect(lists).toHaveLength(1);
  expect(root.querySelector(".fd-pikpak-consent")).toBeTruthy();
  click("允许", 2);
  expect(jobs).toHaveLength(2);
  expect(jobs[1].sent[0].request).toEqual({ op: "auto", recursive: true, consent: "allow" });
  await flush(() => jobs[1].end({ ok: true, sent: 1 }));
  expect(location.href).toBe(url.split("?")[0]);
  loaded();
  expect(root.querySelectorAll(".fd-cloud-row")).toHaveLength(2);
  expect(root.textContent).toContain("已发送 1 个文件");
  expect(lists).toHaveLength(1);
  expect(remove).toHaveBeenCalledTimes(1);
});

test("参数本身不触发任务，读取残页可下载已读项，停止后晚到页面不能解锁整个目录", async () => {
  await mount();
  expect(jobs).toHaveLength(0);
  act(() => lists[0].publish([a]));
  expect(button("下载整个目录").disabled).toBe(true);
  click("停止");
  act(() => { lists[0].publish([b], "", false); lists[0].end({ ok: true }); });
  expect(lists[0].disconnect).toHaveBeenCalledTimes(1);
  expect(root.textContent).toContain("仅显示已读取的 1 项");
  expect(button("下载整个目录").disabled).toBe(true);
  click("下载 a", 2);
  expect(jobs).toHaveLength(1);
  expect(jobs[0].sent[0].request).toEqual({ op: "download", folderId: "", ids: ["a"], expected: [a], recursive: false });
  await flush(() => jobs[0].end({ ok: false, deliveryUncertain: true, error: "回执中断" }));
  click("重试", 2);
  expect(lists).toHaveLength(2);
  expect(jobs).toHaveLength(1);
});

test("进行中的任务收起重开不重读，停止只发一次且不复活晚到授权", async () => {
  await mount();
  loaded();
  click("下载 a");
  click("收起");
  expect(root.querySelector(".fd-job-badge")).toBeTruthy();
  act(open);
  expect(lists).toHaveLength(1);
  click("停止", 2);
  expect(jobs[0].sent.map(m => m.type)).toEqual(["start", "stop"]);
  await flush(() => {
    jobs[0].onMessage.emit({ type: "progress", progress: { stage: "send", done: 7, total: 9 } });
    jobs[0].end({ ok: false, needsConsent: true });
  });
  expect(root.querySelector(".fd-pikpak-consent")).toBeNull();
  expect(root.querySelector(".fd-job")).toBeNull();
  expect(root.textContent).not.toContain("提交任务");
  expect(jobs).toHaveLength(1);
});

test("同一 URL 再访问不接旧进度、晚到成功或授权，切页只读取一次", async () => {
  await mount();
  loaded();
  click("下载 a");
  act(() => navigate("https://mypikpak.com/s/test-B"));
  expect(lists).toHaveLength(2);
  expect(jobs[0].sent.map(m => m.type)).toEqual(["start", "stop"]);
  act(() => navigate(url));
  expect(lists[1].disconnect).toHaveBeenCalledTimes(1);
  expect(lists).toHaveLength(3);
  loaded([b]);
  click("下载 b");
  await flush(() => jobs[0].end({ ok: true, sent: 77 }));
  expect(root.textContent).not.toContain("77");
  expect(root.querySelector(".fd-job")).toBeTruthy();
  expect(toast).not.toHaveBeenCalled();
  await flush(() => jobs[1].end({ ok: false, needsConsent: true }));
  expect(button("允许")).toBeTruthy();
  act(() => navigate("https://mypikpak.com/s/other"));
  expect(root.querySelector(".fd-pikpak-consent")).toBeNull();
});

test("重置授权和下载互斥，重置回执跨页不刷新另一分享", async () => {
  const reply = Promise.withResolvers<PikPakPageResult>();
  reset.mockReturnValue(reply.promise);
  await mount();
  loaded();
  click("下载 a");
  await flush(() => jobs[0].end({ ok: false, needsConsent: true, consent: "deny" }));
  click("重置选择", 2);
  expect(reset).toHaveBeenCalledTimes(1);
  expect(button("下载 a").disabled).toBe(true);
  act(() => navigate("https://mypikpak.com/s/new"));
  loaded([b]);
  await flush(() => reply.resolve({ ok: true }));
  expect(root.textContent).not.toContain("已重置");
  expect(lists).toHaveLength(2);
  expect(button("下载 b").disabled).toBe(false);
});

test("部分失败限于后台拒绝的快照，未知回执清选择且不提供重试", async () => {
  await mount();
  loaded();
  click("全选结果");
  click("下载所选", 2);
  expect(jobs).toHaveLength(1);
  await flush(() => jobs[0].end({ ok: false, sent: 1, pendingConfirmation: 1, failed: 1, rejected: [b] }));
  expect(button("下载所选").disabled).toBe(true);
  expect(root.textContent).toContain("其中 1 项待桌面确认");
  click("仅重试失败的 1 项", 2);
  expect(jobs).toHaveLength(2);
  expect(jobs[1].sent[0].request).toEqual({ op: "download", folderId: "", ids: ["b"], expected: [b], recursive: false });
  await flush(() => jobs[1].end({ ok: false, sent: 0, failed: 1, rejected: [b], deliveryUncertain: true }));
  expect(root.textContent).not.toContain("仅重试");
  expect(jobs).toHaveLength(2);
});

test("收起未读完的子目录只重读原请求，原端口晚到页面不混入新结果", async () => {
  await mount();
  loaded([folder]);
  click("打开 folder", 2);
  expect(lists).toHaveLength(2);
  expect(lists[1].sent).toEqual([{ folderId: folder.id }]);
  act(() => lists[1].publish([file("old", folder.id)], folder.id));
  click("收起");
  expect(lists[1].disconnect).toHaveBeenCalledTimes(1);
  act(open);
  expect(lists).toHaveLength(3);
  expect(lists[2].sent).toEqual([{ folderId: folder.id }]);
  act(() => { lists[1].publish([a]); lists[1].end({ ok: true }); });
  loaded([file("new", folder.id)], folder.id);
  expect(root.querySelectorAll(".fd-cloud-row")).toHaveLength(1);
  click("下载整个目录");
  click("确认下载");
  expect(jobs[0].sent[0].request).toEqual({ op: "download", folderId: "folder", recursive: true });
  await flush(() => jobs[0].end({ ok: false, needsConsent: true }));
  click("返回上级");
  expect(lists.at(-1)!.sent).toEqual([{ folderId: "" }]);
  expect(root.querySelector(".fd-pikpak-consent")).toBeNull();
});

test("手动提交完成后，迟到的自动记录不能重投；断连不能冒充明确失败", async () => {
  const stored = Promise.withResolvers<Record<string, unknown>>();
  getAuto.mockReturnValue(stored.promise);
  await mount();
  loaded();
  click("全选结果");
  click("下载所选");
  await flush(() => jobs[0].onDisconnect.emit());
  expect(root.textContent).toContain("回执中断");
  expect(button("下载所选").disabled).toBe(true);
  await flush(() => stored.resolve({ [autoKey]: { url, at: Date.now() } }));
  expect(remove).toHaveBeenCalledTimes(1);
  expect(jobs).toHaveLength(1);
});

test("自动请求等待期间收起，迟到的登录提示不能擅自展开或新建列表", async () => {
  getAuto.mockResolvedValue({ [autoKey]: { url, at: Date.now() } });
  await mount();
  expect(jobs).toHaveLength(1);
  click("收起");
  await flush(() => jobs[0].end({ ok: false, needsLogin: true }));
  expect(lists).toHaveLength(1);
  expect(root.querySelector(".fluxdown-panel.visible")).toBeNull();
  act(open);
  expect(root.textContent).toContain("请登录或刷新 PikPak 页面");
  expect(lists).toHaveLength(2);
});

test("停止与最后一条进度来自同一帧时仍生效，保留停止前在途回执", async () => {
  await mount();
  loaded();
  click("下载 a");
  const stop = button("停止");
  act(() => {
    jobs[0].onMessage.emit({ type: "progress", progress: { stage: "send", done: 1, total: 2 } });
    stop.dispatchEvent(new dom.Event("click"));
  });
  expect(jobs[0].sent.map(m => m.type)).toEqual(["start", "stop"]);
  expect(root.textContent).toContain("正在停止，等待当前操作回执");
  await flush(() => jobs[0].end({ ok: false, sent: 1, failed: 1, rejected: [b], cancelled: true }));
  expect(root.textContent).toContain("已提交 1 · 失败 1");
  expect(root.textContent).not.toContain("仅重试");
});

test("页面挂起立即释放两个端口，恢复后旧任务不能覆盖同页新选择", async () => {
  await mount();
  act(() => lists[0].publish([a]));
  click("下载 a");
  act(() => window.dispatchEvent(new dom.Event("pagehide")));
  expect(lists[0].disconnect).toHaveBeenCalledTimes(1);
  expect(jobs[0].sent.map(m => m.type)).toEqual(["start", "stop"]);
  expect(jobs[0].disconnect).toHaveBeenCalledTimes(1);
  act(() => window.dispatchEvent(new dom.Event("pageshow")));
  expect(lists).toHaveLength(2);
  loaded();
  click("全选结果");
  await flush(() => jobs[0].end({ ok: true, sent: 1 }));
  expect(root.textContent).toContain("已选 2 项");
  expect(toast).not.toHaveBeenCalled();
});

test("相同根目录 ID 的另一个分享不继承旧搜索词、选择或整目录确认", async () => {
  await mount();
  loaded();
  const input = root.querySelector<HTMLInputElement>('input[type="search"]')!;
  input.value = "a";
  act(() => input.dispatchEvent(new dom.Event("input")));
  click("全选结果");
  act(() => navigate("https://mypikpak.com/s/new-root"));
  loaded([b]);
  expect(root.querySelector<HTMLInputElement>('input[type="search"]')?.value).toBe("");
  expect(button("下载 b")).toBeTruthy();
  expect(button("下载所选").disabled).toBe(true);
});

test("刷新后旧授权失效，只有用户重新勾选的快照可二次确认", async () => {
  await mount();
  loaded();
  click("全选结果");
  click("下载所选");
  await flush(() => jobs[0].end({ ok: false, needsConsent: true }));
  click("刷新");
  loaded([b]);
  expect(root.querySelector(".fd-pikpak-consent")).toBeNull();
  click("全选结果");
  click("下载所选");
  await flush(() => jobs[1].end({ ok: false, needsConsent: true }));
  click("拒绝", 2);
  expect(jobs).toHaveLength(3);
  expect(jobs[2].sent[0].request).toEqual({
    op: "download", ids: ["b"], folderId: "", expected: [b], recursive: true, consent: "deny",
  });
  await flush(() => jobs[2].end({ ok: false, needsConsent: true, consent: "deny" }));
  await flush(() => button("重置选择").dispatchEvent(new dom.Event("click")));
  expect(reset).toHaveBeenCalledTimes(1);
  expect(lists).toHaveLength(3);
  expect(root.textContent).toContain("已重置 PikPak 转存授权");
});

test("已观察到不同网址时即使没有导航事件，也不能在返回后卡在旧任务", async () => {
  await mount();
  loaded();
  click("下载 a");
  location.href = "https://mypikpak.com/s/elsewhere";
  await flush(() => jobs[0].end({ ok: true, sent: 5 }));
  act(() => navigate(url));
  expect(root.querySelectorAll(".fd-job").length).toBe(0);
  expect(root.textContent).not.toContain("已发送 5 个文件");
  expect(lists.at(-1)).not.toBe(lists[0]);
});

test("同一端口重复首包不能覆盖已读行或确认整目录，手动重试用独立端口", async () => {
  await mount();
  act(() => {
    lists[0].publish([a]);
    lists[0].publish([b]);
    lists[0].end({ ok: true });
  });
  expect(root.querySelector(".fd-cloud-name")?.textContent).toBe("a");
  expect(button("下载整个目录").disabled).toBe(true);
  expect(root.textContent).toContain("目录分页不一致");
  expect(lists[0].disconnect).toHaveBeenCalledTimes(1);
  expect(lists).toHaveLength(1);
  click("重试");
  loaded([b]);
  expect(lists).toHaveLength(2);
  expect(root.querySelector(".fd-cloud-name")?.textContent).toBe("b");
  expect(button("下载整个目录").disabled).toBe(false);
  expect(jobs).toHaveLength(0);
});
