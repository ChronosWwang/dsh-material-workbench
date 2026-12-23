/**
 * 热门素材自动聚合与分发工作台 —— 安装型 bundle 的 Client 半部（Web）
 *
 * 性能说明（2026-11-19 修复）：
 *   - 列表封面不再直出 1080x1920 原图：本地新闻图走 /material-workbench/news-image?file=...&w=232
 *     缩略图路由（Host 端 sharp 实时缩放），B 站封面追加 @320w_180h_1c.webp CDN 裁剪后缀
 *   - <img> 携带 loading="lazy" decoding="async" width/height（116x66，避免重排）
 *   - .mw-card 使用 content-visibility:auto + contain-intrinsic-size，长列表跳过离屏卡片渲染
 *   - 挂载恢复与勾选写回 localStorage 仅在 restore 完成后执行，避免首挂载用空列表覆盖缓存
 *   - 复制成功的 setTimeout 在组件卸载时清理；列表卡片构建耗时 console.debug 输出
 *     （DevTools Console 过滤 [material-workbench] 即可看到）
 * ================================================================
 *
 * 安装型 bundle（本包）不走 dynamic half 的 Builtin（没有 `host.call`、
 * `styles`、`ctx.get('llm')` 等沙箱符号）；模块表只提供 `require('react')`
 * 与内核已登记的模块。因此本文件：
 *   - 纯 React.createElement，无 JSX / 无 .tsx，无任何构建工具链
 *   - 同源 fetch 调用 Host 半部注册的 webServer JSON 路由
 *     （GET /material-workbench/fetch-hot、POST /material-workbench/generate-script）
 *   - 注册两处插槽：sidebar.panellist（左栏图标）与 main（中央面板
 *     key=material-workbench，与图标同 id，selected 由 layout 选中面板）
 *
 * 与 src/view/Workbench.tsx 的 TSX 版本逻辑保持一致；TSX 仅作源码参考，
 * 运行时以本文件为准。
 * ================================================================
 */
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
.mw-input { border: 1px solid rgba(127,127,127,0.35); background: transparent; color: inherit; border-radius: 6px; padding: 6px 10px; font: inherit; min-width: 220px; }
.mw-banner { border-radius: 6px; padding: 8px 10px; font-size: 12px; }
.mw-banner-info { background: rgba(36,123,191,0.15); }
.mw-banner-error { background: rgba(235,52,38,0.15); color: #e0342b; border: 1px solid rgba(235,52,38,0.4); }
.mw-list { display: flex; flex-direction: column; gap: 8px; }
.mw-empty { padding: 24px; text-align: center; opacity: 0.55; }
/* 刻意不使用 backdrop-filter / 大半径 box-shadow 等吃显卡的属性 */
.mw-card { display: flex; align-items: center; gap: 10px; border: 1px solid rgba(127,127,127,0.3); border-radius: 8px; padding: 8px; cursor: pointer; content-visibility: auto; contain-intrinsic-size: auto 82px; transition: border-color 0.15s, background 0.15s; }
.mw-card-checked { border-color: rgba(36,123,191,0.9); background: rgba(36,123,191,0.08); }
.mw-checkbox { width: 16px; height: 16px; cursor: pointer; }
.mw-cover { width: 116px; height: 66px; flex: 0 0 auto; border-radius: 6px; overflow: hidden; background: rgba(127,127,127,0.15); }
.mw-cover-img { width: 116px; height: 66px; object-fit: cover; display: block; }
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

window.__ModuleLoader__.load({
  id: '@local/material-workbench',
  factory(require) {
    var React = require('react');
    var h = React.createElement;
    var useState = React.useState;
    var useEffect = React.useEffect;
    var useMemo = React.useMemo;
    var useCallback = React.useCallback;
    var useRef = React.useRef;

    var PLATFORM_LABEL = { bilibili: 'B 站', douyin: '抖音', weibo: '微博', news: '新闻' };
    var PLATFORM_FILTERS = [
      { value: '', label: '全部平台' },
      { value: 'bilibili', label: 'B 站' },
      { value: 'douyin', label: '抖音' },
      { value: 'weibo', label: '微博' },
      { value: 'news', label: '新闻' },
    ];
    var NEWS_SOURCE_FILTERS = [
      { value: 'toutiao', label: '今日头条' },
      { value: 'baidu', label: '百度热搜' },
      { value: 'weibo', label: '微博热搜' },
    ];
    var VERTICAL_DOMAIN_FILTERS = [
      { value: '', label: '不启用(全站热搜)' },
      { value: 'tech', label: '科技圈' },
      { value: 'ai', label: 'AI前沿' },
      { value: 'digital', label: '数码评测' },
      { value: 'game', label: '游戏电竞' },
    ];

    // ---------- 小工具 ----------

    var STORAGE_KEY_MATERIALS = 'mw.materials';
    var STORAGE_KEY_SELECTED = 'mw.selected';

    /** 持久化抓取列表（配额/解析失败一律静默） */
    function persistMaterials(items) {
      try {
        localStorage.setItem(STORAGE_KEY_MATERIALS, JSON.stringify(items));
      } catch (e) { /* 存储不可用时忽略 */ }
    }

    /** 持久化勾选状态（Set → 数组） */
    function persistSelected(set) {
      try {
        localStorage.setItem(STORAGE_KEY_SELECTED, JSON.stringify(Array.from(set)));
      } catch (e) { /* 存储不可用时忽略 */ }
    }

    /** 挂载恢复：返回 { materials, selectedUrls }；存储损坏时返回空 */
    function restorePersisted() {
      var result = { items: [], urls: [] };
      try {
        var rawMaterials = localStorage.getItem(STORAGE_KEY_MATERIALS);
        if (rawMaterials) {
          result.items = normalizeItems(JSON.parse(rawMaterials));
        }
        var rawSelected = localStorage.getItem(STORAGE_KEY_SELECTED);
        if (rawSelected) {
          var arr = JSON.parse(rawSelected);
          if (Array.isArray(arr)) {
            result.urls = arr.filter(function (value) { return typeof value === 'string'; });
          }
        }
      } catch (e) {
        result.items = [];
        result.urls = [];
      }
      return result;
    }

    function formatHotScore(value) {
      var num = Number(value);
      if (!isFinite(num) || num < 0) num = 0;
      if (num >= 10000) return (num / 10000).toFixed(1) + ' 万';
      return String(Math.round(num));
    }

    function normalizeItems(raw) {
      if (!Array.isArray(raw)) return [];
      var items = [];
      for (var i = 0; i < raw.length; i++) {
        var item = raw[i];
        if (!item || typeof item !== 'object') continue;
        var title = typeof item.title === 'string' ? item.title.trim() : '';
        var url = typeof item.url === 'string' ? item.url.trim() : '';
        if (!title || !url) continue;
        var hotScore = Number(item.hotScore);
        items.push({
          platform: typeof item.platform === 'string' && item.platform ? item.platform : 'bilibili',
          title: title,
          url: url,
          cover: typeof item.cover === 'string' ? item.cover : '',
          hotScore: isFinite(hotScore) ? hotScore : 0,
          author: typeof item.author === 'string' ? item.author : '',
          publishTime: typeof item.publishTime === 'string' ? item.publishTime : '',
          tags: Array.isArray(item.tags) ? item.tags.map(String) : [],
          fetchedAt: typeof item.fetchedAt === 'string' ? item.fetchedAt : new Date().toISOString(),
        });
      }
      return items;
    }

    /**
     * 列表预览图地址：把"原始地址"换成"小图地址"，避免直出 1080x1920。
     * - 本地新闻图（/material-workbench/news-image?file=...）：追加 w=232，
     *   由 Host 端 sharp 实时缩放后返回（失败时回退原图，视觉不受影响）
     * - B 站封面（i*.hdslb.com）：追加 @320w_180h_1c.webp，命中图床裁剪后缀
     * - 其他来源（抖音/微博无封面，或外链已是小图）：原样返回
     */
    function previewCover(cover) {
      if (typeof cover !== 'string' || !cover) return typeof cover === 'string' ? cover : '';
      if (cover.indexOf('/material-workbench/news-image') === 0) {
        if (/[?&]w=\d+/.test(cover)) return cover;
        return cover + (cover.indexOf('?') === -1 ? '?' : '&') + 'w=232';
      }
      if (/^https?:\/\/i[0-9]\.hdslb\.com\//i.test(cover) && cover.indexOf('@') === -1) {
        return cover + '@320w_180h_1c.webp';
      }
      return cover;
    }

    // ---------- 挂载恢复缓存（懒计算一次，供 useState 初始化器复用） ----------
    var restoredCache = null;
    var restoredLogged = false;
    function getRestored() {
      if (!restoredCache) {
        var t0 = typeof performance !== 'undefined' ? performance.now() : 0;
        restoredCache = restorePersisted();
        if (!restoredLogged && typeof performance !== 'undefined') {
          restoredLogged = true;
          console.debug('[material-workbench] 恢复缓存素材 ' + restoredCache.items.length + ' 条，耗时 ' + (performance.now() - t0).toFixed(1) + 'ms');
        }
      }
      return restoredCache;
    }

    function downloadText(filename, text, mime) {
      var blob = new Blob([text], { type: mime });
      var objectUrl = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = objectUrl;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(objectUrl);
    }

    /** 复制到剪贴板：优先 navigator.clipboard，降级用 textarea + execCommand */
    async function copyText(text) {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        return navigator.clipboard.writeText(text);
      }
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0;pointer-events:none;';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      var ok = false;
      try {
        ok = document.execCommand('copy');
      } finally {
        document.body.removeChild(ta);
      }
      if (!ok) throw new Error('剪贴板写入被浏览器拒绝');
    }

    function toMarkdown(items, script, formatTime) {
      var lines = [
        '# 热门素材聚合（导出于 ' + formatTime + '）',
        '',
        '| 平台 | 标题 | 热度 | 链接 |',
        '|------|------|------|------|',
      ];
      for (var i = 0; i < items.length; i++) {
        var item = items[i];
        var title = String(item.title).replace(/\|/g, '\\|');
        lines.push('| ' + (PLATFORM_LABEL[item.platform] || item.platform) + ' | ' + title + ' | ' + item.hotScore + ' | ' + item.url + ' |');
      }
      if (script && script.trim()) {
        lines.push('', '## 口播脚本', '', script.trim());
      }
      return lines.join('\n');
    }

    /**
     * 同源 JSON 请求：处理网络失败 / 非 2xx / 非 JSON 响应，
     * 统一抛出带中文信息的 Error（上层转成友好横幅）。
     */
    async function fetchJson(path, options) {
      var response;
      try {
        response = await fetch(path, options);
      } catch (error) {
        throw new Error('宿主请求失败（' + (error && error.message ? error.message : '网络错误') + '）。请确认 Host 半部已安装、webServer 路由已注册。');
      }
      var text = await response.text();
      var body = null;
      if (text) {
        try { body = JSON.parse(text); } catch { body = null; }
      }
      if (!response.ok) {
        var detail = body && typeof body.error === 'string' ? body.error : 'HTTP ' + response.status;
        throw new Error('宿主返回错误：' + detail + '（' + path + '）');
      }
      if (!body) {
        throw new Error('宿主响应不是合法 JSON（' + path + '）。404 或中间层拦截时常见此形态。');
      }
      if (body.ok === false) {
        throw new Error(typeof body.error === 'string' ? body.error : '未知错误');
      }
      return body;
    }

    // ---------- 左侧边栏图标（owner props: { size, active }） ----------

    function SidebarIcon(props) {
      var size = Number(props && props.size) || 16;
      var active = Boolean(props && props.active);
      var color = active ? '#247bbf' : 'currentColor';
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        'aria-hidden': true,
      },
        h('path', {
          d: 'M4 13l5-5 4 4 7-7',
          stroke: color,
          strokeWidth: 2,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }),
        h('path', {
          d: 'M4 20h16',
          stroke: color,
          strokeWidth: 2,
          strokeLinecap: 'round',
        }),
      );
    }

    // ---------- 主面板组件 ----------

    function Workbench() {
      var materialsState = useState(function () { return getRestored().items; });
      var materials = materialsState[0];
      var setMaterials = materialsState[1];

      var selectedState = useState(function () { return new Set(getRestored().urls); });
      var selected = selectedState[0];
      var setSelected = selectedState[1];

      var filterState = useState('');
      var platformFilter = filterState[0];
      var setPlatformFilter = filterState[1];

      var newsSourceState = useState('toutiao');
      var newsSource = newsSourceState[0];
      var setNewsSource = newsSourceState[1];

      var newsKeywordState = useState('');
      var newsKeyword = newsKeywordState[0];
      var setNewsKeyword = newsKeywordState[1];

      var verticalDomainState = useState('');
      var verticalDomain = verticalDomainState[0];
      var setVerticalDomain = verticalDomainState[1];

      var loadStateS = useState('idle');
      var loadState = loadStateS[0];
      var setLoadState = loadStateS[1];

      var errorState = useState(null);
      var error = errorState[0];
      var setError = errorState[1];

      var infoState = useState(null);
      var info = infoState[0];
      var setInfo = infoState[1];

      var copiedState = useState(false);
      var copied = copiedState[0];
      var setCopied = copiedState[1];

      var scriptState = useState('');
      var script = scriptState[0];
      var setScript = scriptState[1];

      var busy = loadState !== 'idle';

      var copyTimerRef = useRef(null);
      var buildStartRef = useRef(0);
      var buildStatsRef = useRef({ count: 0, ms: 0 });

      var visibleMaterials = useMemo(function () {
        if (!platformFilter) return materials;
        return materials.filter(function (item) { return item.platform === platformFilter; });
      }, [materials, platformFilter]);

      var selectedItems = useMemo(function () {
        return materials.filter(function (item) { return selected.has(item.url); });
      }, [materials, selected]);

      // 挂载时从 localStorage 恢复抓取列表与勾选状态
      useEffect(function () {
        var t0 = typeof performance !== 'undefined' ? performance.now() : 0;
        var persisted = restorePersisted();
        if (persisted.items.length > 0) {
          setMaterials(persisted.items);
        }
        if (persisted.urls.length > 0) {
          setSelected(new Set(persisted.urls));
        }
        if (typeof performance !== 'undefined') {
          console.debug('[material-workbench] 恢复缓存素材 ' + persisted.items.length + ' 条，耗时 ' + (performance.now() - t0).toFixed(1) + 'ms');
          // 首帧渲染时间（effect 先于 paint 执行，rAF 回调发生在首帧之后）
          requestAnimationFrame(function () {
            console.debug('[material-workbench] 挂载到首帧，耗时 ' + (performance.now() - t0).toFixed(1) + 'ms');
          });
        }
        return function () {
          if (copyTimerRef.current !== null) {
            window.clearTimeout(copyTimerRef.current);
            copyTimerRef.current = null;
          }
        };
      }, []);

      // 抓取列表变更 → 写回 localStorage（restore 已在 useState 初始化器中完成，不会覆盖缓存）
      useEffect(function () {
        persistMaterials(materials);
      }, [materials]);

      // 勾选状态变更 → 写回 localStorage（同上）
      useEffect(function () {
        persistSelected(selected);
      }, [selected]);

      // 列表构建耗时（visibleMaterials 变化时打印一次，供 DevTools 观测）
      useEffect(function () {
        console.debug('[material-workbench] 渲染素材列表：' + buildStatsRef.current.count + ' 张卡片，JS 构建 ' + buildStatsRef.current.ms.toFixed(1) + 'ms');
        buildStatsRef.current = { count: 0, ms: 0 };
      }, [visibleMaterials]);

      var toggleOne = useCallback(function (url) {
        setSelected(function (prev) {
          var next = new Set(prev);
          if (next.has(url)) {
            next.delete(url);
          } else {
            next.add(url);
          }
          return next;
        });
      }, []);

      var toggleAllVisible = useCallback(function () {
        setSelected(function (prev) {
          var next = new Set(prev);
          var allVisibleSelected = visibleMaterials.length > 0
            && visibleMaterials.every(function (item) { return prev.has(item.url); });
          if (allVisibleSelected) {
            for (var i = 0; i < visibleMaterials.length; i++) next.delete(visibleMaterials[i].url);
          } else {
            for (var j = 0; j < visibleMaterials.length; j++) next.add(visibleMaterials[j].url);
          }
          return next;
        });
      }, [visibleMaterials]);

      var handleFetchHot = useCallback(async function () {
        setLoadState('fetching');
        setError(null);
        setInfo(null);
        try {
          var query = 'limit=20';
          if (platformFilter) query += '&platform=' + encodeURIComponent(platformFilter);
          var body = await fetchJson('/material-workbench/fetch-hot?' + query, { method: 'GET' });
          var items = normalizeItems(body.items);
          setMaterials(items);
          setSelected(new Set(items.map(function (item) { return item.url; })));
          setInfo(items.length > 0
            ? '已抓取 ' + items.length + ' 条素材'
            : '没有抓取到素材（接口可能限流或返回为空）');
        } catch (err) {
          setError('抓取失败：' + (err instanceof Error ? err.message : String(err)));
        } finally {
          setLoadState('idle');
        }
      }, [platformFilter]);

      var handleFetchNews = useCallback(async function () {
        setLoadState('fetching');
        setError(null);
        setInfo(null);
        try {
          var keyword = newsKeyword.trim();
          var body;
          if (verticalDomain) {
            // 垂直领域模式（优先）：只要选了具体领域就强制走 fetch-vertical，
            // 忽略「新闻源」下拉框，按需求覆盖全站热搜
            var vQuery = 'domain=' + encodeURIComponent(verticalDomain) + '&limit=20';
            if (keyword) vQuery += '&keyword=' + encodeURIComponent(keyword);
            body = await fetchJson('/material-workbench/fetch-vertical?' + vQuery, { method: 'GET' });
            var domainLabel = ({ tech: '科技圈', ai: 'AI前沿', digital: '数码评测', game: '游戏电竞' })[verticalDomain] || verticalDomain;
            var itemsV = normalizeItems(body.items);
            setMaterials(itemsV);
            setSelected(new Set(itemsV.map(function (item) { return item.url; })));
            if (itemsV.length > 0) {
              setInfo('已抓取 ' + itemsV.length + ' 条新闻（垂直领域：' + domainLabel + (keyword ? '，关键词：' + keyword : '') + '）');
            } else {
              setInfo('垂直领域「' + domainLabel + '」没有匹配到新闻（试试其他关键词）');
            }
          } else {
            // 全站热搜模式（垂直领域=不启用）：走原有 /material-workbench/fetch-news
            var query = 'source=' + encodeURIComponent(newsSource) + '&limit=20';
            if (keyword) query += '&keyword=' + encodeURIComponent(keyword);
            body = await fetchJson('/material-workbench/fetch-news?' + query, { method: 'GET' });
            var label = ({ toutiao: '今日头条', baidu: '百度热搜', weibo: '微博热搜' })[newsSource] || newsSource;
            var items = normalizeItems(body.items);
            setMaterials(items);
            setSelected(new Set(items.map(function (item) { return item.url; })));
            if (items.length > 0) {
              setInfo('已抓取 ' + items.length + ' 条新闻（' + label + (keyword ? '，关键词：' + keyword : '') + '）');
            } else {
              setInfo(items.length === 0
                ? '没有匹配到新闻（试试其他关键词，或留空抓取全站热榜）'
                : '抓取为空');
            }
          }
        } catch (err) {
          setError('抓取新闻失败：' + (err instanceof Error ? err.message : String(err)));
        } finally {
          setLoadState('idle');
        }
      }, [newsSource, newsKeyword, verticalDomain]);

      var handleGenerateScript = useCallback(async function () {
        if (selectedItems.length === 0) {
          setError('请先勾选需要生成脚本的素材');
          return;
        }
        setLoadState('generating');
        setError(null);
        setInfo(null);
        try {
          var body = await fetchJson('/material-workbench/generate-script', {
            method: 'POST',
            headers: { 'content-type': 'application/json; charset=utf-8' },
            body: JSON.stringify({ materials: selectedItems }),
          });
          var text = typeof body.text === 'string' ? body.text : '';
          setScript(text);
          setInfo('口播脚本已生成');
        } catch (err) {
          setError('生成脚本失败：' + (err instanceof Error ? err.message : String(err)));
        } finally {
          setLoadState('idle');
        }
      }, [selectedItems]);

      var handleExport = useCallback(function (format) {
        if (selectedItems.length === 0) {
          setError('请先勾选需要导出的素材');
          return;
        }
        var stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
        if (format === 'json') {
          downloadText('material-workbench-' + stamp + '.json', JSON.stringify(selectedItems, null, 2), 'application/json;charset=utf-8');
        } else {
          downloadText('material-workbench-' + stamp + '.md', toMarkdown(selectedItems, script, new Date().toLocaleString()), 'text/markdown;charset=utf-8');
        }
        setInfo('已导出 ' + selectedItems.length + ' 条素材（' + format.toUpperCase() + '）');
      }, [selectedItems, script]);

      var handleCopyScript = useCallback(async function () {
        var text = script;
        if (!text) {
          setInfo('请先生成脚本');
          return;
        }
        try {
          await copyText(text);
          setCopied(true);
          if (copyTimerRef.current !== null) {
            window.clearTimeout(copyTimerRef.current);
          }
          copyTimerRef.current = window.setTimeout(function () { setCopied(false); }, 1600);
        } catch (err) {
          setError('复制失败：' + (err instanceof Error ? err.message : String(err)));
        }
      }, [script]);

      var allVisibleSelected = visibleMaterials.length > 0
        && visibleMaterials.every(function (item) { return selected.has(item.url); });

      var filterOptions = PLATFORM_FILTERS.map(function (option) {
        return h('option', { key: option.value, value: option.value }, option.label);
      });
      var newsSourceOptions = NEWS_SOURCE_FILTERS.map(function (option) {
        return h('option', { key: option.value, value: option.value }, option.label);
      });
      var verticalDomainOptions = VERTICAL_DOMAIN_FILTERS.map(function (option) {
        return h('option', { key: option.value, value: option.value }, option.label);
      });

      var cards = [];
      if (visibleMaterials.length === 0) {
        cards.push(h('div', { key: 'empty', className: 'mw-empty' }, '暂无素材，点击「抓取热门」开始'));
      } else {
        buildStartRef.current = typeof performance !== 'undefined' ? performance.now() : 0;
        for (var idx = 0; idx < visibleMaterials.length; idx++) {
          (function (item) {
            buildStatsRef.current.count++;
            var checked = selected.has(item.url);
            var platformText = PLATFORM_LABEL[item.platform] || item.platform;
            var cardChildren = [
              h('input', {
                key: 'checkbox',
                type: 'checkbox',
                className: 'mw-checkbox',
                checked: checked,
                onChange: function () { toggleOne(item.url); },
              }),
              h('div', { key: 'cover', className: 'mw-cover', 'aria-hidden': true },
                item.cover ? h('img', {
                  className: 'mw-cover-img',
                  src: previewCover(item.cover),
                  alt: '',
                  width: 116,
                  height: 66,
                  loading: 'lazy',
                  decoding: 'async',
                  onError: function (event) { event.target.style.visibility = 'hidden'; },
                }) : null,
              ),
              h('div', { key: 'meta', className: 'mw-meta' },
                h('div', { className: 'mw-item-head' },
                  h('span', { className: 'mw-platform mw-platform-' + item.platform }, platformText),
                  h('span', { className: 'mw-hot' }, '热度 ' + formatHotScore(item.hotScore)),
                ),
                h('a', {
                  className: 'mw-item-title',
                  href: item.url,
                  target: '_blank',
                  rel: 'noreferrer noopener',
                  onClick: function (event) { event.stopPropagation(); },
                }, item.title),
                item.author ? h('div', { className: 'mw-author' }, item.author) : null,
              ),
            ];
            cards.push(h('label', {
              key: item.url,
              className: 'mw-card' + (checked ? ' mw-card-checked' : ''),
            }, cardChildren));
          })(visibleMaterials[idx]);
        }
        if (typeof performance !== 'undefined') {
          buildStatsRef.current.ms = performance.now() - buildStartRef.current;
          console.debug('[material-workbench] 列表构建完成，耗时 ' + buildStatsRef.current.ms.toFixed(1) + 'ms');
        }
      }

      var banners = [];
      if (loadState === 'generating') {
        banners.push(h('div', { key: 'gen', className: 'mw-banner mw-banner-info' }, '模型生成口播脚本中，请稍候…'));
      }
      if (error) {
        banners.push(h('div', { key: 'err', className: 'mw-banner mw-banner-error', role: 'alert' }, error));
      } else if (info) {
        banners.push(h('div', { key: 'info', className: 'mw-banner mw-banner-info' }, info));
      }

      var toolbar = h('div', { key: 'toolbar', className: 'mw-toolbar' },
        h('select', {
          className: 'mw-select',
          value: platformFilter,
          onChange: function (e) { setPlatformFilter(e.target.value); },
          disabled: busy,
          'aria-label': '平台筛选',
        }, filterOptions),
        h('select', {
          className: 'mw-select',
          value: newsSource,
          onChange: function (e) { setNewsSource(e.target.value); },
          disabled: busy,
          'aria-label': '新闻源',
          title: '选择新闻源',
        }, newsSourceOptions),
        h('select', {
          className: 'mw-select',
          value: verticalDomain,
          onChange: function (e) { setVerticalDomain(e.target.value); },
          disabled: busy,
          'aria-label': '垂直领域',
          title: '选择垂直领域（仅新闻源=新闻时生效）',
        }, verticalDomainOptions),
        h('input', {
          className: 'mw-input',
          type: 'text',
          value: newsKeyword,
          onChange: function (e) { setNewsKeyword(e.target.value); },
          onKeyDown: function (e) {
            if (e.key === 'Enter' && !busy) {
              e.preventDefault();
              handleFetchNews();
            }
          },
          disabled: busy,
          placeholder: '输入关键词检索（留空抓全站热榜）',
          'aria-label': '搜索关键词',
        }),
        h('button', { type: 'button', className: 'mw-btn mw-btn-primary', onClick: handleFetchHot, disabled: busy }, loadState === 'fetching' ? '抓取中…' : '抓取热门'),
        h('button', { type: 'button', className: 'mw-btn', onClick: handleFetchNews, disabled: busy }, '抓取新闻'),
        h('button', { type: 'button', className: 'mw-btn', onClick: toggleAllVisible, disabled: busy || visibleMaterials.length === 0 }, allVisibleSelected ? '取消全选' : '全选可见'),
        h('span', { className: 'mw-count' }, '已选 ' + selectedItems.length + ' / ' + materials.length),
        h('div', { className: 'mw-toolbar-right' },
          h('button', {
            type: 'button',
            className: 'mw-btn mw-btn-primary',
            onClick: handleGenerateScript,
            disabled: busy || selectedItems.length === 0,
          }, loadState === 'generating' ? '生成中…' : '生成脚本'),
          h('button', {
            type: 'button',
            className: 'mw-btn',
            onClick: function () { handleExport('json'); },
            disabled: busy || selectedItems.length === 0,
          }, '导出 JSON'),
          h('button', {
            type: 'button',
            className: 'mw-btn',
            onClick: function () { handleExport('md'); },
            disabled: busy || selectedItems.length === 0,
          }, '导出 Markdown'),
        ),
      );

      var scriptArea = h('div', {
        key: 'script-area',
        style: { display: script ? 'block' : 'none', background: '#000', color: '#fff', padding: '16px', marginTop: '16px', borderRadius: '8px' },
      },
        h('div', { style: { display: 'flex', justifyContent: 'flex-end', marginBottom: '8px' } },
          h('button', {
            type: 'button',
            className: 'mw-btn mw-btn-primary',
            onClick: handleCopyScript,
          }, copied ? '已复制 ✓' : '一键复制'),
        ),
        h('pre', {
          style: { margin: '10px 0 0 0', whiteSpace: 'pre-wrap', wordBreak: 'break-all', lineHeight: '1.6', fontSize: '14px', fontFamily: 'monospace', maxHeight: '400px', overflowY: 'auto' },
        }, script),
      );

      return h('div', { className: 'mw-root' },
        h('style', null, WORK_BENCH_CSS),
        h('header', { key: 'header', className: 'mw-header' },
          h('h2', { className: 'mw-title' }, '热门素材聚合工作台'),
          h('p', { className: 'mw-subtitle' }, '抓取热门 → 勾选素材 → 生成口播脚本 → 导出 JSON / Markdown'),
        ),
        toolbar,
        banners,
        h('div', { key: 'list', className: 'mw-list', role: 'list' }, cards),
        scriptArea,
      );
    }

    // ---------- 挂载 ----------

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('sidebar.panellist', function () {
          return ctx.slots.register({
            name: 'sidebar.panellist',
            id: 'material-workbench',
            order: 30,
            label: '热门素材',
          }, SidebarIcon);
        });
        ctx.slots.inject('main', function () {
          return ctx.slots.register({
            name: 'main',
            key: 'material-workbench',
          }, Workbench);
        });
      },
    };
  },
});
