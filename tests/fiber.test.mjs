/**
 * fiber.js 的单元测试（不依赖浏览器）：
 *   node --test tests/fiber.test.mjs
 * 覆盖：两种推文数据结构规范化、props 深度收集（环/上限保护）、
 *       可见文字匹配挑候选、沿 fiber.return 向上读取真实形态的组件树。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const fiberLib = require('../fiber.js');

const REPLY_ID = '2136356845447225527';
const ROOT_ID = '2136080451681050917';

test('asTweet：twitter 内部实体结构', () => {
  const t = fiberLib.asTweet({
    id_str: REPLY_ID,
    full_text: '@hezihao2027  是时候打开黄果了\n',
    in_reply_to_status_id_str: ROOT_ID,
    favorite_count: 68,
  });
  assert.deepEqual(t, {
    id: REPLY_ID,
    text: '@hezihao2027 是时候打开黄果了',
    parent: ROOT_ID,
  });
});

test('asTweet：GraphQL rest_id + legacy 结构', () => {
  const t = fiberLib.asTweet({
    __typename: 'Tweet',
    rest_id: ROOT_ID,
    legacy: {
      id_str: ROOT_ID,
      full_text: '打开𝕏：中国要完蛋了',
      in_reply_to_status_id_str: null,
    },
  });
  assert.deepEqual(t, { id: ROOT_ID, text: '打开𝕏：中国要完蛋了', parent: null });
});

test('asTweet：用户对象即使有 id_str 也不当成推文', () => {
  assert.equal(
    fiberLib.asTweet({ id_str: '1234567890', screen_name: 'itgoyo', name: '小田切让' }),
    null
  );
  assert.equal(fiberLib.asTweet({ rest_id: '1234567890', legacy: { description: 'hi' } }), null);
});

test('collectCandidates：深挖 props 找到推文，跳过 children/React 指针，且能处理循环引用', () => {
  const tweet = {
    id_str: REPLY_ID,
    full_text: '是时候打开黄果了',
    user: { id_str: '10001', screen_name: 'itgoyo' },
  };
  const props = {
    notification: { id: 'n1', message: 'hi', tweet },
    children: [tweet], // 与 tweet 同 id，且 children 应被跳过
    onSomething: () => {},
  };
  props.self = props; // 循环引用
  props.notification.owner = props; // 循环引用
  const out = fiberLib.collectCandidates(props);
  assert.equal(out.length, 1);
  assert.equal(out[0].id, REPLY_ID);
  assert.equal(out[0].text, '是时候打开黄果了');
  assert.equal(out[0].parent, null);
});

test('collectCandidates：兼容 rest_id 嵌套在 tweet_results.result 里', () => {
  const props = {
    notification: {
      tweet_results: {
        result: { rest_id: ROOT_ID, legacy: { full_text: 'root text', in_reply_to_status_id_str: null } },
      },
    },
  };
  const out = fiberLib.collectCandidates(props);
  assert.equal(out.length, 1);
  assert.equal(out[0].id, ROOT_ID);
  assert.equal(out[0].text, 'root text');
});

test('chooseCandidate：按通知可见文字挑中被喜欢的那条回复，而不是同 props 里的其他推文', () => {
  const reply = { id: REPLY_ID, text: '@hezihao2027 是时候打开黄果了', parent: ROOT_ID, depth: 3 };
  const root = { id: ROOT_ID, text: '打开𝕏：中国要完蛋了 打开抖音：美国要完蛋了', parent: null, depth: 4 };
  const decoy = { id: '2136000000000000001', text: '一条无关的推文', parent: null, depth: 1 };
  const best = fiberLib.chooseCandidate([decoy, root, reply], '雾枝 和另外 62 人喜欢了你的回复 · 12分钟 是时候打开黄果了');
  assert.equal(best.id, REPLY_ID);
  assert.ok(best.score >= 100);
});

test('chooseCandidate：只有一条候选时即使文字对不上也选它；空数组返回 null', () => {
  const only = { id: ROOT_ID, text: '别的文字', parent: null, depth: 2 };
  assert.equal(fiberLib.chooseCandidate([only], '雾枝 喜欢了你的帖子').id, ROOT_ID);
  assert.equal(fiberLib.chooseCandidate([], 'anything'), null);
  assert.equal(fiberLib.chooseCandidate(null, 'anything'), null);
});

test('coreText：去掉开头多个 @提及', () => {
  assert.equal(fiberLib.coreText('@a @b 你好  世界'), '你好 世界');
  assert.equal(fiberLib.coreText('@only'), '@only');
});

test('findFromElement：沿 fiber.return 向上 4 层在组件 props 里拿到推文 id', () => {
  const el = {
    textContent: '雾枝 和另外 62 人喜欢了你的回复 · 12分钟 是时候打开黄果了',
    querySelectorAll: () => [],
  };
  const rootFiber = { type: 'div', memoizedProps: { children: [] }, return: null };
  const compFiber = {
    type: 'Notification',
    memoizedProps: {
      notification: {
        tweet: {
          id_str: REPLY_ID,
          full_text: '@hezihao2027 是时候打开黄果了',
          in_reply_to_status_id_str: ROOT_ID,
        },
      },
    },
    return: rootFiber,
  };
  const leafFiber = { type: 'span', memoizedProps: { children: 'x' }, return: compFiber };
  Object.defineProperty(el, '__reactFiber$test', { value: leafFiber, configurable: true });

  const res = fiberLib.findFromElement(el);
  assert.equal(res.ok, true);
  assert.equal(res.id, REPLY_ID);
  assert.equal(res.parent, ROOT_ID);
  assert.equal(res.candidateCount, 1);
});

test('findFromElement：通知行自身无 fiber 时，改用后代元素上的 fiber', () => {
  const inner = {
    textContent: '',
    querySelectorAll: () => [],
  };
  const compFiber = {
    type: 'Notification',
    memoizedProps: { tweet: { id_str: ROOT_ID, full_text: 'root text' } },
    return: null,
  };
  Object.defineProperty(inner, '__reactFiber$inner', { value: { memoizedProps: {}, return: compFiber }, configurable: true });
  const outer = { textContent: 'root text', querySelectorAll: () => [inner] };
  const res = fiberLib.findFromElement(outer);
  assert.equal(res.ok, true);
  assert.equal(res.id, ROOT_ID);
});

test('findFromElement：没有 fiber / 没有推文 props 时安静地返回失败原因', () => {
  assert.deepEqual(fiberLib.findFromElement({ textContent: 'x', querySelectorAll: () => [] }), {
    ok: false,
    reason: 'no_fiber',
  });

  const el = { textContent: '某人 关注了你', querySelectorAll: () => [] };
  Object.defineProperty(el, '__reactFiber$test', {
    value: { type: 'Follow', memoizedProps: { user: { id_str: '1234567890', screen_name: 'a' } }, return: null },
    configurable: true,
  });
  const res = fiberLib.findFromElement(el);
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'no_tweet_prop');
});

test('findFromElement：函数组件把推文数据放在 hooks（memoizedState 链表）里也能找到', () => {
  const el = { textContent: '雾枝 喜欢了你的帖子 · 打开𝕏：中国要完蛋了…', querySelectorAll: () => [] };
  const hook2 = { memoizedState: null, next: null };
  const hook1 = {
    memoizedState: {
      notification: {
        tweet: { id_str: ROOT_ID, full_text: '打开𝕏：中国要完蛋了 打开抖音：美国要完蛋了', in_reply_to_status_id_str: null },
      },
    },
    next: hook2,
  };
  const comp = { type: function Notification() {}, memoizedProps: {}, memoizedState: hook1, return: null };
  Object.defineProperty(el, '__reactFiber$hook', { value: { memoizedProps: {}, return: comp }, configurable: true });
  const res = fiberLib.findFromElement(el);
  assert.equal(res.ok, true);
  assert.equal(res.id, ROOT_ID);
});
