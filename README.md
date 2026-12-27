# X 原帖溯源 · x-reply-root

> 在 X（Twitter）刷到别人的回复时，直接在回复下方标出它所属的**原帖**：原帖作者 + 正文摘要 + 一键跳转 / 复制链接；通知页里「喜欢了你的回复」也能直接展开原帖正文，不用点进去看。再也不用对着评论区里一句没头没尾的回复猜上下文。

[![Manifest V3](https://img.shields.io/badge/Chrome-Manifest%20V3-4285F4?style=flat-square)](https://developer.chrome.com/docs/extensions/develop/migrate)
[![Version](https://img.shields.io/badge/version-1.3.0-1d9bf0?style=flat-square)](#)
[![License](https://img.shields.io/badge/license-MIT-green?style=flat-square)](LICENSE)
[![No build](https://img.shields.io/badge/build-none%20needed-brightgreen?style=flat-square)](#)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-blueviolet?style=flat-square)](#贡献)

---

## 它解决什么问题

你在 X 上经常看到这种情况：

- 某条回复只有一句 `@xxx 是时候打开黄果了`，点进去也不知道在回谁；
- 评论区里大家都在接梗，但原帖早就被刷走了；
- 想在群聊里转发「原帖」，却只能截一张不完整的图；
- 通知页只告诉你「雾枝 和另外 62 人喜欢了你的回复 · 是时候打开黄果了」，不点进去根本想不起这条回复的是谁。

装上这个插件后，**每条带回复关系的推文**会在操作栏（回复 / 转发 / 点赞那一排）上方多出一枚小标签：

> ↩ **原帖** `@hezihao2027` 打开𝕏：中国要完蛋了 打开抖音：美国要完蛋了… ↗ ｜ 复制

- 点标签 → 新标签页打开根帖
- 点「复制」→ 复制根帖链接
- 鼠标悬停标签 → 显示完整回复链（`@我 → @中间人 → 根帖 @原作者`）
- 原帖（根帖）本身不显示任何标签，不打扰阅读
- 在推文详情页（帖子/评论区）里，如果原帖或回复链上一级已经显示在页面上方（例如点进原帖看到的评论区回复），下面不再重复贴「原帖」标签，避免和页面内容重复

而在 **通知页**（`x.com/notifications`），「喜欢了你的回复」「回复了你」这类通知下方会直接展开**原帖卡片**：显示名 + `@作者` + 原帖正文，点卡片任意处即可跳到原帖，同样支持复制：

> ↩ **原帖** 鲨鱼哥 `@hezihao2027` ↗ ｜ 复制
> 打开𝕏：中国要完蛋了 打开抖音：美国要完蛋了 打开余额：原来是我他妈要完蛋了

![效果演示](docs/demo.png)

> 上图由端到端测试夹具 `tests/fixture.html` 渲染（上半部分是时间线回复标签，下半部分是通知页原帖卡片；DOM 结构按真实 x.com 编写，数据是真实存在的公开推文），仅用于展示样式与插入位置。

---

## 功能特性

- **逐级回溯到根帖**：沿 `回复 → 父帖 → 父帖的父帖 …` 一路向上，最多 8 层，直接告诉你「这条回复最终属于哪个原帖」。
- **通知页直接展示原帖**：`x.com/notifications` 里行内没有内嵌推文卡片的通知（例如「喜欢了你的回复」），下方直接展开原帖卡片，不点进详情就能看到原帖作者与正文；本来就是根帖的通知不显示卡片，解析失败时静默不打扰。
- **两种视角可切**：弹窗里可选「根帖」或「直接父帖」，标签文字与跳转目标随之变化。
- **一键复制链接**：不用点开原帖就能把链接甩进群里。
- **不打扰**：根帖、普通推文不显示任何 UI；推文详情页里原帖已经在页面上方时不重复显示标签；解析失败才出现一条弱提示，点击可重试。
- **轻量**：纯原生 JS，无构建、无框架、无第三方依赖、无埋点统计。
- **省请求**：只解析进入视口附近的推文；解析结果本地缓存 12 小时；同一条推文的并发请求自动合并。
- **零侵入 X**：不调用 X 私有 API、不读取你的登录 Cookie、不修改 X 自己的任何数据。

---

## 安装（开发者模式加载）

扩展目前没有上架 Chrome 应用商店，手动加载即可，1 分钟搞定：

1. 下载或克隆本仓库：
   ```bash
   git clone https://github.com/itgoyo/x-reply-root.git
   ```
2. 打开 Chrome（或 Edge 等 Chromium 内核浏览器），地址栏输入 `chrome://extensions/`
3. 打开右上角的 **开发者模式**
4. 点击 **加载已解压的扩展程序**，选择仓库根目录（即包含 `manifest.json` 的这一层）
5. 打开或刷新 https://x.com ，滑到任意回复推文上即可看到「原帖」标签

> 已经打开的 x.com 标签页需要刷新一次才会注入。浏览器要求：支持 Manifest V3 的 Chromium 内核（Chrome / Edge / Brave / Arc 等），建议 Chrome 110+。

---

## 使用说明

点击工具栏上的插件图标，打开设置弹窗：

![设置弹窗](docs/popup.png)

| 设置项 | 说明 |
|---|---|
| 启用插件 | 总开关。关闭后立刻移除所有标签、停止解析请求 |
| 标签指向 · 根帖 | 默认。标签显示「原帖」，指向整条回复链最上面的根帖 |
| 标签指向 · 直接父帖 | 标签显示「回复给」，指向它直接回复的那一条 |
| 解析缓存 | 显示本地已缓存多少条解析结果，可一键清空 |

**标签上的元素：**

| 元素 | 含义 |
|---|---|
| `↩ 原帖 @作者` | 原帖作者（空值时显示 `@unknown`） |
| 摘要文字 | 原帖正文前 60 字，换行与开头的 `@xxx` 提及会被去掉 |
| `↗` / 整块标签 | 点击在新标签页打开原帖（`https://x.com/作者/status/ID`） |
| `复制` | 复制原帖链接，成功后变成绿色「已复制」 |
| 悬停提示 | 完整回复链，例如 `回复链：@itgoyo → 根帖 @hezihao2027`；中间有帖取不到时会注明 |

### 通知页（`x.com/notifications`）

打开通知页后，对于**行内没有内嵌推文卡片**的通知（例如「喜欢了你的回复」「回复了你」），插件会取出被通知的那条推文，向上回溯后直接把原帖展开成一张卡片，插在该条通知下方。

> 真实 x.com 的通知行 DOM 里**没有** `/status/` 链接（整行跳转是 React 的点击事件），所以推文 id 是借一个注入主世界（`world: "MAIN"`）的 `fiber.js` 从 React fiber 的组件 props 里读出来的：沿元素祖先 fiber 上溯，在 `memoizedProps` / hooks 里找推文实体（同时支持 twitter 内部实体 `id_str/full_text` 与 GraphQL `rest_id/legacy`），再用通知行的可见文字和候选推文正文匹配，挑出被通知的那条。解析不到就安静地不显示，不影响通知本身。

| 情况 | 表现 |
|---|---|
| 推文详情页（评论区） | 目标原帖/祖先已经显示在页面里（顶部主帖或上方回复）→ 不显示标签；从详情页回到时间线会恢复显示 |
| 通知引用的推文是回复 | 在通知下方展开原帖卡片（标签、显示名、`@handle`、正文全文最多 5 行、跳转、复制） |
| 通知引用的推文本身就是根帖 | 不显示卡片（通知里已经有这条内容） |
| 通知自带推文卡片（如「转发了你的帖子」） | 按时间线推文逻辑处理，不会重复出现卡片 |
| 解析失败 / 被通知的推文不可见 | 静默，不显示错误提示（通知页只是补充上下文） |

弹窗里的「标签指向」和总开关对通知卡片同样生效：选「直接父帖」时卡片标签显示「回复给」，指向它直接回复的那一条。

---

## 工作原理

```
┌─────────────────────────── x.com 页面 ───────────────────────────┐
│ content.js（隔离世界）                                            │
│  1. MutationObserver + 滚动/定时兜底，扫描                            │
│     article[data-testid="tweet"] 与 article[data-testid="notification"] │
│  2. 推文：从「带 <time> 的 /user/status/ID 永久链接」提取 status id     │
│     通知：行内有 /status/ 链接就用；真实 X 的通知没有链接 → 问 fiber.js │
│  3. 只对进入视口 ±400px 的条目 → chrome.runtime.sendMessage 请求解析    │
│  4. 推文：在操作栏（div[role="group"]）上方插入 .zr-chip 标签           │
│     通知：在通知行末尾追加 .zr-card 原帖卡片                            │
└──────────┬───────────────▲─────────────────────┬──────────────────┘
           │ postMessage   │ postMessage         │ { type: "ZR_RESOLVE", id }
           │ ZR_FIBER_REQ  │ ZR_FIBER_RES        │
┌──────────▼───────────────┴─────────┐          │
│ fiber.js（MAIN world，仅通知行需要时）│          │
│  沿 __reactFiber$ 的 return 链向上   │          │
│  (≤60 层)，在组件 props / hooks 里收 │          │
│  集推文实体，用通知行可见文字匹配候选  │          │
│  推文正文，返回被通知的推文 id          │          │
└────────────────────────────────────┘          │
┌──────────────────────────────▼──────────────────────────────────┐
│ background.js（Service Worker）                                  │
│  1. 查 chrome.storage.local 缓存（12 小时有效，并发请求去重）           │
│  2. 未命中：GET api.fxtwitter.com/status/{id}                    │
│             └─ 失败时降级 GET api.vxtwitter.com/status/{id}      │
│     拿到 author / text / replying_to_status（父帖 id）            │
│  3. 沿父帖 id 继续向上，最多 8 层，直到 replying_to_status 为空        │
│  4. 返回 { self, ancestors: [直接父帖, …, 根帖], complete }        │
└─────────────────────────────────────────────────────────────────┘
```

几个实现细节：

- **根帖判定**：`ancestors` 为空数组 → 这条推文本身就是根帖 → 不显示标签。
- **状态机**：每个 `<article>` 上记 `data-zr-for`（绑定的推文 id）、`data-zr-kind`（`tweet` / `notification`）与 `data-zr-state`（`''` / `loading` / `done` / `root` / `error`）。X 的虚拟列表会复用 `<article>`，一旦发现 id 或类型变了就整体重置；通知行额外记一个忽略数字的可见文字签名（`data-zr-sig`），文字变了就清空重来；带嵌套推文卡片的通知行由里面的推文接管，不重复处理。
- **通知推文 id 的来源**：`content.js`（隔离世界）给通知行打 `data-zr-uid`，通过 `window.postMessage` 请主世界的 `fiber.js` 解析；`fiber.js` 沿 fiber 的 `return` 链最多上溯 60 层，对 `memoizedProps` 与函数组件 hooks 做有深度 / 节点数上限的遍历收集候选推文，按可见文字匹配打分后返回 id。拿不到 id 的关注 / 系统通知不显示任何东西（最多重试 3 次）。
- **注入安全**：所有推文内容都用 `textContent` 写入 DOM，不拼 `innerHTML`，不存在 XSS 面。
- **插入位置**：`chip` 插在 `div[role="group"]`（操作栏）的父节点里、紧挨操作栏前面；找不到时退回 `article.appendChild`。
- **错误处理**：推文 404 → `推文不可见（可能已删除或受保护）`；网络失败 → `未能获取原帖 · 点击重试`；都只显示一条灰色的弱提示。

---

## 权限与隐私

**manifest 申请的权限：**

| 权限 | 用途 |
|---|---|
| `storage` | 保存设置（`chrome.storage.sync`）与解析缓存（`chrome.storage.local`） |
| `host_permissions`: `https://api.fxtwitter.com/*`、`https://api.vxtwitter.com/*` | 后台 Service Worker 查询推文的回复关系 |
| `content_scripts`: `https://x.com/*`、`https://twitter.com/*` | `content.js` 在 X 页面里显示标签；`fiber.js`（`world: "MAIN"`）只在收到 `content.js` 的请求时读取通知行所在 React fiber 里的推文数据，返回一个推文 id |

**没有申请** `tabs`、`cookies`、`webRequest`、`history`、`activeTab` 等任何额外权限，也不会向任何服务器上传数据。

**你需要知道的一点：**

解析推文关系依赖两个开源的公共推文解析服务 —— [fxtwitter](https://github.com/FxEmbed/FxEmbed) 与 [vxtwitter](https://github.com/dangeredwolf/vxTwitter)。插件只会把**公开推文的数字 ID**（例如 `2136356845447225527`）发给它们换回 JSON；**不会**发送你的账号、Cookie、时间线、IP 以外的任何信息。解析结果缓存在本机 `chrome.storage.local`，可在弹窗里一键清空；关闭插件后不再发出任何请求。

如果你完全不想用第三方接口，可以把 `background.js` 里的 `fetchTweetRaw()` 换成自建解析服务，或改走官方 API。

---

## 已知限制

- **依赖第三方解析接口**：fxtwitter / vxtwitter 都是公益性质的社区服务，偶发限流或超时会显示「未能获取原帖 · 点击重试」；12 小时缓存能缓解大部分重复请求。
- **有些回复查不到原帖**：原帖被删除、作者设为受保护、账号被封、超长回复链超过 8 层，都会退化为「可见部分」或提示不可见。
- **X 改版风险**：插件依赖 X 的 DOM 约定（`article[data-testid="tweet"]`、`[data-testid="reply"]`、`div[role="group"]`、永久链接里的 `<time>`）以及通知行的 React fiber 内部结构（`article[data-testid="notification"]`、`__reactFiber$` 上的组件 props）。X 前端大改时可能失效，欢迎提 Issue 贴页面结构。
- **通知页靠 React fiber 取推文 id**：真实通知行没有 `/status/` 链接，只能读 React 挂在 DOM 上的 fiber；这是 React 内部实现（不是公开 API），React 大版本升级或 X 改版后可能失效。若通知所引用的推文正文和通知行可见文字对不上（例如纯图片/视频推文、通知摘要被截得很短），可能挑错或挑不到推文；挑不到时安静地不显示卡片。带推文卡片的通知走推文标签逻辑，私信不解析。
- **不提供「谁回复了我」的聚合**：这是浏览器端标注工具，只在你打开的页面/通知页里补充原帖上下文，不跟踪账号、不聚合通知、不主动推送。
- **仅 Chromium**：Firefox / Safari 未适配（Firefox 的 MV3 与 `storage.sync` 行为不同，欢迎 PR）。

---

## 开发与测试

### 目录结构

```
x-reply-root/
├── manifest.json            # Manifest V3 配置
├── background.js            # Service Worker：解析回复链 + 缓存
├── content.js               # 内容脚本（隔离世界）：扫描推文/通知、注入/更新标签与卡片
├── fiber.js                 # 主世界（MAIN world）解析器：从通知行的 React fiber 里取推文 id
├── content.css              # 标签与通知卡片样式（适配浅色 / 深色 / Dim 主题）
├── popup/
│   ├── popup.html           # 设置弹窗
│   ├── popup.css
│   └── popup.js
├── icons/
│   ├── icon.svg             # 图标源文件（512×512 矢量）
│   └── icon16/32/48/128.png
├── tests/
│   ├── background.test.mjs  # 13 个单元测试（Node 内置 test runner，零依赖）
│   ├── fiber.test.mjs       # 12 个单元测试：推文实体规范化、props/hooks 收集、候选打分、fiber 上溯
│   ├── fixture.html         # 模拟 x.com DOM 的测试页面（时间线 + 通知页 + 模拟 React fiber）
│   └── e2e.mjs              # 端到端：真实 Chrome + 真实扩展 + 真实接口
├── docs/
│   ├── demo.png             # 效果截图（由 e2e 生成）
│   └── popup.png            # 弹窗截图
├── LICENSE
└── README.md
```

### 单元测试

需要 Node.js 18+，零依赖：

```bash
node --test tests/background.test.mjs tests/fiber.test.mjs
```

- `background.test.mjs`（13 个）：字段规范化、超长文本截断、单层/多层回溯、根帖、主备数据源切换（fxtwitter → vxtwitter）、推文不存在、网络失败、父帖缺失的断链、成环保护、缓存命中、非法 id、缓存统计与清空。
- `fiber.test.mjs`（12 个）：twitter 内部实体与 GraphQL `rest_id/legacy` 结构化、排除用户对象、`memoizedProps` 深度收集（跳过 React 指针、处理循环引用）、按可见文字挑候选、hooks 链表里的推文数据、沿 `return` 链上溯与失败原因。

### 端到端测试

会启动真实 Chrome、加载本扩展、打开 `tests/fixture.html`，并通过 DevTools Protocol 轮询 DOM 做 34 项断言（15 项时间线标签：出现位置、链接、摘要、tooltip、原帖不出现标签、状态机落定；15 项通知页：无 `/status/` 链接时经主世界 fiber.js 解析出推文 id、原帖卡片展开、正文全文、链接、fiber 指向根帖/关注通知不注入卡片、内嵌推文卡片通知不重复注入等；4 项详情页：`/status/根帖ID` 与 `/status/回复ID` 下页面上方已展示原帖时回复下方不再重复显示标签、通知卡片不受影响、返回时间线后标签恢复）。测试会真实请求 fxtwitter 接口。夹具里的通知行真实还原了无 status 链接 + React fiber 挂 props 的结构，并实际验证了 `world: "MAIN"` 脚本可以读到主世界 DOM 上的 `__reactFiber$`。

> **注意**：Chrome 137 起，官方正式版已禁用 `--load-extension` 命令行参数，请用 **Chrome for Testing** 或 Chromium 运行端到端测试：

```bash
# 1) 下载 Chrome for Testing（约 150 MB，只需一次）
npx @puppeteer/browsers install chrome@stable --path /tmp/zr-cft

# 2) 指定可执行文件并运行
export CHROME_BIN="$(find /tmp/zr-cft -name 'Google Chrome for Testing' -o -name 'chrome' | head -1)"
node tests/e2e.mjs

# 可选：顺便生成 docs/demo.png 截图
node tests/e2e.mjs --shot docs/demo.png
```

### 手动调试

- 打开 `chrome://extensions/` → 找到「X 原帖溯源」→ 点 **Service Worker** 链接查看后台日志与网络请求；
- 在 x.com 页面按 F12 → Console 里执行 `document.querySelectorAll('.zr-chip').length` 可看到当前页注入的标签数；
- 想验证某个推文的解析结果，直接访问 `https://api.fxtwitter.com/status/<推文ID>` 即可。

---

## Roadmap

- [x] 通知页（Notifications）里的回复/点赞直接展开原帖卡片
- [ ] 接口失败时尝试从 X 页面内嵌数据 / GraphQL 兜底
- [ ] 英文界面（i18n）
- [ ] 历史回复链的折叠展示（点击标签展开整条链）
- [ ] 上架 Chrome Web Store（需要开发者账号与审核）

欢迎在 Issue 里提需求，或者直接 PR。

---

## 贡献

1. Fork 本仓库，从 `main` 切出分支
2. 改动后请保持：`node --test tests/background.test.mjs` 全绿；涉及内容脚本/样式的改动请补/跑 `tests/e2e.mjs`
3. 提交 PR 描述清楚「改了什么 / 为什么 / 怎么验证的」

细节见 [CONTRIBUTING.md](CONTRIBUTING.md)。

---

## 免责声明

本项目是独立的浏览器辅助工具，**与 X Corp. 没有任何关联**，也未获其认可或授权。X、Twitter 是其各自权利人的商标。插件只读取公开可见的页面 DOM 与公开推文数据，不破解、不抓取受限内容。请合理使用，遵守 X 的服务条款与所在地法律法规。

---

## License

[MIT](LICENSE) © 2026 [itgoyo](https://github.com/itgoyo)
