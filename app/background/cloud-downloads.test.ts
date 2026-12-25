import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { registerHooks } from "node:module";

interface SendCall {
  url: string;
  referrer: string;
  filename?: string;
  storedCookies?: string;
  storedHeaders?: Record<string, string>;
}

const sendCalls: SendCall[] = [];
const downloadsUrl = new URL("./downloads.ts", import.meta.url).href;
const sitesUrl = new URL("../utils/cloud-sites.ts", import.meta.url).href;
const protocolUrl = new URL("./protocol.ts", import.meta.url).href;

const emptyModule = "export const browser = {}; export const t = () => ''; export const isAndroidPlatform = () => false; export const notify = () => {}; export const sleep = async () => {}; export const extractCleanFilename = () => ''; export const candidateFilename = () => ''; export const defaultCandidateVariant = () => undefined; export const sendBatchDownloadRequest = async () => ({ success: true }); export const warmupNativeHost = async () => {}; export const getCachedSettings = async () => ({}); export const extractAuthFromCache = () => undefined; export const requestHeaderCache = () => undefined; export const withBrowserUserAgent = (h) => h; export const describeSendError = (e) => String(e); export const openProtocolUrl = async () => {}; export const resolveSaveDir = async () => undefined; export const shouldNotifyChannel = async () => false; export const withRuleHeaders = (_u, _r, h) => h; export const incrementStat = async () => {}; export const maybeArmTaskPollForChannel = () => {}; export const findStoredResource = () => undefined; export const getResources = () => []; export const getTabPageUrl = () => ''; export const mergeStoredHeaders = () => ({}); export const sameOrigin = () => false; export const buildTabView = async () => ({}); export const allRows = () => []; export const findAudioPair = () => null; export const xMediaFilename = () => ''; export const upgradeXImageUrl = (u) => u;";
const emptyModuleSource = emptyModule + " export const getSystemProxy = async () => null; export const parseP2PName = () => undefined; export const isFragmentMediaUrl = () => false; export const isIncompleteFragmentResource = () => false;";
const senderMock = `export const sendToFluxDown = (input) => { globalThis.__cloudDownloadSends.push(input);
  if (input.url.endsWith('/pending')) return Promise.resolve({success:true,data:{transactionIds:['pending']}});
  if (input.url.endsWith('/reject')) return Promise.resolve({success:false,message:'rejected'});
  if (input.url.endsWith('/throw')) throw new Error('offline');
  if (input.url.endsWith('/timeout')) return Promise.resolve({ success:false, message:'native_delivery_uncertain_timeout' });
  return Promise.resolve({ success: true, sent: 1, failed: 0 }); }; export const describeSendError = (e) => String(e); export const openProtocolUrl = async () => {}; export const resolveSaveDir = async () => undefined; export const shouldNotifyChannel = async () => false; export const withRuleHeaders = (_u, _r, h) => h;`;

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "wxt/browser") return { url: "mock:wxt-browser", shortCircuit: true };
    if (specifier === "@/utils/cloud-sites") return { url: sitesUrl, shortCircuit: true };
    if (specifier === "./protocol") return { url: protocolUrl, shortCircuit: true };
    if (specifier === "./sender") return { url: "mock:sender", shortCircuit: true };
    if (/^(?:\.\/|@\/)/.test(specifier) && specifier !== "./protocol" && specifier !== "./sender") return { url: "mock:empty-module", shortCircuit: true };
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url === "mock:wxt-browser") return { format: "module", source: "export const browser = {};", shortCircuit: true };
    if (url === "mock:empty-module") return { format: "module", source: emptyModuleSource, shortCircuit: true };
    if (url === "mock:sender") return { format: "module", source: senderMock, shortCircuit: true };
    return next(url, context);
  },
});

(globalThis as Record<string, unknown>).__cloudDownloadSends = sendCalls;

const downloads = await import(downloadsUrl);

function item(value: unknown) {
  return [value];
}

describe("downloadCloudItems", () => {
  test("每项发送前核对账号，变更时停止，待确认任务单独统计", async () => {
    const items = ["pending", "next"].map(s => ({ url: "https://d.pcs.baidu.com/file/" + s }));
    let checks = 0;
    const result = await downloads.downloadCloudItems(items, 7, "https://pan.baidu.com/s/abc", undefined, {
      signal: new AbortController().signal, progress() {},
      async beforeSend() { if (++checks === 2) throw Error("account changed"); },
    });
    assert.deepEqual([result.sent, result.pendingConfirmation, result.stopped], [1, 1, true]);
  });
  test("8 项送达 2 项拒绝时只保留拒绝下标", async () => {
    const items = Array.from({ length: 10 }, (_, i) => ({ url: "https://d.pcs.baidu.com/file/" + i + ([2, 7].includes(i) ? "/reject" : "") }));
    const result = await downloads.downloadCloudItems(items, 7, "https://pan.baidu.com/s/abc");
    assert.deepEqual([result.sent, result.failed, result.rejected], [8, 2, [2, 7]]);
  });
  test("停止同一批的后续发送，保留已提交数", async () => {
    const items = ["a", "b", "c"].map(s => ({ url: "https://d.pcs.baidu.com/file/" + s }));
    const controller = new AbortController();
    const result = await downloads.downloadCloudItems(items, 7, "https://pan.baidu.com/s/abc", undefined, {
      signal: controller.signal, progress() { controller.abort(); },
    });
    assert.deepEqual([result.sent, result.failed, result.stopped], [1, 0, true]);
  });
  for (const event of ["throw", "timeout"]) {
    test(`下载桥 ${event} 时保留已确认数量并停止发送后续任务`, async () => {
      sendCalls.length = 0;
      const items = ["first", event, "last"].map(name => ({ url: "https://d.pcs.baidu.com/file/" + name }));
      const result = await downloads.downloadCloudItems(items, 7, "https://pan.baidu.com/s/abc");
      assert.equal(result.success, false);
      assert.equal(result.sent, 1);
      assert.equal(result.failed, 0);
      assert.equal(result.deliveryUncertain, true);
      assert.deepEqual(sendCalls.map(call => call.url), items.slice(0, 2).map(item => item.url));
    });
  }

  test("公开白名单直链：保留 Cookie 与合法头，剥离 Origin/Referer/Cookie 危险请求头", async () => {
    sendCalls.length = 0;
    const result = await downloads.downloadCloudItems(item({
      url: "https://d.pcs.baidu.com/file/a.zip",
      filename: "../../evil.zip",
      size: 10,
      headers: {
        Cookie: "BDUSS=secret",
        Origin: "https://pan.baidu.com",
        Referer: "https://pan.baidu.com/",
        "User-Agent": "FluxDown-Test",
        "Sec-Fetch-Mode": "cors",
      },
      referrer: "https://pan.baidu.com/s/abc",
    }), 7, "https://pan.baidu.com/s/abc");
    assert.equal(result.success, true);
    assert.equal(sendCalls.length, 1);
    assert.equal(sendCalls[0].filename, "evil.zip");
    assert.equal(sendCalls[0].storedCookies, "BDUSS=secret");
    assert.deepEqual(sendCalls[0].storedHeaders, { "User-Agent": "FluxDown-Test" });
    assert.equal(sendCalls[0].referrer, "https://pan.baidu.com/s/abc");
  });

  test("缺省 referrer 使用页面 URL", async () => {
    sendCalls.length = 0;
    const result = await downloads.downloadCloudItems(item({ url: "https://d.pcs.baidu.com/file/a.zip" }), 7, "https://pan.baidu.com/s/abc");
    assert.equal(result.success, true);
    assert.equal(sendCalls[0].referrer, "https://pan.baidu.com/s/abc");
  });

  test("拒绝私网、非 HTTP、带账号密码、非白名单与跨源 referrer", async () => {
    sendCalls.length = 0;
    const cases = [
      { url: "http://127.0.0.1/file" },
      { url: "http://169.254.169.254/latest/meta-data" },
      { url: "ftp://d.pcs.baidu.com/file" },
      { url: "https://user:pass@d.pcs.baidu.com/file" },
      { url: "https://evil.example.com/file" },
      { url: "https://drive-pc.quark.cn/1/clouddrive/file/download" },
      { url: "https://d.pcs.baidu.com/file", referrer: "https://evil.example.com/" },
    ];
    for (const value of cases) {
      const result = await downloads.downloadCloudItems(item(value), 7, "https://pan.baidu.com/s/abc");
      assert.equal(result.success, false, JSON.stringify(value));
    }
    assert.equal(sendCalls.length, 0);
  });

  test("其他厂商页面不能把百度直链推给 FluxDown", async () => {
    sendCalls.length = 0;
    const result = await downloads.downloadCloudItems(
      item({ url: "https://d.pcs.baidu.com/file/a.zip" }),
      7,
      "https://pan.quark.cn/s/abc",
    );
    assert.equal(result.success, false);
    assert.equal(sendCalls.length, 0);
  });

  test("拒绝空列表、超量列表与超长 URL", async () => {
    sendCalls.length = 0;
    assert.equal((await downloads.downloadCloudItems([], 7, "https://pan.baidu.com/s/abc")).success, false);
    assert.equal((await downloads.downloadCloudItems(new Array(101).fill({ url: "https://d.pcs.baidu.com/a" }), 7, "https://pan.baidu.com/s/abc")).success, false);
    assert.equal((await downloads.downloadCloudItems(item({ url: `https://d.pcs.baidu.com/${"a".repeat(8200)}` }), 7, "https://pan.baidu.com/s/abc")).success, false);
    assert.equal(sendCalls.length, 0);
  });

  test("relativePath 合成相对文件名并保留多级目录", async () => {
    sendCalls.length = 0;
    const result = await downloads.downloadCloudItems([
      {
        url: "https://d.pcs.baidu.com/file/a.zip",
        filename: "same.zip",
        relativePath: "资料/第一 章",
      },
      {
        url: "https://d.pcs.baidu.com/file/b.zip",
        filename: "../../same.zip",
        relativePath: "资料/second/same",
      },
    ], 7, "https://pan.baidu.com/s/abc");
    assert.equal(result.success, true);
    assert.equal(sendCalls[0].filename, "资料/第一 章/same.zip");
    assert.equal(sendCalls[1].filename, "资料/second/same/same.zip");
  });

  test("拒绝绝对路径、盘符、穿越、反斜杠、控制字符、保留名与超长 relativePath", async () => {
    sendCalls.length = 0;
    const cases = [
      "/abs/same.zip",
      "C:/abs/same.zip",
      "../escape",
      "folder/..",
      "folder\\same",
      "fold\u0000der",
      "CON",
      "",
      new Array(17).fill("folder").join("/"),
      `${"x".repeat(1024)}/same.zip`,
    ];
    for (const relativePath of cases) {
      const result = await downloads.downloadCloudItems([{
        url: "https://d.pcs.baidu.com/file/a.zip",
        filename: "same.zip",
        relativePath,
      }], 7, "https://pan.baidu.com/s/abc");
      assert.equal(result.success, false, JSON.stringify(relativePath));
    }
    assert.equal(sendCalls.length, 0);
  });

  test("relativePath 缺省时保持旧 basename 行为", async () => {
    sendCalls.length = 0;
    const result = await downloads.downloadCloudItems([{
      url: "https://d.pcs.baidu.com/file/a.zip",
      filename: "folder/same.zip",
    }], 7, "https://pan.baidu.com/s/abc");
    assert.equal(result.success, true);
    assert.equal(sendCalls[0].filename, "same.zip");
  });
});

describe("sanitizeCloudFilename", () => {
  test("只保留 basename 并拒绝路径语义", () => {
    assert.equal(downloads.sanitizeCloudFilename("../../evil.zip"), "evil.zip");
    assert.equal(downloads.sanitizeCloudFilename("C:\\Windows\\evil.zip"), "evil.zip");
    assert.equal(downloads.sanitizeCloudFilename(".."), undefined);
    assert.equal(downloads.sanitizeCloudFilename("folder/"), undefined);
    assert.equal(downloads.sanitizeCloudFilename("   "), undefined);
  });

  test("清理 Windows 非法字符、控制字符与保留设备名", () => {
    assert.equal(downloads.sanitizeCloudFilename("a<b>c:\"|?*.zip"), "a_b_c_____.zip");
    assert.equal(downloads.sanitizeCloudFilename("evil\u0000\u202e.zip"), "evil.zip");
    assert.equal(downloads.sanitizeCloudFilename("name. . .  "), "name");
    assert.equal(downloads.sanitizeCloudFilename("CON.txt"), "_CON.txt");
    assert.equal(downloads.sanitizeCloudFilename("lpt9"), "_lpt9");
    assert.equal(downloads.sanitizeCloudFilename("COM1.tar.gz"), "_COM1.tar.gz");
  });

  test("保留正常中文名并限制超长文件名", () => {
    assert.equal(downloads.sanitizeCloudFilename("测试文件.zip"), "测试文件.zip");
    const longName = downloads.sanitizeCloudFilename(`${"中".repeat(300)}.zip`);
    assert.ok(longName);
    assert.ok(longName.length <= 200);
    assert.ok(longName.endsWith(".zip"));
  });

  test("清洗并合成安全的相对目录", () => {
    assert.equal(downloads.sanitizeCloudRelativePath(undefined).value, undefined);
    assert.equal(downloads.sanitizeCloudRelativePath(" 资料 / 第一章 ").value, "资料/第一章");
    assert.equal(downloads.sanitizeCloudRelativePath("COM1").ok, false);
    assert.equal(downloads.combineCloudFilename("same.zip", "资料/第一章"), "资料/第一章/same.zip");
    assert.equal(downloads.combineCloudFilename(undefined, "资料"), undefined);
    assert.equal(downloads.combineCloudFilename("same.zip", undefined), "same.zip");
  });
});
