/**
 * 端到端测试：真实 Chrome + 真实扩展 + 模拟 x.com DOM 的本地页面 + 真实解析接口（fxtwitter）。
 *
 * 做法：
 *   1. 起本地 HTTP 服务托管 tests/fixture.html
 *   2. 把扩展复制到临时目录，只给临时副本的 manifest 追加本地测试地址（仓库里的 manifest 不动）
 *   3. 启动 Chrome（headless=new）加载该扩展，通过 DevTools Protocol 打开页面并轮询 DOM
 *   4. 断言：回复推文上出现 1 枚 chip，指向正确的原帖作者 / 链接 / 摘要 / 插入位置；
 *      原帖与普通帖不出现 chip；三篇推文各自被识别成正确的 status id
 *
 * 运行：
 *   node tests/e2e.mjs
 *   node tests/e2e.mjs --shot docs/demo.png        # 额外截图
 *   CHROME_BIN="/path/to/chrome" node tests/e2e.mjs
 *
 * 注意：Chrome 137+ 正式版已禁用 --load-extension，需要 Chrome for Testing 或 Chromium：
 *   npx @puppeteer/browsers install chrome@stable --path /tmp/zr-cft
 *   然后把 CHROME_BIN 指向下载下来的可执行文件。
 */
import http from 'node:http';
import fsp from 'node:fs/promises';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const DEFAULT_CHROME =
  process.platform === 'darwin'
    ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
    : process.platform === 'win32'
      ? 'C:/Program Files/Google/Chrome/Application/chrome.exe'
      : 'google-chrome';
const CHROME = process.env.CHROME_BIN || DEFAULT_CHROME;

const REPLY_ID = '2136356845447225527';
const ROOT_ID = '2136080451681050917';
const ROOT_AUTHOR = 'hezihao2027';
const CHROME_FLAGS = [
  '--headless=new',
  '--no-sandbox',
  '--disable-gpu',
  '--disable-software-rasterizer',
  '--disable-dev-shm-usage',
  '--hide-scrollbars',
  '--no-first-run',
  '--no-default-browser-check',
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

class CDP {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 0;
    this.pending = new Map();
    this.ws.addEventListener('message', (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    });
  }

  open() {
    return new Promise((resolve, reject) => {
      this.ws.addEventListener('open', () => resolve(), { once: true });
      this.ws.addEventListener('error', () => reject(new Error('CDP WebSocket 连接失败')), { once: true });
    });
  }

  send(method, params = {}) {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression) {
    const r = await this.send('Runtime.evaluate', { expression, returnByValue: true });
    if (r.exceptionDetails) {
      throw new Error('页面内求值异常: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    }
    return r.result?.value;
  }

  close() {
    try {
      this.ws.close();
    } catch {
      /* ignore */
    }
  }
}

/** 等扩展的 service worker 目标出现（说明扩展已被浏览器加载），避免页面先于扩展加载导致 content script 没注入 */
async function waitForExtensionWorker(port, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      const list = await res.json();
      const sw = list.find((t) => t.type === 'service_worker' && String(t.url || '').endsWith('/background.js'));
      if (sw) return true;
    } catch {
      /* ignore */
    }
    await sleep(120);
  }
  return false;
}

async function waitForPageTarget(port, urlPrefix, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      const list = await res.json();
      const page = list.find((t) => t.type === 'page' && (t.url || '').startsWith(urlPrefix));
      if (page && page.webSocketDebuggerUrl) return page;
    } catch {
      /* Chrome 还没起好 */
    }
    await sleep(200);
  }
  throw new Error('等待 DevTools 页面 target 超时');
}

/** 在页面里采集所有 chip / article / notification 的状态，返回 JSON 字符串 */
const SNAPSHOT_EXPR = `JSON.stringify((() => {
  const ownStatus = (art) => {
    let found = null;
    art.querySelectorAll('a[href*="/status/"]').forEach((a) => {
      if (a.closest('article') !== art) return;
      if (!a.querySelector('time')) return;
      const m = (a.getAttribute('href') || '').match(/^\\/([A-Za-z0-9_]+)\\/status\\/(\\d+)/);
      if (m) found = m[1] + '/' + m[2];
    });
    return found;
  };
  const chips = [...document.querySelectorAll('.zr-chip')].map((chip) => {
    const art = chip.closest('article');
    const isCard = chip.classList.contains('zr-card');
    const a = chip.querySelector(isCard ? 'a.zr-card-link' : 'a.zr-chip-main');
    const textLink = chip.querySelector('a.zr-card-text');
    const group = art && !isCard ? art.querySelector('div[role="group"]') : null;
    let beforeGroup = false;
    let sameParent = false;
    if (group && chip.parentElement === group.parentElement) {
      sameParent = true;
      beforeGroup = !!(chip.compareDocumentPosition(group) & Node.DOCUMENT_POSITION_FOLLOWING);
    }
    const rect = chip.getBoundingClientRect();
    return {
      cls: chip.className,
      isCard,
      articleTestId: art ? art.getAttribute('data-testid') || '' : '',
      forId: chip.dataset.zrFor || '',
      articleStatus: art ? ownStatus(art) : null,
      href: a ? a.href : '',
      label: (chip.querySelector('.zr-chip-label') || {}).textContent || '',
      name: (chip.querySelector('.zr-card-name') || {}).textContent || '',
      author: (chip.querySelector('.zr-chip-author') || {}).textContent || '',
      text: isCard
        ? (textLink ? textLink.textContent : '')
        : ((chip.querySelector('.zr-chip-text') || {}).textContent || ''),
      textHref: textLink ? textLink.href : '',
      hasCopy: !!chip.querySelector('.zr-chip-copy'),
      title: a ? a.title : '',
      placedBeforeActionBar: beforeGroup && sameParent,
      visible: rect.width > 0 && rect.height > 0,
    };
  });
  const articles = [...document.querySelectorAll('article[data-testid="tweet"]')].map((art) => ({
    status: ownStatus(art),
    hasChip: [...art.querySelectorAll('.zr-chip')].some((c) => c.closest('article') === art),
    zrState: art.dataset.zrState || '',
  }));
  const notifications = [...document.querySelectorAll('article[data-testid="notification"]')].map((art) => {
    let linkStatus = null;
    art.querySelectorAll('a[href*="/status/"]').forEach((a) => {
      if (a.closest('article') !== art) return;
      const m = (a.getAttribute('href') || '').match(/^\\/([A-Za-z0-9_]+)\\/status\\/(\\d+)/);
      if (m && !linkStatus) linkStatus = m[1] + '/' + m[2];
    });
    const ownChips = [...art.querySelectorAll('.zr-chip')].filter((c) => c.closest('article') === art);
    return {
      hasNestedTweet: !!art.querySelector('article[data-testid="tweet"]'),
      linkStatus,
      zrKind: art.dataset.zrKind || '',
      zrFor: art.dataset.zrFor || '',
      zrState: art.dataset.zrState || '',
      chipCount: ownChips.length,
      cardFor: ownChips[0] ? ownChips[0].dataset.zrFor || '' : '',
    };
  });
  return { chips, articles, notifications };
})())`;

async function main() {
  const shotIdx = process.argv.indexOf('--shot');
  const shotPath = shotIdx > -1 ? path.resolve(process.argv[shotIdx + 1] || 'demo.png') : null;

  /* 1) 本地夹具服务 */
  const html = await fsp.readFile(path.join(__dirname, 'fixture.html'));
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const pageUrl = `http://127.0.0.1:${port}/`;

  /* 2) 临时扩展副本 + 给测试地址开权限 */
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'zr-e2e-'));
  const extDir = path.join(tmp, 'ext');
  const profileDir = path.join(tmp, 'profile');
  await fsp.mkdir(extDir, { recursive: true });
  for (const item of ['manifest.json', 'background.js', 'content.js', 'fiber.js', 'content.css', 'popup', 'icons']) {
    await fsp.cp(path.join(ROOT, item), path.join(extDir, item), { recursive: true });
  }
  const manifestPath = path.join(extDir, 'manifest.json');
  const manifest = JSON.parse(await fsp.readFile(manifestPath, 'utf8'));
  for (const cs of manifest.content_scripts) cs.matches.push(`${pageUrl}*`);
  await fsp.writeFile(manifestPath, JSON.stringify(manifest, null, 2));

  const debugPort = await freePort();
  const chrome = spawn(
    CHROME,
    [
      ...CHROME_FLAGS,
      `--user-data-dir=${profileDir}`,
      `--load-extension=${extDir}`,
      `--disable-extensions-except=${extDir}`,
      `--remote-debugging-port=${debugPort}`,
      '--window-size=680,1000',
      pageUrl,
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] }
  );
  let chromeErr = '';
  chrome.stderr.on('data', (d) => {
    if (chromeErr.length < 20000) chromeErr += d;
  });

  let cdp = null;
  let extLoaded = false;
  try {
    const target = await waitForPageTarget(debugPort, pageUrl);
    cdp = new CDP(target.webSocketDebuggerUrl);
    await cdp.open();
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');

    /* 2.5) headless 下 --load-extension 与首个页面加载存在竞态：等扩展就绪后重新加载页面，保证 content script 被注入 */
    extLoaded = await waitForExtensionWorker(debugPort);
    if (extLoaded) {
      await cdp.send('Page.reload', { ignoreCache: true });
    }

    /* 3) 轮询直到 chip 出现或超时（真实时间：扩展 service worker 启动 + 请求需要一点时间） */
    let snapshot = null;
    const deadline = Date.now() + 30000;
    let reloadedOnce = extLoaded;
    while (Date.now() < deadline) {
      const raw = await cdp.evaluate(SNAPSHOT_EXPR);
      snapshot = raw ? JSON.parse(raw) : { chips: [], articles: [] };
      if ((snapshot.chips || []).some((c) => c.isCard)) break; // 等通知页的原帖卡片（fiber 异步查询）也出来
      // 兜底：若跑了几秒页面仍完全没被 content script 碰过（zrState 全为空），再刷新一次
      const untouched = (snapshot.articles || []).every((a) => !a.zrState);
      if (untouched && !reloadedOnce && Date.now() > deadline - 24000) {
        reloadedOnce = true;
        await cdp.send('Page.reload', { ignoreCache: true });
      }
      await sleep(300);
    }
    await sleep(700); // 再等一会，确认没有多余 chip 冒出 / 状态已落定
    snapshot = JSON.parse(await cdp.evaluate(SNAPSHOT_EXPR));

    /* 4) 断言 */
    const checks = [];
    const check = (name, cond) => checks.push({ name, ok: !!cond });
    const chips = snapshot.chips || [];
    const articles = snapshot.articles || [];
    const notifications = snapshot.notifications || [];
    const tweetChips = chips.filter((c) => !c.isCard && c.articleTestId === 'tweet');
    const cards = chips.filter((c) => c.isCard);
    const chip = tweetChips[0] || {};
    const card = cards[0] || {};
    const rootArticle = articles[0] || {};
    const replyArticle = articles[1] || {};
    const plainArticle = articles[2] || {};
    const nestedTweet = articles[3] || {};

    check(
      '夹具页共 4 篇推文（3 篇时间线 + 1 篇通知内嵌卡片），status id 识别正确',
      articles.length === 4 &&
        rootArticle.status === 'hezihao2027/' + ROOT_ID &&
        replyArticle.status === 'itgoyo/' + REPLY_ID &&
        plainArticle.status === 'hezihao2027/' + ROOT_ID &&
        nestedTweet.status === 'hezihao2027/' + ROOT_ID
    );
    check('时间线只有 1 枚 chip（只出现在回复推文上）', tweetChips.length === 1);
    check('chip 是正常状态而非错误提示且可见', chip.cls === 'zr-chip' && chip.visible === true);
    check('chip 挂在回复推文（' + REPLY_ID + '）下面', chip.articleStatus === 'itgoyo/' + REPLY_ID);
    check('chip 绑定到正确的原帖 ID', chip.forId === ROOT_ID);
    check('chip 链接指向原帖作者与状态 URL', chip.href === `https://x.com/${ROOT_AUTHOR}/status/${ROOT_ID}`);
    check('chip 标签为「原帖」', chip.label === '原帖');
    check('chip 显示原帖作者 @' + ROOT_AUTHOR, chip.author === '@' + ROOT_AUTHOR);
    check('chip 显示原帖正文摘要', typeof chip.text === 'string' && chip.text.includes('打开𝕏：中国要完蛋了') && chip.text.includes('余额'));
    check('chip 带复制按钮', chip.hasCopy === true);
    check('chip 插在操作栏（div[role=group]）之前、同一父节点', chip.placedBeforeActionBar === true);
    check('tooltip 含完整回复链（@itgoyo → @' + ROOT_AUTHOR + '）', typeof chip.title === 'string' && chip.title.includes('回复链') && chip.title.includes('@itgoyo') && chip.title.includes('@' + ROOT_AUTHOR));
    check('原帖本身不显示 chip（zrState=root）', rootArticle.hasChip === false && rootArticle.zrState === 'root');
    check('同一根帖的再次出现也不显示 chip（zrState=root）', plainArticle.hasChip === false && plainArticle.zrState === 'root');
    check('回复推文解析状态为 done', replyArticle.hasChip === true && replyArticle.zrState === 'done');

    /* 通知页：直接在通知行内展示原帖 */
    const n1 = notifications[0] || {};
    const n2 = notifications[1] || {};
    const n3 = notifications[2] || {};
    check(
      '夹具页共 4 条通知，且通知行里都没有 /status/ 链接（与真实 X 一致）',
      notifications.length === 4 &&
        notifications.every((n) => n.linkStatus === null)
    );
    check('通知 1 的推文 id 来自 React fiber（无 status 链接也能解析）', n1.zrKind === 'notification' && n1.zrFor === REPLY_ID);
    check('通知 1（喜欢了你的回复）按 notification 处理并解析完成', n1.zrKind === 'notification' && n1.zrFor === REPLY_ID && n1.zrState === 'done');
    check('通知 1 直接在行内展开 1 张原帖卡片', n1.chipCount === 1 && n1.cardFor === ROOT_ID && cards.length === 1);
    check('原帖卡片是 zr-card 且可见', card.isCard === true && card.visible === true && /\bzr-card\b/.test(card.cls));
    check('原帖卡片指向根帖链接', card.href === `https://x.com/${ROOT_AUTHOR}/status/${ROOT_ID}`);
    check('原帖卡片展示原帖显示名与 @handle', card.name === '鲨鱼哥' && card.author === '@' + ROOT_AUTHOR);
    check(
      '原帖卡片直接展示原帖正文（不是 60 字截断摘要）',
      card.text.includes('打开𝕏：中国要完蛋了') &&
        card.text.includes('打开抖音：美国要完蛋了') &&
        card.text.includes('打开余额') &&
        !card.text.endsWith('…')
    );
    check('原帖卡片正文可点击跳原帖', card.textHref === `https://x.com/${ROOT_AUTHOR}/status/${ROOT_ID}`);
    check('原帖卡片标签为「原帖」且带复制按钮', card.label === '原帖' && card.hasCopy === true);
    check('原帖卡片 tooltip 含完整回复链', typeof card.title === 'string' && card.title.includes('@itgoyo') && card.title.includes('@' + ROOT_AUTHOR));
    const n4 = notifications[3] || {};
    check('通知 2（fiber 指向根帖）不显示原帖卡片（zrState=root）', n2.chipCount === 0 && n2.zrState === 'root' && n2.zrKind === 'notification');
    check('通知 3（内嵌推文卡片）不重复注入原帖卡片', n3.hasNestedTweet === true && n3.chipCount === 0);
    check('通知 4（关注通知，无 fiber 推文）不显示卡片也不报错', n4.chipCount === 0 && n4.zrFor === '' && n4.zrKind === '');
    check('嵌套在通知里的推文按推文逻辑处理（根帖，无 chip）', nestedTweet.hasChip === false && nestedTweet.zrState === 'root');

    /* 4.5) 推文详情页（评论区）：原帖已经显示在页面上方，回复下方不再重复显示「原帖」标签 */
    const pushPath = (p) => cdp.evaluate(`history.pushState({}, '', ${JSON.stringify(p)}); true`);
    const pollSnapshot = async (cond, timeoutMs = 8000) => {
      const end = Date.now() + timeoutMs;
      let snap = null;
      while (Date.now() < end) {
        snap = JSON.parse(await cdp.evaluate(SNAPSHOT_EXPR));
        if (cond(snap)) return snap;
        await sleep(250);
      }
      return snap;
    };
    const tweetChipsOf = (s) => (s.chips || []).filter((c) => !c.isCard && c.articleTestId === 'tweet');
    const cardsOf = (s) => (s.chips || []).filter((c) => c.isCard);

    await pushPath(`/hezihao2027/status/${ROOT_ID}`);
    const detailSnap = await pollSnapshot((s) => tweetChipsOf(s).length === 0);
    const detailReply = (detailSnap.articles || [])[1] || {};
    check(
      '详情页（/status/根帖ID）：原帖已在页面上方，回复下方不再重复显示「原帖」标签',
      tweetChipsOf(detailSnap).length === 0 && detailReply.hasChip === false
    );
    check('详情页里通知页原帖卡片不受影响', cardsOf(detailSnap).length === 1);

    // 详情页打开的是「回复」本身（/status/回复ID）：页面上方同样摆着根帖，也不重复标注
    await pushPath(`/itgoyo/status/${REPLY_ID}`);
    await sleep(3000);
    const replyDetailSnap = JSON.parse(await cdp.evaluate(SNAPSHOT_EXPR));
    check(
      '详情页打开回复本身时：页面上方已展示根帖，回复下方同样不显示「原帖」标签',
      tweetChipsOf(replyDetailSnap).length === 0 && cardsOf(replyDetailSnap).length === 1
    );

    await pushPath('/');
    const timelineSnap = await pollSnapshot((s) => tweetChipsOf(s).length === 1);
    const timelineReply = (timelineSnap.articles || [])[1] || {};
    check(
      '回到时间线后「原帖」标签恢复显示',
      tweetChipsOf(timelineSnap).length === 1 && timelineReply.hasChip === true && timelineReply.zrState === 'done'
    );

    console.log('\n端到端断言：');
    for (const c of checks) console.log(`  ${c.ok ? '✓' : '✗'} ${c.name}${c.ok ? '' : '  ← FAILED'}`);

    /* 5) 可选截图 */
    if (shotPath) {
      await fsp.mkdir(path.dirname(shotPath), { recursive: true });
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: 680, height: 1000, deviceScaleFactor: 2, mobile: false });
      await sleep(250);
      const shot = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
      await fsp.writeFile(shotPath, Buffer.from(shot.data, 'base64'));
      console.log(`  截图已保存：${shotPath}`);
    }

    const failed = checks.filter((c) => !c.ok);
    if (failed.length) {
      console.error('\n失败详情：');
      for (const f of failed) console.error('  -', f.name);
      console.error('快照：' + JSON.stringify(snapshot, null, 2).slice(0, 2500));
      if (!chips.length) {
        console.error(
          '\n提示：Chrome 137+ 正式版已禁用 --load-extension。请用 Chrome for Testing 或 Chromium 运行：\n' +
            '  npx @puppeteer/browsers install chrome@stable --path /tmp/zr-cft\n' +
            '  CHROME_BIN="/tmp/zr-cft/chrome/*/chrome-*/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing" node tests/e2e.mjs'
        );
      }
      process.exitCode = 1;
    }
  } finally {
    if (cdp) cdp.close();
    try {
      chrome.kill('SIGKILL');
    } catch {
      /* ignore */
    }
    server.close();
    if (process.env.ZR_KEEP) {
      console.log(`\nZR_KEEP=1：临时目录保留在 ${tmp}`);
    } else {
      await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
