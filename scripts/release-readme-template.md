# FluxDown 云盘下载拦截扩展（分享版 {{VERSION}}）

下载 [最新安装包与校验文件](https://github.com/Jun081010/flux-cloud-extend/releases/latest) 时，请按文件名选择 `FluxDown-Cloud-Extension-{{VERSION}}.zip`。发布标签可能沿用早期版本，GitHub 自动提供的 `Source code` 不含完整安装程序。

请先安装并启动 [FluxDown 桌面端](https://github.com/zerx-lab/FluxDown)，再解压扩展安装包并双击根目录的 **一键安装.cmd**。

## 这个包里有什么

| 目录 / 文件 | 作用 |
| --- | --- |
| `一键安装.cmd` | 唯一需要双击的文件：装扩展、注册桥、装 FFmpeg、重启桌面端、建快捷方式 |
| `一键卸载.cmd` | 一键清掉桥注册、快捷方式、PATH 与安装目录（不动官方 FluxDown 注册） |
| `extension\edge-mv3` | Edge 版扩展 |
| `extension\chrome-mv3` | Chrome 版扩展 |
| `tools\ffmpeg` | 内置 FFmpeg（合并 B 站 / X 等分离的音视频轨） |
| `scripts` | 一键脚本、桥注册脚本与手动排查脚本 |
| `README-安装说明.md` | 本文件 |

## 前置条件

- Windows 10 / 11。
- Microsoft Edge 或 Google Chrome（Chromium 116 以上）。
- 已安装 **FluxDown 桌面端**（下载器本体，不在本包内）：
  https://github.com/zerx-lab/FluxDown

## 首次安装

1. 把压缩包解压到**一个不会被随手删掉的目录**（例如 `D:\Tools\FluxDownCloud`）。
2. 双击根目录的 **`一键安装.cmd`**。
3. 看到「完成」后，按提示做最后一步：
   - 浏览器当前开着：完全退出后重新打开；或
   - 打开 `edge://extensions/`（Chrome 为 `chrome://extensions/`），
     在 FluxDown Cloud 卡片上点一次「**重新加载**」。
4. 从托盘启动 FluxDown 桌面端。点击浏览器工具栏的 FluxDown 图标，标题栏显示「**已连接**」即成功。

> 首次安装时如果浏览器正开着，一键脚本无法把扩展塞进已启动的进程：
> 请先完全退出浏览器，再双击桌面上的 `FluxDown Cloud (Edge)` 快捷方式启动一次。
> 之后正常打开浏览器即可，扩展会一直保留。

> 脚本会在装完 FFmpeg 后**自动重启一次 FluxDown 桌面端**，让它读到新的 PATH。
> 如果当时有任务正在下载，脚本会跳过重启并提示你下载完成后再手动重启。
> **0.1.42 及更早的分享包不含 FFmpeg**，会出现「视频有画面没声音」，请改用 {{VERSION}}。

## 一键脚本做了什么

`一键安装.cmd` 会按顺序完成下面这些事，全部写入当前用户，**不需要管理员权限**：

1. 自动识别已安装的 Edge / Chrome。
2. 找到浏览器里已有的 FluxDown Cloud 扩展：有就原地更新，没有就装到
   `%LOCALAPPDATA%\FluxDownCloudExtension\extension\<浏览器>-mv3`。
3. 计算扩展 ID，注册本项目专属的 Native Messaging 桥
   `com.fluxdown.cloud.nmh`（注册表只写 `HKCU`，改动前自动备份）。
4. 把内置的 `ffmpeg.exe` / `ffprobe.exe` 复制到
   `%LOCALAPPDATA%\FluxDownCloudExtension\ffmpeg\bin`，并加入当前用户 PATH。
5. 确认没有正在进行的下载任务后，重启 FluxDown 桌面端，让新 PATH 生效
   （有任务在跑时跳过并提示，不会打断下载）。
6. 在桌面创建 `FluxDown Cloud (Edge)` / `(Chrome)` 快捷方式，
   以后从快捷方式启动会自动加载扩展。
7. 打印扩展 ID、安装目录与最后一步提示。

脚本是幂等的：重复运行不会产生第二份安装，只会更新文件并重新确认桥注册。

## 更新

1. 把新压缩包**解压覆盖**到旧目录（保留原来的 `scripts` 与 `extension` 结构即可）。
2. 再双击一次 `一键安装.cmd`。
3. 按提示重新加载扩展 / 重启浏览器。

已有安装会被原地更新，扩展 ID 不变，桥注册不需要重新折腾。

从 **0.1.42 或更早**升级时请务必安装 {{VERSION}}：旧分享包没有打包 FFmpeg，
B 站、X 等「画面与声音分开传输」的视频只会下到画面。

## 日常使用

**下载拦截**：普通浏览器下载会自动接管并推送到 FluxDown。

**悬浮球**：任意网页右侧显示悬浮球。

- 点击球体：打开资源面板，查看嗅探到的视频 / 音频 / 图片 / 文件。
- 拖动球体：移动位置并记住（自动贴边吸附）。
- `Shift` + 拖动球体：拖出 14px 内核小球。
- 打开 123 云盘分享页后点击球体：面板直接列出网盘目录，可进入文件夹、返回上级，
  文件右侧「下载」会通过网盘官方接口把直链发送给 FluxDown。

**PikPak 分享页**

更新后请在扩展管理页重新加载扩展，刷新分享页。点击悬浮球，确认面板标题显示 FluxDown {{VERSION}}，列表中可看到分享文件名。

多个标签页合用 4 个原件校验名额。浏览目录单独进行，已知即将过期的链接会尝试续取一次。若提示待核对，请先在下载任务中确认是否已经收到。

大目录分批显示，每屏最多 50 项。搜索、筛选和批量选择仅针对已读取的内容。按住 Shift 可以在本页连续勾选。超时或停止后保留已读文件，点击「重试」会从头读取该目录。整目录下载须等全部读完，清除筛选和勾选后再确认。

提交前会显示目录读取、详情和原件校验进度。可收起面板，点进度提示重新打开。「停止」会阻止后续提交，已经发出的请求无法撤回。若提示「待核对」，请先打开「下载任务」确认。仅在能明确定位同目录失败文件时提供单独重试。

「检测连接」可检查桌面端是否可用。若未连接，请点「诊断」。通过「下载任务」可在独立扩展页查看进度。

按住 Shift 从悬浮球拖到目标视频封面，看到卡片高亮后松手，无须打开或播放视频。无法唯一定位时，请进入对应目录勾选原文件。勾选文件夹后可选择是否递归下载。

扩展先尝试获取原文件，访问受限时再提示登录或询问是否允许转存。下载完成后，请在 FluxDown 中核对文件名、大小及音轨。

如果文件信息发生变化，请刷新分享页后重新选择。若提示任务送达状态未知，请先查看 FluxDown 任务列表，只重试尚未收到的文件，以免重复下载。

**内核小球拖拽下载**：

- 拖到**视频、图片、文件链接**上松手，即可直接下载。
- 拖到**网盘分享链接**（含提取码文本）上松手，扩展会打开分享页并自动转直链推送 FluxDown。
- 拖到 X 的图片上会取原图（`name=orig`），不是缩略图。
- 下载成功小球收回；失败（DRM、登录受限、桌面端未连接等）小球留在原地，可再试。
- 把小球拖回大球范围，或轻点小球，即可收回。

**资源质量**：

- 多档位视频默认取**最高清**（分辨率 → 码率 → 帧率 → 文件大小），不用手动挑档。
- 资源嗅探默认开启图片、单页上限 1000 条，会采集 `srcset` / `<picture>` / 懒加载 /
  `og:image` / 视频封面。
- 除 `http(s)` 外还识别 `magnet:` / `ed2k:` / `thunder:` / `115://` 链接并转交桌面端
  （桌面端是否支持以 FluxDown 当前版本为准）。

## 手动安装（一键脚本失败时）

1. 打开 `edge://extensions/`（Chrome 为 `chrome://extensions/`），开启「开发人员模式」。
2. 点「加载已解压的扩展」，选择 `extension\edge-mv3`（Chrome 选 `extension\chrome-mv3`）。
3. 在扩展卡片上复制 32 位扩展 ID。
4. 在解压目录打开 PowerShell，执行：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\setup-for-friend.ps1 -Browser Edge -ExtensionId <你复制的ID>
```

Chrome 把 `Edge` 换成 `Chrome`；两个都装用 `All`。
FFmpeg 可手动把 `tools\ffmpeg` 加入系统 PATH。

## 常见问题

**显示「未连接」**

1. 确认 FluxDown 桌面端正在运行（托盘里有图标）。
2. 完全退出浏览器（所有窗口），确认托盘没有残留后台进程，再重新打开。
3. 重新运行一次 `一键安装.cmd`，它会按当前扩展 ID 重新注册桥。

本扩展用的是独立主机名 `com.fluxdown.cloud.nmh`，不会被 FluxDown 启动时的自我修复挤掉。

**扩展 ID 变了 / 装了两份**

Edge 的侧载扩展 ID 与「加载路径」绑定。移动或删除扩展目录都会换 ID。
一键脚本会优先原地更新已有目录，正常升级不会变 ID；如果手动换过目录，重新运行一次脚本即可。

**某些下载没被接管**

以下情况官方层面就无法交给下载器，属于正常现象：

- 网页在浏览器内生成的文件（`blob:` / `data:` 链接、Service Worker 流式下载）。
- 受 DRM 保护的视频（下载到的只是无法播放的密文）。
- 需要登录 / 会员 / 站点鉴权的直链。

**点击下载后浏览器没下载、FluxDown 里也没有任务**

很可能是拦截**已经生效**，FluxDown 弹出了「新建下载」确认窗口在等你确认。
到任务栏找 FluxDown 的「新建下载」窗口点确认即可。
不想每次都确认：FluxDown「设置 → 行为」勾选「静默下载」（`download.silent_download`）。

**B 站 / X 视频只有画面没有声音**

原因：这类站点把画面和声音分成两条轨，桌面端必须调用 FFmpeg 合并。
旧分享包（0.1.42 及更早）没有内置 FFmpeg，也不会有任何报错，只会**静默**留下无声视频。

1. 确认用的是 {{VERSION}}（`extension\edge-mv3\manifest.json` 里的 `version`）。
2. 确认 `%LOCALAPPDATA%\FluxDownCloudExtension\ffmpeg\bin\ffmpeg.exe` 存在。
3. 完全退出 FluxDown 桌面端后重新启动（PATH 需要新进程才会生效）。
4. 仍不行：在 FluxDown「设置 → 组件」里把 FFmpeg 手动路径指向上面的 `ffmpeg.exe`。

**网盘页面没有出现「推送至 FluxDown」按钮**

受支持网盘：百度网盘、阿里云盘、天翼云盘、移动云盘、迅雷云盘、广雅盘、夸克网盘、UC 网盘、123 云盘。
页面必须是 `https://`，且需要先登录。百度网盘的按钮名为「下载助手」；
拖动分享链接时会自动提链，不需要手动点它。

**下载速度只有几百 KB/s，或越下越慢**

这是网盘对账号 / 直链的限速，扩展不绕过会员与流量限制；换网络、错峰或使用网盘会员可改善。

## 出问题怎么取日志

反馈问题前先取这三样，比截图更有用：

1. **侧边栏「诊断」页**：右键悬浮球（或点扩展图标）打开侧边栏 →「诊断」。这里能看到扩展 ID（点「复制」）、连接状态，以及最近一次连不上的归类原因（扩展 ID 不在白名单 / 没找到下载桥 / 清单损坏）。
2. **连接诊断 JSON**：「诊断」页底部点「导出连接诊断」，会下载 `fluxdown-connection-diagnostics-<时间>.json`。分享前请检查并遮盖个人路径、账号、链接参数等敏感信息。
3. **安装日志**：`%LOCALAPPDATA%\FluxDownCloudExtension\logs\install-<时间>.log`（每次运行 `一键安装.cmd` 都会生成）。里面有每一步结果、解析到的扩展 ID、白名单回读校验结果，末尾一行 `SUMMARY` 是机器可读的汇总。

安装脚本现在会在写完白名单后**回读校验** `allowed_origins`；不匹配会直接报错，不会出现「显示成功但文件没改」。

## 网盘登录与会话

- 扩展不保存网盘账号、密码或 Cookie 副本，登录状态由浏览器自身的 Cookie 持久化。
- 需要登录时请在网盘官网完成登录。PikPak 公开分享会先尝试匿名访问。
- 百度网盘分享页未登录时会保留自动标志并持续等待，登录完成后自动继续提链，最多等待 10 分钟。
- 若登录后仍未开始，把分享链接重新拖到内核小球上一次。

## 卸载

1. 先完全退出 FluxDown 桌面端（含托盘图标）。
2. 双击解压目录里的 **`一键卸载.cmd`**，按提示输入 `y` 确认。
3. 脚本会删除：`com.fluxdown.cloud.nmh` 桥注册与清单、桌面快捷方式、
   用户 PATH 里的 `...\ffmpeg\bin`、`%LOCALAPPDATA%\FluxDownCloudExtension` 下的
   `extension` / `ffmpeg` / `backups`。
4. 再到 `edge://extensions/`（Chrome 为 `chrome://extensions/`）点「移除」，
   然后重开浏览器——浏览器不允许脚本自动卸载扩展，这一步必须手动做。

只想预览会删什么，可以先运行：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\uninstall.ps1 -WhatIf -Force
```

想保留备份（注册表备份、旧 PATH 备份）就加 `-KeepBackups`。
官方 `com.fluxdown.nmh` 注册与 FluxDown 安装目录不会被改动。

## 校验下载包

压缩包旁边有同名的 `.zip.sha256` 文件，内容为 `<sha256>  <zip 文件名>`。
将 ZIP 与校验文件放在同一目录，在该目录打开 PowerShell 并运行以下命令。

```powershell
certutil -hashfile .\FluxDown-Cloud-Extension-{{VERSION}}.zip SHA256
Get-Content .\FluxDown-Cloud-Extension-{{VERSION}}.zip.sha256
```

比较两条命令输出的 SHA256 值，忽略大小写。包内 `tools\ffmpeg\SHA256SUMS.txt` 记录了随包 FFmpeg 的哈希。

## 许可

本扩展基于 FluxDown 官方扩展与 LinkSwift 构建，均为 AGPL-3.0 第三方组件，
整体按 AGPL-3.0 发布。内置 FFmpeg 为 GPL-3.0 构建，仅原样转分发。
详见 `LICENSE`、`THIRD_PARTY_NOTICES.md` 与 `tools\ffmpeg\README.txt`。
