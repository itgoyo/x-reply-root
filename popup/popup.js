/**
 * X 原帖溯源 · popup
 * 读写 chrome.storage.sync（设置）与向 background 查询/清空解析缓存（chrome.storage.local）
 */
(() => {
  'use strict';

  const DEFAULTS = { enabled: true, target: 'root' };

  const $enabled = document.getElementById('enabled');
  const $radios = Array.from(document.querySelectorAll('input[name="target"]'));
  const $cacheStat = document.getElementById('cache-stat');
  const $clear = document.getElementById('clear-cache');
  const $version = document.getElementById('version');

  function formatBytes(bytes) {
    if (!bytes) return '0 KB';
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return Math.round(bytes / 1024) + ' KB';
    return (bytes / 1024 / 1024).toFixed(1) + ' MB';
  }

  /* ---------- 读取设置 ---------- */
  chrome.storage.sync.get(DEFAULTS, (res) => {
    const s = { ...DEFAULTS, ...res };
    $enabled.checked = s.enabled !== false;
    for (const r of $radios) r.checked = r.value === (s.target === 'parent' ? 'parent' : 'root');
  });

  /* ---------- 保存设置 ---------- */
  $enabled.addEventListener('change', () => {
    chrome.storage.sync.set({ enabled: $enabled.checked });
  });
  for (const r of $radios) {
    r.addEventListener('change', () => {
      if (r.checked) chrome.storage.sync.set({ target: r.value });
    });
  }

  /* ---------- 缓存统计 ---------- */
  function refreshStats() {
    chrome.runtime.sendMessage({ type: 'ZR_CACHE_STATS' }, (res) => {
      if (chrome.runtime.lastError || !res) {
        $cacheStat.textContent = '后台服务暂不可用';
        return;
      }
      if (!res.count) {
        $cacheStat.textContent = '暂无缓存 · 浏览 X 时自动积累';
      } else {
        $cacheStat.textContent = `${res.count} 条解析结果 · ${formatBytes(res.bytes)}`;
      }
    });
  }

  $clear.addEventListener('click', () => {
    $clear.disabled = true;
    chrome.runtime.sendMessage({ type: 'ZR_CACHE_CLEAR' }, (res) => {
      $clear.disabled = false;
      if (chrome.runtime.lastError) return;
      $cacheStat.textContent = res && res.removed ? `已清空 ${res.removed} 条` : '缓存本来就是空的';
      setTimeout(refreshStats, 1200);
    });
  });

  /* ---------- 版本号 ---------- */
  try {
    $version.textContent = 'v' + chrome.runtime.getManifest().version;
  } catch (err) {
    /* 忽略 */
  }

  refreshStats();
})();
