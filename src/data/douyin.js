/**
 * 抖音热榜适配器（纯 HTTP，无无头浏览器、无签名）
 * ================================================================
 * 接口（需浏览器 UA + Referer；2026-11 实测可用）：
 *   GET https://www.douyin.com/aweme/v1/web/hot/search/list/?device_platform=webapp&aid=1128&count=50
 *   Headers: Referer: https://www.douyin.com/
 * 响应（2026-11 验证）：
 *   { status_code: 0, data: { word_list: [{ word, hot_value, group_id, sentence_id }, ...] } }
 *   - word       热搜关键词
 *   - hot_value  热度值（整数，可到千万级）
 *   - group_id   话题组 id（用于拼搜索链接时可选）
 *
 * 说明：此接口返回热搜条目（无封面图、无作者），cover/author 留空；
 *       url 采用抖音搜索页 www.douyin.com/search/<词>。
 * 接口契约（MaterialItem）：
 *   platform='douyin'；hotScore 取 hot_value。
 * ================================================================
 */

const DOUYIN_HOT_URL = 'https://www.douyin.com/aweme/v1/web/hot/search/list/';
const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const REFERER = 'https://www.douyin.com/';
const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_LIMIT = 20;

/**
 * 抓取抖音热榜条目。
 * @param {object} [options]
 * @param {number} [options.timeout=15000] 毫秒
 * @param {number} [options.limit=20]
 */
export async function fetchDouyinHot(options = {}) {
  const { timeout = DEFAULT_TIMEOUT_MS, limit = DEFAULT_LIMIT } = options || {};

  if (!Number.isFinite(timeout) || timeout <= 0) {
    throw new RangeError(`fetchDouyinHot: timeout 必须是正数毫秒，收到 ${String(timeout)}`);
  }
  if (!Number.isFinite(limit) || limit <= 0) {
    throw new RangeError(`fetchDouyinHot: limit 必须是正整数，收到 ${String(limit)}`);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);

  try {
    const url = `${DOUYIN_HOT_URL}?device_platform=webapp&aid=1128&count=${Math.min(limit, 50)}`;
    const response = await fetch(url, {
      method: 'GET',
      headers: {
        'User-Agent': BROWSER_UA,
        Referer: REFERER,
        Accept: 'application/json, text/plain, */*',
      },
      signal: controller.signal,
    });

    if (!response.ok) {
      throw new Error(
        `抖音热榜接口 HTTP ${response.status}: ${response.statusText || '请求失败'}`,
      );
    }

    const body = await response.json();

    // status_code === 0 表示成功；非 0 通常为参数/风控错误
    if (!body || body.status_code !== 0) {
      throw new Error(
        `抖音热榜接口返回错误 status_code=${body && body.status_code}: ${(body && body.status_msg) || '未知错误'}`,
      );
    }

    const list = Array.isArray(body?.data?.word_list) ? body.data.word_list : [];
    const items = [];

    for (const raw of list) {
      const item = normalizeDouyinItem(raw);
      if (item) items.push(item);
      if (items.length >= limit) break;
    }

    return items;
  } catch (error) {
    if (error && error.name === 'AbortError') {
      throw new Error(`抖音热榜请求超时（超过 ${timeout}ms），请稍后重试或调大 fetchTimeoutMs`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** 将抖音原始条目归一化为 MaterialItem；标题缺失返回 null（由调用方过滤）。 */
function normalizeDouyinItem(raw) {
  if (!raw || typeof raw !== 'object') return null;

  const word = String(raw.word ?? '').trim();
  if (!word) return null;

  const url = `https://www.douyin.com/search/${encodeURIComponent(word)}`;
  const hotScore = Number(raw.hot_value);

  return {
    platform: 'douyin',
    title: word,
    url,
    cover: '', // 抖音热榜接口不提供封面
    hotScore: Number.isFinite(hotScore) ? hotScore : 0,
    author: '',
    publishTime: '',
    tags: [],
    fetchedAt: new Date().toISOString(),
  };
}

export default fetchDouyinHot;