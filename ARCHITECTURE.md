# 0.2.0 的嗅探与下载架构

最容易损害用户数据的情况有三类。把视频封面当原件，把新旧目录拼在一起，以及在下载端已收到请求后重投。每一类都有独立的判定入口和反例测试。

## 以一次拖放为例

1. 页面从同一卡片提取名称、ID、父目录及可用的封面标识。`background/pikpak/boundary.ts` 校验来自页面的请求格式，拒绝同时指定拖放和其他选择方式的请求。
2. `tree.ts` 和 `selection.ts` 在本次操作中读取目录并核对身份。卡片 ID 不能推翻互相冲突的名称、目录和封面信息。命中文件夹还须同时有匹配的 ID 和名称。列表读取不会占用原件探测的并发名额。
3. `originals.ts` 和 `links.ts` 并行核对原件。一个后台服务实例共享四个名额。停止排队的任务不会清空其他标签页的队列。已在执行的操作通过自身的取消信号收尾，登录重试需等本轮结束。
4. 需要转存时，`consent.ts` 核对授权与目标，`restore.ts` 集中处理网盘写入。授权期间更换账号、条目变化或来源无法确认都会停止。
5. `delivery.ts` 分批交给下载适配器。已知有效期不足 15 秒时，至多重新获取一次并复核原件。发送前再次检查时间和身份。已过期或无法确认会停止后续发送。无可靠时间的链接仍走范围探测。桌面端何时实际开始传输不在扩展控制范围内。
6. `utils/delivery-receipt.ts` 给出回执结论。已交接、待确认、明确拒绝和送达未知分别计数。已写出但响应中断时，不自动换通道重发。重试入口仅处理能定位到具体文件的明确失败。

## 两条独立的浏览器路径

- `entrypoints/panel.content/usePikPakPanel.ts` 管理访问、目录和任务。界面收起可以结束目录订阅，任务另有生命周期。重复首页或跨目录续页不能将残缺列表标成完整。现代导航事件与轮询共同检测访问变化。如果浏览器没有发出任何事件，且在一次轮询间隔内离开又返回同一地址，无法可靠发现这次切换。
- `background/sniff-response.ts` 统一判断普通浏览器响应和 Firefox 阻塞拦截需要的证据。逐跳检查正文、类型、附件和范围，区分本段长度和总长度。相同标签、相同地址的新导航响应淘汰旧缓存。PikPak 的原件选择另走网盘接口，普通媒体候选不能替代原件。

## 借鉴与复用

| 项目 | 在这里的使用方式 |
| --- | --- |
| [async-mutex](https://github.com/DirtyHairy/async-mutex/blob/master/src/Semaphore.ts) | 直接使用 Semaphore 和 runExclusive 分配与释放校验名额。仅自行处理单个等待者的取消。 |
| [Zod Mini](https://zod.dev/packages/mini) | 直接使用精简接口做运行时请求校验，跨字段身份和授权规则留在业务层。 |
| [rclone 的 PikPak 适配器](https://github.com/rclone/rclone/blob/master/backend/pikpak/api/types.go#L128-L146) | 参考链接有效期检查。取地址和媒体元数据中较早的可用时间，并在续取后复核。 |
| [p-limit](https://github.com/sindresorhus/p-limit/blob/main/index.js) | 对照限制活跃任务数的做法。目录与原件分开调度，避免大批校验阻塞浏览。 |
| [p-queue](https://github.com/sindresorhus/p-queue/blob/main/source/index.ts) | 对照排队和执行中的取消行为。排队可以退出，已发出的写请求仍需核对回执。 |
| [TanStack Query](https://github.com/TanStack/query/blob/main/packages/query-core/src/retryer.ts) | 参考取消、重试的职责划分。取消后不自动开启新尝试，部分目录不会拼接另一轮首页。 |

前两项已有锁定版本，本次声明为直接依赖。其余项目用于设计对照，未引入额外运行库。许可证见 [第三方说明](THIRD_PARTY_NOTICES.md)。

## 修改前后的检查

在 `app` 下运行 `bun run typecheck` 和 `bun run test:all`。修改下载适配器时还应核对以下三类测试。

- `tests/architecture.test.ts` 用 TypeScript 语法树检查导入和常见写操作，限制网盘写入、下载投递和回执模块的依赖。故意违规的样例必须被识别。此检查不覆盖全部动态调用。
- `tests/pikpak-transfer.integration.mjs` 使用真实服务、范围校验和逐项发送代码，替换外部网络与实际投递。人为推进时钟、切换目标、打断第 100 项，核对实际写入次数及文件名。
- `entrypoints/panel.content/pikpak-panel.test.tsx` 和 `background/sniff*.test.ts` 分别覆盖交互与网络事件。发布前还要在隔离浏览器中检查实际操作及提交内容。

对需要跨浏览器重启防重的场景，后续要先确定下载端可查询且稳定的事务标识。现阶段不持久化签名直链或用户凭据。
