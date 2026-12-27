/**
 * X 原帖溯源 · content script
 *
 * 在 x.com 里找推文/通知对应的 status id，向 background 请求"这条推文的祖先链"：
 *   - 推文时间线（article[data-testid="tweet"]）：
 *       如果它是回复 → 在操作栏上方插入一枚 chip：原帖作者 + 正文摘要 + 跳转/复制链接
 *       如果它本身就是原帖 → 什么都不做
 *       如果在推文详情页（/status/ID，评论区）里目标原帖/祖先已经显示在页面上 → 什么都不做，
 *       避免和页面上方的主帖重复、显得杂乱（见 isRedundantOnDetailPage）
 *   - 通知页（article[data-testid="notification"]，行内无嵌套推文卡片）：
 *       通知对应的那条推文如果是回复 → 直接在通知下方展开「原帖卡片」
 *       （显示名 + @作者 + 原帖正文全文），不用点进通知详情就能看到上下文
 *       注意：真实 x.com 的通知行里没有 /status/ 链接，推文 id 要请 MAIN world 的
 *       fiber.js 从 React fiber 的 props 里取（见 fiber.js 顶部说明）
 *
 * 设计要点：
 *   - X 是 SPA + 虚拟列表，<article> 会被复用：用 dataset.zrFor / dataset.zrKind 记录当前绑定，
 *     id 或类型变了就整个重置
 *   - 只解析进入视口附近（±400px）的条目，避免刷屏式请求
 *   - 所有文案都用 textContent 写入，绝不把推文内容拼进 innerHTML
 */
(() => {
  'use strict';

  const DEFAULT_SETTINGS = { enabled: true, target: 'root' };
  const VIEWPORT_MARGIN = 400;
  const TWEET_SEL = 'article[data-testid="tweet"]';
  const NOTIFICATION_SEL = 'article[data-testid="notification"]';

  let settings = { ...DEFAULT_SETTINGS };
  /** article 元素 -> background 返回的 { ok, complete, self, ancestors } */
  const chains = new WeakMap();

  /* 通知行 → fiber.js（MAIN world）的请求/响应配对 */
  let fiberReqSeq = 0;
  let fiberUidSeq = 0;
  const fiberPending = new Map();

  window.addEventListener('message', (ev) => {
    if (ev.source !== window) return;
    const msg = ev.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.source !== 'zr-page' || msg.type !== 'ZR_FIBER_RES') return;
    const resolve = fiberPending.get(msg.reqId);
    if (!resolve) return;
    fiberPending.delete(msg.reqId);
    resolve(msg);
  });

  /* ------------------------------------------------------------------ */
  /* 设置                                                                */
  /* ------------------------------------------------------------------ */

  function loadSettings() {
    try {
      chrome.storage.sync.get(DEFAULT_SETTINGS, (res) => {
        if (chrome.runtime.lastError) return;
        settings = { ...DEFAULT_SETTINGS, ...res };
        applySettingsChange();
      });
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== 'sync') return;
        let touched = false;
        for (const key of Object.keys(DEFAULT_SETTINGS)) {
          if (changes[key]) {
            settings[key] = changes[key].newValue;
            touched = true;
          }
        }
        if (touched) applySettingsChange();
      });
    } catch (err) {
      /* 扩展上下文失效（被重载）时忽略 */
    }
  }

  function applySettingsChange() {
    const articles = document.querySelectorAll(`${TWEET_SEL}, ${NOTIFICATION_SEL}`);
    if (!settings.enabled) {
      for (const a of articles) removeChip(a);
      return;
    }
    for (const a of articles) {
      const id = a.dataset.zrFor;
      if (!id) continue;
      if (a.matches(NOTIFICATION_SEL) && a.querySelector(TWEET_SEL)) continue;
      const chain = chains.get(a);
      if (chain) {
        if (chain.ancestors && chain.ancestors.length) {
          a.dataset.zrState = 'done';
          renderFor(a, chain, a.dataset.zrKind || kindOf(a));
        }
      } else if ((a.dataset.zrState || '') === '' && isNearViewport(a)) {
        resolveArticle(a, id, a.dataset.zrKind || kindOf(a));
      }
    }
  }

  /* ------------------------------------------------------------------ */
  /* 与 background 通信                                                  */
  /* ------------------------------------------------------------------ */

  function sendMessage(msg) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(msg, (res) => {
          if (chrome.runtime.lastError) {
            resolve(null);
            return;
          }
          resolve(res || null);
        });
      } catch (err) {
        resolve(null);
      }
    });
  }

  /* ------------------------------------------------------------------ */
  /* DOM 解析                                                            */
  /* ------------------------------------------------------------------ */

  function kindOf(el) {
    return el.matches(NOTIFICATION_SEL) ? 'notification' : 'tweet';
  }

  /** 从 /{handle}/status/{id} 链接解析出 status id；支持绝对 / 相对地址 */
  function parseStatusHref(href) {
    if (!href) return null;
    let path;
    try {
      path = new URL(href, location.href).pathname;
    } catch (err) {
      return null;
    }
    const m = path.match(/^\/([A-Za-z0-9_]{1,15})\/status\/(\d+)/);
    return m ? { id: m[2], handle: m[1] } : null;
  }

  /**
   * 取出一条推文自己的 status id。
   * 只认「带 <time> 的永久链接锚点」，且不属于嵌套 article；
   * 引用推文卡片里也可能有 status 链接，但不会带 <time>，即使带了（位于正文中间）
   * 也排在本条推文的永久链接之前，所以取文档顺序里最后一个匹配项。
   */
  function extractStatus(article) {
    const anchors = article.querySelectorAll('a[href*="/status/"]');
    let found = null;
    for (const a of anchors) {
      if (a.closest('article') !== article) continue;
      if (a.closest('.zr-chip')) continue; // 插件自己插入的标签/卡片里的链接
      if (!a.querySelector('time')) continue;
      const info = parseStatusHref(a.getAttribute('href'));
      if (info) found = info;
    }
    return found;
  }

  /**
   * 取出一条通知对应的 status id。
   * 通知行没有 <time> 永久链接，正文/标题里的 /status/ 链接就是被通知的那条推文；
   * 只认本通知行自己的链接（不含嵌套推文卡片里的），优先带 <time> 的，否则取第一个。
   */
  function extractNotificationStatus(article) {
    let first = null;
    for (const a of article.querySelectorAll('a[href*="/status/"]')) {
      if (a.closest('article') !== article) continue;
      if (a.closest('.zr-chip')) continue; // 插件自己插入的标签/卡片里的链接
      const info = parseStatusHref(a.getAttribute('href'));
      if (!info) continue;
      if (a.querySelector('time')) return info;
      if (!first) first = info;
    }
    return first;
  }

  /** 通知行可见文字（排除插件自己插入的卡片/标签） */
  function visibleTextOf(article) {
    let out = '';
    const walker = document.createTreeWalker(article, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (node.parentElement && node.parentElement.closest('.zr-chip')) {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    let node;
    while ((node = walker.nextNode()) && out.length < 400) {
      out += ' ' + node.nodeValue;
    }
    return out.replace(/\s+/g, ' ').trim();
  }

  /** 通知行的内容签名：忽略数字（相对时间「27分钟」会变），用来发现虚拟列表复用了同一行 */
  function notificationSig(article) {
    return visibleTextOf(article).replace(/\d+/g, '#').slice(0, 140);
  }

  /**
   * 通知行没有 /status/ 链接时，请 MAIN world 的 fiber.js 从 React fiber 里取被通知的推文 id。
   * 返回 { statusId, parentId, score, ... } 或 null（超时 / 解析不到）。
   */
  function askFiberStatus(article) {
    return new Promise((resolve) => {
      if (!article.dataset.zrUid) article.dataset.zrUid = 'u' + (++fiberUidSeq);
      const reqId = 'q' + (++fiberReqSeq);
      const timer = setTimeout(() => {
        fiberPending.delete(reqId);
        resolve(null);
      }, 1500);
      fiberPending.set(reqId, (data) => {
        clearTimeout(timer);
        resolve(data && data.statusId ? data : null);
      });
      try {
        window.postMessage(
          {
            source: 'zr-content',
            type: 'ZR_FIBER_REQ',
            reqId,
            uid: article.dataset.zrUid,
          },
          '*'
        );
      } catch (err) {
        clearTimeout(timer);
        fiberPending.delete(reqId);
        resolve(null);
      }
    });
  }

  function isNearViewport(el) {
    const rect = el.getBoundingClientRect();
    const h = window.innerHeight || document.documentElement.clientHeight || 0;
    return rect.bottom > -VIEWPORT_MARGIN && rect.top < h + VIEWPORT_MARGIN;
  }

  /** 只删除属于该 article 自己的标签/卡片，不动里面嵌套推文自己的标签 */
  function removeChip(article) {
    for (const chip of article.querySelectorAll('.zr-chip')) {
      if (chip.closest('article') === article) chip.remove();
    }
  }

  /** 把操作栏（div[role="group"]，含 reply 按钮）作为锚点，chip 插在它上方 */
  function insertChip(article, chip) {
    removeChip(article);
    const replyBtn = article.querySelector('[data-testid="reply"]');
    const group = replyBtn ? replyBtn.closest('div[role="group"]') : null;
    if (group && group.parentElement) {
      group.parentElement.insertBefore(chip, group);
    } else {
      article.appendChild(chip);
    }
  }

  /* ------------------------------------------------------------------ */
  /* 渲染                                                                */
  /* ------------------------------------------------------------------ */

  function makeSnippet(text, maxLen) {
    let t = String(text || '').replace(/\s+/g, ' ').trim();
    t = t.replace(/^(?:@[A-Za-z0-9_]+\s*)+/, '').trim() || t; // 去掉开头的 @xxx 提及
    if (t.length > maxLen) t = t.slice(0, maxLen - 1) + '…';
    return t;
  }

  function buildTooltip(chain) {
    const selfHandle = chain.self && chain.self.author ? '@' + chain.self.author : '这条推文';
    const handles = chain.ancestors.map((n) => '@' + (n.author || '?'));
    const rootLabel = '根帖 ' + handles[handles.length - 1];
    const mid = handles.slice(0, -1);
    let tip = '回复链：' + selfHandle + (mid.length ? ' → ' + mid.join(' → ') : '') + ' → ' + rootLabel;
    if (!chain.complete) tip += '（中间有帖无法获取，已尽量向上回溯）';
    return tip;
  }

  /** 根据设置（根帖 / 直接父帖）选出这条回复链要指向的目标节点与链接 */
  function pickTarget(chain) {
    const { ancestors } = chain;
    if (!ancestors || !ancestors.length) return null;
    const root = ancestors[ancestors.length - 1];
    const parent = ancestors[0];
    const rootMode = settings.target !== 'parent';
    const target = rootMode ? root : parent;
    if (!target) return null;
    return {
      target,
      rootMode,
      url: `https://x.com/${target.author || 'i'}/status/${target.id}`,
    };
  }

  /** 当前是否在推文详情页（/user/status/ID），返回该页主推文的 id，否则 null */
  function currentStatusId() {
    const m = location.pathname.match(/\/status\/(\d+)/);
    return m ? m[1] : null;
  }

  /**
   * 详情页（帖子/评论区）里，如果 tag 指向的原帖或祖先已经显示在当前页面上——
   * 比如顶部的主帖就是根帖，或者回复链的上一级就在上方——再插一枚「原帖」标签/卡片
   * 只会和页面内容重复、显得杂乱，直接不显示。
   * 时间线（首页/列表）没有 /status/ 路径，保持原来的标注行为。
   */
  function isRedundantOnDetailPage(article, targetId) {
    const focusId = currentStatusId();
    if (!focusId) return false;
    if (focusId === targetId) return true;
    for (const other of document.querySelectorAll(TWEET_SEL)) {
      if (other === article || article.contains(other)) continue;
      const info = extractStatus(other);
      if (info && info.id === targetId) return true;
    }
    return false;
  }

  function renderFor(article, chain, kind) {
    const picked = pickTarget(chain);
    if (!picked) return;
    if (kind === 'tweet' && isRedundantOnDetailPage(article, picked.target.id)) {
      removeChip(article);
      return;
    }
    if (kind === 'notification') renderCard(article, chain);
    else renderChip(article, chain);
  }

  /** 时间线里的紧凑标签：操作栏上方一行「↩ 原帖 @作者 摘要 ↗ 复制」 */
  function renderChip(article, chain) {
    if (!settings.enabled) return;
    removeChip(article);
    const picked = pickTarget(chain);
    if (!picked) return;
    const { target, rootMode, url } = picked;
    const snippet = makeSnippet(target.text, 60);

    const chip = document.createElement('div');
    chip.className = 'zr-chip';
    chip.dataset.zrFor = target.id;

    const main = document.createElement('a');
    main.className = 'zr-chip-main';
    main.href = url;
    main.target = '_blank';
    main.rel = 'noopener noreferrer';
    main.title = buildTooltip(chain);

    const icon = document.createElement('span');
    icon.className = 'zr-chip-icon';
    icon.textContent = '↩';
    icon.setAttribute('aria-hidden', 'true');
    main.appendChild(icon);

    const label = document.createElement('span');
    label.className = 'zr-chip-label';
    label.textContent = rootMode ? '原帖' : '回复给';
    main.appendChild(label);

    const author = document.createElement('span');
    author.className = 'zr-chip-author';
    author.textContent = '@' + (target.author || 'unknown');
    main.appendChild(author);

    if (snippet) {
      const text = document.createElement('span');
      text.className = 'zr-chip-text';
      text.textContent = snippet;
      main.appendChild(text);
    }

    const arrow = document.createElement('span');
    arrow.className = 'zr-chip-arrow';
    arrow.textContent = '↗';
    arrow.setAttribute('aria-hidden', 'true');
    main.appendChild(arrow);

    chip.appendChild(main);
    chip.appendChild(createCopyButton(url, rootMode ? '复制原帖链接' : '复制链接'));
    insertChip(article, chip);
  }

  /**
   * 通知行里的「原帖卡片」：直接把原帖作者与正文展示在通知下方，
   * 不用点进通知详情就能知道这条回复/点赞对应的原帖。
   */
  function renderCard(article, chain) {
    if (!settings.enabled) return;
    removeChip(article);
    const picked = pickTarget(chain);
    if (!picked) return;
    const { target, rootMode, url } = picked;

    const card = document.createElement('div');
    card.className = 'zr-chip zr-card';
    card.dataset.zrFor = target.id;

    const head = document.createElement('div');
    head.className = 'zr-card-head';

    const link = document.createElement('a');
    link.className = 'zr-card-link';
    link.href = url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.title = buildTooltip(chain);

    const icon = document.createElement('span');
    icon.className = 'zr-chip-icon';
    icon.textContent = '↩';
    icon.setAttribute('aria-hidden', 'true');
    link.appendChild(icon);

    const label = document.createElement('span');
    label.className = 'zr-chip-label';
    label.textContent = rootMode ? '原帖' : '回复给';
    link.appendChild(label);

    if (target.name) {
      const name = document.createElement('span');
      name.className = 'zr-card-name';
      name.textContent = target.name;
      link.appendChild(name);
    }

    const author = document.createElement('span');
    author.className = 'zr-chip-author';
    author.textContent = '@' + (target.author || 'unknown');
    link.appendChild(author);

    const arrow = document.createElement('span');
    arrow.className = 'zr-chip-arrow';
    arrow.textContent = '↗';
    arrow.setAttribute('aria-hidden', 'true');
    link.appendChild(arrow);

    head.appendChild(link);
    head.appendChild(createCopyButton(url, rootMode ? '复制原帖链接' : '复制链接'));
    card.appendChild(head);

    const body = String(target.text || '').trim();
    if (body) {
      const text = document.createElement('a');
      text.className = 'zr-card-text';
      text.href = url;
      text.target = '_blank';
      text.rel = 'noopener noreferrer';
      text.textContent = body;
      card.appendChild(text);
    }

    article.appendChild(card);
  }

  function createCopyButton(url, title) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'zr-chip-copy';
    btn.textContent = '复制';
    btn.title = title;
    btn.addEventListener('click', async (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const ok = await copyText(url);
      btn.textContent = ok ? '已复制' : '复制失败';
      btn.classList.toggle('zr-chip-copy--ok', ok);
      setTimeout(() => {
        btn.textContent = '复制';
        btn.classList.remove('zr-chip-copy--ok');
      }, 1400);
    });
    return btn;
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (err) {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.top = '-1000px';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        ta.remove();
        return ok;
      } catch (err2) {
        return false;
      }
    }
  }

  function renderError(article, id, code) {
    if (!settings.enabled) return;
    removeChip(article);
    const chip = document.createElement('div');
    chip.className = 'zr-chip zr-chip--error';

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'zr-chip-retry';
    btn.textContent = code === 'missing' ? '推文不可见（可能已删除或受保护）' : '未能获取原帖 · 点击重试';
    btn.title = '点击重新解析这条推文的原帖';
    btn.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      chip.remove();
      article.dataset.zrState = '';
      resolveArticle(article, id, 'tweet');
    });
    chip.appendChild(btn);
    insertChip(article, chip);
  }

  /* ------------------------------------------------------------------ */
  /* 解析流程                                                            */
  /* ------------------------------------------------------------------ */

  async function resolveArticle(article, id, kind) {
    if (article.dataset.zrFor !== id) return;
    const state = article.dataset.zrState || '';
    if (state === 'loading' || state === 'done' || state === 'root') return;
    article.dataset.zrState = 'loading';

    const res = await sendMessage({ type: 'ZR_RESOLVE', id });
    if (article.dataset.zrFor !== id) return; // 等待期间 DOM 已被复用

    if (!res || !res.ok) {
      article.dataset.zrState = 'error';
      // 通知行是"顺带给上下文"的辅助展示，解析失败时静默即可，不打扰阅读
      if (kind !== 'notification') renderError(article, id, res && res.error);
      return;
    }
    if (!res.ancestors || res.ancestors.length === 0) {
      article.dataset.zrState = 'root';
      removeChip(article);
      return;
    }
    chains.set(article, res);
    article.dataset.zrState = 'done';
    renderFor(article, res, kind);
  }

  /* ------------------------------------------------------------------ */
  /* 扫描调度                                                            */
  /* ------------------------------------------------------------------ */

  function clearArticle(article) {
    removeChip(article);
    chains.delete(article);
    delete article.dataset.zrFor;
    delete article.dataset.zrKind;
    delete article.dataset.zrState;
  }

  /** 这条 article 自己（不含嵌套推文）是否已经挂着标签/卡片 */
  function hasOwnChip(article) {
    for (const chip of article.querySelectorAll('.zr-chip')) {
      if (chip.closest('article') === article) return true;
    }
    return false;
  }

  /**
   * 已解析过的推文，随路由变化（比如从时间线 SPA 跳到推文详情页/返回）同步显隐：
   * 目标原帖已经显示在页面上就收起标签，回到时间线再补回来。
   */
  function syncChipVisibility(article, chain, kind) {
    const picked = pickTarget(chain);
    if (!picked) return;
    if (kind === 'tweet' && isRedundantOnDetailPage(article, picked.target.id)) {
      removeChip(article);
    } else if (!hasOwnChip(article)) {
      renderFor(article, chain, kind);
    }
  }

  function resetArticle(article, id, kind) {
    removeChip(article);
    chains.delete(article);
    article.dataset.zrFor = id;
    article.dataset.zrKind = kind;
    article.dataset.zrState = '';
  }

  function scan() {
    if (!document.body || document.hidden) return;

    const tweets = document.querySelectorAll(TWEET_SEL);
    for (const article of tweets) {
      const info = extractStatus(article);
      if (!info) continue;
      if (article.dataset.zrFor !== info.id || article.dataset.zrKind !== 'tweet') {
        resetArticle(article, info.id, 'tweet');
      }
      if (!settings.enabled) continue;
      const state = article.dataset.zrState || '';
      if (state === '' && isNearViewport(article)) resolveArticle(article, info.id, 'tweet');
      else if (state === 'done') {
        const chain = chains.get(article);
        if (chain) syncChipVisibility(article, chain, 'tweet');
      }
    }

    /* 通知页：行内没有嵌套推文卡片时，通知引用的推文就是它自己的主内容 */
    const notifications = document.querySelectorAll(NOTIFICATION_SEL);
    for (const article of notifications) {
      if (article.querySelector(TWEET_SEL)) {
        // 带推文卡片（例如「转发了你的帖子」）的通知交给上面的推文逻辑
        if (article.dataset.zrKind === 'notification') clearArticle(article);
        continue;
      }

      // X 复用通知行：可见内容变了就整个清空重来（数字忽略，相对时间变化不算）
      const sig = notificationSig(article);
      if (article.dataset.zrSig !== sig) {
        clearArticle(article);
        delete article.dataset.zrSig;
        delete article.dataset.zrUid;
        delete article.dataset.zrFiber;
        delete article.dataset.zrFiberTries;
        article.dataset.zrSig = sig;
      }

      // 少数场景下通知里会有直接的 /status/ 链接：优先用它
      const info = extractNotificationStatus(article);
      if (info) {
        if (article.dataset.zrFor !== info.id || article.dataset.zrKind !== 'notification') {
          resetArticle(article, info.id, 'notification');
        }
        if (!settings.enabled) continue;
        const state = article.dataset.zrState || '';
        if (state === '' && isNearViewport(article)) resolveArticle(article, info.id, 'notification');
        continue;
      }

      // 真实 X 通知行没有 /status/ 链接：向 MAIN world 的 fiber.js 要推文 id
      if (article.dataset.zrFor) continue; // 已经解析出卡片/状态
      if (!settings.enabled || !isNearViewport(article)) continue;
      if (article.dataset.zrFiber === 'loading') continue;
      const tries = Number(article.dataset.zrFiberTries || 0);
      if (tries >= 3) continue; // 关注/系统通知本来就没有推文，最多试 3 次（间隔为扫描周期）
      article.dataset.zrFiber = 'loading';
      article.dataset.zrFiberTries = String(tries + 1);
      askFiberStatus(article).then((res) => {
        if (!article.isConnected) return;
        if (article.dataset.zrSig !== sig) return; // 等待期间这一行已被复用
        article.dataset.zrFiber = res ? 'ok' : 'fail';
        if (!res || !res.statusId) return;
        if (article.querySelector(TWEET_SEL)) return;
        resetArticle(article, res.statusId, 'notification');
        if (settings.enabled && isNearViewport(article)) {
          resolveArticle(article, res.statusId, 'notification');
        }
      });
    }
  }

  let scanTimer = null;
  function scheduleScan(delay) {
    if (scanTimer) return;
    scanTimer = setTimeout(() => {
      scanTimer = null;
      scan();
    }, delay);
  }

  function isOwnNode(node) {
    if (!node || node.nodeType !== 1) return false;
    return node.classList && (node.classList.contains('zr-chip') || !!node.closest('.zr-chip'));
  }

  function start() {
    loadSettings();

    const mo = new MutationObserver((mutations) => {
      for (const m of mutations) {
        if (!m.addedNodes || !m.addedNodes.length) continue;
        for (const node of m.addedNodes) {
          if (!isOwnNode(node)) {
            scheduleScan(220);
            return;
          }
        }
      }
    });
    mo.observe(document.documentElement, { childList: true, subtree: true });

    window.addEventListener('scroll', () => scheduleScan(260), { passive: true, capture: true });
    window.addEventListener('popstate', () => scheduleScan(320));
    window.addEventListener('resize', () => scheduleScan(320));
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) scheduleScan(200);
    });
    // 兜底轮询：X 的虚拟列表滚动时不一定触发 DOM 变更
    setInterval(() => scheduleScan(0), 2500);

    scheduleScan(300);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }
})();
