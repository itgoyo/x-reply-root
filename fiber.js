/**
 * X 原帖溯源 · MAIN world 解析器（fiber.js）
 *
 * 为什么单独有这一个文件：
 *   x.com 的真实通知页（article[data-testid="notification"]）里**没有** /status/ 链接，
 *   通知行的正文与整行跳转都是 React 的 onClick 处理的。想拿到"这条通知说的是哪条推文"，
 *   只能从 React 挂在 DOM 上的 fiber 里读组件 props 中的推文实体。
 *   React 的 __reactFiber$ 属性挂在页面主世界的 DOM 节点上，隔离世界的 content script 读不到，
 *   所以用 manifest 的 "world": "MAIN" 把本脚本注入页面主世界，由它代理查询。
 *
 * 协议（window.postMessage）：
 *   content.js → { source: 'zr-content', type: 'ZR_FIBER_REQ', reqId, uid }
 *   本脚本    → { source: 'zr-page', type: 'ZR_FIBER_RES', reqId, statusId, parentId, ok, reason, ... }
 *
 * 做法：
 *   1. 在 article[data-zr-uid="…"] 自身或后代上找 __reactFiber$ / __reactInternalInstance$；
 *   2. 沿 fiber.return 向上最多 60 层，对每层的 memoizedProps 做有限深度的遍历，
 *      收集"类推文对象"（同时兼容 twitter 内部实体 { id_str, full_text } 与 GraphQL { rest_id, legacy }）；
 *   3. 用通知行可见文字与候选推文正文做匹配打分，取分数最高的那条作为被通知的推文。
 *
 * 所有遍历都设了深度 / 节点数 / 候选数上限，避免在 React fiber 这种环状大对象上卡死。
 */
(function (global) {
  'use strict';

  const MSG_CONTENT = 'zr-content';
  const MSG_PAGE = 'zr-page';
  const MAX_FIBER_DEPTH = 60;
  const MAX_SCAN_DEPTH = 8;
  const MAX_SCAN_NODES = 4000;
  const MAX_CANDIDATES = 80;
  const MAX_ARRAY_ITEMS = 30;
  const MAX_KEYS_PER_OBJECT = 60;

  /** 这些是 React 内部指针 / 渲染树字段，遍历 props 时跳过，防止绕回整棵 fiber 树 */
  const SKIP_KEYS = new Set([
    'children',
    'child',
    'return',
    'sibling',
    'owner',
    'stateNode',
    'alternate',
    '_owner',
    'ref',
    'updateQueue',
    'dependencies',
    'memoizedProps',
    'pendingProps',
    'memoizedState',
    'queue',
    'elementType',
    'type',
    'props',
    '_debugOwner',
    '_debugInfo',
    '_debugSource',
    'containerInfo',
    'current',
  ]);

  function isStatusId(v) {
    return typeof v === 'string' && /^\d{5,25}$/.test(v);
  }

  function normalize(s) {
    return String(s == null ? '' : s)
      .replace(/https?:\/\/\S+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  /** 去掉开头的 @提及，得到用户真正看到的正文片段 */
  function coreText(text) {
    let t = normalize(text);
    t = t.replace(/^(?:@[A-Za-z0-9_]+\s*)+/, '').trim();
    return t || normalize(text);
  }

  /**
   * 把一个对象规范成类推文节点 { id, text, parent }；不像推文返回 null。
   * 注意：用户对象也有 id_str，必须靠推文特有字段排除。
   */
  function asTweet(obj) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
    const legacy =
      obj.legacy && typeof obj.legacy === 'object' && !Array.isArray(obj.legacy) ? obj.legacy : null;

    let id = null;
    if (isStatusId(obj.rest_id)) id = obj.rest_id;
    else if (isStatusId(obj.id_str)) id = obj.id_str;
    else if (legacy && isStatusId(legacy.id_str)) id = legacy.id_str;
    if (!id) return null;

    const textRaw =
      (legacy && typeof legacy.full_text === 'string' && legacy.full_text) ||
      (typeof obj.full_text === 'string' && obj.full_text) ||
      (legacy && typeof legacy.text === 'string' && legacy.text) ||
      (typeof obj.text === 'string' && obj.text) ||
      '';

    // 注意：GraphQL 用户对象的 legacy 里也有 id_str / description，不能看到 legacy 就当推文
    const legacyLooksTweet =
      !!legacy &&
      (typeof legacy.full_text === 'string' ||
        typeof legacy.favorite_count === 'number' ||
        typeof legacy.retweet_count === 'number' ||
        typeof legacy.conversation_id_str === 'string' ||
        isStatusId(legacy.in_reply_to_status_id_str));
    const looksLikeTweet =
      legacyLooksTweet ||
      typeof obj.full_text === 'string' ||
      typeof obj.in_reply_to_status_id_str === 'string' ||
      typeof obj.conversation_id_str === 'string' ||
      typeof obj.favorite_count === 'number' ||
      typeof obj.retweet_count === 'number';
    if (!looksLikeTweet) return null;

    let parent = null;
    if (legacy && isStatusId(legacy.in_reply_to_status_id_str)) parent = legacy.in_reply_to_status_id_str;
    else if (isStatusId(obj.in_reply_to_status_id_str)) parent = obj.in_reply_to_status_id_str;

    return { id: id, text: normalize(textRaw), parent: parent };
  }

  /**
   * 有限遍历任意 props 子树，收集其中的类推文对象。
   * 用显式栈（不用递归）避免深层对象把调用栈打爆。
   */
  function collectCandidates(root, out) {
    if (!out) out = [];
    if (!root || typeof root !== 'object' || out.length >= MAX_CANDIDATES) return out;

    const seen = new Set();
    const stack = [{ value: root, path: '', depth: 0 }];
    let visited = 0;

    while (stack.length && visited < MAX_SCAN_NODES && out.length < MAX_CANDIDATES) {
      const item = stack.pop();
      const value = item.value;
      if (!value || typeof value !== 'object' || seen.has(value)) continue;
      seen.add(value);
      visited += 1;

      if (Array.isArray(value)) {
        if (item.depth < MAX_SCAN_DEPTH) {
          const limit = Math.min(value.length, MAX_ARRAY_ITEMS);
          for (let i = limit - 1; i >= 0; i -= 1) {
            stack.push({ value: value[i], path: item.path + '[' + i + ']', depth: item.depth + 1 });
          }
        }
        continue;
      }

      const tw = asTweet(value);
      if (tw) {
        out.push({
          id: tw.id,
          text: tw.text,
          parent: tw.parent,
          path: item.path,
          depth: item.depth,
        });
        continue; // 是推文就不再深入它的 legacy / user，避免同一个 id 反复入列
      }

      if (item.depth >= MAX_SCAN_DEPTH) continue;

      let keys;
      try {
        keys = Object.keys(value);
      } catch (err) {
        continue;
      }
      let pushed = 0;
      for (let i = keys.length - 1; i >= 0 && pushed < MAX_KEYS_PER_OBJECT; i -= 1) {
        const key = keys[i];
        if (SKIP_KEYS.has(key)) continue;
        let child;
        try {
          child = value[key];
        } catch (err) {
          continue;
        }
        if (!child || typeof child !== 'object') continue;
        stack.push({ value: child, path: item.path + '.' + key, depth: item.depth + 1 });
        pushed += 1;
      }
    }
    return out;
  }

  /**
   * 给候选推文打分：通知行里可见的正文片段与候选推文正文重叠越多分越高。
   * 这一步是为了在多条候选（例如通知上下文里同时带着根帖与回复）时挑中"被通知的那条"。
   */
  function scoreCandidate(candidate, visibleText) {
    const visible = normalize(visibleText);
    const core = coreText(candidate.text);
    if (!core) return visible ? 1 : 0;

    let score = 0;
    if (visible.includes(core)) {
      score += 100;
    } else {
      const probe = core.slice(0, Math.min(core.length, 24));
      if (probe.length >= 4 && visible.includes(probe)) {
        score += 80;
      } else {
        // 通知里正文可能被截断成更短的片段，反向检查可见文字是否出现在推文正文中
        const vis = visible.slice(0, 60);
        if (vis.length >= 6 && core.includes(vis)) score += 50;
      }
    }
    if (/^@[A-Za-z0-9_]+/.test(normalize(candidate.text))) score += 5; // 回复通常以 @ 开头
    if (candidate.parent) score += 2;
    return score;
  }

  /** 从候选中选分数最高的；同分取 depth 更浅（更贴近当前组件）的 */
  function chooseCandidate(candidates, visibleText) {
    if (!candidates || !candidates.length) return null;
    let best = null;
    let bestScore = -1;
    for (const c of candidates) {
      const score = scoreCandidate(c, visibleText);
      if (score > bestScore || (score === bestScore && best && c.depth < best.depth)) {
        best = c;
        bestScore = score;
      }
    }
    if (!best) return null;
    return {
      id: best.id,
      text: best.text,
      parent: best.parent || null,
      path: best.path || '',
      depth: best.depth || 0,
      score: bestScore,
    };
  }

  function getFiber(el) {
    if (!el) return null;
    let names;
    try {
      names = Object.getOwnPropertyNames(el);
    } catch (err) {
      return null;
    }
    for (const name of names) {
      if (name.startsWith('__reactFiber$') || name.startsWith('__reactInternalInstance$')) {
        try {
          return el[name] || null;
        } catch (err) {
          return null;
        }
      }
    }
    return null;
  }

  /** 通知行自身的 DOM 节点可能没有 fiber，但内部元素有；广度有限地找第一个带 fiber 的后代 */
  function findFiber(el) {
    const direct = getFiber(el);
    if (direct) return direct;
    if (!el || typeof el.querySelectorAll !== 'function') return null;
    const nodes = el.querySelectorAll('*');
    const limit = Math.min(nodes.length, 400);
    for (let i = 0; i < limit; i += 1) {
      const f = getFiber(nodes[i]);
      if (f) return f;
    }
    return null;
  }

  /** 从一个 DOM 元素出发解析被通知的推文 id（纯读取，无副作用） */
  function findFromElement(el) {
    const visible = (el && el.textContent) || '';
    const fiber = findFiber(el);
    if (!fiber) return { ok: false, reason: 'no_fiber' };

    const candidates = [];
    let cur = fiber;
    let depth = 0;
    while (cur && depth < MAX_FIBER_DEPTH && candidates.length < MAX_CANDIDATES) {
      let props = null;
      try {
        props = cur.memoizedProps;
      } catch (err) {
        props = null;
      }
      if (props && typeof props === 'object') collectCandidates(props, candidates);

      // 函数组件的数据也可能在 hooks 里（useState / useMemo 缓存），把 hook 链表上的值也翻一遍
      if (typeof cur.type === 'function') {
        try {
          let hook = cur.memoizedState;
          let h = 0;
          while (hook && typeof hook === 'object' && h < 16 && candidates.length < MAX_CANDIDATES) {
            if ('memoizedState' in hook) collectCandidates(hook.memoizedState, candidates);
            hook = hook.next;
            h += 1;
          }
        } catch (err) {
          /* hooks 读取失败不影响主链 */
        }
      }

      try {
        cur = cur.return;
      } catch (err) {
        cur = null;
      }
      depth += 1;
    }

    if (!candidates.length) return { ok: false, reason: 'no_tweet_prop', fiberDepth: depth };
    const best = chooseCandidate(candidates, visible);
    if (!best) return { ok: false, reason: 'no_choice' };
    return {
      ok: true,
      id: best.id,
      parent: best.parent || null,
      text: best.text,
      score: best.score,
      candidateCount: candidates.length,
      candidates: candidates.slice(0, 5).map((c) => ({
        id: c.id,
        text: (c.text || '').slice(0, 60),
        path: (c.path || '').slice(0, 80),
        depth: c.depth,
      })),
    };
  }

  function install() {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    window.addEventListener('message', function (ev) {
      if (ev.source !== window) return;
      const msg = ev.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.source !== MSG_CONTENT || msg.type !== 'ZR_FIBER_REQ') return;

      let res;
      try {
        const uid = String(msg.uid || '').replace(/"/g, '');
        const el = uid ? document.querySelector('[data-zr-uid="' + uid + '"]') : null;
        res = el ? findFromElement(el) : { ok: false, reason: 'no_element' };
      } catch (err) {
        res = { ok: false, reason: 'error', message: String((err && err.message) || err) };
      }

      window.postMessage(
        {
          source: MSG_PAGE,
          type: 'ZR_FIBER_RES',
          reqId: msg.reqId,
          ok: !!res.ok,
          statusId: res.ok ? res.id : null,
          parentId: (res.ok && res.parent) || null,
          score: res.score || 0,
          reason: res.reason || '',
          candidateCount: res.candidateCount || 0,
        },
        '*'
      );
    });
  }

  install();

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      asTweet,
      normalize,
      coreText,
      collectCandidates,
      scoreCandidate,
      chooseCandidate,
      findFromElement,
    };
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
