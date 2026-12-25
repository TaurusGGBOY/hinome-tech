# 火市 技術課

火市・技术科汇集与火羽ひのめ有关的实用工具、百科资料、影像档案、亲历回顾和二创作品。访客在首页搜索框输入关键词，资源卡片随即筛选。桌面端可用 Ctrl/⌘ + K 聚焦搜索。

[公网首页](https://hinome-tech.pages.dev/) · [设计与来源](docs/brief.md) · [术语](CONTEXT.md) · [秋景素材来源](docs/image-source.md)

## 维护资源

资源集中在 `public/resources.js`。为每个资源填写名称、一句话介绍、HTTPS 来源链接、图标和标签。本人代表性投稿和重要直播回放归入「影像档案」，老观众及相关参与者的个人讲述归入「亲历回顾」。把一个资源放在最适合的分区，用标签或搜索别名覆盖其他常用说法。

## 本地预览与测试

```sh
python3 -m http.server 8080 --directory public
```

在浏览器打开 `http://127.0.0.1:8080/`。后台浏览器验收可以直接运行以下命令。

```sh
npm ci
npx playwright install chromium
npm run test:browser
```

机器上已有 Chrome 时，可用 `CHROME_PATH` 指向其可执行文件。将网页地址作为参数传入 `node scripts/browser-smoke.cjs` 可以验收已经部署的页面。

## 发布

GitHub Actions 只在此仓库的 `main` 手动运行，使用 GCP Cloud Run 按需弹性 runner（`hinome-tech-cloud`，`us-west1` 4 vCPU / 8 GiB）。Cloudflare Pages 项目为 `hinome-tech`，上传使用仓库 Actions Secrets 里的 Cloudflare Pages 编辑令牌和账号 ID。

单独验证候选可以在 `main` 运行工作流，不传发布标签。

```sh
gh workflow run publish.yml --ref main
```

每次网站发布都在 `public/releases.json` 顶部追加一条记录。`version` 为带 `v` 的版本号，`date` 为北京时间日期，`title` 概括更新，`changes` 逐条写实际变更。新增卡片可以用 `resources` 记录名称、分区、简介和链接。旧记录保留。页脚的版本号和「更新记录」都从这份文件读取。

正式发布时推送候选，创建指向该提交的 Pre-release，复用相同的版本号和变更说明，然后传入候选标签。

```sh
gh workflow run publish.yml --ref main -f release_tag=v0.4.9
```

工作流在云端弹性 runner 完成候选浏览器测试、Cloudflare 上传、公网文件比对及桌面和手机测试。公网验收通过后晋升正式 Release。

## 提交推荐

首页顶部导航栏的「提交推荐」用于推荐资源。访客可以选填目录已有标签，最多选六个。旁边的「更新记录」按上线时间由近到远展示历版功能改动、修复与新增资源。

Worker 的私有 D1 保存投稿和审核进度。边缘请求限制、近一小时同一网络上限、链接去重、积压上限和全站滚动上限都在创建飞书审批前执行。全站最多 5 件／5 分钟及 30 件／24 小时，积压上限 100 件。Worker 每分钟处理到期的待办，飞书实例按投稿编号去重。私有审批服务使用现有模板，仅站长在飞书审批。站长可以直接同意，也可以在详情中填写编辑意见。目录保留原链接，编辑阶段会优先从现有标签池选取贴合标签，并在投稿未选标签或标签偏少时根据实际内容积极补足至 3–5 个（至少 2 个）；含 MC / 我的世界元素的作品自动包含 `MC` 标签，来源为贴吧帖子时自动包含 `贴吧` 标签，同时自动过滤「本人投稿」「二创」「二创作品」及分区名等冗余标签并截断至 6 个以内，若模型补标签后仍不足 2 个则按投稿标签、来源标签和分区默认标签兜底补足。拒绝意见限站长后台查看。

HTML 按流扫描至结尾，上限 48 MiB，保留最多 180 字符标题和 6500 字符正文，仍拒绝含视频来源的网页。纯文本上限仍为 768 KiB。目录编辑先读取资源的可读正文、图片或 B 站视频的 UP 主、简介、原始标签、公开分镜与可用字幕。生成简介以来源内容为依据，站长意见用于取舍，投稿原简介留在审批端。新简介目标 18–30 字（至少 14 字，最多两句、34 字符），偏短或超长会自动改写，卡片最多显示两行。超长简介改写失败或压缩过短时，在本次编辑里从已校验的初稿保留完整句子或缩短至 34 字符，继续发布。B 站个人空间链接在投稿时提示改填具体作品。贴吧帖子按编号读取公开首楼的正文和最多三张配图。

B 站图文支持桌面或手机的 `/opus/数字`、`t.bilibili.com/数字` 和指向这些地址的 `b23.tv` 短链。采集服务按图文编号读取公开原文，编辑使用正文、图片说明和原标题；收录时保留投稿原链接。

通过后的内容进入 GitHub 发布队列。工作流确认上一版已上线，将卡片与递增补丁版本的更新记录一起提交，再经测试、部署、验收并晋升 Release。公网浏览器读到不同版本的目录时会重新加载并比对候选。工作流成功回执触发 Worker 回读公网目录，确认后立即记录上线时间并认领下一单。GitHub 队列也可在 Actions 中手动运行。

### 推荐服务维护

网站通过同域的 `GET /config` 查询投稿状态，通过 `POST /submit` 提交。Pages Functions 使用生产环境的 `RECOMMENDATIONS` 服务绑定访问现有 Worker。公网浏览器验收会读取真实开放状态，并用空表单验证提交接口返回字段校验错误。

- `worker/wrangler.toml` 指向生产 D1。只在目标数据库应用 `worker/migrations`。Worker 的 `PRIVATE_KEY` 用于生成不保存原始 IP 的限流键。保持稳定，轮换时以前的网络限流键会失效。
- `bridge/` 是 Google Cloud Run 的独立飞书服务。专用服务身份只读取自己的访问凭据和现有飞书应用密钥。它只允许创建和回查当前审批定义的站长实例。Worker 用 `FEISHU_BRIDGE_URL` 和加密的 `FEISHU_BRIDGE_TOKEN` 连接。飞书应用密钥保存在私有 Google Cloud 项目，提供给审批服务的运行时。
- `PUBLISH_TOKEN` 是 Worker 的发布队列访问密钥，与仓库 Actions 的 `RECOMMENDATION_PUBLISH_TOKEN` 值一致。GitHub 使用单次运行的仓库权限提交通过的目录内容，不需要单独的个人访问令牌。
- `GITHUB_REPO` 与 `GITHUB_DISPATCH_TOKEN` 用于让 Worker 通过 GitHub REST API 触发 `publish.yml`。认领时间用于识别重复或过期的失败回执。编辑失败、发布失败或 25 分钟无回执会暂停并向「火羽相关」群发送处理建议。建议卡提供「同意」「同意并输入意见」「拒绝」。补充意见在确认后追加到原审批意见，未上线时按意见重新编辑。每次同意只授权执行该建议一次，若再次失败则发新建议。拒绝后终止。建议卡投递失败时仅补送同一张卡。`.github/workflows/recommendations.yml` 保留为兜底与手动触发入口。
- `INTAKE_MODE` 可设为 `closed`、`test`、`live`。部署时显式给定运行模式。test 模式仅受保护的 `POST /internal/test` 可建测试单；测试单有「联调·不公开」标识，不会进入更新记录或发布队列。测试完成后可使用已部署模式的回查任务验证编辑；操作时仅查询需要的状态字段。
- 本地运行 `npm run test:recommend`（Node 22 或更新）和 `npm run test:browser`。浏览器表单测试拦截投稿请求，不会给真实飞书审批添加单据。

### 飞书三按钮审批卡

`APPROVAL_MODE=card` 只影响启用后收到的新投稿。正式新单由现有自建应用向「火羽相关」群发送一张卡片，卡上提供「同意」「同意并输入意见」「拒绝」，以及「又失败了 请修复」按钮。前两项扩展操作在同一张卡上展开输入区，确认后才记录决策。历史单按入队时记录的渠道继续处理。新单的站长决策、消息标识、回调事件和意见均保存在私有队列。收录编辑和发布仍使用同一套工作流。

在开发者后台的「事件与回调 › 回调配置」将 `card.action.trigger` 推送到 `https://hinome-tech-callback.pages.dev/feishu/card-callback`。独立 Pages 项目通过 `callback/wrangler.toml` 中的服务绑定直接调用推荐 Worker。更新此入口时从 `callback/` 运行 `wrangler pages deploy --branch main --force`。应用使用既有的应用身份消息发送权限。Worker 使用与审批服务一致的飞书回调密钥，校验签名、时间、应用和站长身份，直接写入 D1，在同一次响应中返回最新卡片，并在终态或较慢请求时通过 `waitUntil` 异步补刷原卡片；发布完成后也会自动将原卡片更新为「已发布到火市・技术科」。应用中已有的事件订阅可保持原配置。

当审批卡或处理建议卡出现异常时，点击「又失败了 请修复」会把修复任务写入 `codex_repairs` 队列（若已上线则直接刷新卡片，不重复入队；若正在排队或运行中则去重提示）。Mac 本机的 LaunchAgent `com.hinome.tech.codex-repair`（运行 `scripts/codex-repair-daemon.mjs`）使用保存于 `~/Library/Application Support/HinomeTechRepair/token` 的 `REPAIR_RUNNER_TOKEN` 轮询 `POST /internal/repair/claim`，在本地仓库调用 `codex exec` 排查并修复问题后回传 `POST /internal/repair/:id/complete`，随后刷新原卡片并将修复结果发送至「火羽相关」群。

旧 Cloud Run 回调入口仍可供回退，它在后台通过审批服务刷新原卡片。若卡片刷新失败，再次点击会从 D1 读取当前状态并重试刷新。

发送重试复用同一消息 UUID，保证在飞书去重有效期内重试。若卡片已送达但服务未收到确认，站长的有效操作可补齐消息标识。去重有效期前仍无法确认送达时，队列停在 `card_delivery_unconfirmed`，可核对原消息或由管理员在确认需要补发后清除该条待审记录的卡片标识与发送时间，再恢复调度。14 天以上的卡片已过期，也可按同样流程补发。清除后旧卡无法提交决策。禁止重置有决策、正在发送或原生渠道的记录。

正式审核卡、处理建议、修复结果和进度共用 Bridge 的 `FEISHU_PROGRESS_CHAT_ID`。群配置缺失或格式错误时不回退到私聊。只有站长可操作，旧卡仍按消息 ID 更新，不迁移或补发。联调卡和联调修复结果仍仅发站长私聊。

### 审批后进度汇报

Worker 启用 `PROGRESS_REPORTING=on` 且 Bridge 配置 `FEISHU_PROGRESS_CHAT_ID` 后，正式推荐在站长审批通过满 10 分钟且仍在处理时，向指定飞书群（如「火羽相关」）发送首条进度，此后的进度至少相隔 10 分钟；等待处理建议确认和已终止的投稿不发群进度。完成通知由下一次每分钟检查发送，并附技术科目录地址。资源原始链接可在审批卡或上线后的目录中打开。测试单与已拒绝单不发送。
