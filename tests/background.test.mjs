/**
 * background.js 的单元测试：不依赖浏览器，用 Node 内置 test runner 运行：
 *   node --test tests/
 * 覆盖：响应规范化、主/备数据源切换、逐级回溯、缓存命中、异常与循环保护。
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

/* ---------- 内存版 chrome.storage.local 与 fetch 桩 ---------- */
const store = {};
globalThis.chrome = {
  storage: {
    local: {
      async get(keys) {
        if (keys === null) return { ...store };
        if (typeof keys === 'string') return keys in store ? { [keys]: store[keys] } : {};
        const out = {};
        for (const k of keys) if (k in store) out[k] = store[k];
        return out;
      },
      async set(obj) {
        Object.assign(store, obj);
      },
      async remove(keys) {
        for (const k of [].concat(keys)) delete store[k];
      },
    },
  },
};

/** fetchMock: (url) => { status, body } ；返回 null 表示抛出网络错误 */
let fetchMock = () => ({ status: 404, body: null });
let fetchCalls = [];
globalThis.fetch = async (url) => {
  fetchCalls.push(String(url));
  const r = fetchMock(String(url));
  if (!r) throw new TypeError('fetch failed');
  return {
    ok: r.status >= 200 && r.status < 300,
    status: r.status,
    async json() {
      return r.body;
    },
  };
};

const bg = require('../background.js');

function fxTweet(id, handle, text, parentId) {
  return {
    status: 200,
    body: {
      code: 200,
      tweet: {
        id,
        text,
        author: { screen_name: handle, name: handle.toUpperCase() },
        replying_to_status: parentId || null,
      },
    },
  };
}

function vxTweet(id, handle, text, parentId) {
  return {
    status: 200,
    body: {
      tweetID: id,
      user_screen_name: handle,
      user_name: handle.toUpperCase(),
      text,
      replyingToID: parentId || null,
      conversationID: parentId || id,
    },
  };
}

/** 用固定数据搭一个 fxtwitter 响应表 */
function useFixtures(table) {
  fetchMock = (url) => {
    const m = url.match(/api\.fxtwitter\.com\/status\/(\d+)/);
    if (m) return table[m[1]] || { status: 404, body: { code: 404 } };
    return { status: 404, body: null };
  };
}

beforeEach(() => {
  for (const k of Object.keys(store)) delete store[k];
  fetchCalls = [];
  fetchMock = () => ({ status: 404, body: null });
});

/* ---------- 规范化 ---------- */
test('fromFx / fromVx 能正确规范化字段并去除多余空白', () => {
  const a = bg.fromFx(fxTweet('11', 'itgoyo', '  hello   world \n', '10').body);
  assert.deepEqual(a, { id: '11', author: 'itgoyo', name: 'ITGOYO', text: 'hello world', parent: '10' });

  const b = bg.fromVx(vxTweet('11', 'itgoyo', 'hi', null).body);
  assert.equal(b.parent, null);
  assert.equal(b.author, 'itgoyo');

  assert.equal(bg.fromFx({ tweet: null }), null);
  assert.equal(bg.fromFx({}), null);
  assert.equal(bg.fromVx({}), null);
});

test('超长正文会被截断，避免撑爆缓存', () => {
  const node = bg.fromFx(fxTweet('12', 'a', 'x'.repeat(5000), null).body);
  assert.equal(node.text.length, 1200);
});

/* ---------- 回溯 ---------- */
test('回复 → 根帖：ancestors = [父帖]，complete = true', async () => {
  // 注意：19 位雪花 ID 必须用字符串 key，写成数字字面量会被 JS 精度截断
  useFixtures({
    '2136356845447225527': fxTweet('2136356845447225527', 'itgoyo', '@hezihao2027 是时候打开黄果了', '2136080451681050917'),
    '2136080451681050917': fxTweet('2136080451681050917', 'hezihao2027', '打开𝕏：中国要完蛋了', null),
  });
  const res = await bg.handleMessage({ type: 'ZR_RESOLVE', id: '2136356845447225527' });
  assert.equal(res.ok, true);
  assert.equal(res.complete, true);
  assert.equal(res.self.author, 'itgoyo');
  assert.equal(res.ancestors.length, 1);
  assert.equal(res.ancestors[0].id, '2136080451681050917');
  assert.equal(res.ancestors[0].author, 'hezihao2027');
});

test('多层回复链逐级向上回溯到根帖', async () => {
  useFixtures({
    103: fxTweet('103', 'c', '第三层', '102'),
    102: fxTweet('102', 'b', '第二层', '101'),
    101: fxTweet('101', 'a', '原帖', null),
  });
  const res = await bg.handleMessage({ type: 'ZR_RESOLVE', id: '103' });
  assert.equal(res.complete, true);
  assert.deepEqual(
    res.ancestors.map((n) => n.id),
    ['102', '101']
  );
});

test('根帖本身：ancestors 为空数组', async () => {
  useFixtures({ 200: fxTweet('200', 'root', '原帖', null) });
  const res = await bg.handleMessage({ type: 'ZR_RESOLVE', id: '200' });
  assert.equal(res.ok, true);
  assert.deepEqual(res.ancestors, []);
});

test('主数据源失败时自动降级到 vxtwitter', async () => {
  fetchMock = (url) => {
    if (url.includes('api.fxtwitter.com')) return { status: 502, body: null };
    if (url.includes('api.vxtwitter.com/status/301')) return vxTweet('301', 'child', '回复', '300');
    if (url.includes('api.vxtwitter.com/status/300')) return vxTweet('300', 'root', '原帖', null);
    return { status: 404, body: null };
  };
  const res = await bg.handleMessage({ type: 'ZR_RESOLVE', id: '301' });
  assert.equal(res.ok, true);
  assert.equal(res.ancestors.length, 1);
  assert.equal(res.ancestors[0].id, '300');
  assert.ok(fetchCalls.some((u) => u.includes('api.vxtwitter.com')));
});

test('推文不存在（404）返回 error = missing，且不落到备用源', async () => {
  fetchMock = () => ({ status: 404, body: null });
  const res = await bg.handleMessage({ type: 'ZR_RESOLVE', id: '999' });
  assert.deepEqual(res, { ok: false, error: 'missing' });
  assert.ok(fetchCalls.every((u) => u.includes('api.fxtwitter.com')));
});

test('两个数据源都网络失败返回 error = network', async () => {
  fetchMock = () => null;
  const res = await bg.handleMessage({ type: 'ZR_RESOLVE', id: '998' });
  assert.deepEqual(res, { ok: false, error: 'network' });
});

test('父帖缺失时保留已拿到的部分链并标记 complete = false', async () => {
  useFixtures({
    402: fxTweet('402', 'child', '回复', '401'),
    // 401 不存在
  });
  const res = await bg.handleMessage({ type: 'ZR_RESOLVE', id: '402' });
  assert.equal(res.ok, true);
  assert.equal(res.complete, false);
  assert.deepEqual(res.ancestors, []);
});

test('父帖 ID 成环时能停下，不会死循环', async () => {
  useFixtures({
    502: fxTweet('502', 'x', 'a', '501'),
    501: fxTweet('501', 'y', 'b', '502'),
  });
  const res = await bg.handleMessage({ type: 'ZR_RESOLVE', id: '502' });
  assert.equal(res.ok, true);
  assert.equal(res.complete, true);
  assert.deepEqual(
    res.ancestors.map((n) => n.id),
    ['501']
  );
});

test('缓存生效：第二次解析同一条推文不再发起网络请求', async () => {
  useFixtures({
    603: fxTweet('603', 'c', '回复', '602'),
    602: fxTweet('602', 'r', '原帖', null),
  });
  await bg.handleMessage({ type: 'ZR_RESOLVE', id: '603' });
  const callsAfterFirst = fetchCalls.length;
  assert.ok(callsAfterFirst >= 2);

  const res = await bg.handleMessage({ type: 'ZR_RESOLVE', id: '603' });
  assert.equal(res.ok, true);
  assert.equal(fetchCalls.length, callsAfterFirst, '命中缓存后不应再请求');
});

test('非法 id 被拒绝', async () => {
  assert.deepEqual(await bg.handleMessage({ type: 'ZR_RESOLVE', id: 'abc' }), { ok: false, error: 'bad_id' });
  assert.deepEqual(await bg.handleMessage({ type: 'ZR_RESOLVE', id: '' }), { ok: false, error: 'bad_id' });
  assert.equal(await bg.handleMessage({ type: 'NOPE' }), null);
});

test('缓存统计与清空只影响自己的 key', async () => {
  store.foreign = { keep: true };
  useFixtures({ 703: fxTweet('703', 'a', '原帖', null) });
  await bg.handleMessage({ type: 'ZR_RESOLVE', id: '703' });

  const stats = await bg.handleMessage({ type: 'ZR_CACHE_STATS' });
  assert.equal(stats.count, 1);
  assert.ok(stats.bytes > 0);

  const cleared = await bg.handleMessage({ type: 'ZR_CACHE_CLEAR' });
  assert.equal(cleared.removed, 1);
  assert.deepEqual(store.foreign, { keep: true });
});
