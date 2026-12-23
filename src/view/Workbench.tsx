/**
 * 热门素材自动聚合与分发工作台 —— 视图层（main 面板内容组件）
 * ================================================================
 *
 * 本组件只做三件事：展示/勾选素材、调用 Host 半部抓取与生成、导出 JSON/MD。
 * 不抓取网络、不调模型；所有敏感与跨域能力都走同源 fetch 调用 Host 半部
 * 的 webServer 路由（/material-workbench/fetch-hot | /generate-script），
 * 由 Host 半部（src/data/*、src/intelligence/*）执行。
 *
 * 路由契约（由 Host 半部 index.js 提供，本文件与其解耦）：
 *   GET  /material-workbench/fetch-hot?platform=bilibili&limit=20
 *        → { ok: true, items: MaterialItem[] }  |  { ok: false, error: string }
 *   POST /material-workbench/generate-script
 *        body: { materials: MaterialItem[] }
 *        → { ok: true, text: string }           |  { ok: false, error: string }
 *
 * 样式：内嵌 <style> 渲染为 React 元素，随组件卸载自动移除；
 * 无任何第三方 UI 库，仅用原生 HTML + CSS。
 * ================================================================
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';

/** 抓取到的热门素材（与 src/data/bilibili.js 的产物一致） */
export interface MaterialItem {
  platform: 'bilibili' | 'douyin' | 'weibo' | (string & {});
  title: string;
  url: string;
  cover: string;
  hotScore: number;
  author?: string;
  publishTime?: string;
  tags?: string[];
  fetchedAt?: string;
}

export interface MaterialWorkbenchProps {
  /** 宿主可注入的抓取实现（默认走同源 fetch /material-workbench/fetch-hot） */
  fetchHot?: (args: { platform?: string; limit?: number }) => Promise<MaterialItem[]>;
  /** 宿主可注入的生成实现（默认走同源 fetch /material-workbench/generate-script） */
  generateScript?: (args: { materials: MaterialItem[] }) => Promise<string>;
}

type LoadState = 'idle' | 'fetching' | 'generating';

/** 容错归一化：过滤 title/url 缺失的条目、数值化 hotScore */
function normalizeItems(raw: unknown): MaterialItem[] {
  if (!Array.isArray(raw)) return [];
  const items: MaterialItem[] = [];
  for (const entry of raw) {
    const item = entry as Partial<MaterialItem>;
    if (!item || typeof item !== 'object') continue;
    const title = typeof item.title === 'string' ? item.title.trim() : '';
    const url = typeof item.url === 'string' ? item.url.trim() : '';
    if (!title || !url) continue;
    const hotScore = Number(item.hotScore);
    items.push({
      platform: typeof item.platform === 'string' && item.platform ? item.platform : 'bilibili',
      title,
      url,
      cover: typeof item.cover === 'string' ? item.cover : '',
      hotScore: Number.isFinite(hotScore) ? hotScore : 0,
      author: typeof item.author === 'string' ? item.author : '',
      publishTime: typeof item.publishTime === 'string' ? item.publishTime : '',
      tags: Array.isArray(item.tags) ? item.tags.map(String) : [],
      fetchedAt: typeof item.fetchedAt === 'string' ? item.fetchedAt : new Date().toISOString(),
    });
  }
  return items;
}

const PLATFORM_LABEL: Record<string, string> = {
  bilibili: 'B 站',
  douyin: '抖音',
  weibo: '微博',
};

function formatHotScore(value: number): string {
  if (value >= 10000) {
    return `${(value / 10000).toFixed(1)} 万`;
  }
  return String(Math.round(value));
}

function copyText(text: string): Promise<void> {
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    return navigator.clipboard.writeText(text);
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0;pointer-events:none;';
  document.body.appendChild(ta);
  ta.focus();
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } finally {
    document.body.removeChild(ta);
  }
  if (!ok) return Promise.reject(new Error('剪贴板写入被浏览器拒绝'));
  return Promise.resolve();
}

function downloadText(filename: string, text: string, mime: string): void {
  const blob = new Blob([text], { type: mime });
  const objectUrl = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = objectUrl;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(objectUrl);
}

function toMarkdown(items: MaterialItem[], script: string, formatTime: string): string {
  const lines: string[] = [
    `# 热门素材聚合（导出于 ${formatTime}）`,
    '',
    '| 平台 | 标题 | 热度 | 链接 |',
    '|------|------|------|------|',
  ];
  for (const item of items) {
    const title = item.title.replace(/\|/g, '\\|');
    lines.push(`| ${PLATFORM_LABEL[item.platform] ?? item.platform} | ${title} | ${item.hotScore} | ${item.url} |`);
  }
  if (script.trim()) {
    lines.push('', '## 口播脚本', '', script.trim());
  }
  return lines.join('\n');
}

const STORAGE_KEY_MATERIALS = 'mw.materials';
const STORAGE_KEY_SELECTED = 'mw.selected';

function persistMaterials(items: MaterialItem[]): void {
  try {
    localStorage.setItem(STORAGE_KEY_MATERIALS, JSON.stringify(items));
  } catch {
    /* 存储不可用时忽略 */
  }
}

function persistSelected(set: Set<string>): void {
  try {
    localStorage.setItem(STORAGE_KEY_SELECTED, JSON.stringify(Array.from(set)));
  } catch {
    /* 存储不可用时忽略 */
  }
}

function restorePersisted(): { items: MaterialItem[]; urls: string[] } {
  const result = { items: [] as MaterialItem[], urls: [] as string[] };
  try {
    const rawMaterials = localStorage.getItem(STORAGE_KEY_MATERIALS);
    if (rawMaterials) {
      result.items = normalizeItems(JSON.parse(rawMaterials));
    }
    const rawSelected = localStorage.getItem(STORAGE_KEY_SELECTED);
    if (rawSelected) {
      const arr = JSON.parse(rawSelected);
      if (Array.isArray(arr)) {
        result.urls = arr.filter((value) => typeof value === 'string');
      }
    }
  } catch {
    result.items = [];
    result.urls = [];
  }
  return result;
}

export default function Workbench(props: MaterialWorkbenchProps): React.ReactElement {
  const [materials, setMaterials] = useState<MaterialItem[]>([]);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [platformFilter, setPlatformFilter] = useState<string>('');
  const [loadState, setLoadState] = useState<LoadState>('idle');
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [script, setScript] = useState<string>('');

  const fetchHotImpl = useCallback(
    (args: { platform?: string; limit?: number }) =>
      (props.fetchHot ?? defaultFetchHot)(args),
    [props.fetchHot],
  );
  const generateScriptImpl = useCallback(
    (args: { materials: MaterialItem[] }) =>
      (props.generateScript ?? defaultGenerateScript)(args),
    [props.generateScript],
  );

  const visibleMaterials = useMemo(
    () => (platformFilter ? materials.filter((m) => m.platform === platformFilter) : materials),
    [materials, platformFilter],
  );

  const selectedItems = useMemo(
    () => materials.filter((m) => selected.has(m.url)),
    [materials, selected],
  );

  // 挂载时从 localStorage 恢复抓取列表与勾选状态
  useEffect(() => {
    const persisted = restorePersisted();
    if (persisted.items.length > 0) {
      setMaterials(persisted.items);
    }
    if (persisted.urls.length > 0) {
      setSelected(new Set(persisted.urls));
    }
  }, []);

  // 抓取列表变更 → 写回 localStorage
  useEffect(() => {
    persistMaterials(materials);
  }, [materials]);

  // 勾选状态变更 → 写回 localStorage
  useEffect(() => {
    persistSelected(selected);
  }, [selected]);

  const handleFetchHot = useCallback(async () => {
    setLoadState('fetching');
    setError(null);
    setInfo(null);
    try {
      const raw = await fetchHotImpl({ platform: platformFilter || undefined, limit: 20 });
      const items = normalizeItems(raw);
      setMaterials(items);
      setSelected(new Set(items.map((item) => item.url)));
      setInfo(items.length > 0 ? `已抓取 ${items.length} 条素材` : '没有抓取到素材（接口可能限流或返回为空）');
    } catch (err) {
      setError(`抓取失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setLoadState('idle');
    }
  }, [fetchHotImpl, platformFilter]);

  const handleGenerateScript = useCallback(async () => {
    if (selectedItems.length === 0) {
      setError('请先勾选需要生成脚本的素材');
      return;
    }
    setLoadState('generating');
    setError(null);
    setInfo(null);
    try {
      const text = await generateScriptImpl({ materials: selectedItems });
      setScript(typeof text === 'string' ? text : String(text ?? ''));
      setInfo('口播脚本已生成');
    } catch (err) {
      setError(`生成脚本失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setLoadState('idle');
    }
  }, [generateScriptImpl, selectedItems]);

  const toggleOne = useCallback((url: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(url)) {
        next.delete(url);
      } else {
        next.add(url);
      }
      return next;
    });
  }, []);

  const toggleAllVisible = useCallback(() => {
    setSelected((prev) => {
      const allVisibleSelected = visibleMaterials.length > 0 && visibleMaterials.every((m) => prev.has(m.url));
      const next = new Set(prev);
      if (allVisibleSelected) {
        for (const m of visibleMaterials) next.delete(m.url);
      } else {
        for (const m of visibleMaterials) next.add(m.url);
      }
      return next;
    });
  }, [visibleMaterials]);

  const handleCopyScript = useCallback(async () => {
    if (!script) return;
    try {
      await copyText(script);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch (err) {
      setError(`复制失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }, [script]);

  const handleExport = useCallback(
    (format: 'json' | 'md') => {
      if (selectedItems.length === 0) {
        setError('请先勾选需要导出的素材');
        return;
      }
      const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
      if (format === 'json') {
        downloadText(`material-workbench-${stamp}.json`, JSON.stringify(selectedItems, null, 2), 'application/json;charset=utf-8');
      } else {
        downloadText(`material-workbench-${stamp}.md`, toMarkdown(selectedItems, script, new Date().toLocaleString()), 'text/markdown;charset=utf-8');
      }
      setInfo(`已导出 ${selectedItems.length} 条素材（${format.toUpperCase()}）`);
    },
    [selectedItems, script],
  );

  const busy = loadState !== 'idle';
  const allVisibleSelected = visibleMaterials.length > 0 && visibleMaterials.every((m) => selected.has(m.url));

  return (
    <div className="mw-root">
      <style>{WORK_BENCH_CSS}</style>
      <header className="mw-header">
        <h2 className="mw-title">热门素材聚合工作台</h2>
        <p className="mw-subtitle">抓取热门 → 勾选素材 → 生成口播脚本 → 导出 JSON / Markdown</p>
      </header>

      <div className="mw-toolbar">
        <select
          className="mw-select"
          value={platformFilter}
          onChange={(e) => setPlatformFilter(e.target.value)}
          disabled={busy}
          aria-label="平台筛选"
        >
          <option value="">全部平台</option>
          <option value="bilibili">B 站</option>
          <option value="douyin">抖音</option>
          <option value="weibo">微博</option>
        </select>
        <button type="button" className="mw-btn mw-btn-primary" onClick={handleFetchHot} disabled={busy}>
          {loadState === 'fetching' ? '抓取中…' : '抓取热门'}
        </button>
        <button type="button" className="mw-btn" onClick={toggleAllVisible} disabled={busy || visibleMaterials.length === 0}>
          {allVisibleSelected ? '取消全选' : '全选可见'}
        </button>
        <span className="mw-count">已选 {selectedItems.length} / {materials.length}</span>
        <div className="mw-toolbar-right">
          <button
            type="button"
            className="mw-btn mw-btn-primary"
            onClick={handleGenerateScript}
            disabled={busy || selectedItems.length === 0}
          >
            {loadState === 'generating' ? '生成中…' : '生成脚本'}
          </button>
          <button type="button" className="mw-btn" onClick={() => handleExport('json')} disabled={busy || selectedItems.length === 0}>
            导出 JSON
          </button>
          <button type="button" className="mw-btn" onClick={() => handleExport('md')} disabled={busy || selectedItems.length === 0}>
            导出 Markdown
          </button>
        </div>
      </div>

      {loadState === 'generating' && <div className="mw-banner mw-banner-info">模型生成口播脚本中，请稍候…</div>}
      {error && <div className="mw-banner mw-banner-error" role="alert">{error}</div>}
      {!error && info && <div className="mw-banner mw-banner-info">{info}</div>}

      <div className="mw-list" role="list">
        {visibleMaterials.length === 0 ? (
          <div className="mw-empty">暂无素材，点击「抓取热门」开始</div>
        ) : (
          visibleMaterials.map((item) => {
            const checked = selected.has(item.url);
            return (
              <label key={item.url} className={`mw-card ${checked ? 'mw-card-checked' : ''}`}>
                <input
                  type="checkbox"
                  className="mw-checkbox"
                  checked={checked}
                  onChange={() => toggleOne(item.url)}
                />
                <div className="mw-cover" aria-hidden="true">
                  {item.cover ? <img className="mw-cover-img" src={item.cover} alt="" loading="lazy" onError={(e) => { (e.target as HTMLImageElement).style.visibility = 'hidden'; }} /> : null}
                </div>
                <div className="mw-meta">
                  <div className="mw-item-head">
                    <span className={`mw-platform mw-platform-${item.platform}`}>{PLATFORM_LABEL[item.platform] ?? item.platform}</span>
                    <span className="mw-hot">热度 {formatHotScore(item.hotScore)}</span>
                  </div>
                  <a className="mw-item-title" href={item.url} target="_blank" rel="noreferrer noopener" onClick={(e) => e.stopPropagation()}>
                    {item.title}
                  </a>
                  {item.author ? <div className="mw-author">{item.author}</div> : null}
                </div>
              </label>
            );
          })
        )}
      </div>

      <div style={{ display: script ? 'block' : 'none', background: '#000', color: '#fff', padding: '16px', marginTop: '16px', borderRadius: '8px' }}>
        <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: '8px' }}>
          <button type="button" className="mw-btn mw-btn-primary" onClick={handleCopyScript}>
            {copied ? '已复制 ✓' : '一键复制'}
          </button>
        </div>
        <pre style={{ margin: '10px 0 0 0', whiteSpace: 'pre-wrap', wordBreak: 'break-all', lineHeight: '1.6', fontSize: '14px', fontFamily: 'monospace', maxHeight: '400px', overflowY: 'auto' }}>{script}</pre>
      </div>
    </div>
  );
}

/** 同源 JSON 请求：失败 / 非 2xx / 非 JSON 一律抛带中文信息的 Error */
async function fetchJson(path: string, options?: RequestInit): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(path, options);
  } catch (err) {
    throw new Error(`宿主请求失败（${err instanceof Error ? err.message : String(err)}）。请确认 Host 半部已安装、webServer 路由已注册。`);
  }
  const text = await response.text();
  let body: any = null;
  if (text) {
    try { body = JSON.parse(text); } catch { body = null; }
  }
  if (!response.ok) {
    const detail = body && typeof body.error === 'string' ? body.error : `HTTP ${response.status}`;
    throw new Error(`宿主返回错误：${detail}（${path}）`);
  }
  if (!body) {
    throw new Error(`宿主响应不是合法 JSON（${path}）。404 或中间层拦截时常见此形态。`);
  }
  if (body.ok === false) {
    throw new Error(typeof body.error === 'string' ? body.error : '未知错误');
  }
  return body;
}

/** 默认抓取实现：同源 fetch Host 半部的 webServer 路由，缺失则抛出可被上层捕获的错误 */
async function defaultFetchHot(args: { platform?: string; limit?: number }): Promise<MaterialItem[]> {
  const platform = args.platform ? `&platform=${encodeURIComponent(args.platform)}` : '';
  const body = await fetchJson(`/material-workbench/fetch-hot?limit=${args.limit ?? 20}${platform}`, { method: 'GET' });
  return normalizeItems((body as { items?: unknown }).items);
}

/** 默认生成实现：同源 fetch Host 半部的 webServer 路由（Host 持有模型凭据） */
async function defaultGenerateScript(args: { materials: MaterialItem[] }): Promise<string> {
  const body = await fetchJson('/material-workbench/generate-script', {
    method: 'POST',
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify(args),
  });
  const text = (body as { text?: unknown }).text;
  return typeof text === 'string' ? text : String(text ?? '');
}

const WORK_BENCH_CSS = `
.mw-root { display: flex; flex-direction: column; gap: 10px; padding: 16px 18px; height: 100%; overflow: auto; font-size: 13px; }
.mw-header h2 { margin: 0; font-size: 17px; font-weight: 600; }
.mw-subtitle { margin: 4px 0 0; opacity: 0.6; font-size: 12px; }
.mw-toolbar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.mw-toolbar-right { display: flex; gap: 8px; margin-left: auto; }
.mw-count { opacity: 0.75; font-size: 12px; white-space: nowrap; }
.mw-btn { border: 1px solid rgba(127,127,127,0.35); background: transparent; color: inherit; border-radius: 6px; padding: 6px 12px; cursor: pointer; font: inherit; }
.mw-btn:hover:not(:disabled) { background: rgba(127,127,127,0.12); }
.mw-btn:disabled { opacity: 0.45; cursor: not-allowed; }
.mw-btn-primary { border-color: transparent; background: rgba(36,123,191,0.9); color: #fff; }
.mw-btn-primary:hover:not(:disabled) { background: rgba(36,123,191,1); }
.mw-select { border: 1px solid rgba(127,127,127,0.35); background: transparent; color: inherit; border-radius: 6px; padding: 6px 8px; font: inherit; }
.mw-banner { border-radius: 6px; padding: 8px 10px; font-size: 12px; }
.mw-banner-info { background: rgba(36,123,191,0.15); }
.mw-banner-error { background: rgba(235,52,38,0.15); color: #e0342b; border: 1px solid rgba(235,52,38,0.4); }
.mw-list { display: flex; flex-direction: column; gap: 8px; }
.mw-empty { padding: 24px; text-align: center; opacity: 0.55; }
.mw-card { display: flex; align-items: center; gap: 10px; border: 1px solid rgba(127,127,127,0.3); border-radius: 8px; padding: 8px; cursor: pointer; transition: border-color 0.15s, background 0.15s; }
.mw-card-checked { border-color: rgba(36,123,191,0.9); background: rgba(36,123,191,0.08); }
.mw-checkbox { width: 16px; height: 16px; cursor: pointer; }
.mw-cover { width: 116px; height: 66px; flex: 0 0 auto; border-radius: 6px; overflow: hidden; background: rgba(127,127,127,0.15); }
.mw-cover-img { width: 100%; height: 100%; object-fit: cover; display: block; }
.mw-meta { min-width: 0; flex: 1 1 auto; }
.mw-item-head { display: flex; align-items: center; gap: 8px; margin-bottom: 4px; }
.mw-platform { font-size: 11px; padding: 1px 6px; border-radius: 4px; color: #fff; background: #666; }
.mw-platform-bilibili { background: #e85d75; }
.mw-platform-douyin { background: #161823; }
.mw-platform-weibo { background: #eb3426; }
.mw-hot { font-size: 11px; opacity: 0.75; font-variant-numeric: tabular-nums; }
.mw-item-title { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; color: inherit; text-decoration: none; font-weight: 500; line-height: 1.45; }
.mw-item-title:hover { text-decoration: underline; }
.mw-author { font-size: 11px; opacity: 0.6; margin-top: 4px; }
`;