# 项目状态（FluxDown 云盘下载拦截扩展）

最后更新：2026-12-25 · 已发布版本 **0.1.73** · 仓库 https://github.com/Jun081010/flux-cloud-extend

这份文件是交接用的「现在到哪了」：已完成的能力、已知缺陷、架构关键点、取证方式、待办。
设计与契约细节见 `PROJECT.md`，使用者文档见 `README.md`。

## 一、当前状态

| 项 | 值 |
| --- | --- |
| 发布版本 | 已将 `f4f8c14`（0.1.73）推送到 `main`。[v0.1.73 · PikPak 拖拽提速与任务回执](https://github.com/Jun081010/flux-cloud-extend/releases/latest) 沿用标签 `v0.1.51`。当前共 40 个附件，包含本版 [安装包](https://github.com/Jun081010/flux-cloud-extend/releases/download/v0.1.51/FluxDown-Cloud-Extension-0.1.73.zip) 和 [SHA256 校验文件](https://github.com/Jun081010/flux-cloud-extend/releases/download/v0.1.51/FluxDown-Cloud-Extension-0.1.73.zip.sha256)。 |
| 分享包 SHA256 | `FluxDown-Cloud-Extension-0.1.73.zip` · `819a32a75f21fa6ded5c2d21d5599626e30bc83c0180d423ca6a59c3d1be09c8` |
| 扩展版本 | 0.1.73，包版本、LinkSwift 构建标识、Edge 与 Chrome 两份 manifest 一致。 |
| 自动验证 | `f4f8c14` 的 [Windows CI](https://github.com/Jun081010/flux-cloud-extend/actions/runs/51773053548) 与 [CodeQL](https://github.com/Jun081010/flux-cloud-extend/actions/runs/51773053521) 均通过。GitHub 回读的 ZIP（62,817,999 字节）与校验文件（103 字节）的大小、SHA256 均与本地一致。 |
| 本地验证 | Windows，Node 26.13.0，Bun 1.4.5。Bun 1,031 通过，缺引擎共享夹具跳过 1 项。Node 106 项通过，含 PikPak 服务 53 项。类型检查、LinkSwift、百度页面桥通过。独立对抗检查 29 项和异常回执 7 项复测通过。 |
| 浏览器验证 | 隔离 Edge 使用模拟接口验证了双击防重、收起后继续、停止、送达未知和单项重试。三份视频夹具与原件逐字节一致，均保留 H.264 视频和 AAC 音轨。真实单视频分享已验证列表、拖拽和原件范围探测，使用测试接收端。真实多文件分享、登录转存和桌面端整文件下载仍待验证。 |
| 构建 | Edge、Chrome 构建成功，ZIP 内两套扩展各 45 个文件均与本地构建逐一比对。 |
| 分发形态 | 绿色包：扩展 + 内置 FFmpeg + 桥脚本 + `一键安装.cmd` / `一键卸载.cmd` |

本地目录（本机）：

| 用途 | 路径 |
| --- | --- |
| Codex 工作区 / 分享包归档 | `D:\fluxdown-cloud-extenstion`（0.1.41–0.1.53 分享包与状态文档） |
| 源码 | `D:\fluxdown-cloud-extenstion\source`（非 git 仓库；`E:\codex\fluxdown-cloud-extension` 为迁移前旧副本，仅作备份） |
| 临时克隆 | `E:\codex\tmp\flux-cloud-extend-push-*\repo`（`main` 镜像，仅用于提交/推送） |

## 二、版本时间线

| 版本 | 时间 | 主要内容 |
| --- | --- | --- |
| 0.1.41 | 11-19 14:23 | 早期分享包（无 FFmpeg，约 3 MB） |
| 0.1.42 | 11-19 20:13 | 网盘识别、悬浮球、资源嗅探基线 |
| 0.1.43 | 11-20 07:34 | 修复音视频合并前序问题 |
| 0.1.44 | 11-20 07:46 | 分享包内置 FFmpeg（体积升到约 60 MB） |
| 0.1.45 | 11-20 10:57 | 音频轨下载修复（此前只有画面） |
| 0.1.46 | 11-20 12:16 | CI / CodeQL、Bun 锁文件、一键卸载、FFmpeg 哈希与 `SHA256SUMS`、文档修正 |
| 0.1.47 | 11-20 12:43 | 诊断页（扩展 ID 一键复制 + 失败归类）、安装日志、白名单回读校验、打包版本来源修复 |
| 0.1.48 | 11-21 | 资源列表图片缩略图（懒加载 + 失败回退 + X 图片走 name=small） |
| 0.1.49 | 11-21 | 资源面板推送顺序与重连修复、缩略图回归测试、分享包版本与完整性校验 |
| 0.1.50 | 11-22 | Edge / Chrome 注册保留已有扩展 ID，修正百度分享文件转存时的 ID 类型 |
| 0.1.51 | 11-22 | 百度悬浮窗和下载助手共用分享直链解析，新增 PDF 下载入口回归测试 |
| 0.1.52 | 12-08 | 阻止把 X/Twitter DASH 单分片 `.m4s` 当成完整视频下载；补扫并轮询 `.m3u8/.mpd` 播放清单 |
| 0.1.53 | 12-09 | 下载入口三重防护：拒绝不可下载候选、分片自动改投同页清单、分片无资源记录也拒绝直下；页面内联 JSON 补扫 m3u8（含 `\/`、`\u002F` 转义） |
| 0.1.54 | 12-09 | 识别 X 的 DASH 初始化段（`/vid\|aud/<codec>/0/0/…mp4`，仅约 824 B 的 `moov` 头），不再把它当完整视频提交 |
| 0.1.55 | 12-15 | X 同一视频的主清单与多条完整 MP4 收拢为一个候选，默认档位取最高清完整 MP4；清单保留为兜底 |
| 0.1.56 | 12-15 | 百度分享转存补 `channel/web/app_id/clienttype` 与 `sign/timestamp`，errno 2 自动重取上下文重试一次；扩展更新后重建页面桥（`cloud.js` 补注入 + shim 换线）并给出中文「请刷新页面」提示；换线带 `buildId`，旧构建拒绝换线走整包重装；修复百度下载等待解析器时 `waitResolve` 一次都不检查的缺陷 |
| 0.1.57 | 12-15 | 面板文件列表改走百度官方 `GET /share/list`（顶层 `root=1`、子目录 `dir=`，`sekey` 取 Cookie `BDCLND`），不再从 Vue 组件树乱抓页面静态资源；`fs_id` 是 19–20 位整数，解析前先转成字符串保留精度，`fsidlist` 用原样字符串拼接（此前 `JSON.parse` 截断末位导致转存指向错误文件、报 `errno 2`）；转存前按「文件名 + 大小」对齐权威 `fs_id`，支持子目录与 `xxx(1).pdf` 同名序号；修复补丁引擎 `replace` 把 `$&` 当特殊模式导致插入代码重复两份的缺陷；`package-release.ps1` 改用 `ZipFile.CreateFromDirectory`，绕开 `Compress-Archive` 打包内置 FFmpeg 时的偶发占用报错 |
| 0.1.58 | 12-15 | 补齐 0.1.57 遗漏的两处 `fs_id` 精度问题：`/FluxDown` 目录列表（`/api/list`）与 `filemetas` 的 `fsids` 也改为按文本解析、字符串拼接，避免转存成功后取直链时因末位被截断而失败；新增 3 条补丁断言防回归 |
| 0.1.59 | 12-19 | 新增 PikPak 下载器（`mypikpak.com` / `mypikpak.net`）：匿名优先解析公开分享，Range 首/中/尾校验确认完整文件；匿名拿不到完整文件时复用浏览器当前登录态；首次需要转存时询问并记住允许/拒绝，允许后转存到 `/FluxDown` 并移动；支持单文件、多选、当前目录、递归目录与文件夹分享，保留相对目录结构，超过 100 个文件分批提交；完整性探测改为三态分类，普通 CDN 网络错误（超时、5xx/429、非 Range、压缩编码、空响应体、非鉴权 CDN 错误头）直接报真实原因，不再误判为需要登录或进入转存授权；修复 `X-Xos-Err-Desc: 0` 被当成错误、URL 第二段目录定位、多原始候选完整性回退 |
| 0.1.60–0.1.61 | 12-19 | 网盘下载器持续修复与 PikPak 兼容补充（详见前序交接记录） |
| 0.1.62 | 12-19 | 嗅探漏抓修复：取消大 JSON 响应的 8 MB `Content-Length` 整段跳过，读体上限提高到 16 MB；长 JSON / 内联状态改为 2 MB 重叠分窗扫描（最多 32 MB），不再只看开头；内联脚本单轮上报上限随 `sniffMaxResources` 放宽且超限不提前标记已扫；删除 MAIN world 的 `attachShadow` 改写（消除页面非法调用被误记为扩展错误），改由内容脚本用 `openOrClosedShadowRoot` 递归补扫 Shadow DOM 中的视频、图片和文件链接，并低频轮询 |
| 0.1.63 | 12-19 | 嗅探与下载链路修复：X 专用时间线 / 内联 JSON 提取接入 fetch/XHR 嗅探与页面脚本扫描（未打开帖子也能发现图片、视频、文件）；X 图片统一升级到 `name=orig` 原图；`.m4s` 与 X 初始化段不再占用资源列表；DOM 配额与 API / 内联 / Performance 配额拆开，触顶后不再断开观察器；`ping` 遇到 `port disconnected` 时换新连接重试一次；下载请求「送达不确定」只通知、不自动重发或改投远程/浏览器，避免双下载 |
| 0.1.64 | 12-19 | 百度面板彻底移除 Vue 组件树假文件回退，只信 `/share/list` 与真实 `fs_id`；X 时间线节点预算提到 25 万、补抓链接卡片 / `unified_card` 的原图与视频、高价值 API 资源独立配额且优先上报；面板与全局 toast 统一把 `port disconnected` 等底层错误翻成可操作中文（送达不确定仍不自动重发） |
| 0.1.65 | 12-19 | 资源嗅探去重与优先级：去掉全局 API 总上限，高价值 / 噪声各自独立配额；新增 `utils/resource-priority.ts`，`tab-state.ts` 淘汰时优先保留可下载价值高的资源 |
| 0.1.66 | 12-19 | 小球缩略图落点修复：`drop-target.ts` 不再因 `<button>` 覆盖层跳过图片/媒体命中，支持 CSS `background-image` 与卡片内唯一 `<video>`，卡片内文件直链优先识别为文件；`PanelApp.tsx` 拖到图片时先按 `mediaId`/URL 匹配视频候选（保留音频轨），匹配不到才按图片下载；`selectDropCandidate` 增加 `allowFallback`，X 封面 mediaId 匹配失败时绝不误下其它视频；嗅探侧 `dom-scan.ts` 支持 CSS 背景图、`video[poster]` 带 `posterForMediaId` 与元素 key，`sensor.content.ts` 监听 `style`/`data-bg` 等属性变化 |
| 0.1.67 | 12-19 | PikPak 拖拽初版：`drop-target.ts` 新增 `pikpak` 落点与 `matchPikPakItem` 名称匹配；`PanelApp.tsx` 拖到 PikPak 卡片时先取只读快照再走既有下载流程；`pikpak-core.ts` 新增 `handlePikPakSnapshotCore`（顶层 frame + 同源 + 分享页校验）；四语新增提示文案。已知缺口：卡片祖先选择器先命中缩略图容器、快照只返回当前目录、快照失败不区分登录/授权 |
| 0.1.68 | 12-19 | PikPak 拖拽与全目录快照修复：`pikPakNameHint` 优先向上找真正的 `.file-item` 卡片（高亮框框整张卡片），从 `.name-box[title]` / `.name` / `img[alt]` / 卡片文本依次取名，并支持指针直接在文件名/标题条上的预览态；只在找不到卡片时退到 `[data-file-event]`；`pikpak-service.ts` 新增只读 `snapshot` 操作返回整个分享树（含嵌套目录）的所有文件与文件夹；`handlePikPakSnapshotCore` 改调 `snapshot`；`PanelApp.tsx` 快照失败时按 `needsLogin` / `needsConsent` / `incompletePreview` 打开面板并显示对应提示，匹配条目后按 `ids` 直接下载（不再传 `folderId`）；无文件名线索时仅「整个分享只有一个文件」才直接下；并发请求给出「请稍候」提示 |
| 0.1.69 | 12-23 | PikPak 浮动面板仅显示分享目录，根目录首屏按层分页。拖拽使用松手坐标、目录上下文、文件 ID、封面标识和完整名称，歧义时打开面板。补充无效选择、预览地址、详情不一致、分页异常、分批拒收及自动授权续跑保护。无转存映射时仅允许按唯一内容摘要、大小和名称读取新增文件，禁止移动推断出的文件。 |
| 0.1.70 | 12-23 | PikPak 网格、列表和瀑布流读取行 ID，区分同名同封面视频。过滤通用下载入口中的缩略图，按 ID 查找单文件时跳过无关目录。面板标题显示运行版本。 |
| 0.1.71 | 12-24 | PikPak 补充无 ID 卡片定位，拦截推荐图和冲突标题。提交前重新核对目录、文件身份、转存映射和视频响应。下载桥送达状态不明时停止后续批次。 |
| 0.1.72 | 12-24 | PikPak 目录分批显示、超时保留已读条目，增加停止、重试、搜索、筛选、排序、连续选择、整目录确认和拖拽提示。可检测连接并打开独立任务和诊断页。 |
| 0.1.73 | 12-25 | PikPak 拖放合并目标核对，1,201 项单层夹具从 26 次分页降至 13 次。下载可看进度、收起和停止。补充账号切换保护，明确失败可单独重试，未知回执防重复投递。 |

## 三、已完成能力

**下载拦截与转交**

- `webRequest` / `downloads` 拦截后经 Native Messaging 交给本机 FluxDown；未连接时熔断 30 秒放行浏览器原生下载。
- 悬浮球全站显示：轻点打开资源面板，拖动移动位置，`Shift + 拖动`拉出内核小球；内核球落到视频 / 图片 / 文件链接 / 协议链接即直接发起下载，失败保留并提示。
- 落点识别顺序：媒体元素 → 图片（含 `srcset` / 懒加载 / `og:image`）→ 文件链接 → 当前文件页；只接受 `http(s)` 与 `magnet:` / `ed2k:` / `thunder:` / `115://`。
- 拖到网页文本上可识别网盘分享链接与提取码（含 `?pwd=` 与「提取码: xxxx」文案）。

**网盘**

- 支持：百度、阿里云盘 / 阿里盘、移动云盘、天翼云盘、迅雷云盘、广雅盘、夸克、UC、123 云盘（含 123 的多个镜像域名）。
- 百度走 LinkSwift 补丁版（`下载助手`）；123 云盘支持在面板内逐级浏览目录并点「下载」。
- LinkSwift 的 `GM_*` 存储按厂商分区，页面只能读写本厂商键。
- PikPak（`mypikpak.com` / `mypikpak.net`）：匿名优先解析公开分享，Range 首/中/尾三段校验通过才交给 FluxDown；匿名拿不到完整文件时复用浏览器当前登录态。只从页面内存读取当前 access token 与 `sub`，不保存、不记录 refresh token / Cookie / 密码。首次需要转存时弹窗询问并记住允许或拒绝，允许后转存到 `/FluxDown` 再移动并下载；支持单文件、多选、当前目录、递归目录与文件夹分享，保留相对目录结构，同名按 `xxx(1).ext` 去重。

**资源嗅探**

- B 站 DASH 候选（视频轨 + `30280` 音频轨）已真实验证；X / Twitter 三条 twimg 规则通过单测。
- X / Twitter 的 DASH 单分片（无初始化段、无清单）不再生成下载候选；页面用 XHR 拉取的 `.m3u8/.mpd` 会被补扫并每 3 秒轮询。
- 多档位默认选最高清（分辨率 → 码率 → 帧率 → 大小）；图片单页上限 1000，DOM 小图 320px 阈值过滤。
- 带独立音频轨的候选会自动把音频一起提交，避免无声视频。

**连接与安装**

- 独立主机名 `com.fluxdown.cloud.nmh`，避开官方 `com.fluxdown.nmh` 每次启动的自我修复。
- 一键脚本：复制扩展、解析/等待扩展 ID、注册 HKCU 键与项目清单、白名单回读校验、装 FFmpeg、写桌面快捷方式、写安装日志。
- 一键卸载只清理本项目写入的键、快捷方式、PATH 条目与目录，不动官方注册。

**诊断**

- 侧边栏「诊断」：连接状态、扩展 ID（可复制）、失败归类、规则同步、页面规则命中、错误日志、导出连接诊断 JSON。
- 安装日志：`%LOCALAPPDATA%\FluxDownCloudExtension\logs\install-<时间>.log`，末尾 `SUMMARY` JSON。

## 四、架构与关键链路

```
网页下载 / 悬浮球拖放 / 资源面板
        │  (content script → background)
        ▼
background：拦截判定、规则匹配、候选合并、source 校验
        │  chrome.runtime.connectNative("com.fluxdown.cloud.nmh")
        ▼
fluxdown_nmh.exe（中继，只转发 stdio ↔ 命名管道）
        ▼
FluxDown 桌面端（任务队列 / 下载 / 调用 FFmpeg 合并音视频）
```

- 扩展侧白名单：`%LOCALAPPDATA%\FluxDownCloudExtension\nmh\com.fluxdown.cloud.nmh.json` 的 `allowed_origins` 必须含 `chrome-extension://<当前ID>/`。
- 注册表：`HKCU\Software\Google\Chrome\NativeMessagingHosts\com.fluxdown.cloud.nmh` 与 `HKCU\Software\Microsoft\Edge\NativeMessagingHosts\com.fluxdown.cloud.nmh`。
- 旁加载扩展 ID 由扩展绝对路径派生：换目录、删目录再加载都会换 ID，必须重跑安装脚本。
- 音视频合并依赖桌面端找到 FFmpeg：优先内置 `%LOCALAPPDATA%\FluxDownCloudExtension\ffmpeg\bin`，其次 PATH，最后「设置 → 组件」手动路径。
- 安全边界：`cloudFetch` 只允许当前厂商 API/CDN，禁私网与非 HTTP(S)，不跟随重定向；日志与导出统一脱敏 URL / 路径 / 凭据。

## 五、关键点与易错点

- **扩展 ID 是路径派生的**：升级时保持同一目录，脚本会原地覆盖；换目录后必须重跑安装，否则白名单对不上。
- **装完必须重载扩展**：更新后在 `edge://extensions/` 点一次「重新加载」，否则 Service Worker 还是旧脚本。
- **FFmpeg 的 PATH 是进程启动时继承的**：改 PATH 后要完全退出 FluxDown（托盘退出）再启动；不行就手动指定路径。
- **分享包必须同时有 `.zip.sha256`**：校验和与 GitHub Release 的 `digest` 应当一致。
- **打包版本校验**：`package-release.ps1` 要求 Edge、Chrome 的 manifest 与 `app/package.json` 版本一致，显式指定的 `-Version` 也必须相同。
- **PowerShell 5.1 限制**：含中文的 `.ps1` 必须 UTF-8 带 BOM；纯 ASCII 脚本（如 `package-release.ps1`）保持 ASCII；`powershell -Command` 会吞 `$`，统一用 `-File`。
- **Bun / Node 双轨测试**：`bun run test` 排除三个使用 `registerHooks` 的文件，由 `bun run test:node`（Node 22.18+）单独跑。`test:all` 运行两套测试。
- **白名单「写成功但没落盘」**：0.1.47 起安装脚本会回读 `allowed_origins`，不匹配直接失败并写日志。

## 六、已知缺陷与限制

### 6.1 已确认缺陷（有反馈、未彻底解决）

| # | 现象 | 现状 | 影响 / 规避 |
| --- | --- | --- | --- |
| 1 | 部分站点下载拦不住（如 zcode） | 未解决，未定位到具体触发方式 | 用悬浮球拖到文件链接或资源面板手动下载 |
| 2 | 首次安装后「未连接」，白名单里是旧 ID | 0.1.47 有日志 + 回读校验，可定位；根因多为脚本没解析到当前 ID | 重跑 `一键安装.cmd`，看 `logs\install-*.log` 的 `SUMMARY` |
| 3 | FluxDown 找不到 FFmpeg（内置已复制） | 桌面端进程 PATH 未刷新 | 托盘退出后重启，或「设置 → 组件」填 `...\ffmpeg\bin\ffmpeg.exe` |
| 4 | B 站音视频合并/音频缺失 | 0.1.45 修音频轨，0.1.46 起内置 FFmpeg；未做真实页面端到端回归 | 用资源面板点视频条目的「下载」（同时提交两轨） |
| 5 | X 视频下载失败 / 抓到缩略图 | 0.1.52 阻止 `.m4s` 单分片误下载并补扫 `.m3u8/.mpd`；0.1.53 在 `background/downloads.ts` 三个入口统一拦截，分片 URL 自动改投同标签页已捕获的 HLS / DASH 清单；0.1.54 识别 X 的 `/0/0/` 初始化段（约 824 B，只有 `moov` 头），此前实测中它曾被当成完整视频提交；0.1.55 把同一媒体的主清单与多条完整 MP4 收拢成一个候选，默认取最高清完整 MP4 | 资源面板应只出现一条 X 视频候选，档位里是完整 `.mp4` 与清单兜底；点下载后看 `logs/fluxdown_*.log`，产物用 `ffprobe` 核对音视频轨 |
| 6 | 百度分享页转存 `/FluxDown` 失败：`百度错误码 2` / `Extension context invalidated` / `请求失败: 0`；面板把 `analytics.pdf` 等页面静态资源显示成分享文件 | 0.1.56 补齐转存接口参数与签名，errno 2 重取分享上下文重试；扩展更新后 background 补注入 `cloud.js` 并让旧 LinkSwift 实例换线；0.1.57 改用 `/share/list` 权威列表 + 字符串 `fs_id`；0.1.64 彻底删除 `baidu-page.js` 的 Vue 组件树 / DOM 回退，桥未就绪时等待重试并明确报中文错误，`open` / `up` / `download` 也只认官方接口返回的真实条目 | 更新后需刷新一次百度分享页再点下载；面板「文件」区应只出现真实分享文件，不再有 `analytics.pdf 44 B` 一类条目；若仍报错，先看页面是否已登录、分享是否过期，以及诊断页的连接事件 |
| 7 | PikPak 登录态、转存与文件夹分享 | 0.1.59 已实现完整流程并通过服务层测试（匿名直链、匿名完整性失败回退登录、consent 记忆、trace 兜底、递归目录、100+ 分批、脏文件名清洗、CDN 网络错误不误判登录）；真实匿名 API 已用 6,431,603 B 的 `Doraemon ED 2.mp3` 走通首/中/尾 Range 校验与 `PikPakDownloadService.handle()`（下载函数为模拟） | 浏览器真实端到端（真实登录、转存、目录分享）尚未验证；真实验证失败时先看面板错误与 FluxDown 日志，并区分「需要登录」「需要转存授权」「CDN 网络错误」 |
| 8 | 不打开视频 / 文件时嗅探不到、X 时间线资源不全、嗅探报 `attachShadow` 错误 | 0.1.62 取消大 JSON 的 8 MB `Content-Length` 整段跳过（有界读 16 MB）；长 JSON / 内联状态改为重叠分窗扫描；内联脚本单轮上报上限随 `sniffMaxResources` 放宽且超限不提前标记已扫；删除 MAIN world 的 `attachShadow` 改写，改由内容脚本递归补扫 Shadow DOM 中的视频、图片和文件链接并低频轮询。0.1.64 把 X 结构化遍历预算提到深度 24 / 25 万节点 / 2000 结果，补抓链接卡片与 `unified_card` 的原图 / 视频，高价值 API 资源（视频、清单、文档、压缩包、原图）走独立配额并在单次扫描里优先于头像 / 缩略图等低价值资源上报 | 需在 `edge://extensions/` 重载 0.1.64 并刷新 X 页面；先看资源面板是否出现未打开帖子的图片 / 视频 / 文件，再看诊断页是否还有 `attachShadow` 错误记录 |
| 9 | X 首页报 `port disconnected`、时间线里未打开帖子的视频 / 高清图片 / 文件发现不到、嗅探到一定数量后不再更新 | 0.1.63 把 X 专用时间线 / 内联 JSON 提取接入 fetch/XHR 嗅探与页面脚本扫描；X 图片统一升级到 `name=orig`；跳过 `.m4s` 与 X 初始化段；DOM 与 API / 内联 / Performance 使用独立配额，触顶不再断开 MutationObserver；`ping` 断连后换新连接重试一次 | 需重载扩展并刷新 X 页面后复测；若仍报错，先看诊断页的连接事件与扩展错误日志 |
| 10 | 下载请求可能已送达 FluxDown 但未收到确认时，自动回退导致重复下载；界面直接显示 `port disconnected` 等底层英文错误 | 0.1.63 将 `port disconnected` / `timeout` / `app_not_running` 归类为「送达不确定」，只通知用户，不自动重发、不改投远程、不回退浏览器；0.1.64 在面板 `normalizeUserFacingError` 与全局 `showToast` 两层把这类底层错误统一翻成可操作中文 | 看到该提示时先到 FluxDown 任务列表确认是否已有任务，再决定是否手动重试 |
| 11 | 小球拖到 X 视频缩略图 / 预览图 / 多视频卡片时，无法直接下载或嗅探（只能下载静帧或提示无效落点） | 0.1.66：`<button>` 点击层不再屏蔽缩略图命中；支持 `<img>`、CSS `background-image`、`video[poster]` 与卡片内唯一 `<video>`；卡片内文件直链优先；图片落点先按 `mediaId`/URL 匹配视频候选并走 `downloadCandidate` 保留音频轨；`allowFallback=false` 且 X 封面 mediaId 不匹配时不误下其它视频 | 重载当前扩展并刷新 X 页面后，用 `Shift + 拖动` 拉内核小球拖到视频封面：应发送完整视频（含音频）而非静帧；多视频网格拖 A 卡片只能下 A |
| 12 | PikPak 未播放时选择原件 | 0.1.73 通过真实单视频分享页的原件探测及模拟大目录测试。 | 真实多视频大目录、转存、桌面端接收、整文件字节数和音轨仍待验证。 |

### 6.2 设计边界（不计划绕过）

- 不绕过网盘会员、限速与流量限制；转直链后的速度仍受账号与直链策略约束。
- 不保存网盘账号、密码或 Cookie 副本；登录态完全依赖浏览器 Cookie，需用户手动登录一次。
- `blob:` / `data:` / Service Worker 流式生成的文件、DRM 内容、需要站点鉴权的直链无法接管。
- 仅 Windows（Edge / Chrome MV3）；Firefox 有构建目标但未作为分享包验证。

### 6.3 未验证项

- 真实网盘登录态下的端到端下载（百度、夸克、123 等）与 FluxDown 任务列表结果；0.1.58 的 `/share/list` + 全链路字符串 `fs_id` 修复尚未在真实分享页完成一次成功下载（需刷新页面后复测）。
- PikPak 真实登录、首次转存授权与记忆、目录创建与移动、超过 100 个文件的分批提交仍需验证。
- PikPak 协议（签名、captcha、deviceId）按开源实现（gopeed-extension-pikpak，MIT；另参考 Alist / OpenList 流程）实现，真实接口变更后可能失效；来源与许可证已记入 `THIRD_PARTY_NOTICES.md`。
- X / Twitter 真实页面嗅探与下载（0.1.64 已装入本机，需在 Edge 重载扩展并刷新页面后复测未打开帖子的资源嗅探、链接卡片 / 原图升级、高价值资源优先上报、面板条目与下载产物）；B 站真实页面的「视频+音频」合并结果。
- 在全新 Edge 配置中，真实 PikPak 单视频分享未播放即显示同名条目。将内核拖至封面并松手，后台探测首、中、尾范围后向测试接收端提交 1 个同名文件，声明大小为 2,395,702,261 字节。最后的 FluxDown 调用已替换，未下载整个文件，不能证明音视频可播放。
- 在隔离 Edge 中，由 PikPak 前端渲染三段本地生成的 MP4，分享接口和接收端使用测试替身。网格、列表、瀑布流共 14 次拖放全部命中目标，覆盖同名同封面和无封面。按提交地址取回的文件与样本 SHA256 一致，ffprobe 检出 H.264 与 AAC。页面底部 Cookie 提示条遮挡卡片时没有高亮，滚动到可见区域后通过。
- 在隔离 Edge 中使用模拟页面、接口与接收端验证双视频 A/B、原图、预览弹窗、同名歧义、空白松手、递归目录及多选提交。该结果不代表真实多文件网站或桌面下载验证。X 首页多视频仍待复测。
- 不同 Edge 版本下 `Wait-InstalledExtension` 的 ID 发现时序。
- `app/utils/filename.test.ts` 依赖 FluxDown 引擎仓库的共享用例表，文件缺失时该组跳过（1 skip 即此项）。
- Dependabot 对 `bun.lock` 的 npm 生态支持（当前只开 GitHub Actions）。

## 七、出问题怎么取证

1. 侧边栏「诊断」：看连接状态、复制扩展 ID、看失败归类。
2. 「导出连接诊断」：`fluxdown-connection-diagnostics-<时间>.json`，含事件与扩展错误（已脱敏）。
3. 安装日志：`%LOCALAPPDATA%\FluxDownCloudExtension\logs\install-<时间>.log`，看最后一行 `SUMMARY`。
4. 资源调试日志：诊断页「导出资源日志」，按 tab 记录规则命中与候选选择。

## 八、开发与发布

改动验证通过后，同步更新本机已加载的扩展目录，并把对应源码推送到 GitHub。小修可以在最新 Release 追加补丁包和校验文件，并在发布说明中注明对应提交。需要提升扩展版本号时再创建新 Release。

```powershell
cd <仓库根目录>\app
bun install --frozen-lockfile
bun run typecheck
bun run test:all
bun run build:edge
bun run build
```

打包（在仓库根目录）：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\package-release.ps1
```

产物默认落在桌面，包含 `FluxDown-Cloud-Extension-<版本>.zip` 与 `.zip.sha256`。脚本先校验暂存的 FFmpeg 和归档中的必需文件，再替换同名成品。

源码目录 `D:\fluxdown-cloud-extenstion\source` **不是 git 仓库**，历史只在 GitHub 与临时克隆里；提交前先把改动同步进克隆。

先查清仓库实际跟踪的顶层内容（实测：`.gitattributes`、`LICENSE`、`PROJECT.md`、`README.md`、`STATUS.md`、`THIRD_PARTY_NOTICES.md`、`.github`、`app`、`scripts`、`tools`、`vendor`、`.gitignore`，共 349 个文件；`tools/ffmpeg/*.exe`、`app/node_modules`、`app/.output`、`app/.wxt` 等被 `.gitignore` 排除）：

```powershell
git -C <clone> ls-files | %{ ($_ -split '/')[0] } | Sort-Object -Unique
```

同步（只按 `git ls-files` 复制跟踪文件；下面命令已用未改动的源码目录实测，`git status --porcelain` 输出为空）：

```powershell
$clone = 'E:\codex\tmp\flux-cloud-extend-push-20261120-113240\repo'
$src   = 'D:\fluxdown-cloud-extenstion\source'
git -C $clone reset --hard origin/main
git -C $clone ls-files | %{
  $from = Join-Path $src ($_ -replace '/', '\')
  $to   = Join-Path $clone ($_ -replace '/', '\')
  if (-not (Test-Path -LiteralPath $from -PathType Leaf)) { return }   # .gitignore 等只在克隆维护的文件
  if (Test-Path -LiteralPath $to -PathType Leaf) {
    $oldText = [Text.Encoding]::UTF8.GetString([IO.File]::ReadAllBytes($from)) -replace "`r`n", "`n"
    $newText = [Text.Encoding]::UTF8.GetString([IO.File]::ReadAllBytes($to))   -replace "`r`n", "`n"
    if ($oldText -ceq $newText) { return }   # 仅 CRLF/LF 换行差异时不改克隆工作副本
  }
  [void][IO.Directory]::CreateDirectory((Split-Path -Parent $to))
  [IO.File]::Copy($from, $to, $true)
}
git -C $clone status --porcelain
```

说明：提交前用 `git -C $clone status --porcelain` 确认待提交项，`git diff` 自查；仓库的 `.gitignore` 由克隆维护，源码目录缺失时跳过。严禁使用 `robocopy /MIR`（会删掉克隆的 `.git`），也不要复制 `.git`、`node_modules`、`.output`、`.wxt`。

提交与推送（普通 push，不要 force）：

```powershell
git -C $clone add STATUS.md
git -C $clone commit -m "Clarify repo status line and document push workflow"
git -C $clone push origin main
```

推送后确认远端与 CI：

```powershell
& 'C:\Program Files\GitHub CLI\gh.exe' api repos/Jun081010/flux-cloud-extend/commits/main --jq .sha
& 'C:\Program Files\GitHub CLI\gh.exe' run list -R Jun081010/flux-cloud-extend -L 2
```

## 九、待办（按优先级）

1. 真实环境回归：刷新百度分享页后验证 0.1.64 不再显示 `analytics.pdf` 等假文件、`/share/list` 文件列表与转存下载（不再报 `errno 2`）；重载扩展后验证 X 首页 / 时间线未打开帖子时的原图、完整视频与文件嗅探、高价值资源不被噪声挤掉、界面不再出现原始 `port disconnected`；继续覆盖夸克 / 123 登录态下载与 B 站合并，逐项记录结果到本文件。
1.1 0.1.66 真实拖拽回归：在 X 首页多视频网格与单视频卡片上，用 `Shift + 拖动` 拉内核小球拖到视频缩略图 / CSS 背景封面 / 多视频中的某一张，确认 FluxDown 收到对应视频（含音频）而非静帧、不误下其它视频；同时验证带文件直链的卡片下载的是文件而非缩略图。
1.2 已完成：0.1.65 / 0.1.66 的 zip 与 `.zip.sha256` 已追加到最新 v0.1.51 Release（GitHub digest 与本地一致），推送后 CI / CodeQL 均 success。
1.3 使用有权测试的小型 PikPak 多目录分享复测，核对选择的 ID、目标路径、文件大小、音轨及图片原始尺寸。
2. PikPak 真实端到端回归：重载扩展后打开一个有效分享，验证面板列表、匿名完整下载、登录回退、首次转存授权与记忆、`/FluxDown` 移动、文件夹分享；结果写入本文件。
3. zcode 等「拦不住」的下载：抓 `webRequest` 与 `downloads` 事件，判断是权限、时机还是站点自身下载方式。
4. 网盘登录体验：评估「记住登录」提示与登录后自动续提链的覆盖范围（不引入凭证存储）。
5. 安装桥完全免手输：验证不同 Edge 版本下的 ID 发现，必要时改为读取 Preferences 兜底。
6. tag 触发的自动打包 workflow，让 Release 资产由 CI 产出。
7. 确认 Dependabot 支持后补 npm 生态条目。

## 十、文件索引

- `app/background/`：拦截、任务发送、通知、自动续传、主机通信。
- `app/entrypoints/`：background、content scripts、侧边栏、选项页、弹窗。
- `app/entrypoints/sidepanel/DiagnosticsPane.tsx`：诊断页。
- `app/utils/nmh-diagnostics-tips.ts`：NMH 失败归类。
- `app/utils/connection-diagnostics*.ts`：诊断事件存储与导出。
- `app/utils/media-candidates.ts`：媒体候选、最高清选择与 DASH 分片完整性判定。
- `app/background/view-model.ts`：`currentSrc` / 音视频配对候选合成与分片过滤。
- `app/background/downloads.ts`：下载入口防护，分片 URL 改投同页 HLS / DASH 清单。
- `app/utils/pikpak.ts`、`app/background/pikpak-core.ts`、`app/background/pikpak-service.ts`、`app/background/pikpak.ts`：PikPak 协议、签名、完整性探测、转存与下载服务、后台消息适配。
- `app/entrypoints/sensor.content.ts`：页面资源嗅探、Performance 清单补扫与轮询。
- `app/rules/`、`app/public/cloud/`：规则与 LinkSwift 运行时。
- `scripts/one-click.ps1`、`scripts/install-native-host.ps1`、`scripts/uninstall.ps1`：安装 / 注册 / 卸载。
- `scripts/package-release.ps1`：打包与校验。
- `PROJECT.md`：契约、安全边界、验收清单。
