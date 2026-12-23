/**
 * 实时热点新闻适配器（头条 / 百度 / 微博）+ 封面图下载与竖屏合成
 * ================================================================
 * 数据源（2026-11 逐一实测可用，纯 HTTP，无无头浏览器）：
 *   今日头条热榜   GET https://www.toutiao.com/hot-event/hot-board/?origin=toutiao_pc
 *                  Headers: Referer: https://www.toutiao.com/
 *                  响应 { status, data: [ { Title, Label, HotValue, Url, Image:{url,...} } ] }，50 条
 *   百度实时热搜   GET https://top.baidu.com/api/board?platform=pc&tab=realtime
 *                  Headers: Referer: https://top.baidu.com/
 *                  响应 { success, data: { cards:[ { content: [ { word, url, img, hotScore } ] } ] } }，50 条
 *   微博热搜       GET https://weibo.com/ajax/side/hotSearch
 *                  Headers: Referer: https://weibo.com/hot/search, X-Requested-With: XMLHttpRequest
 *                  响应 { ok:1, data:{ realtime:[ { word, num, rank, label_name } ] } }，51 条
 *
 * 搜索策略（重要）：
 *   三个平台的公开搜索 API 均不可用（头条 api/search/content count=0；
 *   百度 www.baidu.com/s 302；微博 s.weibo.com / m.weibo.cn 302 且需要 cookie），
 *   因此统一采用「全站热榜抓取 + 本地字符串匹配过滤」：
 *   - keyword 非空时：仅保留标题包含关键词的条目（不区分大小写）
 *   - keyword 为空时：返回全站热榜
 *   若后续平台开放搜索 API，可在各抓取函数内替换，fetchNews 契约不变。
 *
 * 图片处理：
 *   - 下载封面图到共享目录（优先）：
 *       \\vmware-host\Shared Folders\DSH_Shared\News_Images\
 *   - 文件名：news-1.jpg、news-2.jpg ... 与列表顺序一一对应；
 *     每次抓取前先清空旧图（只删图片扩展名，不碰其他文件）
 *   - 使用 sharp（从 DSH 安装目录解析）：
 *     原图够大 → cover 居中裁剪；原图过小 → 模糊背景 + 居中原图（不强放大）
 *   - 微博/百度热搜无真实封面（微博实测无图字段；百度 img 为低熵占位图），
 *     微博直接输出 cover=''；百度下载其 img（占位但有图）
 * ================================================================
 */

import { createRequire } from 'node:module';
import { mkdir, writeFile, readdir, unlink } from 'node:fs/promises';
import path from 'node:path';

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const DEFAULT_TIMEOUT_MS = 20000;
const DEFAULT_LIMIT = 20;

const TOUTIAO_HOT_URL = 'https://www.toutiao.com/hot-event/hot-board/?origin=toutiao_pc';
const BAIDU_HOT_URL = 'https://top.baidu.com/api/board?platform=pc&tab=realtime';
const WEIBO_HOT_URL = 'https://weibo.com/ajax/side/hotSearch';

export const SHARED_IMAGE_DIR =
  process.env.NEWS_IMAGE_DIR || '\\\\vmware-host\\Shared Folders\\DSH_Shared\\News_Images';

export const NEWS_SOURCES = ['toutiao', 'baidu', 'weibo'];
export const NEWS_SOURCE_LABELS = { toutiao: '今日头条', baidu: '百度热搜', weibo: '微博热搜' };

function fallbackDir() {
  const home = process.env.DSH_HOME || path.join(process.env.USERPROFILE || '.', '.dsh');
  return path.join(home, 'DSH_Video_Assets', 'News_Images');
}

// ---------- sharp 解析（从 DSH 安装目录惰性解析） ----------
let sharpPromise;
export function loadSharp() {
  if (sharpPromise) return sharpPromise;
  sharpPromise = (async () => {
    try {
      return (await import('sharp')).default;
    } catch { /* fall through */ }
    for (const root of dshAsarCandidates()) {
      try {
        const anchor = path.join(root, 'node_modules', '@deepseek-ai', 'dsh', 'package.json');
        const req = createRequire(anchor);
        return req('sharp');
      } catch (error) {
        try { console.error('[material-workbench] sharp 加载失败 @ ' + root + ': ' + (error && error.message)); } catch { /* ignore */ }
      }
    }
    return null;
  })();
  return sharpPromise;
}

function dshAsarCandidates() {
  const out = [];
  if (process.env.DSH_INSTALL_DIR) out.push(process.env.DSH_INSTALL_DIR);
  try {
    const exe = process.execPath || '';
    if (exe) out.push(path.join(path.dirname(exe), 'resources', 'app.asar'));
  } catch { /* ignore */ }
  out.push('C:/Users/Administrator/AppData/Local/Programs/DSH NEXT/resources/app.asar');
  return out;
}

// ---------- 清空旧图（只删图片扩展名） ----------
async function clearNewsImages() {
  const dirs = [SHARED_IMAGE_DIR, fallbackDir()];
  for (const dir of dirs) {
    try {
      const entries = await readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        if (!/\.(jpe?g|png|webp|gif)$/i.test(entry.name)) continue;
        try {
          await unlink(path.join(dir, entry.name));
        } catch (e) {
        }
      }
    } catch (e) {
    }
  }
}

// ---------- 微博图文搜索（微博自身生态补图） ----------
const MOBILE_UA =
  'Mozilla/5.0 (Linux; Android 13; SM-G991B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36';

/**
 * 用微博移动端搜索 API 查找图文微博，返回第一张高清原图 URL。
 * 容器 ID 格式：100103type=1&q=<关键词>（综合搜索）。
 * 从返回 JSON 中递归提取 pics 数组，优先取 large 尺寸，其次 thumbnail_pic。
 * 找不到图片或接口报错返回 null。
 */
async function searchWeiboImages(query, timeout = 5000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const q = encodeURIComponent(query);
    const url = `https://m.weibo.cn/api/container/getIndex?containerid=100103type%3D1%26q%3D${q}&page_type=searchall`;
    const response = await fetch(url, {
      method: 'GET',
      headers: {
        'User-Agent': MOBILE_UA,
        Referer: 'https://m.weibo.cn/',
        'X-Requested-With': 'XMLHttpRequest',
        Accept: 'application/json',
        'MWeibo-P22': '1',
      },
      signal: controller.signal,
    });
    if (!response.ok) {
      console.error('[material-workbench] 微博搜索 HTTP', response.status);
      return null;
    }
    const body = await response.json();
    if (!body || body.ok !== 1) return null;

    const candidates = [];
    collectPics(body, candidates);
    for (const picUrl of candidates) {
      const absolute = absolutizeWeiboPicUrl(picUrl);
      if (absolute) return absolute;
    }
    return null;
  } catch (error) {
    console.error('[material-workbench] 微博搜索异常:', error && error.message);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** 递归收集所有 pics[] 数组里的 URL（优先 large → original → thumbnail） */
function collectPics(node, out) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const v of node) collectPics(v, out);
    return;
  }
  // 直接 pics 数组：卡片或微博正文的图片
  const pics = node.pics;
  if (Array.isArray(pics)) {
    for (const p of pics) {
      if (p && typeof p === 'object') {
        // large > original > thumbnail > url
        const url = (p.large && p.large.url)
          || (p.original && p.original.url)
          || (p.thumbnail && p.thumbnail.url)
          || p.url
          || (typeof p === 'string' ? p : '');
        if (url) out.push(url);
      } else if (typeof p === 'string') {
        out.push(p);
      }
    }
  }
  // 常见图片字段（有些卡片直接带 image/pic）
  const imgFields = ['image', 'pic', 'cover', 'img', 'large_image', 'thumb'];
  for (const f of imgFields) {
    const v = node[f];
    if (typeof v === 'string' && /^https?:\/\//i.test(v)) out.push(v);
  }
  // 递归所有子对象
  for (const key of Object.keys(node)) {
    if (key === 'pics') continue; // 已经处理过
    const val = node[key];
    if (val && typeof val === 'object') collectPics(val, out);
  }
}

/** 微博图片多是 //sinaimg.cn/... 协议相对 URL，补 https: */
function absolutizeWeiboPicUrl(url) {
  if (!url || typeof url !== 'string') return null;
  const trimmed = url.trim();
  if (trimmed.startsWith('//')) return 'https:' + trimmed;
  if (trimmed.startsWith('http://')) return trimmed;
  if (trimmed.startsWith('https://')) return trimmed;
  return null;
}

// ---------- 头条：文章页 og:image 提取（现场照片/人物特写） ----------

/** 把 toutiao 文章 URL 转成移动端 SSR 页地址（该页带 og:image）。
 *  仅处理 /article/<id>；/trending/<id> 是聚合页，移动端无对应页（404），返回 null。 */
function toutiaoMobileUrl(url) {
  try {
    const u = new URL(url);
    if (!/(^|\.)toutiao\.com$/i.test(u.hostname)) return null;
    const m = u.pathname.match(/^\/article\/(\d+)/);
    if (!m) return null;
    return `https://m.toutiao.com/article/${m[1]}/`;
  } catch {
    return null;
  }
}

/**
 * 抓取头条移动端文章页（SSR），提取 og:image —— 通常是文章首图/现场照片，
 * 走 ~tplv-tt-large.image 大图模板，比热榜 960×540 缩略图更清晰。
 * 失败返回 null（调用方回退用当前热榜缩略图）。
 */
async function extractToutiaoArticleImage(url, timeout = 8000) {
  const mobileUrl = toutiaoMobileUrl(url);
  if (!mobileUrl) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(mobileUrl, {
      method: 'GET',
      headers: {
        'User-Agent': MOBILE_UA,
        Referer: 'https://m.toutiao.com/',
        Accept: 'text/html',
      },
      signal: controller.signal,
    });
    if (!response.ok) {
      console.error('[material-workbench] 头条文章页 HTTP', response.status);
      return null;
    }
    const html = await response.text();
    const m = html.match(/property=["']og:image["'][^>]+content=["']([^"']+)["']/i)
      || html.match(/content=["']([^"']+)["'][^>]+property=["']og:image["']/i);
    if (!m) return null;
    const ogUrl = m[1].replace(/&amp;/g, '&').trim();
    if (!/^https?:\/\//i.test(ogUrl)) return null;
    return ogUrl;
  } catch (error) {
    console.error('[material-workbench] 头条文章页提取失败:', error && error.message);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 下载封面图并合成 1080x1920。
 * @param {string} imageUrl
 * @param {number} timeout
 * @param {number} index 序号（1 起）
 * @param {string} [referer='https://www.toutiao.com/'] 来源页面，用于绕过防盗链
 */
export async function downloadAndCrop(imageUrl, timeout = DEFAULT_TIMEOUT_MS, index = 1, referer = 'https://www.toutiao.com/') {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(imageUrl, {
      headers: { 'User-Agent': BROWSER_UA, Referer: referer },
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`图片下载 HTTP ${response.status}`);
    const arrayBuf = await response.arrayBuffer();

    let buffer = Buffer.from(arrayBuf);
    const sharp = await loadSharp();
    const W = 1080, H = 1920;
    let width = 0, height = 0;

    if (sharp) {
      try {
        const meta = await sharp(buffer).metadata();
        const srcW = meta.width || 0;
        const srcH = meta.height || 0;

        if (srcW >= W && srcH >= H) {
          buffer = await sharp(buffer)
            .flatten({ background: { r: 255, g: 255, b: 255 } })
            .resize(W, H, { fit: 'cover', position: 'center' })
            .jpeg({ quality: 90 })
            .toBuffer();
        } else {
          const bg = await sharp(buffer)
            .flatten({ background: { r: 255, g: 255, b: 255 } })
            .resize(W, H, { fit: 'cover' })
            .blur(25)
            .jpeg({ quality: 85 })
            .toBuffer();
          const fg = await sharp(buffer)
            .flatten({ background: { r: 255, g: 255, b: 255 } })
            .resize({
              width: Math.min(srcW, W - 64),
              height: Math.min(srcH, H - 64),
              fit: 'inside',
              withoutEnlargement: true,
            })
            .jpeg({ quality: 95 })
            .toBuffer();
          buffer = await sharp(bg)
            .composite([{ input: fg, gravity: 'center' }])
            .jpeg({ quality: 90 })
            .toBuffer();
        }
        width = W; height = H;
      } catch {
        width = 0; height = 0;
      }
    }

    const head = buffer.slice(0, 8).toString('hex');
    const isJpeg = head.startsWith('ffd8ff');
    const isPng = head.startsWith('89504e47');
    if (!isJpeg && !isPng) {
      throw new Error(`下载的文件不是有效图片（头部: ${head}），可能是 HTML 错误页面`);
    }

    const fileName = `news-${index}.jpg`;
    const dirs = [SHARED_IMAGE_DIR, fallbackDir()];
    for (const dir of dirs) {
      try {
        await mkdir(dir, { recursive: true });
        const filePath = path.join(dir, fileName);
        await writeFile(filePath, buffer);
        return {
          localPath: filePath,
          urlPath: `/material-workbench/news-image?file=${encodeURIComponent(fileName)}`,
          bytes: buffer.length,
          width, height,
        };
      } catch { /* 尝试下一个目录 */ }
    }
    throw new Error('共享目录与回退目录均不可写');
  } catch (error) {
    if (error && error.name === 'AbortError') throw new Error('图片下载超时');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

// ---------- 共用：关键字本地过滤 ----------
function matchesKeyword(title, keyword) {
  if (!keyword) return true;
  return String(title).toLowerCase().includes(String(keyword).trim().toLowerCase());
}

// ---------- 今日头条 ----------
function normalizeToutiaoItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const title = String(raw.Title ?? '').trim();
  const url = String(raw.Url ?? '').trim();
  if (!title || !url) return null;
  const hotScore = Number(raw.HotValue);
  const label = typeof raw.Label === 'string' ? raw.Label.trim() : '';
  const cover = raw.Image && typeof raw.Image.url === 'string' ? raw.Image.url : '';
  return {
    platform: 'news',
    title,
    url,
    cover,
    hotScore: Number.isFinite(hotScore) ? hotScore : 0,
    author: '今日头条',
    publishTime: '',
    tags: label ? [label] : [],
    fetchedAt: new Date().toISOString(),
  };
}

async function fetchToutiaoRaw(timeout) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(TOUTIAO_HOT_URL, {
      method: 'GET',
      headers: { 'User-Agent': BROWSER_UA, Referer: 'https://www.toutiao.com/', Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`头条热榜 HTTP ${response.status}: ${response.statusText || '请求失败'}`);
    const body = await response.json();
    if (!body || !Array.isArray(body.data)) {
      throw new Error(`头条热榜结构异常（status=${body && body.status}）`);
    }
    return body.data;
  } catch (error) {
    if (error && error.name === 'AbortError') throw new Error(`头条热榜请求超时（>${timeout}ms）`);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

// ---------- 百度 ----------
function normalizeBaiduItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const word = String(raw.word ?? '').trim();
  const url = String(raw.url ?? '').trim();
  if (!word || !url) return null;
  const hotScore = Number(raw.hotScore);
  return {
    platform: 'news',
    title: word,
    url,
    cover: typeof raw.img === 'string' ? raw.img.trim() : '',
    hotScore: Number.isFinite(hotScore) ? hotScore : 0,
    author: '百度热搜',
    publishTime: '',
    tags: [],
    fetchedAt: new Date().toISOString(),
    newsDesc: String(raw.desc ?? '').trim(),
  };
}

async function fetchBaiduRaw(timeout) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(BAIDU_HOT_URL, {
      method: 'GET',
      headers: { 'User-Agent': BROWSER_UA, Referer: 'https://top.baidu.com/', Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`百度热搜 HTTP ${response.status}: ${response.statusText || '请求失败'}`);
    const body = await response.json();
    if (!body || body.success === false) {
      throw new Error(`百度热搜接口返回错误 success=${body && body.success}`);
    }
    const cards = body?.data?.cards;
    if (!Array.isArray(cards)) return [];
    const rawItems = [];
    for (const card of cards) {
      const content = card && card.content;
      if (Array.isArray(content)) rawItems.push(...content);
    }
    return rawItems;
  } catch (error) {
    if (error && error.name === 'AbortError') throw new Error(`百度热搜请求超时（>${timeout}ms）`);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

// ---------- 微博 ----------
function normalizeWeiboItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const word = String(raw.word ?? '').trim();
  if (!word) return null;
  const url = `https://s.weibo.com/weibo?q=${encodeURIComponent('#' + word + '#')}`;
  const hotScore = Number(raw.num);
  const label = typeof raw.label_name === 'string' ? raw.label_name.trim() : '';
  return {
    platform: 'news',
    title: word,
    url,
    cover: '', // 微博热搜接口不返回封面
    hotScore: Number.isFinite(hotScore) ? hotScore : 0,
    author: '微博热搜',
    publishTime: '',
    tags: label ? [label] : [],
    fetchedAt: new Date().toISOString(),
  };
}

async function fetchWeiboRaw(timeout) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(WEIBO_HOT_URL, {
      method: 'GET',
      headers: {
        'User-Agent': BROWSER_UA,
        Referer: 'https://weibo.com/hot/search',
        'X-Requested-With': 'XMLHttpRequest',
        Accept: 'application/json',
      },
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`微博热搜 HTTP ${response.status}: ${response.statusText || '请求失败'}`);
    const body = await response.json();
    if (!body || body.ok !== 1) {
      throw new Error(`微博热搜接口返回错误 ok=${body && body.ok}`);
    }
    return Array.isArray(body?.data?.realtime) ? body.data.realtime : [];
  } catch (error) {
    if (error && error.name === 'AbortError') throw new Error(`微博热搜请求超时（>${timeout}ms）`);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

const SOURCE_ADAPTERS = {
  toutiao: { raw: fetchToutiaoRaw, normalize: normalizeToutiaoItem },
  baidu: { raw: fetchBaiduRaw, normalize: normalizeBaiduItem },
  weibo: { raw: fetchWeiboRaw, normalize: normalizeWeiboItem },
};

/**
 * 统一入口：按源抓取热榜 → 本地关键字过滤 → 下载/裁剪封面（news-N.jpg）。
 * @param {object} [options]
 * @param {string} [options.source='toutiao']  toutiao | baidu | weibo
 * @param {string} [options.keyword='']        搜索关键词（本地过滤）
 * @param {number} [options.limit=20]          最多条数（搜索不足时按实际数量）
 * @param {number} [options.timeout]
 * @param {boolean} [options.downloadImages]
 */
export async function fetchNews(options = {}) {
  const {
    source = 'toutiao',
    keyword = '',
    limit = DEFAULT_LIMIT,
    timeout = DEFAULT_TIMEOUT_MS,
    downloadImages = true,
  } = options || {};

  const adapter = SOURCE_ADAPTERS[source];
  if (!adapter) {
    throw new Error(`未知新闻源：${source}（支持：${NEWS_SOURCES.join(', ')}）`);
  }
  if (!Number.isFinite(timeout) || timeout <= 0) {
    throw new RangeError(`fetchNews: timeout 必须是正数毫秒，收到 ${String(timeout)}`);
  }
  if (!Number.isFinite(limit) || limit <= 0) {
    throw new RangeError(`fetchNews: limit 必须是正整数，收到 ${String(limit)}`);
  }
  const rawItems = await adapter.raw(timeout);
  const items = [];

  if (downloadImages) {
    await clearNewsImages();
  }
  let seq = 0;
  let imageSearchConsecutiveFailures = 0;
  const IMAGE_SEARCH_MAX_FAILURES = 3;
  for (const raw of rawItems) {
    const item = adapter.normalize(raw);
    if (!item) continue;
    if (!matchesKeyword(item.title, keyword)) continue;

    seq += 1;
    let imageUrl = item.cover;
    const candidates = []; // 图片候选 [{url, referer, src}]，依次尝试，第一个成功者胜出

    // 微博无图兜底：微博生态内搜索图文（失败/无图 → 丢弃，不瞎配图）
    if (downloadImages && source === 'weibo' && !imageUrl && item.title) {
      if (imageSearchConsecutiveFailures >= IMAGE_SEARCH_MAX_FAILURES) {
        // 微博图文搜索已被封禁：直接退出循环，返回空（所有条目均丢弃）
        break;
      }
      const weiboImg = await searchWeiboImages(item.title, timeout);
      if (weiboImg) {
        imageUrl = weiboImg;
        imageSearchConsecutiveFailures = 0;
      } else {
        imageSearchConsecutiveFailures += 1;
      }
    }

    // 头条：热榜缩略图统一为 ~tplv-tt-shrink:960:540 强制横图模板（签名锁死，
    // 无法取原图），且多为专题海报/KV 图 —— 按需求"横图即跳过"：每条都优先
    // 从文章页 og:image 提取现场照片/人物特写（tt-large 大图模板）；
    // 提取失败仍回退用当前热榜缩略图
    if (source === 'toutiao' && imageUrl && item.url) {
      const og = await extractToutiaoArticleImage(item.url, timeout);
      if (og && og !== imageUrl) {
        candidates.push({ url: og, referer: 'https://m.toutiao.com/', src: 'article-og' });
      }
    }

    if (imageUrl) {
      candidates.push({
        url: imageUrl,
        referer: source === 'toutiao' ? 'https://www.toutiao.com/' : 'https://m.weibo.cn/',
        src: 'cover',
      });
    }

    if (downloadImages) {
      if (candidates.length === 0) {
        console.error('[material-workbench] 无图片来源，丢弃:', item.title);
        continue;
      }
      let saved = null;
      for (const cand of candidates) {
        try {
          saved = await downloadAndCrop(cand.url, timeout, seq, cand.referer);
          if (saved) {
            item.imageSource = cand.src; // 诊断：图来自文章 og 还是热榜缩略图
            break;
          }
        } catch (error) {
          console.error('[material-workbench] 图片候选下载失败 (' + cand.src + '):', item.title, '|', error && error.message);
        }
      }
      if (!saved) {
        console.error('[material-workbench] 所有图片候选均失败，丢弃:', item.title);
        continue;
      }
      item.cover = saved.urlPath;
      item.localImage = saved.localPath;
    }

    item.newsSource = source;
    items.push(item);
    if (items.length >= limit) break;
  }
  return items;
}

/** 兼容旧导出 */
export const fetchToutiaoNews = fetchNews;
export const fetchBaiduNews = fetchNews;
export const fetchWeiboNews = fetchNews;

// ============================================================================
// 垂直领域新闻抓取（增量扩展：科技 / AI / 数码 / 游戏）
// ============================================================================
// 数据源（2026-11 实测可用，纯 HTTP，无无头浏览器）：
//   tech    IT之家 RSS   GET https://www.ithome.com/rss/        （desc 内嵌 img）
//   ai      量子位 RSS   GET https://www.qbitai.com/feed         （无图 → 文章页 og:image）
//   digital 爱范儿 RSS   GET https://www.ifanr.com/feed          （content:encoded 内嵌 img）
//   game    游民星空首页 GET https://www.gamersky.com/           （HTML 卡片解析）
// 说明：酷安/中关村在线/游侠网无公开 RSS 且 HTML 结构不稳定，故数码评测用爱范儿 RSS
//      替代（同为数码评测媒体）；游戏用游民星空 HTML 首页卡片。

export const VERTICAL_DOMAINS = ['tech', 'ai', 'digital', 'game'];
export const VERTICAL_DOMAIN_LABELS = {
  tech: '科技圈',
  ai: 'AI前沿',
  digital: '数码评测',
  game: '游戏电竞',
};

const VERTICAL_FEEDS = {
  tech: { label: '科技圈', media: 'IT之家', kind: 'rss', url: 'https://www.ithome.com/rss/', referer: 'https://www.ithome.com/', needsArticleImage: false },
  ai: { label: 'AI前沿', media: '量子位', kind: 'rss', url: 'https://www.qbitai.com/feed', referer: 'https://www.qbitai.com/', needsArticleImage: true },
  digital: { label: '数码评测', media: '爱范儿', kind: 'rss', url: 'https://www.ifanr.com/feed', referer: 'https://www.ifanr.com/', needsArticleImage: false },
  game: { label: '游戏电竞', media: '游民星空', kind: 'html', url: 'https://www.gamersky.com/', referer: 'https://www.gamersky.com/', needsArticleImage: false },
};

/** 解码 XML 实体与 CDATA */
function decodeXml(s) {
  return String(s || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#0?39;/g, "'")
    .replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}

/** 去 HTML 标签取纯文本 */
function stripHtml(s) {
  return String(s || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

/** 从 HTML 片段中提取第一张图片 src */
function extractFirstImg(html) {
  const m = String(html || '').match(/<img[^>]+src=["']([^"']+)["']/i);
  return m ? decodeXml(m[1]).trim() : '';
}

/** 解析 RSS：title / link / cover（enclosure → media → description → content:encoded）/ pubDate */
function parseRssItems(xml, limit) {
  const items = [];
  const re = /<item\b[\s\S]*?<\/item>/gi;
  let m;
  while ((m = re.exec(xml)) && items.length < limit) {
    const block = m[0];
    const title = stripHtml(decodeXml((block.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1]));
    const link = decodeXml((block.match(/<link[^>]*>([\s\S]*?)<\/link>/i) || [])[1]).trim();
    if (!title || !link) continue;

    let cover = '';
    const enc = block.match(/<enclosure[^>]+url=["']([^"']+)["']/i);
    if (enc) cover = decodeXml(enc[1]).trim();
    if (!cover) {
      const mc = block.match(/<media:content[^>]+url=["']([^"']+)["']/i)
        || block.match(/<media:thumbnail[^>]+url=["']([^"']+)["']/i);
      if (mc) cover = decodeXml(mc[1]).trim();
    }
    if (!cover) {
      const desc = decodeXml((block.match(/<description[^>]*>([\s\S]*?)<\/description>/i) || [])[1] || '');
      cover = extractFirstImg(desc);
    }
    if (!cover) {
      const ce = decodeXml((block.match(/<content:encoded[^>]*>([\s\S]*?)<\/content:encoded>/i) || [])[1] || '');
      cover = extractFirstImg(ce);
    }

    const pubDate = decodeXml((block.match(/<pubDate[^>]*>([\s\S]*?)<\/pubDate>/i) || [])[1]).trim();
    items.push({ title, url: link, cover, pubDate });
  }
  return items;
}

/** 抓取任意文章页并提取 og:image（量子位等 RSS 无图源兜底） */
async function extractArticleOgImage(url, referer, timeout = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(url, {
      headers: { 'User-Agent': BROWSER_UA, Referer: referer, Accept: 'text/html' },
      signal: controller.signal,
    });
    if (!response.ok) return null;
    const html = await response.text();
    const m = html.match(/property=["']og:image["'][^>]+content=["']([^"']+)["']/i)
      || html.match(/content=["']([^"']+)["'][^>]+property=["']og:image["']/i);
    return m ? decodeXml(m[1]).trim() : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 解析游民星空首页 HTML 卡片。
 * 首页资讯卡片结构：<div class="Mid0picN"> ... <a href="URL"><img src="IMG"></a>
 * ... <div class="box...">标题</div> ... </div>
 */
function parseGamerskyCards(html, limit) {
  const items = [];
  // 按卡片容器切块
  const chunks = String(html).split(/<div[^>]+class="[^"]*Mid0pic\d?[^"]*"[^>]*>/i).slice(1);
  for (const chunk of chunks) {
    if (items.length >= limit) break;
    const block = chunk.slice(0, 2500);
    const href = (block.match(/<a[^>]+href=["'](https?:\/\/www\.gamersky\.com\/[^"']+)["']/i) || [])[1];
    const img = (block.match(/<img[^>]+src=["']([^"']+)["']/i) || [])[1];
    if (!href || !img) continue;
    // 标题：优先取 "<div class=box...>" 内文字，其次 anchor 内文字
    const boxText = (block.match(/<div[^>]+class="[^"]*(?:box|txt|tit)[^"]*"[^>]*>([\s\S]*?)<\/div>/i) || [])[1];
    const anchorText = (block.match(/<a[^>]*>([\s\S]*?)<\/a>/i) || [])[1];
    const title = stripHtml(boxText || anchorText || '');
    if (!title || title.length < 4) continue;
    if (items.some((x) => x.url === href)) continue;
    items.push({ title: title.slice(0, 80), url: href, cover: img, pubDate: '' });
  }
  return items;
}

/** 按领域抓取原始条目（RSS 或 HTML） */
async function fetchVerticalRaw(domain, timeout) {
  const feed = VERTICAL_FEEDS[domain];
  if (!feed) throw new Error(`未知垂直领域：${domain}（支持：${VERTICAL_DOMAINS.join(', ')}）`);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(feed.url, {
      headers: {
        'User-Agent': BROWSER_UA,
        Referer: feed.referer,
        Accept: feed.kind === 'rss' ? 'application/rss+xml, application/xml, text/xml, */*' : 'text/html',
      },
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`${feed.media} HTTP ${response.status}: ${response.statusText || '请求失败'}`);
    }
    const text = await response.text();
    if (feed.kind === 'rss') return parseRssItems(text, 50);
    return parseGamerskyCards(text, 50);
  } catch (error) {
    if (error && error.name === 'AbortError') {
      throw new Error(`${VERTICAL_DOMAINS.includes(domain) ? VERTICAL_DOMAIN_LABELS[domain] : domain} 请求超时（>${timeout}ms）`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 垂直领域新闻入口（与 fetchNews 同一 MaterialItem 契约）。
 * @param {object} [options]
 * @param {string} [options.domain='tech']  tech | ai | digital | game
 * @param {string} [options.keyword='']     关键词（本地过滤，命中标题）
 * @param {number} [options.limit=20]
 * @param {number} [options.timeout]
 * @param {boolean} [options.downloadImages]
 */
export async function fetchVerticalNews(options = {}) {
  const {
    domain = 'tech',
    keyword = '',
    limit = DEFAULT_LIMIT,
    timeout = DEFAULT_TIMEOUT_MS,
    downloadImages = true,
  } = options || {};

  const feed = VERTICAL_FEEDS[domain];
  if (!feed) {
    throw new Error(`未知垂直领域：${domain}（支持：${VERTICAL_DOMAINS.join(', ')}）`);
  }
  if (!Number.isFinite(timeout) || timeout <= 0) {
    throw new RangeError(`fetchVerticalNews: timeout 必须是正数毫秒，收到 ${String(timeout)}`);
  }
  if (!Number.isFinite(limit) || limit <= 0) {
    throw new RangeError(`fetchVerticalNews: limit 必须是正整数，收到 ${String(limit)}`);
  }

  const rawItems = await fetchVerticalRaw(domain, timeout);
  const items = [];

  if (downloadImages) {
    await clearNewsImages();
  }

  let seq = 0;
  for (const raw of rawItems) {
    if (!raw || !raw.title || !raw.url) continue;
    if (!matchesKeyword(raw.title, keyword)) continue;

    seq += 1;
    let imageUrl = raw.cover;

    // RSS 无图源（量子位）：抓文章页 og:image
    if (downloadImages && feed.needsArticleImage && !imageUrl) {
      const og = await extractArticleOgImage(raw.url, feed.referer, Math.min(timeout, 8000));
      if (og) imageUrl = og;
    }

    if (downloadImages) {
      if (!imageUrl) {
        console.error('[material-workbench] 垂直新闻无图，丢弃:', raw.title);
        continue;
      }
      try {
        const saved = await downloadAndCrop(imageUrl, timeout, seq, feed.referer);
        if (saved) {
          items.push({
            platform: 'news',
            title: `[${feed.media}] ${raw.title}`,
            url: raw.url,
            cover: saved.urlPath,
            hotScore: 0,
            author: feed.media,
            publishTime: raw.pubDate || '',
            tags: [VERTICAL_DOMAIN_LABELS[domain]],
            fetchedAt: new Date().toISOString(),
            localImage: saved.localPath,
            newsSource: domain,
          });
        }
      } catch (error) {
        console.error('[material-workbench] 垂直新闻图片下载失败，丢弃:', raw.title, '|', error && error.message);
      }
    } else {
      items.push({
        platform: 'news',
        title: `[${feed.media}] ${raw.title}`,
        url: raw.url,
        cover: imageUrl || '',
        hotScore: 0,
        author: feed.media,
        publishTime: raw.pubDate || '',
        tags: [VERTICAL_DOMAIN_LABELS[domain]],
        fetchedAt: new Date().toISOString(),
        newsSource: domain,
      });
    }

    if (items.length >= limit) break;
  }

  return items;
}

export default fetchNews;