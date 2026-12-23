/**
 * 热门素材自动聚合与分发工作台 —— Host 半部入口
 * ================================================================
 *
 * 安装型 bundle（本包）的 Host 半部按普通 Cordis 插件加载，Client 半部按内核
 * 模块系统加载；两者是两个 realm。安装型 bundle 没有 dynamic half 的
 * `host.call` / `harness.handle` Builtin（那是 cordis_define 的运行时 RPC），
 * 因此本包采用 DSH 官方安装型 bundle 的 client↔host 范式：
 *
 *   Host：ctx.webServer.register({ kind: 'exact', path, handler })
 *         （实证：dsh-client-hmr 的 /plugins/events、dsh-client-modules 的插件资源）
 *   Client：同源 fetch(path) 调用（实证：dsh-client-ui-deliverables、dsh-client-hmr）
 *
 * 暴露的路由（供 client.js / Workbench 调用）：
 *   GET  /material-workbench/fetch-hot?platform=bilibili&limit=20
 *        → { ok: true, items: MaterialItem[] }  |  { ok: false, error: string }
 *   GET  /material-workbench/fetch-hot?platform=weibo&limit=20     （微博热搜）
 *   GET  /material-workbench/fetch-hot?platform=douyin&limit=20    （抖音热榜）
 *   GET  /material-workbench/fetch-news?limit=20  （头条实时热搜 + 封面裁剪）
 *        → { ok: true, items: MaterialItem[] }  |  { ok: false, error: string }
 *   POST /material-workbench/generate-script
 *        body: { materials: MaterialItem[] }
 *        → { ok: true, text: string }           |  { ok: false, error: string }
 *
 * 配置（来自 cordis.patch.yml 的 config 段，逐项容错，缺省可用）：
 *   fetchTimeoutMs  HTTP 抓取超时（默认 15000，最小 1000，对应风险点二的超时兜底）
 *   platforms       启用的平台（默认 ['bilibili', 'weibo', 'douyin']，均已实现）
 *   modelProvider   模型 provider（可选；缺省则生成脚本返回 503，插件不崩）
 *   modelName       模型名（可选；同上）
 *
 * llm 服务采用**可选注入**（ctx.inject(['llm'])）：缺失时脚本生成返回
 * “模型服务不可用”，抓取与导出不受影响，插件整体不激活失败。
 * ================================================================
 */
import { fetchBilibiliHot } from './src/data/bilibili.js';
import { fetchWeiboHot } from './src/data/weibo.js';
import { fetchDouyinHot } from './src/data/douyin.js';
import { fetchNews, SHARED_IMAGE_DIR, NEWS_SOURCES, loadSharp, fetchVerticalNews, VERTICAL_DOMAINS, VERTICAL_DOMAIN_LABELS } from './src/data/news.js';
import {
  createScriptGenerator,
  isModelServiceAvailable,
} from './src/intelligence/scriptGenerator.js';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const ROUTES = {
  fetchNews: '/material-workbench/fetch-news',
  fetchVertical: '/material-workbench/fetch-vertical',
  newsImage: '/material-workbench/news-image',
  fetchHot: '/material-workbench/fetch-hot',
  generateScript: '/material-workbench/generate-script',
};

/** 按平台路由的抓取实现（均使用浏览器 UA，纯 HTTP，无签名） */
const PLATFORM_FETCHERS = {
  bilibili: (timeout, limit) => fetchBilibiliHot({ timeout, limit }),
  weibo: (timeout, limit) => fetchWeiboHot({ timeout, limit }),
  douyin: (timeout, limit) => fetchDouyinHot({ timeout, limit }),
};

const SUPPORTED_PLATFORMS = ['bilibili', 'weibo', 'douyin'];
const MAX_BODY_BYTES = 512 * 1024;
const DEFAULT_MODEL_TIMEOUT_MS = 30 * 1000;

/** Cordis 插件名（日志/诊断可见） */
export const name = 'material-workbench';

/** 必需服务：Host 端 Web 路由注册中心（路由 handler 在此登记） */
export const inject = ['webServer'];

/**
 * 插件入口。config 来自 cordis.patch.yml 的 config 段；
 * 本插件不强依赖 schemastery（安装型 bundle 不应引入宿主内部依赖），
 * 因此逐字段容错读取而不是导出 Config 校验 schema。
 */
export function apply(ctx, config) {
  const safeConfig = config && typeof config === 'object' ? config : {};
  const fetchTimeoutMs = clampTimeout(safeConfig.fetchTimeoutMs, 15000, 1000);
  const platforms = normalizePlatforms(safeConfig.platforms);

  // ---- 可选注入 llm：llm 不存在时只是生成脚本降级 -----------------------
  // DSH 0.2.2 的 ctx.inject(names, callback) 回调接收到的是【服务可见的子上下文】，
  // 不是服务本身；必须用 subCtx.get('llm') 取出 llm 服务（官方实证：
  // dsh-api-gateway 的 ctx.inject(['connection','webServer'], (webCtx) => webCtx.get('webServer')...)）。
  // 直接拿回调参数当服务用，会在 generateScript 里读到 .stream 时抛出
  // “cannot get property \"stream\" without inject”。
  const generatorRef = { current: null };
  ctx.inject(['llm'], (subCtx) => {
    const llm = subCtx && typeof subCtx.get === 'function'
      ? subCtx.get('llm')
      : (subCtx && 'llm' in subCtx ? subCtx.llm : undefined);
    generatorRef.current = createScriptGenerator(llm ?? null, {
      timeoutMs: clampTimeout(safeConfig.modelTimeoutMs, DEFAULT_MODEL_TIMEOUT_MS, 1000),
      maxTokens: clampTimeout(safeConfig.modelMaxTokens, 2048, 256),
      provider: typeof safeConfig.modelProvider === 'string' ? safeConfig.modelProvider : undefined,
      model: typeof safeConfig.modelName === 'string' ? safeConfig.modelName : undefined,
    });
    return () => {
      generatorRef.current = null;
    };
  });

  // ---- 路由 1：抓取热门 -------------------------------------------------
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: ROUTES.fetchHot,
        handler: async (req, res) => {
          if (req.method !== 'GET' && req.method !== 'HEAD') {
            return sendJson(res, 405, { ok: false, error: 'fetch-hot 仅支持 GET' });
          }
          const started = Date.now();
          try {
            const url = new URL(req.url || '/', 'http://localhost');
            const platform = (url.searchParams.get('platform') || 'bilibili').trim();
            const limit = clampLimit(url.searchParams.get('limit'));

            if (!platforms.includes(platform)) {
              return sendJson(res, 400, {
                ok: false,
                error: `平台未启用或未实现：${platform}（当前启用：${platforms.join(', ') || '无'}）`,
              });
            }

            const fetcher = PLATFORM_FETCHERS[platform];
            if (!fetcher) {
              return sendJson(res, 400, {
                ok: false,
                error: `平台未实现：${platform}（当前支持：${SUPPORTED_PLATFORMS.join(', ')}）`,
              });
            }

            const items = await fetcher(fetchTimeoutMs, limit);
            return sendJson(res, 200, { ok: true, items, elapsedMs: Date.now() - started });
          } catch (error) {
            const message = errorMessage(error);
            ctx.get('logger')?.error?.('[material-workbench] fetch-hot failed:', message);
            return sendJson(res, 502, { ok: false, error: message });
          }
        },
      }),
    'material-workbench: fetch-hot route',
  );

  // ---- 路由 2：生成脚本 ------------------------------------------------
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: ROUTES.generateScript,
        handler: async (req, res) => {
          if (req.method !== 'POST') {
            return sendJson(res, 405, { ok: false, error: 'generate-script 仅支持 POST' });
          }
          if (!generatorRef.current) {
            return sendJson(res, 503, {
              ok: false,
              error: '无法获取模型服务：请检查 cordis.patch.yml 中的 modelProvider / modelName，'
                + '并确认 DSH 已启用对应 LLM provider。抓取与导出不受影响。',
            });
          }
          try {
            const bodyText = await readBody(req, MAX_BODY_BYTES);
            let parsed;
            try {
              parsed = JSON.parse(bodyText || '{}');
            } catch {
              return sendJson(res, 400, { ok: false, error: '请求体不是合法 JSON' });
            }
            const materials = Array.isArray(parsed?.materials) ? parsed.materials : [];
            if (materials.length === 0) {
              return sendJson(res, 400, { ok: false, error: '缺少 materials：请先勾选素材' });
            }
            const text = await generatorRef.current.generateScript(materials);
            return sendJson(res, 200, { ok: true, text });
          } catch (error) {
            const message = errorMessage(error);
            const status = /超时/.test(message) ? 504 : 500;
            ctx.get('logger')?.error?.('[material-workbench] generate-script failed:', message);
            return sendJson(res, status, { ok: false, error: message });
          }
        },
      }),
    'material-workbench: generate-script route',
  );

  // ---- 路由 3：抓取实时新闻（头条热榜） ---------------------------------
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: ROUTES.fetchNews,
        handler: async (req, res) => {
          if (req.method !== 'GET' && req.method !== 'HEAD') {
            return sendJson(res, 405, { ok: false, error: 'fetch-news 仅支持 GET' });
          }
          const started = Date.now();
          try {
            const url = new URL(req.url || '/', 'http://localhost');
            const limit = clampLimit(url.searchParams.get('limit'));
            const source = (url.searchParams.get('source') || 'toutiao').trim().toLowerCase();
            const keyword = (url.searchParams.get('keyword') || '').trim();
            if (!NEWS_SOURCES.includes(source)) {
              return sendJson(res, 400, {
                ok: false,
                error: `未知新闻源：${source}（支持：${NEWS_SOURCES.join(', ')}）`,
              });
            }
            const items = await fetchNews({ source, keyword, timeout: fetchTimeoutMs, limit });
            return sendJson(res, 200, { ok: true, items, source, keyword, elapsedMs: Date.now() - started });
          } catch (error) {
            const message = errorMessage(error);
            ctx.get('logger')?.error?.('[material-workbench] fetch-news failed:', message);
            return sendJson(res, 502, { ok: false, error: message });
          }
        },
      }),
    'material-workbench: fetch-news route',
  );

  // ---- 路由 3b：抓取垂直领域新闻（科技 / AI / 数码 / 游戏） -------------
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: ROUTES.fetchVertical,
        handler: async (req, res) => {
          if (req.method !== 'GET' && req.method !== 'HEAD') {
            return sendJson(res, 405, { ok: false, error: 'fetch-vertical 仅支持 GET' });
          }
          const started = Date.now();
          try {
            const url = new URL(req.url || '/', 'http://localhost');
            const limit = clampLimit(url.searchParams.get('limit'));
            const domain = (url.searchParams.get('domain') || 'tech').trim().toLowerCase();
            const keyword = (url.searchParams.get('keyword') || '').trim();
            if (!VERTICAL_DOMAINS.includes(domain)) {
              return sendJson(res, 400, {
                ok: false,
                error: `未知垂直领域：${domain}（支持：${VERTICAL_DOMAINS.join(', ')}）`,
              });
            }
            const items = await fetchVerticalNews({ domain, keyword, timeout: fetchTimeoutMs, limit });
            return sendJson(res, 200, {
              ok: true,
              items,
              domain,
              domainLabel: VERTICAL_DOMAIN_LABELS[domain],
              keyword,
              elapsedMs: Date.now() - started,
            });
          } catch (error) {
            const message = errorMessage(error);
            ctx.get('logger')?.error?.('[material-workbench] fetch-vertical failed:', message);
            return sendJson(res, 502, { ok: false, error: message });
          }
        },
      }),
    'material-workbench: fetch-vertical route',
  );

  // ---- 路由 4：新闻封面图本地预览（支持缩略图裁剪） -------
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: ROUTES.newsImage,
        handler: async (req, res) => {
          if (req.method !== 'GET' && req.method !== 'HEAD') {
            return sendJson(res, 405, { ok: false, error: 'news-image 仅支持 GET' });
          }
          try {
            const url = new URL(req.url || '/', 'http://localhost');
            const file = url.searchParams.get('file');
            if (!file || !/^[A-Za-z0-9_.-]+\.jpg$/i.test(file)) {
              return sendJson(res, 400, { ok: false, error: '非法的文件名' });
            }
            const filePath = join(SHARED_IMAGE_DIR, file);
            if (!existsSync(filePath)) {
              return sendJson(res, 404, { ok: false, error: '图片不存在' });
            }
            let buffer = await readFile(filePath);

            // 支持 w= 参数生成缩略图（失败时回退原图）
            const targetWidth = parseInt(url.searchParams.get('w') || '', 10);
            if (Number.isFinite(targetWidth) && targetWidth > 0) {
              const sharp = await loadSharp();
              if (sharp) {
                try {
                  buffer = await sharp(buffer)
                    .resize(targetWidth, null, { fit: 'inside', withoutEnlargement: true })
                    .jpeg({ quality: 85 })
                    .toBuffer();
                } catch (err) {
                  ctx.get('logger')?.warn?.('[material-workbench] 缩略图裁剪失败，回退原图:', err?.message);
                }
              }
            }

            res.writeHead(200, {
              'content-type': 'image/jpeg',
              'cache-control': 'public, max-age=3600',
              'content-length': buffer.length,
            });
            res.end(buffer);
          } catch (error) {
            const message = errorMessage(error);
            const status = /不存在/.test(message) ? 404 : 500;
            ctx.get('logger')?.error?.('[material-workbench] news-image failed:', message);
            return sendJson(res, status, { ok: false, error: message });
          }
        },
      }),
    'material-workbench: news-image route',
  );

  // ---- 诊断日志：确认路由与注入状态 -------------------------------------
  const llmReady = isModelServiceAvailable(ctx);
  console.log(
    `[material-workbench] routes registered: GET ${ROUTES.fetchHot}, GET ${ROUTES.fetchNews}, ` +
      `GET ${ROUTES.newsImage}, POST ${ROUTES.generateScript}; ` +
      `llm=${llmReady ? 'ready' : 'unavailable'}; platforms=${platforms.join(',')}; fetchTimeoutMs=${fetchTimeoutMs}; ` +
      `newsImageDir=${SHARED_IMAGE_DIR}`,
  );
}

/** ---------------- 内部工具 ---------------- */

function clampTimeout(value, fallback, min) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return fallback;
  return Math.max(Math.floor(num), min);
}

function clampLimit(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return 20;
  return Math.min(Math.floor(num), 50);
}

function normalizePlatforms(value) {
  const raw = Array.isArray(value) ? value : SUPPORTED_PLATFORMS.slice();
  const cleaned = raw
    .map((item) => String(item || '').trim().toLowerCase())
    .filter((item) => SUPPORTED_PLATFORMS.includes(item));
  return cleaned.length > 0 ? Array.from(new Set(cleaned)) : SUPPORTED_PLATFORMS.slice();
}

/** 读取并限制请求体大小（超出即抛错 → 413 语义化错误） */
function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    req.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > maxBytes) {
        reject(new Error('请求体过大（超过 512KB）'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function errorMessage(error) {
  if (error && typeof error === 'object' && 'message' in error) {
    return String(error.message);
  }
  return String(error);
}
