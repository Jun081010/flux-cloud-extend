import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { parseHTML } from "../app/node_modules/linkedom/esm/index.js";
import { buildPatchedLinkSwift } from "./patch-linkswift.mjs";

const scriptDirectory = fileURLToPath(new URL(".", import.meta.url));
const projectRoot = join(scriptDirectory, "..");
const outputFile = join(projectRoot, "app", "public", "cloud", "linkswift.user.js");
const shimFile = join(projectRoot, "app", "public", "cloud", "linkswift-gm-shim.js");
const bundleFile = join(projectRoot, "app", "public", "cloud", "linkswift.bundle.js");
const baiduPageFile = join(projectRoot, "app", "public", "cloud", "baidu-page.js");

function count(text, needle) {
  return text.split(needle).length - 1;
}

function runNodeCheck(file) {
  execFileSync(process.execPath, ["--check", file], { stdio: "pipe" });
}

async function respond(listeners, fakeWindow, id, result, ok = true) {
  listeners.forEach((listener) =>
    listener({
      source: fakeWindow,
      origin: fakeWindow.location.origin,
      data: {
        __fluxdownResult: 1,
        channel: "a".repeat(32),
        id,
        ok,
        ...(ok ? { result } : { error: result }),
      },
    }),
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function testPatchIdempotency() {
  const first = buildPatchedLinkSwift();
  const second = buildPatchedLinkSwift();
  assert.equal(first.outputSha256, second.outputSha256, "patched output must be deterministic");
  const patched = readFileSync(outputFile, "utf8");
  assert.equal(patched.startsWith("// Patched for FluxDown Cloud Extension; upstream LinkSwift AGPL-3.0."), true);
  assert.equal(count(patched, `fluxdown: {`), 1, "missing fluxdown config");
  assert.equal(count(patched, `data-mode="fluxdown"`), 15, "incorrect fluxdown menu count");
  assert.equal(count(patched, `if (temp.mode === "fluxdown") {`), 2, "missing generateDOM fluxdown branches");
  assert.equal(count(patched, `case "fluxdown":`), 1, "missing sendto switch case");
  assert.equal(count(patched, `async fluxdown(link, filename, filesize, headers = {}) {`), 1, "missing sendTo.fluxdown");
  assert.equal(count(patched, `GM_fluxdownDownload(payload)`), 1, "missing GM_fluxdownDownload call");
  assert.equal(count(patched, `})($);`), 1, "jQuery invocation was not patched");
  // 补丁替换文本含 `\\$&` 这类正则转义；若 applyStringPatch 直接做字符串替换，
  // String.replace 会把 `$&` 展开成整段锚点，把同一段代码插入两份。
  assert.equal(count(patched, "// 运行主程序"), 1, "autoTrigger insertion must not be duplicated by $ replacement patterns");
  assert.equal(count(patched, "base.createTip();"), 1, "anchor body must not be duplicated");
  assert.equal(count(patched, `const unsafeWindow = window;`), 1, "unsafeWindow must not assign a page global");
  assert.equal(count(patched, '${"${'), 0, "template placeholders must not be double-escaped");
  assert.equal(patched.includes("content.find(`.${mount}.extra`)"), true, "fluxdown extra mount selector is broken");
  assert.equal(patched.includes("content.find(`.${mount}.main`)"), true, "fluxdown row mount selector is broken");
  assert.equal(patched.includes(`@version           1.1.4`), true, "upstream version must be preserved");
  assert.equal(patched.includes(`new Function(base.decodeBase(`), false, "console hook must be removed");

  // 百度大文件回退：转存到 /FluxDown 再取 filemetas 直链，不再只提示“保存到网盘”。
  assert.equal(count(patched, "async fluxdownSaveShareFiles(items, sData, token) {"), 1, "fluxdownSaveShareFiles must be inserted into $baidu");
  assert.equal(count(patched, 'this.fluxdownSaveShareFiles([item], sData, base.getValue("baidu_access_token"))'), 1, "large-file fallback must call fluxdownSaveShareFiles via this");
  assert.equal(count(patched, "const pollDeadline = Date.now() + 15000;"), 1, "transfer must poll up to 15s for async save");
  assert.equal(count(patched, "return expected > 0 ? Number(file.size) === expected : true;"), 1, "same-name match must include file size");
  assert.equal(count(patched, "Number(transfer?.errno) !== 0 && Number(transfer?.errno) !== 4"), 1, "errno 4 must not abort polling");
  assert.equal(patched.includes("保存分享文件到 /FluxDown 失败："), true, "transfer failure must explain the target folder and reason");
  // fs_id 是 19-20 位整数，超过 Number.MAX_SAFE_INTEGER；转存请求体必须原样拼接字符串，
  // 否则末位被抹成 0，百度会返回 errno 2（不是分享内文件）。
  assert.equal(
    count(patched, "const fsidlist = '[' + pending.map(item => String(item.fs_id)).join(',') + ']';"),
    1,
    "transfer must build fsidlist from raw fs_id strings",
  );
  assert.equal(patched.includes("JSON.stringify(pending.map(item => item.fs_id))"), false, "fsidlist must not be built via JSON.stringify of numbers");
  assert.equal(
    count(patched, "text.replace(/(\"fs_id\"\\s*:\\s*)(\\d+)/g, '$1\"$2\"')"),
    1,
    "share/list responses must be parsed with fs_id quoted to keep precision",
  );
  assert.equal(
    count(patched, "async fluxdownShareList(dir) {"),
    1,
    "share list must be read from the official /share/list endpoint",
  );
  // 自己的 /FluxDown 目录列表与 filemetas 同样返回超长 fs_id，也必须按字符串处理。
  assert.equal(
    count(patched, "metaUrl.searchParams.set(\"fsids\", '[' + saved.map(entry => String(entry.file.fs_id)).join(',') + ']');"),
    1,
    "filemetas fsids must be built from raw fs_id strings",
  );
  assert.equal(patched.includes('metaUrl.searchParams.set("fsids", JSON.stringify('), false, "filemetas fsids must not be built via JSON.stringify of numbers");
  assert.equal(
    count(patched, "try { return this.fluxdownParseJson(raw); } catch { return null; }"),
    1,
    "folder listing must be parsed with fs_id quoted to keep precision",
  );
  assert.equal(count(patched, "url.searchParams.set('root', '1');"), 1, "top level share dir must use root=1");
  assert.equal(count(patched, 'if (base.isType(res.list) === "array") temp.glinks.push({ "id": item.fs_id'), 1, "large-file fallback must not cache res.list string in temp.glinks");
  assert.equal(patched.includes('else item.dlink = `获取下载地址失败：此文件超过直链获取限制'), true, "large-file fallback must keep an explicit Chinese reason");
  assert.equal(patched.includes("保存到网盘</b>后于网盘中下载"), false, "large-file fallback must no longer only show the 'save to netdisk' hint");
  assert.equal(patched.includes("Failed to fetch"), false, "large-file fallback must not surface 'Failed to fetch'");
  assert.equal(count(patched, '${"${'), 0, "new fallback strings must not be double-escaped");
  return { sha256: second.outputSha256, bytes: second.outputBytes };
}

function testLocalDependencies() {
  const expected = [
    "jquery.min.js",
    "sweetalert2.min.js",
    "md5.min.js",
    "sweetalert2.min.css",
    "sweetalert2-dark.min.css",
  ];
  for (const name of expected) {
    const file = join(projectRoot, "app", "public", "cloud", "vendor", name);
    assert.equal(existsSync(file), true, `missing local dependency: ${name}`);
    assert.ok(readFileSync(file).length > 100, `local dependency is empty: ${name}`);
  }
}

function testBaiduPageScript() {
  const source = readFileSync(baiduPageFile, "utf8");
  assert.equal(/const api = Object\.freeze\(\{ list, open, up, download \}\)/.test(source), true, "baidu page API must expose list/open/up/download");
  assert.equal(source.includes("window.__FLUXDOWN_BAIDU_PAGE__ = api;"), true, "baidu page API must be assigned to window");
  assert.equal(source.includes("__fluxdownBaiduPageRequest"), true, "baidu page postMessage bridge must exist");
  assert.equal(source.includes("__fluxdownBaiduPageResponse"), true, "baidu page postMessage response must exist");
  assert.equal(source.includes('host === "pan.baidu.com" || host === "yun.baidu.com"'), true, "baidu page script must be limited to baidu cloud hosts");
  assert.equal(source.includes("__FLUXDOWN_BAIDU_RESOLVE__"), true, "baidu page script must use the shared LinkSwift resolver");
  assert.equal(source.includes("/share/transfer"), false, "baidu page must leave transfer fallback to LinkSwift");
  assert.equal(/BDUSS|密码|账号密码|Cookie/.test(source.replace(/document\.cookie/g, "")), false, "baidu page script must not read or return BDUSS/cookie/password values");
  assert.equal(source.includes("console.log"), false, "baidu page script must not log tokens");
}

async function testShimRuntime() {
  const listeners = [];
  const posted = [];
  const lightCss = readFileSync(join(projectRoot, "app", "public", "cloud", "vendor", "sweetalert2.min.css"), "utf8");
  const darkCss = readFileSync(join(projectRoot, "app", "public", "cloud", "vendor", "sweetalert2-dark.min.css"), "utf8");
  const fakeWindow = {
    location: { origin: "https://pan.baidu.com" },
    __FLUXDOWN_LINKSWIFT_BOOT__: {
      channelId: "a".repeat(32),
      values: { setting_ui_theme: { color: "#123456", custom: { $baidu: true } } },
      resources: { SwalLigt: lightCss, SwalDark: darkCss },
    },
    addEventListener(type, listener) {
      if (type === "message") listeners.push(listener);
    },
    postMessage(message, origin) {
      posted.push({ message, origin });
    },
    console: { error() {}, warn() {} },
    navigator: {},
    document: {
      createElement: () => ({ style: {}, setAttribute() {}, select() {}, remove() {} }),
      body: { appendChild() {} },
      execCommand: () => true,
    },
  };
  const context = vm.createContext({
    window: fakeWindow,
    console: fakeWindow.console,
    navigator: fakeWindow.navigator,
    document: fakeWindow.document,
    location: fakeWindow.location,
    URLSearchParams,
    Blob: class {},
    URL,
    Uint8Array,
    atob: (value) => Buffer.from(value || "", "base64").toString("binary"),
    setTimeout: (callback, delay) => (delay > 1000 ? 0 : setTimeout(callback, 0)),
    clearTimeout,
    structuredClone,
  });
  const code = readFileSync(shimFile, "utf8");
  vm.runInContext(code, context);

  assert.equal(fakeWindow.GM_info.version, "1.0.0");
  assert.equal(fakeWindow.GM_info.script.version, "1.1.4");
  assert.equal(typeof fakeWindow.GM_getValue, "function");
  assert.equal(typeof fakeWindow.GM_setValue, "function");
  assert.equal(typeof fakeWindow.GM_xmlhttpRequest, "function");
  assert.equal(typeof fakeWindow.GM_fluxdownDownload, "function");
  assert.equal(typeof fakeWindow.__FLUXDOWN_LINKSWIFT_REBIND__, "function", "shim must expose rebind hook");
  assert.equal(fakeWindow.__FLUXDOWN_LINKSWIFT_ALIVE__, true, "shim must mark itself alive for page bridge");
  assert.equal(fakeWindow.__FLUXDOWN_LINKSWIFT_BUILD__, "", "boot without buildId must expose an empty build id");
  assert.equal(
    fakeWindow.__FLUXDOWN_LINKSWIFT_REBIND__({ channelId: "b".repeat(32), buildId: "0.1.56" }),
    false,
    "rebind must refuse a different build id so the page reloads the new LinkSwift code",
  );
  assert.equal(fakeWindow.GM_getResourceText("SwalLigt"), lightCss);
  assert.equal(fakeWindow.GM_getResourceText("SwalDark"), darkCss);
  assert.ok(lightCss.length > 100 && darkCss.length > 100, "local SweetAlert2 CSS must not be empty");

  const theme = fakeWindow.GM_getValue("setting_ui_theme");
  theme.color = "#abcdef";
  assert.equal(fakeWindow.GM_getValue("setting_ui_theme").color, "#123456", "GM_getValue must return a copy");
  fakeWindow.GM_setValue("setting_init", { version: "1.1.4" });
  assert.equal(fakeWindow.GM_getValue("setting_init").version, "1.1.4");
  assert.equal(posted.some((entry) => entry.message?.op === "storage" && entry.message.args?.op === "set"), true);

  let loadedResponse;
  const requestHandle = fakeWindow.GM_xmlhttpRequest({
    url: "https://pan.baidu.com/api/test",
    method: "GET",
    responseType: "text",
    onload(response) {
      loadedResponse = response;
    },
  });
  assert.equal(typeof requestHandle.abort, "function");
  const fetchMessage = posted.find((entry) => entry.message?.op === "fetch");
  assert.ok(fetchMessage, "GM_xmlhttpRequest must post a fetch request");
  assert.equal(fetchMessage.origin, "https://pan.baidu.com");
  await respond(listeners, fakeWindow, fetchMessage.message.id, {
    ok: true,
    status: 200,
    statusText: "OK",
    responseText: "ok",
    response: "ok",
    responseB64: Buffer.from("ok").toString("base64"),
    mime: "text/plain",
    finalUrl: "https://pan.baidu.com/api/test",
    headers: [["Content-Length", "2"], ["Range", "bytes=0-1"]],
  });
  assert.equal(loadedResponse.status, 200);
  assert.equal(loadedResponse.responseText, "ok");
  assert.equal(loadedResponse.responseHeaders, "Content-Length: 2\r\nRange: bytes=0-1");

  fakeWindow.GM_xmlhttpRequest({
    url: new URL("https://pan.baidu.com/api/url-object"),
    method: "POST",
    headers: { "X-Test": 1 },
    data: "payload",
  });
  const urlObjectMessage = posted.find(
    (entry) => entry.message?.args?.request?.url === "https://pan.baidu.com/api/url-object",
  );
  assert.ok(urlObjectMessage, "URL objects must be serialized before postMessage");
  assert.equal(urlObjectMessage.message.args.request.headers["X-Test"], "1");

  let downloadResult;
  let aborted = false;
  fakeWindow.GM_fluxdownDownload([{ url: "https://pan.baidu.com/file", filename: "demo.bin" }]).then((value) => {
    downloadResult = value;
  });
  const downloadMessage = posted.find((entry) => entry.message?.op === "download");
  assert.ok(downloadMessage, "GM_fluxdownDownload must post a download request");
  await respond(listeners, fakeWindow, downloadMessage.message.id, {
    ok: true,
    success: true,
    sent: 1,
    failed: 0,
  });

  const abortHandle = fakeWindow.GM_xmlhttpRequest({
    url: "https://pan.baidu.com/api/abort",
    onabort() {
      aborted = true;
    },
    onload() {
      throw new Error("aborted request must not call onload");
    },
  });
  const abortMessage = posted.find((entry) => entry.message?.args?.request?.url === "https://pan.baidu.com/api/abort");
  assert.ok(abortMessage, "abort test must post a fetch request");
  abortHandle.abort();
  await respond(listeners, fakeWindow, abortMessage.message.id, {
    ok: true,
    status: 200,
    statusText: "OK",
    responseText: "late",
    response: "late",
    responseB64: "",
    mime: "text/plain",
    finalUrl: "https://pan.baidu.com/api/abort",
    headers: [],
  });
  assert.equal(aborted, true, "abort must trigger onabort");
  assert.equal(downloadResult, "success");

  let timeoutError;
  fakeWindow.GM_xmlhttpRequest({
    url: "https://pan.baidu.com/api/timeout-fixture",
    onerror(error) { timeoutError = error; },
  });
  const timeoutMessage = posted.find(
    entry => entry.message?.args?.request?.url === "https://pan.baidu.com/api/timeout-fixture",
  );
  assert.ok(timeoutMessage);
  await respond(listeners, fakeWindow, timeoutMessage.message.id, "FluxDown fetch timed out", false);
  assert.equal(timeoutError?.message, "FluxDown fetch timed out");
}

async function testRequestErrorFormatting() {
  const source = readFileSync(outputFile, "utf8");
  const postStart = source.indexOf("\t\tasync post(url, data");
  const getStart = source.indexOf("\t\tasync get(url, headers", postStart);
  const getEnd = source.indexOf("\r\n\t\t/**", getStart);
  assert.ok(postStart >= 0 && getStart > postStart && getEnd > getStart);
  const base = {
    isType: value => typeof value,
    standHeaders: () => ({}),
    console: { error() {} },
    xmlHttpRequest: options => options.onerror(new Error("redirect not allowed: https://pan.baidu.com/path?access_token=fixture-secret")),
  };
  vm.runInNewContext("Object.assign(base, {" + source.slice(postStart, getEnd) + "});", { base });
  for (const request of [base.get("https://pan.baidu.com/fixture"), base.post("https://pan.baidu.com/fixture", "fixture")]) {
    await assert.rejects(request, { message: "请求失败: redirect not allowed: [URL]" });
  }
}

function testBundleIsolation() {
  const { window, document } = parseHTML("<!doctype html><html><head></head><body></body></html>");
  Object.defineProperty(window, "location", {
    value: { href: "https://pan.baidu.com/", origin: "https://pan.baidu.com", host: "pan.baidu.com", pathname: "/" },
    configurable: true,
  });
  document.implementation = {
    createHTMLDocument: () => parseHTML("<!doctype html><html><head></head><body></body></html>").document,
  };
  for (const [name, value] of Object.entries({
    top: window,
    self: window,
    close: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
  })) Object.defineProperty(window, name, { value, configurable: true });

  const pageJQuery = () => "page-jquery";
  const pageSwal = () => "page-swal";
  const pageMd5 = () => "page-md5";
  const fakeModule = { exports: {} };
  const fakeSweetalert2 = () => "page-sweetalert2";
  const fakeSweetAlert = () => "page-sweetAlert";
  const pageSweetAlias = () => "page-swal";
  for (const [name, value] of Object.entries({ jQuery: pageJQuery, $: pageJQuery, Swal: pageSwal, Sweetalert2: fakeSweetalert2, sweetAlert: fakeSweetAlert, swal: pageSweetAlias, SweetAlert: fakeSweetAlert, md5: pageMd5 })) {
    Object.defineProperty(window, name, { value, configurable: true, writable: true, enumerable: true });
  }
  const fakeDefine = Object.assign(() => "page-amd", { amd: {} });
  const fakeRequire = () => "page-require";
  const fakeExports = { name: "page-exports" };
  const sandbox = Object.assign(Object.create(null), {
    window,
    document,
    console,
    navigator: window.navigator,
    setTimeout: (callback, delay) => (delay > 1000 ? 0 : setTimeout(callback, 0)),
    clearTimeout,
    crypto: window.crypto,
    self: window,
    location: window.location,
    URL,
    URLSearchParams,
    Blob: class {},
    Uint8Array,
    atob,
    btoa,
    FormData: class {},
    MutationObserver: class { observe() {} disconnect() {} },
    sessionStorage: {
      values: new Map(),
      getItem(key) { return this.values.has(key) ? this.values.get(key) : null; },
      setItem(key, value) { this.values.set(key, String(value)); },
      removeItem(key) { this.values.delete(key); },
    },
    module: fakeModule,
    exports: fakeExports,
    define: fakeDefine,
    require: fakeRequire,
    GM_info: { script: { name: "LinkSwift", version: "1.1.4", author: "test" }, scriptHandler: "test", version: "1.0.0" },
    GM_getValue: (key, fallback) => key === "setting_init" ? { version: "1.1.4" } : ({ color: "#4C84FF", custom: {} }),
    GM_setValue: () => {},
    GM_deleteValue: () => {},
    GM_getResourceText: () => ".x{}",
    GM_xmlhttpRequest: () => ({ abort() {} }),
    GM_registerMenuCommand: () => {},
    GM_setClipboard: () => {},
    GM_openInTab: () => {},
    GM_fluxdownDownload: async () => "success",
  });
  vm.createContext(sandbox);
  vm.runInContext(readFileSync(bundleFile, "utf8"), sandbox, { timeout: 3000, filename: "linkswift.bundle.js" });

  assert.equal(window.jQuery, pageJQuery, "bundle must restore page jQuery");
  assert.equal(window.$, pageJQuery, "bundle must restore page $");
  assert.equal(window.Swal, pageSwal, "bundle must restore page Swal");
  assert.equal(window.md5, pageMd5, "bundle must restore page md5");
  assert.equal(window.Sweetalert2, fakeSweetalert2, "bundle must restore page Sweetalert2");
  assert.equal(window.swal, pageSweetAlias, "bundle must restore page swal");
  assert.equal(window.sweetAlert, fakeSweetAlert, "bundle must restore page sweetAlert");
  assert.equal(window.SweetAlert, fakeSweetAlert, "bundle must restore page SweetAlert");
  assert.equal(sandbox.module, fakeModule, "bundle must restore page module");
  assert.equal(sandbox.exports, fakeExports, "bundle must restore page exports");
  assert.equal(sandbox.define, fakeDefine, "bundle must restore page define");
  assert.equal(sandbox.require, fakeRequire, "bundle must restore page require");
  assert.equal(bundleFile && readFileSync(bundleFile, "utf8").includes("__fluxdownCapture"), false, "bundle must not expose a test capture hook");
  assert.equal(typeof window.__fluxdownCapture, "undefined", "bundle must not create extra page globals");
  assert.equal(typeof window.LinkSwift, "undefined", "bundle must not expose LinkSwift on window");
}


const summary = testPatchIdempotency();
testLocalDependencies();
runNodeCheck(outputFile);
runNodeCheck(shimFile);
runNodeCheck(bundleFile);
runNodeCheck(baiduPageFile);
testBaiduPageScript();
testBundleIsolation();
await testRequestErrorFormatting();
await testShimRuntime();
console.log(`LinkSwift patch tests passed: sha256=${summary.sha256}, bytes=${summary.bytes}`);
