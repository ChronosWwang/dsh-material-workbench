/**
 * 智能层：DSH 模型口播脚本生成器
 * ================================================================
 *
 * 调用关系：
 *   视图层（用户勾选素材）→ scriptGenerator → DSH Host 侧 llm 服务（流式）
 *
 * 设计要点：
 * 1. **可选注入**：不把 `llm` 声明为宿主插件的硬依赖（`inject: ['llm']`），
 *    而是通过 `ctx.inject(['llm'], ...)` 按需激活；`llm` 不存在时本模块不注册、
 *    不抛错，插件整体仍可加载，仅"生成脚本"功能降级（对应风险点二）。
 * 2. **超时隔离**：每次生成自带 AbortController + 定时器，超时抛出明确中文错误；
 *    模型服务挂起不会拖死视图层。
 * 3. **流式拼装**：`for await (const chunk of llm.stream(...))` 收集 `text-delta`，
 *    `finish` 块类型为 `error`/`aborted` 时视为失败（含 message 与 code）。
 * 4. **空流保护**：模型只输出 reasoning、或被截断导致正文为空时，抛错而非返回空串。
 * 5. 本模块只做"素材 → 提示词 → 流式调用 → 拼装文本"，不做任何持久化与导出。
 *
 * 兼容性说明：
 * - 生成参数 `provider` / `model` 不在此模块内写死（DSH 各 profile 的 provider
 *   不同），必须由调用方从插件 Config 传入（如 modelProvider / modelName），
 *   缺少时抛出明确错误，绝不假默认。
 * - `messages[].content` 采用 pi-ai 风格的 content block 数组（type: 'text'）；
 *   若运行时模型端报错，可在此处把 content 降级为纯字符串。
 * ================================================================
 */

export const PLATFORM_GUIDES = {
  bilibili: '中长口播：节奏平稳、信息密度大、适合 3~5 分钟解说结构（钩子→干货→收尾）',
  douyin: '前 3 秒必须有钩子：强反差/强提问/强情绪开场，整体短平快、口语化',
  weibo: '短平快：控制在 140 字以内的口播感，适合快速刷资讯的节奏',
};

const DEFAULT_TIMEOUT_MS = 30 * 1000;
const DEFAULT_MAX_TOKENS = 2048;
const DEFAULT_TEMPERATURE = 0.8;

/**
 * 创建脚本生成器（可选注入模型服务）。
 *
 * `llm` 为 null/undefined 时返回降级生成器：`available === false`，
 * 调用 `generateScript` 会抛出明确的中文错误，而不会触碰未定义对象。
 *
 * @param {object|null} llm  ctx.inject(['llm'], (llm) => ...) 回调里拿到的服务，或 ctx.get('llm') 的返回值
 * @param {object} [defaults]  默认参数（provider / model / timeoutMs / maxTokens / temperature）
 */
export function createScriptGenerator(llm, defaults = {}) {
  if (!llm || typeof llm.stream !== 'function') {
    // 可选注入失效（服务缺失 / 注入对象不对）：进入降级态，不抛错、不崩插件
    return {
      available: false,
      async generateScript() {
        throw new Error(
          '无法获取模型服务：请检查 cordis.patch.yml 中的 modelProvider / modelName 配置，'
            + '并确认 DSH 已启用对应 LLM provider（Settings → Models）。抓取与导出功能不受影响。',
        );
      },
    };
  }

  return {
    available: true,

    /**
     * 为一批素材生成口播脚本。
     *
     * @param {Array<object>} materials  MaterialItem 数组（platform/title/url/hotScore/author）
     * @param {object} [options]        覆盖 defaults 的参数：provider/model/timeoutMs/maxTokens/temperature
     * @returns {Promise<string>} 生成的口播脚本文本
     */
    async generateScript(materials, options = {}) {
      const selected = Array.isArray(materials)
        ? materials.filter((item) => item && typeof item === 'object')
        : [];
      if (selected.length === 0) {
        throw new Error('未选中任何素材：请先勾选需要生成脚本的热门素材');
      }
      if (selected.length > 30) {
        throw new Error('单次最多生成 30 个素材的脚本，请分批处理以免超出模型上下文');
      }

      const config = { ...defaults, ...options };
      const provider = config.provider;
      const model = config.model;
      const timeoutMs = toPositiveNumber(config.timeoutMs, DEFAULT_TIMEOUT_MS);
      const maxTokens = toPositiveNumber(config.maxTokens, DEFAULT_MAX_TOKENS);
      const temperature = toFiniteNumber(config.temperature, DEFAULT_TEMPERATURE);
      if (!provider || typeof provider !== 'string') {
        throw new Error('缺少模型 provider：请在 host 插件 Config 中提供（例如 modelProvider），不要硬编码');
      }
      if (!model || typeof model !== 'string') {
        throw new Error('缺少模型 model：请在 host 插件 Config 中提供（例如 modelName），不要硬编码');
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      let streamed = '';
      try {
        const prompt = buildPrompt(selected);
        const stream = llm.stream({
          provider,
          model,
          system: buildSystemPrompt(),
          messages: [
            {
              role: 'user',
              content: [{ type: 'text', text: prompt }],
            },
          ],
          maxTokens,
          temperature,
          signal: controller.signal,
        });

        for await (const chunk of stream) {
          if (!chunk || typeof chunk !== 'object') continue;
          switch (chunk.type) {
            case 'text-delta':
              streamed += typeof chunk.text === 'string' ? chunk.text : '';
              break;
            case 'finish': {
              const reason = chunk.reason;
              if (reason && (reason.kind === 'error' || reason.kind === 'aborted')) {
                const failure = reason.failure || {};
                const detail = failure.message || '模型未返回原因说明';
                const code = failure.code ? `（${failure.code}）` : '';
                throw new Error(`模型调用失败${code}：${detail}`);
              }
              break;
            }
            // reasoning-delta / tool-call-delta / usage 等一律忽略，只拿正文
            default:
              break;
          }
        }

        const text = streamed.trim();
        if (!text) {
          throw new Error('模型返回空脚本（可能全为 reasoning、被 maxTokens 截断或被中断）');
        }
        return text;
      } catch (error) {
        if (error && error.name === 'AbortError') {
          throw new Error(`模型生成超时（超过 ${timeoutMs}ms）：素材可能过多，请分批生成或调大 timeoutMs`);
        }
        throw error;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

/**
 * 可选注入：把模型服务装配进本生成器。
 *
 * 由宿主插件（index.js / apply）在创建期调用；`llm` 不存在时该 fiber 不激活，
 * 宿主插件仍能正常加载（视图层会显示"模型服务不可用"而不是崩溃）。
 *
 * 返回值由 ctx.inject 决定（通常为 disposer），由宿主插件负责释放。
 */
export function registerScriptGeneration(ctx, defaults = {}) {
  if (!ctx || typeof ctx.inject !== 'function') {
    throw new TypeError('registerScriptGeneration 需要一个有效的 cordis 上下文（ctx.inject 缺失）');
  }
  return ctx.inject(['llm'], (llm) => {
    createScriptGenerator(llm, defaults);
    return () => {};
  });
}

/**
 * 便捷判定：当前 profile 是否可用模型服务（不创建 fiber、不抛错）。
 * 视图层可用它决定"生成脚本"按钮是可用态还是降级态。
 */
export function isModelServiceAvailable(ctx) {
  try {
    if (ctx && typeof ctx.get === 'function') {
      return Boolean(ctx.get('llm'));
    }
    return Boolean(ctx && ctx.llm);
  } catch {
    return false;
  }
}

/** ---------------- 内部工具 ---------------- */

function toPositiveNumber(value, fallback) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? num : fallback;
}

function toFiniteNumber(value, fallback) {
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
}

function buildSystemPrompt() {
  return [
    '你是一名短视频口播脚本作者。',
    '目标：根据给定的热门素材，产出可直接口播的中文脚本。',
    '规则：',
    '1. 只输出脚本正文，不要解释、不要致歉、不要额外说明。',
    '2. 按平台风格来写，每个素材之间用空行分隔。',
    '3. 每个素材先给出一个钩子句，再展开正文，最后一句收尾。',
  ].join('\n');
}

function buildPrompt(materials) {
  const sections = materials.map((item, index) => {
    const platform = item.platform || 'unknown';
    const title = cleanField(item.title) || '(无标题)';
    const url = cleanField(item.url) || '';
    const author = cleanField(item.author) || '';
    const hotScore = Number.isFinite(Number(item.hotScore)) ? Number(item.hotScore) : 0;
    const guide = PLATFORM_GUIDES[platform] || '按通用口播风格写。';

    return [
      `【素材 ${index + 1}】`,
      `平台：${platform}｜风格：${guide}`,
      `标题：${title}`,
      author ? `作者：${author}` : null,
      `热度：${hotScore}`,
      url ? `链接：${url}` : null,
    ]
      .filter(Boolean)
      .join('\n');
  });

  return [
    '下面是一批热门素材，请逐个生成口播脚本：',
    '',
    sections.join('\n\n'),
  ].join('\n');
}

function cleanField(value) {
  return String(value ?? '').trim();
}