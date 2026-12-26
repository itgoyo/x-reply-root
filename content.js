/**
 * X 原帖溯源 · content script
 *
 * 在 x.com 的每条推文里找到它的 status id，向 background 请求"这条推文的祖先链"：
 *   - 如果它是回复 → 在操作栏上方插入一枚 chip：原帖作者 + 正文摘要 + 跳转/复制链接
 *   - 如果它本身就是原帖 → 什么都不做
 *
 * 设计要点：
 *   - X 是 SPA + 虚拟列表，<article> 会被复用：用 dataset.zrFor 记录当前绑定的推文 id，变了就整个重置
 *   - 只解析进入视口附近（±400px）的推文，避免刷屏式请求
 *   - 所有文案都用 textContent 写入，绝不把推文内容拼进 innerHTML
 */
(() => {
  'use strict';

  const DEFAULT_SETTINGS = { enabled: true, target: 'root' };
  const VIEWPORT_MARGIN = 400;

  let settings = { ...DEFAULT_SETTINGS };
  /** article 元素 -> background 返回的 { ok, complete, self, ancestors } */
  const chains = new WeakMap();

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
    const articles = document.querySelectorAll('article[data-testid="tweet"]');
    if (!settings.enabled) {
      for (const a of articles) removeChip(a);
      return;
    }
    for (const a of articles) {
      const id = a.dataset.zrFor;
      if (!id) continue;
      const chain = chains.get(a);
      if (chain) {
        if (chain.ancestors && chain.ancestors.length) {
          a.dataset.zrState = 'done';
          renderChip(a, chain);
        }
      } else if ((a.dataset.zrState || '') === '' && isNearViewport(a)) {
        resolveArticle(a, id);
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
      if (!a.querySelector('time')) continue;
      const href = a.getAttribute('href') || '';
      const m = href.match(/^\/([A-Za-z0-9_]{1,15})\/status\/(\d+)/);
      if (m) found = { id: m[2], handle: m[1] };
    }
    return found;
  }

  function isNearViewport(el) {
    const rect = el.getBoundingClientRect();
    const h = window.innerHeight || document.documentElement.clientHeight || 0;
    return rect.bottom > -VIEWPORT_MARGIN && rect.top < h + VIEWPORT_MARGIN;
  }

  function removeChip(article) {
    const chip = article.querySelector('.zr-chip');
    if (chip) chip.remove();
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

  function renderChip(article, chain) {
    if (!settings.enabled) return;
    const { ancestors } = chain;
    if (!ancestors || !ancestors.length) {
      removeChip(article);
      return;
    }
    const root = ancestors[ancestors.length - 1];
    const parent = ancestors[0];
    const rootMode = settings.target !== 'parent';
    const target = rootMode ? root : parent;
    if (!target) {
      removeChip(article);
      return;
    }

    const url = `https://x.com/${target.author || 'i'}/status/${target.id}`;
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
      resolveArticle(article, id);
    });
    chip.appendChild(btn);
    insertChip(article, chip);
  }

  /* ------------------------------------------------------------------ */
  /* 解析流程                                                            */
  /* ------------------------------------------------------------------ */

  async function resolveArticle(article, id) {
    if (article.dataset.zrFor !== id) return;
    const state = article.dataset.zrState || '';
    if (state === 'loading' || state === 'done' || state === 'root') return;
    article.dataset.zrState = 'loading';

    const res = await sendMessage({ type: 'ZR_RESOLVE', id });
    if (article.dataset.zrFor !== id) return; // 等待期间 DOM 已被复用

    if (!res || !res.ok) {
      article.dataset.zrState = 'error';
      renderError(article, id, res && res.error);
      return;
    }
    if (!res.ancestors || res.ancestors.length === 0) {
      article.dataset.zrState = 'root';
      removeChip(article);
      return;
    }
    chains.set(article, res);
    article.dataset.zrState = 'done';
    renderChip(article, res);
  }

  /* ------------------------------------------------------------------ */
  /* 扫描调度                                                            */
  /* ------------------------------------------------------------------ */

  function resetArticle(article, id) {
    removeChip(article);
    chains.delete(article);
    article.dataset.zrFor = id;
    article.dataset.zrState = '';
  }

  function scan() {
    if (!document.body || document.hidden) return;
    const articles = document.querySelectorAll('article[data-testid="tweet"]');
    for (const article of articles) {
      const info = extractStatus(article);
      if (!info) continue;
      if (article.dataset.zrFor !== info.id) resetArticle(article, info.id);
      if (!settings.enabled) continue;
      const state = article.dataset.zrState || '';
      if (state === '' && isNearViewport(article)) resolveArticle(article, info.id);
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
