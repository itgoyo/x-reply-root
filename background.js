/**
 * X 原帖溯源 · background service worker
 *
 * 职责：
 *   1. 接收 content script 的请求 { type: 'ZR_RESOLVE', id }，从某条推文出发逐级向上回溯，找到直接父帖与根帖；
 *   2. 解析数据源：api.fxtwitter.com（主）→ api.vxtwitter.com（备），返回字段统一成同一结构；
 *   3. 结果写入 chrome.storage.local 缓存（TTL 12 小时），并做请求去重、过期清理；
 *   4. 给 popup 提供缓存统计 / 清空能力。
 *
 * 统一的节点结构：
 *   { id: '1234567890', author: 'screen_name', name: '显示名', text: '正文…', parent: '父帖 id 或 null' }
 *   失败标记：{ missing: true } 或 { error: true }
 */

const CACHE_PREFIX = 'zr:tweet:';
const CACHE_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_CACHE_ENTRIES = 800;
const MAX_CHAIN = 8; // 最多向上回溯 8 层，防止异常数据造成死循环
const FETCH_TIMEOUT_MS = 9000;
const MAX_TEXT_LEN = 1200;

const nodeInflight = new Map();
let cacheWrites = 0;

/* ------------------------------------------------------------------ */
/* 数据源                                                              */
/* ------------------------------------------------------------------ */

function cleanText(text) {
  return String(text || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_TEXT_LEN);
}

/** 把 fxtwitter 的响应整理成统一节点结构；不符合结构时返回 null */
function fromFx(json) {
  const t = json && json.tweet;
  if (!t || !t.id) return null;
  return {
    id: String(t.id),
    author: (t.author && t.author.screen_name) || '',
    name: (t.author && t.author.name) || '',
    text: cleanText(t.text),
    parent: t.replying_to_status ? String(t.replying_to_status) : null,
  };
}

/** 把 vxtwitter 的响应整理成统一节点结构；不符合结构时返回 null */
function fromVx(json) {
  if (!json || !json.tweetID) return null;
  return {
    id: String(json.tweetID),
    author: json.user_screen_name || '',
    name: json.user_name || '',
    text: cleanText(json.text),
    parent: json.replyingToID ? String(json.replyingToID) : null,
  };
}

async function fetchJson(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { Accept: 'application/json' },
      cache: 'no-store',
      credentials: 'omit',
    });
    if (!res.ok) return { status: res.status, data: null };
    return { status: res.status, data: await res.json() };
  } catch (err) {
    return { status: 0, data: null, error: err };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 依次尝试两个解析源。
 * 返回：节点对象 | { missing: true }（推文不存在/已删/不可见）| { error: true }（网络失败）
 */
async function fetchTweetRaw(id) {
  const encoded = encodeURIComponent(id);

  const fx = await fetchJson(`https://api.fxtwitter.com/status/${encoded}`);
  if (fx.status === 404) return { missing: true };
  const fxNode = fx.data ? fromFx(fx.data) : null;
  if (fxNode) return fxNode;

  const vx = await fetchJson(`https://api.vxtwitter.com/status/${encoded}`);
  if (vx.status === 404) return { missing: true };
  const vxNode = vx.data ? fromVx(vx.data) : null;
  if (vxNode) return vxNode;

  return { error: true };
}

/* ------------------------------------------------------------------ */
/* 缓存                                                                */
/* ------------------------------------------------------------------ */

async function cacheGet(id) {
  const key = CACHE_PREFIX + id;
  try {
    const store = await chrome.storage.local.get(key);
    const hit = store[key];
    if (hit && typeof hit.ts === 'number' && Date.now() - hit.ts < CACHE_TTL_MS && hit.data) {
      return hit.data;
    }
  } catch (err) {
    /* 缓存读失败不影响主流程 */
  }
  return null;
}

async function cacheSet(id, data) {
  const key = CACHE_PREFIX + id;
  try {
    await chrome.storage.local.set({ [key]: { ts: Date.now(), data } });
    cacheWrites += 1;
    if (cacheWrites % 20 === 0) await pruneCache();
  } catch (err) {
    /* 写入超配额等情况忽略，下次仍可重新解析 */
  }
}

/** 清掉过期条目；若仍超过上限，按时间从旧到新删除 */
async function pruneCache() {
  try {
    const all = await chrome.storage.local.get(null);
    const entries = Object.entries(all).filter(([k]) => k.startsWith(CACHE_PREFIX));
    const now = Date.now();
    const toRemove = [];
    const alive = [];
    for (const [key, val] of entries) {
      if (!val || typeof val.ts !== 'number' || now - val.ts > CACHE_TTL_MS) toRemove.push(key);
      else alive.push([key, val.ts]);
    }
    if (alive.length > MAX_CACHE_ENTRIES) {
      alive.sort((a, b) => a[1] - b[1]);
      for (const [key] of alive.slice(0, alive.length - MAX_CACHE_ENTRIES)) toRemove.push(key);
    }
    if (toRemove.length) await chrome.storage.local.remove(toRemove);
  } catch (err) {
    /* 忽略 */
  }
}

async function cacheStats() {
  try {
    const all = await chrome.storage.local.get(null);
    const now = Date.now();
    let count = 0;
    let bytes = 0;
    for (const [key, val] of Object.entries(all)) {
      if (!key.startsWith(CACHE_PREFIX)) continue;
      bytes += JSON.stringify(val).length;
      if (val && typeof val.ts === 'number' && now - val.ts < CACHE_TTL_MS) count += 1;
    }
    return { count, bytes };
  } catch (err) {
    return { count: 0, bytes: 0 };
  }
}

async function cacheClear() {
  try {
    const all = await chrome.storage.local.get(null);
    const keys = Object.keys(all).filter((k) => k.startsWith(CACHE_PREFIX));
    if (keys.length) await chrome.storage.local.remove(keys);
    return { removed: keys.length };
  } catch (err) {
    return { removed: 0 };
  }
}

/* ------------------------------------------------------------------ */
/* 回溯                                                                */
/* ------------------------------------------------------------------ */

/** 带缓存与并发去重的单节点解析 */
function getNode(id) {
  if (nodeInflight.has(id)) return nodeInflight.get(id);
  const p = (async () => {
    const cached = await cacheGet(id);
    if (cached) return cached;
    const data = await fetchTweetRaw(id);
    if (!data.error) await cacheSet(id, data);
    return data;
  })().finally(() => nodeInflight.delete(id));
  nodeInflight.set(id, p);
  return p;
}

/**
 * 从 startId 出发向上回溯。
 * 返回：
 *   { ok: true, complete: boolean, self: 节点, ancestors: [直接父帖, …, 根帖] }
 *   { ok: false, error: 'missing' | 'network' }
 *   ancestors 为空数组表示这条推文本身就是根帖。
 */
async function resolveChain(startId) {
  const self = await getNode(startId);
  if (self.error) return { ok: false, error: 'network' };
  if (self.missing) return { ok: false, error: 'missing' };

  const ancestors = [];
  const visited = new Set([startId]);
  let cur = self;
  let complete = true;

  while (ancestors.length < MAX_CHAIN) {
    const parentId = cur.parent;
    if (!parentId || visited.has(parentId)) break;
    const node = await getNode(parentId);
    if (node.error || node.missing) {
      complete = false;
      break;
    }
    visited.add(parentId);
    ancestors.push(node);
    cur = node;
  }

  return { ok: true, complete, self, ancestors };
}

/* ------------------------------------------------------------------ */
/* 消息入口                                                            */
/* ------------------------------------------------------------------ */

async function handleMessage(msg) {
  if (!msg || typeof msg !== 'object') return null;
  switch (msg.type) {
    case 'ZR_RESOLVE': {
      if (typeof msg.id !== 'string' || !/^\d{1,25}$/.test(msg.id)) return { ok: false, error: 'bad_id' };
      return resolveChain(msg.id);
    }
    case 'ZR_CACHE_STATS':
      return cacheStats();
    case 'ZR_CACHE_CLEAR':
      return cacheClear();
    case 'ZR_PING':
      return { ok: true };
    default:
      return null;
  }
}

if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    handleMessage(msg)
      .then((res) => sendResponse(res))
      .catch(() => sendResponse({ ok: false, error: 'internal' }));
    return true; // 保持异步通道
  });

  chrome.runtime.onInstalled.addListener(() => {
    pruneCache();
  });
  chrome.runtime.onStartup.addListener(() => {
    pruneCache();
  });
}

/* 供 Node 单元测试使用；在 Service Worker 中 module 未定义，不会执行 */
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { fromFx, fromVx, cleanText, resolveChain, handleMessage, CACHE_PREFIX };
}
