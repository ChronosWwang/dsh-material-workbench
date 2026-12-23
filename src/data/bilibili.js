/**
 * B 站综合热门适配器（纯 HTTP，无无头浏览器、无 WBI 签名）
 * ================================================================
 *
 * 直连公开综合热门榜单接口：
 *   GET https://api.bilibili.com/x/web-interface/ranking/v2?rid=0&type=all
 *
 * 注意事项（务必阅读）：
 * 1. 本模块只依赖全局 `fetch`（Node ≥ 18 / 浏览器均内置），不引入 axios、
 *    puppeteer、playwright 等任何额外网络/浏览器依赖，符合 16G 虚拟机预算。
 * 2. B 站公开接口默认不返回跨域响应头，浏览器侧 fetch 会被 CORS 拦截；
 *    本模块因此应在 Host 侧（非浏览器上下文）执行。若必须在浏览器侧调用，
 *    需要由 Host 提供代理或由视图层走 `host.call()` 调用 Host 能力。
 * 3. 未实现 WBI 签名（按产品要求）。`ranking/v2` 在多数网络环境下可无签名直连；
 *    若 B 站后续对该端点强制签名，响应会以 `code` 非 0 的 JSON 返回，本模块会
 *    以错误形式抛出，便于上层正常降级；此时请再评估是否引入 WBI 或官方开放平台。
 * 4. B 站接口结构可能随版本变化，解析逻辑一律容错处理（字段缺失不抛异常）。
 * 5. 单个素材解析失败会被过滤掉，不会中断整批返回。
 *
 * 接口契约（MaterialItem）：
 *   platform : 'bilibili'  （固定）
 *   title    : 清洗后的纯文本标题（去 HTML 标签）
 *   url      : 规范化的视频链接（优先 bvid）
 *   cover    : 封面图链接（// 前缀自动补 https:）
 *   hotScore : 数值，取 stat.view（播放量）
 *   author   : owner.name（昵称）
 *   publishTime : ISO 字符串（pubdate 秒级时间戳）
 *   tags     : 分区 tname（若有，否则 []）
 *   fetchedAt : 抓取时间（ISO 字符串）
 * ================================================================
 */

const BILIBILI_RANKING_URL =
  'https://api.bilibili.com/x/web-interface/ranking/v2';
const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const REFERER = 'https://www.bilibili.com/';
const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_LIMIT = 20;

/**
 * 抓取 B 站综合热门素材。
 *
 * @param {object} [options]
 * @param {number} [options.timeout=15000] 超时时间（毫秒），超时抛出明确错误
 * @param {number} [options.limit=20]       最多返回条数
 * @returns {Promise<Array<object>>} MaterialItem 数组（不足 limit 条时返回实际数量）
 * @throws  网络错误 / HTTP 非 2xx / B 站返回 code 非 0 / 请求超时
 */
export async function fetchBilibiliHot(options = {}) {
  const { timeout = DEFAULT_TIMEOUT_MS, limit = DEFAULT_LIMIT } = options || {};

  if (!Number.isFinite(timeout) || timeout <= 0) {
    throw new RangeError(`fetchBilibiliHot: timeout 必须是正数毫秒，收到 ${String(timeout)}`);
  }
  if (!Number.isFinite(limit) || limit <= 0) {
    throw new RangeError(`fetchBilibiliHot: limit 必须是正整数，收到 ${String(limit)}`);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);

  try {
    const url = `${BILIBILI_RANKING_URL}?rid=0&type=all`;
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
        `B站综合热门接口 HTTP ${response.status}: ${response.statusText || '请求失败'}`,
      );
    }

    const body = await response.json();

    // 综合热门接口 code === 0 表示成功；非 0 通常为风控/签名校验失败
    if (!body || body.code !== 0) {
      throw new Error(
        `B站综合热门接口返回错误 code=${body && body.code}: ${(body && body.message) || '未知错误'}`,
      );
    }

    const list = Array.isArray(body?.data?.list) ? body.data.list : [];
    const items = [];

    for (const raw of list) {
      const item = normalizeBilibiliItem(raw);
      if (item) items.push(item);
      if (items.length >= limit) break;
    }

    return items;
  } catch (error) {
    if (error && error.name === 'AbortError') {
      throw new Error(`B站综合热门请求超时（超过 ${timeout}ms），请稍后重试或调大 fetchTimeoutMs`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 将 B 站原始条目归一化为统一的 MaterialItem。
 * 标题缺失 / 链接缺失的条目返回 null（由调用方过滤）。
 */
function normalizeBilibiliItem(raw) {
  if (!raw || typeof raw !== 'object') return null;

  const bvid = typeof raw.bvid === 'string' && raw.bvid.trim() ? raw.bvid.trim() : '';
  const aid = raw.aid != null ? Number(raw.aid) : NaN;
  if (!bvid && !Number.isFinite(aid)) return null;

  const title = String(raw.title ?? '')
    .replace(/<[^>]*>/g, '') // 去 HTML 标签（部分接口标题含 <em>）
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim();
  if (!title) return null;

  const url = bvid
    ? `https://www.bilibili.com/video/${bvid}`
    : `https://www.bilibili.com/video/av${aid}`;

  const hotScore = Number(raw?.stat?.view);
  const publishTime = Number(raw.pubdate);

  return {
    platform: 'bilibili',
    title,
    url,
    cover: normalizeCover(raw.pic),
    hotScore: Number.isFinite(hotScore) ? hotScore : 0,
    author: typeof raw?.owner?.name === 'string' ? raw.owner.name.trim() : '',
    publishTime: Number.isFinite(publishTime) && publishTime > 0
      ? new Date(publishTime * 1000).toISOString()
      : '',
    tags: raw.tname ? [String(raw.tname)] : [],
    fetchedAt: new Date().toISOString(),
  };
}

/** 归一化封面链接：协议相对地址补 https；空值返回空串（占位图由视图层处理）。 */
function normalizeCover(pic) {
  if (!pic || typeof pic !== 'string') return '';
  const trimmed = pic.trim();
  if (trimmed.startsWith('//')) return `https:${trimmed}`;
  if (trimmed.startsWith('http://')) return `https://${trimmed.slice('http://'.length)}`;
  return trimmed;
}

export default fetchBilibiliHot;