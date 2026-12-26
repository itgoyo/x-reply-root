# 贡献指南

感谢你愿意一起把「X 原帖溯源」做得更好。这个项目很小、零构建、零依赖，改动门槛很低。

## 环境准备

- Node.js 18+（仅测试用，扩展本身运行不需要 Node）
- 一个 Chromium 内核浏览器（推荐 Chrome for Testing，见下）
- 无需 `npm install`：单元测试使用 Node 内置 test runner，端到端测试用 Node 内置 WebSocket 直连 DevTools Protocol

```bash
# 单元测试（13 个用例，秒级完成）
node --test tests/background.test.mjs

# 端到端测试（真实 Chrome + 真实扩展 + 真实接口）
npx @puppeteer/browsers install chrome@stable --path /tmp/zr-cft
export CHROME_BIN="$(find /tmp/zr-cft -name 'Google Chrome for Testing' | head -1)"
node tests/e2e.mjs
```

> Chrome 137 起正式版已禁用 `--load-extension`，端到端测试必须用 Chrome for Testing 或 Chromium。**日常手动安装扩展不受影响**（chrome://extensions → 加载已解压的扩展程序）。

## 代码约定

- **零依赖**：不引入任何运行时 npm 包、不使用打包器；`manifest.json`、`background.js`、`content.js`、`popup/*` 直接可加载。
- **不碰 X 私有接口**：不调用 `api.twitter.com` / `api.x.com` 内部 GraphQL，不读取 Cookie / `Authorization`；所有回复关系走公开的 fxtwitter / vxtwitter 解析接口（或自建服务）。
- **安全**：推文内容一律用 `textContent` 写入；禁止把接口返回的文本拼进 `innerHTML`。
- **类名**：注入页面的 DOM 类名统一 `zr-` 前缀；`<article>` 上的状态字段统一 `data-zr-for` / `data-zr-state`。
- **权限最小化**：新增权限必须在 PR 描述里说明用途；不要引入 `tabs`、`cookies`、`webRequest` 这类宽权限。
- **文案**：界面文案以简体中文为主；用户可见文案不要出现 emoji（图标用 SVG / Unicode 符号表示）。

## 常见改动指引

| 想改什么 | 改哪里 |
|---|---|
| 解析源增加 / 替换 | `background.js` 的 `fetchTweetRaw()`，新增一个 `fromXxx()` 规范化函数返回统一节点结构 |
| 回溯层数 / 缓存时长 / 并发 | `background.js` 顶部常量 `MAX_CHAIN`、`CACHE_TTL_MS`、`MAX_CACHE_ENTRIES` |
| 标签样式 | `content.css`（`.zr-chip*`）；注意同时验证浅色和深色主题 |
| 标签文案 / 摘要长度 | `content.js` 的 `renderChip()`、`makeSnippet()` |
| 设置项 | `popup/popup.html` + `popup/popup.js`，默认值在 `content.js` 的 `DEFAULT_SETTINGS` |
| 新增测试 | `tests/background.test.mjs`（纯逻辑）或 `tests/e2e.mjs` 的断言列表 |

## 提交 PR 前检查清单

- [ ] `node --test tests/background.test.mjs` 全部通过
- [ ] `node tests/e2e.mjs` 全部通过（涉及 `content.js` / `content.css` / `manifest.json` 时必跑）
- [ ] `node --check content.js && node --check background.js && node --check popup/popup.js`
- [ ] `manifest.json` 版本号是否需要按语义化版本递增
- [ ] 没有把调试日志、临时文件、个人路径提交进仓库

## 报告问题（Issue）

- **某个回复没显示标签 / 显示不对**：请提供推文链接（或 ID）、浏览器版本、截图/控制台报错；如果 X 改版了，附上该推文的 `article` 外层 HTML 结构最有用。
- **接口报错**：先直接访问 `https://api.fxtwitter.com/status/<推文ID>` 看返回，确认是接口问题还是插件问题。
- **误判**：说明期望的「原帖」是哪一条，以及实际标签显示指向了哪一条。
