// 本地只读验收。保留服务、Range 校验、续取和逐项下载通道的实现，网盘、HTTP 和实际投递均为内存替身。
import { registerHooks } from "node:module";
import { test } from "node:test";
import assert from "node:assert/strict";
const app = new URL("../", import.meta.url);
const downloads = new URL("background/downloads.ts", app).href;
const unused =
  "browser sendBatchDownloadRequest warmupNativeHost extractCleanFilename parseP2PName xMediaFilename t findAudioPair candidateFilename defaultCandidateVariant isFragmentMediaUrl isIncompleteFragmentResource isAndroidPlatform getCachedSettings notify sleep extractAuthFromCache requestHeaderCache withBrowserUserAgent describeSendError openProtocolUrl resolveSaveDir shouldNotifyChannel withRuleHeaders incrementStat maybeArmTaskPollForChannel findStoredResource getResources getTabPageUrl mergeStoredHeaders sameOrigin buildTabView allRows getSystemProxy upgradeXImageUrl".split(
    " ",
  );
registerHooks({
  resolve(spec, ctx, next) {
    if (spec === "@/utils/cloud-sites" || spec === "@/utils/pikpak")
      return { url: new URL(spec.slice(2) + ".ts", app).href, shortCircuit: true };
    if (spec === "./filename") return { url: new URL("utils/filename.ts", app).href, shortCircuit: true };
    if (ctx.parentURL === downloads) return { url: "fixture:adapter", shortCircuit: true };
    return next(spec, ctx);
  },
  load(url, ctx, next) {
    if (url === "fixture:adapter")
      return {
        format: "module",
        shortCircuit: true,
        source:
          "export const sendToFluxDown = input => globalThis.onFixtureSend(input);\n" +
          unused
            .map((x) => "export const " + x + "=()=>{throw Error('unused adapter " + x + "')};")
            .join("\n"),
      };
    return next(url, ctx);
  },
});
globalThis.fetch = async () => {
  throw Error("fixture: no network");
};
const { downloadCloudItems } = await import(downloads);
const { PikPakDownloadService } = await import(new URL("background/pikpak-service.ts", app));
const { parseRequest } = await import(new URL("background/pikpak/boundary.ts", app));
const { checkPikPakMediaIntegrity } = await import(new URL("utils/pikpak.ts", app));
const pageUrl = "https://mypikpak.com/s/fixture";
const base = 1_700_000_000_000;
const baseUrl = "https://cdn.mypikpak.com/share/";
function fixture(n = 1) {
  const files = Array.from({ length: n }, (_, i) => ({
    id: "f" + i,
    kind: "drive#file",
    name: "f" + i + ".bin",
    size: 12,
    hash: (i + 1).toString(16).padStart(40, "0"),
  }));
  const state = {
    files,
    time: base,
    auth: false,
    accounts: 0,
    probes: 0,
    lookups: [],
    writes: [],
    batches: [],
    controller: new AbortController(),
  };
  const ctx = {
    pageUrl,
    tabId: 7,
    job: {
      signal: state.controller.signal,
      progress(p) {
        state.progress?.(p);
      },
    },
  };
  const deps = {
    now: () => state.time,
    createClient(creds) {
      return {
        async getShareInfo() {
          return { share_status: "OK" };
        },
        async listFolder({ parentId }) {
          return { files: files.filter((f) => (f.parent_id ?? "") === parentId) };
        },
        async getShareFileInfo({ fileId }) {
          const file = files.find((f) => f.id === fileId);
          if (state.auth && !creds) return { ...file };
          state.lookups.push(fileId);
          const nth = state.lookups.filter((id) => id === fileId).length;
          return { ...file, web_content_link: baseUrl + fileId, ...state.info?.(fileId, nth) };
        },
      };
    },
    async checkIntegrity(url, size, expectedFilename, signal) {
      state.probes++;
      const result = await checkPikPakMediaIntegrity(url, {
        size,
        expectedFilename,
        signal,
        fetch: async (_, init) => {
          init.signal.throwIfAborted();
          const offset = new Headers(init.headers).get("Range").split("=")[1];
          return new Response(new Uint8Array([1]), {
            status: 206,
            headers: {
              "Content-Range": "bytes " + offset + "/12",
              "Content-Length": "1",
              "Content-Type": "application/octet-stream",
            },
          });
        },
      });
      state.probe?.(url);
      return result;
    },
    async readCredentials() {
      state.account?.(++state.accounts);
      return { accessToken: "fixture", userId: "fixture" };
    },
    async sleep() {},
    async getConsent() {
      return "unknown";
    },
    async download(batch, context) {
      state.batches.push(batch.length);
      const control = {
        ...context.job,
        async beforeSend(i) {
          const url = await context.job.beforeSend(i);
          await state.tabCheck?.(i);
          return url;
        },
      };
      if (state.receipt) return state.receipt(batch, context, control);
      return downloadCloudItems(batch, context.tabId, context.pageUrl, undefined, control);
    },
  };
  const service = new PikPakDownloadService(deps);
  state.run = async (req = { op: "download", folderId: "" }) => {
    globalThis.onFixtureSend = async (data) => {
      state.writes.push({
        name: data.filename,
        url: data.url,
        at: state.time - base,
        aborted: ctx.job.signal.aborted,
      });
      return state.reply?.(data) ?? { success: true };
    };
    return service.handle(req, ctx);
  };
  return state;
}
test("PikPak transfer / control", async () => {
  const s = fixture(2);
  const r = await s.run();
  assert.equal(r.sent, 2);
  assert.equal(s.writes.length, 2);
});

test("PikPak transfer / account-delay", async () => {
  const s = fixture();
  s.auth = true;
  s.info = (_, nth) => ({
    web_content_link: baseUrl + (nth === 1 ? "old?expire=1700000020" : "fresh?expire=1700001000"),
  });
  s.account = (n) => {
    if (n === 4) s.time += 21_000;
  };
  await s.run();
  assert.equal(s.time, base + 21_000);
  assert.equal(s.writes.length, 0);
});

test("PikPak transfer / renewed-alias", async () => {
  const s = fixture(2);
  s.info = (id, n) => ({
    web_content_link:
      id === "f1"
        ? baseUrl + "f1"
        : n === 1
          ? baseUrl + "f0?expire=1700000009"
          : "https://CDN.MYPIKPAK.COM:443/share/f1",
  });
  await s.run();
  assert.equal(s.writes.length, 0);
});

test("PikPak transfer / batch-preflight", async () => {
  const s = fixture(101);
  s.files[0].name = "x".repeat(1025);
  await s.run();
  assert.equal(s.probes, 101);
  assert.equal(s.writes.length, 0);
});

test("PikPak transfer / cancel-100", async () => {
  const s = fixture(101);
  s.progress = (p) => {
    if (p.stage === "send" && p.done === 100) s.controller.abort();
  };
  const r = await s.run();
  assert.equal(s.writes.length, 100);
  assert.equal(r.cancelled, true);
});

test("PikPak transfer / cancel-renew", async () => {
  const s = fixture(2);
  s.info = (id, n) => ({
    web_content_link: baseUrl + id + (n === 1 ? "?expire=1700000010" : "?expire=1700001000"),
  });
  s.probe = (url) => {
    if (url.includes("1700001000")) s.controller.abort();
  };
  const r = await s.run();
  assert.equal(s.writes.length, 0);
  assert.equal(r.cancelled, true);
});

test("PikPak transfer / wrong-id service", async () => {
  const s = fixture(2);
  const req = {
    op: "download",
    ids: ["f0"],
    expected: [{ id: "f1", name: "f1.bin", size: 12, isDir: false }],
  };
  assert.equal(parseRequest(req), undefined);
  await s.run(req);
  assert.equal(s.lookups.length, 0);
  assert.equal(s.writes.length, 0);
});

test("PikPak transfer / non-recursive-drop", async () => {
  const s = fixture(2);
  s.files.unshift(
    { id: "dir", name: "dir", kind: "drive#folder" },
    { id: "sub", name: "sub", kind: "drive#folder", parent_id: "dir" },
  );
  s.files.find((f) => f.id === "f0").parent_id = "dir";
  s.files.find((f) => f.id === "f1").parent_id = "sub";
  await s.run({ op: "download", drop: { fileId: "dir", nameHint: "dir" }, recursive: false });
  assert.deepEqual(
    s.writes.map((item) => item.name),
    ["dir/f0.bin"],
  );
});

test("PikPak transfer / renew-changed-detail-hash", async () => {
  const s = fixture();
  delete s.files[0].hash;
  s.info = (_, n) => ({
    hash: (n === 1 ? "a" : "b").repeat(40),
    web_content_link: baseUrl + (n === 1 ? "a?expire=1700000009" : "b?expire=1700001000"),
  });
  await s.run();
  assert.equal(s.writes.length, 0);
});

test("PikPak transfer / same-url-detail-hashes", async () => {
  const s = fixture(2);
  for (const file of s.files) delete file.hash;
  s.info = (id) => ({
    hash: (id === "f0" ? "a" : "b").repeat(40),
    web_content_link: baseUrl + "identical",
  });
  await s.run();
  assert.equal(s.writes.length, 0);
});

test("PikPak transfer / same-url-expiry-lost", async () => {
  const s = fixture();
  s.info = (_, n) => ({
    web_content_link: undefined,
    medias: [
      {
        is_origin: true,
        link: {
          url: baseUrl + "unchanged",
          ...(n === 1 ? { expire: new Date(base + 8000).toISOString() } : {}),
        },
      },
    ],
  });
  s.tabCheck = () => {
    s.time += 8500;
  };
  await s.run();
  assert.equal(s.writes.length, 0);
});

test("PikPak transfer / numeric-expire", async () => {
  const s = fixture();
  s.info = () => ({
    web_content_link: undefined,
    medias: [{ is_origin: true, link: { url: baseUrl + "numeric", expire: "1699999999" } }],
  });
  await s.run();
  assert.equal(s.probes, 0);
  assert.equal(s.writes.length, 0);
});

test("PikPak transfer / cancel-before-detail", async () => {
  const s = fixture(3);
  s.progress = (p) => {
    if (p.stage === "verify" && p.details === 1) s.controller.abort();
  };
  const r = await s.run();
  assert.equal(s.writes.length, 0);
  assert.equal(r.cancelled, true);
  assert.deepEqual(s.lookups, []);
});

test("PikPak transfer / uncertain-100", async () => {
  const s = fixture(101);
  s.reply = () =>
    s.writes.length === 100 ? { success: false, deliveryUncertain: true } : { success: true };
  const r = await s.run();
  assert.equal(s.writes.length, 100);
  assert.equal(r.uncertainCount, 1);
  assert.equal(r.notSent, 1);
});

test("PikPak transfer / cancel-tab-check", async () => {
  const s = fixture(2);
  s.tabCheck = () => s.controller.abort();
  const r = await s.run();
  assert.equal(s.writes.length, 0);
  assert.equal(r.cancelled, true);
});

test("PikPak transfer / renew-conflict-101", async () => {
  const s = fixture(101);
  s.info = (id, n) => ({
    web_content_link: baseUrl + (id !== "f100" ? id : n === 1 ? "old?expire=1700001000" : "f0"),
  });
  s.progress = (p) => {
    if (p.stage === "send" && p.done === 100) s.time = base + 990_000;
  };
  const r = await s.run();
  assert.equal(s.writes.length, 100);
  assert.equal(r.notSent, 1);
});

test("PikPak transfer / tab-delay", async () => {
  const s = fixture();
  s.info = (_, n) => ({
    web_content_link: baseUrl + (n === 1 ? "old?expire=1700000020" : "fresh?expire=1700001000"),
  });
  s.tabCheck = () => {
    s.time += 21000;
  };
  await s.run();
  assert.ok(s.time > base + 20_000);
  assert.equal(s.writes.length, 0);
});

for (const contradictory of [
  { success: false, sent: 1, failed: 0 },
  { success: true, sent: 1, failed: 0, stopped: "no" },
  { success: false, sent: 0, failed: 0, deliveryUncertain: "yes" },
]) {
  test("PikPak transfer / contradictory receipt " + JSON.stringify(contradictory), async () => {
    const s = fixture();
    s.receipt = () => contradictory;
    const result = await s.run();
    assert.deepEqual(s.batches, [1]);
    assert.equal(result.ok, false);
    assert.equal(result.uncertainCount, 1);
    assert.deepEqual(result.rejected, []);
  });
}

for (const drop of [
  { fileId: "dir", nameHint: null },
  { nameHint: "Album" },
  { fileId: "dir", nameHint: "video.mp4" },
  { fileId: "dir", nameHint: "Album" },
]) {
  test("PikPak folder drop / " + JSON.stringify(drop), async () => {
    const s = fixture(2);
    s.files[0].parent_id = "dir";
    s.files[1].parent_id = "sub";
    s.files.unshift(
      { id: "dir", name: "Album", kind: "drive#folder" },
      { id: "sub", name: "Nested", kind: "drive#folder", parent_id: "dir" },
    );
    const result = await s.run({ op: "download", drop });
    if (drop.fileId && drop.nameHint === "Album") {
      assert.equal(result.ok, true);
      assert.deepEqual(s.writes.map(entry => entry.name).sort(), ["Album/Nested/f1.bin", "Album/f0.bin"]);
    } else {
      assert.equal(result.ok, false);
      assert.deepEqual(s.writes, []);
      assert.equal(s.probes, 0);
    }
  });
}
