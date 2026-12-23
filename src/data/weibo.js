/**
 * 微博热搜适配器（纯 HTTP，无无头浏览器、无 WBI/签名）
 * ================================================================
 * 接口（需浏览器 UA + Referer，裸请求会 403）：
 *   GET https://weibo.com/ajax/side/hotSearch
 *   Headers: Referer: https://weibo.com/hot/search, X-Requested-With: XMLHttpRequest
 * 响应（2026-11 验证）：
 *   { ok: 1, data: { realtime: [{ word, word_scheme, num, rank, realpos, label_name, note }, ...] } }
 *   - word        热搜关键词
 *   - num         热度值（整数，可到千万级）
 *   - label_name  标签（如"热/沸"，可能为空串）
 *
 * 说明：此接口返回的是热搜条目（无封面图、无作者），因此 cover/author 留空；
 *       url 采用微博搜索页 s.weibo.com，可直接打开。
 * 接口契约（MaterialItem）：
 *   platform='weibo'；hotScore 取 num；tags 取 label_name（非空时）。
 * ================================================================
 */

const WEIBO_HOT_URL = 'https://weibo.com/ajax/side/hotSearch';
const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const REFERER = 'https://weibo.com/hot/search';
const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_LIMIT = 20;

/**
 * 抓取微博热搜条目。
 * @param {object} [options]
 * @param {number} [options.timeout=15000] 毫秒
 * @param {number} [options.limit=20]
 */
export async function fetchWeiboHot(options = {}) {
  const { timeout = DEFAULT_TIMEOUT_MS, limit = DEFAULT_LIMIT } = options || {};

  if (!Number.isFinite(timeout) || timeout <= 0) {
    throw new RangeError(`fetchWeiboHot: timeout 必须是正数毫秒，收到 ${String(timeout)}`);
  }
  if (!Number.isFinite(limit) || limit <= 0) {
    throw new RangeError(`fetchWeiboHot: limit 必须是正整数，收到 ${String(limit)}`);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);

  try {
    const response = await fetch(WEIBO_HOT_URL, {
      method: 'GET',
      headers: {
        'User-Agent': BROWSER_UA,
        Referer: REFERER,
        'X-Requested-With': 'XMLHttpRequest',
        Accept: 'application/json, text/plain, */*',
      },
      signal: controller.signal,
    });

    if (!response.ok) {
      throw new Error(
        `微博热搜接口 HTTP ${response.status}: ${response.statusText || '请求失败'}`,
      );
    }

    const body = await response.json();

    // ok === 1 表示成功；非 1 通常为风控 / 未过 Referer 校验
    if (!body || body.ok !== 1) {
      throw new Error(
        `微博热搜接口返回错误 ok=${body && body.ok}: ${(body && body.msg) || '未知错误'}`,
      );
    }

    const list = Array.isArray(body?.data?.realtime) ? body.data.realtime : [];
    const items = [];

    for (const raw of list) {
      const item = normalizeWeiboItem(raw);
      if (item) items.push(item);
      if (items.length >= limit) break;
    }

    return items;
  } catch (error) {
    if (error && error.name === 'AbortError') {
      throw new Error(`微博热搜请求超时（超过 ${timeout}ms），请稍后重试或调大 fetchTimeoutMs`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** 将微博原始条目归一化为 MaterialItem；标题缺失返回 null（由调用方过滤）。 */
function normalizeWeiboItem(raw) {
  if (!raw || typeof raw !== 'object') return null;

  const word = String(raw.word ?? '').trim();
  const scheme = String(raw.word_scheme ?? '').trim();
  if (!word) return null;

  const searchWord = scheme || word;
  const url = `https://s.weibo.com/weibo?q=${encodeURIComponent(searchWord)}`;

  const hotScore = Number(raw.num);
  const label = typeof raw.label_name === 'string' ? raw.label_name.trim() : '';

  return {
    platform: 'weibo',
    title: word,
    url,
    cover: '', // 微博热搜接口不提供封面
    hotScore: Number.isFinite(hotScore) ? hotScore : 0,
    author: '',
    publishTime: '',
    tags: label ? [label] : [],
    fetchedAt: new Date().toISOString(),
  };
}

export default fetchWeiboHot;