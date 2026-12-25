# FluxDown Cloud 安装指南

**[下载 0.1.73 安装包](https://github.com/Jun081010/flux-cloud-extend/releases/download/v0.1.51/FluxDown-Cloud-Extension-0.1.73.zip)** · [校验文件](https://github.com/Jun081010/flux-cloud-extend/releases/download/v0.1.51/FluxDown-Cloud-Extension-0.1.73.zip.sha256) · [最新发布](https://github.com/Jun081010/flux-cloud-extend/releases/latest)

适用于 Windows 10 / 11 上的 Microsoft Edge 和 Google Chrome。先安装 [FluxDown 桌面端](https://github.com/zerx-lab/FluxDown)，启动后启用浏览器扩展连接。安装包内含扩展、下载桥注册脚本和 FFmpeg。

## 选对文件

发布页标题为 **v0.1.73 · PikPak 拖拽提速与任务回执**。为了保留历史链接，标签仍为 `v0.1.51`。在附件中选择 `FluxDown-Cloud-Extension-0.1.73.zip`。GitHub 自动提供的 `Source code` 是旧标签的源码，里面没有一键安装入口。

如需核对文件，请将 ZIP 和同名的 `.zip.sha256` 放在同一文件夹，在该文件夹打开 PowerShell 并运行以下命令。

```powershell
$zip = 'FluxDown-Cloud-Extension-0.1.73.zip'
$expected = ((Get-Content -LiteralPath "$zip.sha256" -Raw) -split '\s+')[0]
(Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash -eq $expected
```

结果应为 `True`。若为 `False`，请先检查两个文件的版本是否一致，再重新下载。

## 首次安装

1. 右键点击 ZIP，选择「全部解压缩」。打开解压后的文件夹，确认能看到 `一键安装.cmd`、`一键卸载.cmd`、`extension`、`scripts` 和 `tools`。
2. 双击 **一键安装.cmd**。脚本会复制扩展、注册下载桥、安装 FFmpeg 并创建桌面快捷方式。它会尝试在没有活跃下载任务时重启 FluxDown。若提示跳过重启，请等下载结束后再从托盘退出并重新打开 FluxDown。
3. 按提示打开浏览器。若还没有看到扩展，完全退出浏览器，再用桌面上的 `FluxDown Cloud (Edge)` 或 `FluxDown Cloud (Chrome)` 快捷方式启动。
4. 在 Edge 打开 `edge://extensions/`，在 Chrome 打开 `chrome://extensions/`。确认扩展版本为 **0.1.73**，再点击工具栏的 FluxDown 图标，检查是否显示「已连接」。

## 从旧版更新

解压新包，再次运行根目录的 `一键安装.cmd`。在扩展管理页点击「重新加载」，刷新已打开的分享页。若版本仍未变化，检查扩展管理页是否存在另一个加载路径的旧副本。

## 用 PikPak 检查连接

打开大目录时，首批文件到达后就能搜索和勾选。面板每屏最多显示 50 项，可通过「下一页」浏览。若后续读取超时，已读文件仍可查看。点击「重试」会从该目录第一页重新读取。整目录下载仅在全部读取成功并清除筛选和勾选后可用，还需要再次确认。

点击「检测连接」查看桌面端状态。若未连接，可打开「诊断」。点击「下载任务」会在独立扩展页查看任务。

打开一个有权访问的分享页，点击悬浮球，确认面板标题显示 **FluxDown 0.1.73**，列表里显示的是分享文件名。按住 Shift 从悬浮球拖到目标卡片，确认高亮再松手。如果无法唯一定位文件，请进入对应目录勾选文件。网盘要求登录时，请在官网完成登录。需要转存时，确认目标文件后再做选择。

扩展显示已提交后，请到 FluxDown 任务列表核对文件名和大小。下载完成后再检查文件能否打开，视频是否保留原有音轨。

提交前会显示目录读取、详情和原件校验进度。可收起面板，点进度提示重新打开。「停止」会阻止后续提交，已经发出的请求无法撤回。若提示「待核对」，请先打开「下载任务」确认。仅在能明确定位同目录失败文件时提供单独重试。

## 常见问题

- **找不到安装入口**　确认下载的是完整安装包，并已全部解压。双击根目录的 `一键安装.cmd`，无须单独运行 `scripts` 下的脚本。
- **扩展管理页没有扩展**　可启用开发人员模式，选择「加载已解压的扩展」。默认安装路径为 `%LOCALAPPDATA%\FluxDownCloudExtension\extension\edge-mv3` 或 `%LOCALAPPDATA%\FluxDownCloudExtension\extension\chrome-mv3`。如安装脚本显示了其他目录，请以脚本输出为准。
- **显示未连接**　确认桌面端正在运行且已启用浏览器扩展连接。移动过扩展目录时，重新运行一键安装以更新桥接信息。仍有问题请查看 [连接诊断与安装日志](../README.md#诊断与日志)。
- **出现新建下载窗口**　按桌面端提示确认任务。提交状态不明确时，先查任务列表，避免重复下载。

## 卸载

退出 FluxDown 桌面端，双击解压目录中的 `一键卸载.cmd` 并按提示确认。卸载会清理本扩展的下载桥、快捷方式、FFmpeg 路径和安装文件。若要保留本项目的备份，在解压目录的 PowerShell 中运行 `.\一键卸载.cmd -KeepBackups`。最后在浏览器扩展管理页手动移除扩展。

[返回项目首页](../README.md) · [项目状态](../STATUS.md) · [许可与第三方组件](../THIRD_PARTY_NOTICES.md)
