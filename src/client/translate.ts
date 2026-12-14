/**
 * Client 半的翻译流水线：切分 → 分批 → 同源请求 → 按原位拼回。
 *
 * 语义（ARCHITECTURE“翻译流水线”）：
 * - 只翻自然语言，技术片段由 strip.ts 分段保留；
 * - 多段（双语面板的每个段落）**合并成批**请求，避免一段一个请求；
 * - 失败 fail-open：返回原文与 ok=false，界面显示原文；
 * - 进程内缓存：同一段思考重渲染不重复请求（host 侧还有一层 LRU）。
 *
 * 不写 localStorage、不碰会话数据；译文只进组件状态。
 */

import type { TranslateFailureCode, TranslateResponse } from '../shared'
import { prefs } from './prefs'
import type { TextSpan } from './strip'
import {
  MAX_CHARS_PER_REQUEST,
  MAX_CHUNKS_PER_REQUEST,
  sentenceChunks,
  splitForTranslation,
} from './strip'
import { isAlreadyInTargetLanguage } from './text'

/** 同源路由（host 半注册，见 src/host/routes.ts）。 */
export const TRANSLATE_ENDPOINT = '/_cotx/translate'

/** 单次请求超时：首次冷启动拉起 llama-server + 加载 1.8B/7B 模型可能需要 10–40 秒，给足余量。 */
const REQUEST_TIMEOUT_MS = 60000

/** client 侧缓存条数上限。 */
const CACHE_LIMIT = 500

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

export interface TranslateOutcome {
  /** 是否拿到了可信译文；false 表示应显示原文。 */
  ok: boolean
  /** 拼好的整段文本（成功为译文，失败为原文）。 */
  text: string
  /** 实际 provider（"llamacpp" / "ollama" / "google" / "session" / "cache" / "" / "none"）。 */
  provider: string
  /** 失败时的脱敏原因码（供 UI 给出明确提示）。 */
  errorCode?: TranslateFailureCode
}

export interface TextTranslatorOptions {
  endpoint?: string
  timeoutMs?: number
  fetchImpl?: FetchLike
}

/** 一个待翻文本的翻译计划。 */
interface Plan {
  readonly original: string
  readonly spans: TextSpan[]
  readonly perSpan: Array<string[] | undefined>
  /** 该文本的块在全局 chunks 里的下标，按 (span, chunk) 顺序。 */
  readonly chunkIds: number[]
}

export interface TranslateCallOptions {
  /** 用户手动点击「重试」时绕过客户端与宿主缓存。 */
  force?: boolean
  /** 面板卸载/折叠时中止在飞请求，避免后端空烧 GPU。 */
  signal?: AbortSignal
}

/** 构造超时 + 外部取消的组合信号（兼容缺少 AbortSignal.any 的环境）。 */
function combineSignals(timeoutMs: number, external?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs)
  if (external === undefined) return timeout
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any([timeout, external])
  }
  return external
}

/** 一段文本 → 目标语言（同源 HTTP + 客户端缓存 + 在飞去重）。 */
export class TextTranslator {
  private readonly cache = new Map<string, TranslateOutcome>()
  /** 正在请求中的单段去重表：避免 auto 预热与手动展开重复打模型。 */
  private readonly inflight = new Map<
    string,
    Promise<{ outcome: TranslateOutcome; aborted: boolean }>
  >()
  private readonly endpoint: string
  private readonly timeoutMs: number
  private readonly fetchImpl: FetchLike | undefined
  /** 当前会话 id（「用对话模型翻译」档要用；host 拿它查会话模型）。 */
  private sessionId: string | undefined

  /** 清空译文缓存与在飞去重表（设置变化/换模型时调用）。 */
  clear(): void {
    this.cache.clear()
    this.inflight.clear()
  }

  /** 设置当前会话；仅在使用会话模型翻译时切换会话才清缓存（本地模型跨会话一致）。 */
  setSessionId(sessionId: string | undefined): void {
    if (this.sessionId === sessionId) return
    this.sessionId = sessionId
    if (prefs().useSessionModel) {
      this.cache.clear()
      this.inflight.clear()
    }
  }

  constructor(options: TextTranslatorOptions = {}) {
    this.endpoint = options.endpoint ?? TRANSLATE_ENDPOINT
    this.timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS
    this.fetchImpl = options.fetchImpl
  }

  /** 翻译一段文本；没有可翻内容或已是目标语言时原样返回且 ok=true。 */
  async translate(text: string, options?: TranslateCallOptions): Promise<TranslateOutcome> {
    const [only] = await this.translateMany([text], options)
    return only ?? { ok: false, text, provider: '' }
  }

  /**
   * 批量翻译多段文本，返回顺序与入参一致。
   * 所有文本的自然语言块合并成批发送（每批 ≤8 块 / ≤1200 字符）；
   * 已缓存、纯技术、已是目标语言以及正在飞的文本直接复用或跳过，绝不重复打模型。
   */
  async translateMany(
    texts: readonly string[],
    options?: TranslateCallOptions,
  ): Promise<TranslateOutcome[]> {
    const force = options?.force === true
    const signal = options?.signal
    const activeTarget = prefs().target
    const outcomes: Array<TranslateOutcome | undefined> = new Array(texts.length)
    const pendingJoins: Array<{
      index: number
      text: string
      promise: Promise<{ outcome: TranslateOutcome; aborted: boolean }>
    }> = []
    const plans: Plan[] = []
    const chunks: string[] = []
    const owners: number[] = []
    const failedTexts = new Set<number>()
    const resolvers = new Map<
      number,
      { resolve: (value: { outcome: TranslateOutcome; aborted: boolean }) => void; key: string }
    >()

    for (let index = 0; index < texts.length; index += 1) {
      const original = texts[index]
      const cached = force ? undefined : this.cache.get(original)
      if (cached !== undefined) {
        this.remember(original, cached)
        outcomes[index] = cached
        continue
      }
      if (!force) {
        const running = this.inflight.get(original)
        if (running !== undefined) {
          pendingJoins.push({ index, text: original, promise: running })
          continue
        }
      }
      const spans = splitForTranslation(original)
      // 只有含自然语言的片段才切块；纯空白片段（技术片段之间的缝隙）保持原样。
      const perSpan = spans.map((span) =>
        span.translate && span.text.trim() !== '' ? sentenceChunks(span.text) : undefined,
      )
      const chunkIds: number[] = []
      perSpan.forEach((batch, spanIndex) => {
        batch?.forEach((_chunk, chunkIndex) => {
          chunkIds.push(chunks.length)
          chunks.push(perSpan[spanIndex]![chunkIndex])
          owners.push(index)
        })
      })
      if (chunkIds.length === 0) {
        outcomes[index] = { ok: true, text: original, provider: 'none' }
        continue
      }
      // 段落自然语言部分已经是目标语言（如中文思考 + 目标简中）：直接跳过，不唤醒本地模型。
      if (activeTarget !== '' && isAlreadyInTargetLanguage(original, activeTarget)) {
        const skipped: TranslateOutcome = { ok: true, text: original, provider: 'same-language' }
        outcomes[index] = skipped
        continue
      }
      plans.push({ original, spans, perSpan, chunkIds })
      if (!force && !this.inflight.has(original)) {
        let resolveFn!: (value: { outcome: TranslateOutcome; aborted: boolean }) => void
        const shared = new Promise<{ outcome: TranslateOutcome; aborted: boolean }>((resolve) => {
          resolveFn = resolve
        })
        this.inflight.set(original, shared)
        resolvers.set(index, { resolve: resolveFn, key: original })
      }
    }

    if (plans.length > 0) {
      const translations: string[] = new Array(chunks.length).fill('')
      let provider = ''
      let errorCode: TranslateFailureCode | undefined
      const ranges = batchRanges(chunks.map((chunk) => chunk.length))
      for (const [start, end] of ranges) {
        if (signal?.aborted === true) {
          for (let index = start; index < end; index += 1) failedTexts.add(owners[index])
          break
        }
        try {
          const result = await this.request(chunks.slice(start, end), force, signal)
          result.translations.forEach((translation, offset) => {
            translations[start + offset] = translation
          })
          if (result.provider !== '') provider = result.provider
          if (result.errorCode !== undefined && errorCode === undefined) {
            errorCode = result.errorCode
          }
        } catch {
          for (let index = start; index < end; index += 1) failedTexts.add(owners[index])
        }
      }

      const callerAborted = signal?.aborted === true
      for (const plan of plans) {
        const index = owners[plan.chunkIds[0]]
        let outcome: TranslateOutcome
        if (failedTexts.has(index) || plan.chunkIds.some((id) => translations[id].trim() === '')) {
          outcome = {
            ok: false,
            text: plan.original,
            provider: '',
            ...(errorCode === undefined ? {} : { errorCode }),
          }
        } else {
          const assembled = assemble(plan, translations)
          outcome = {
            ok: true,
            text: assembled,
            provider: provider === '' ? 'cache' : provider,
          }
          this.remember(plan.original, outcome)
        }
        outcomes[index] = outcome
        const entry = resolvers.get(index)
        if (entry !== undefined) {
          this.inflight.delete(entry.key)
          entry.resolve({ outcome, aborted: callerAborted && !outcome.ok })
        }
      }
    }

    if (pendingJoins.length > 0) {
      const joined = await Promise.all(pendingJoins.map((item) => item.promise))
      const retryIndices: number[] = []
      const retryTexts: string[] = []
      pendingJoins.forEach((item, offset) => {
        const result = joined[offset]
        if (result.aborted && signal?.aborted !== true) {
          retryIndices.push(item.index)
          retryTexts.push(item.text)
        } else {
          outcomes[item.index] = result.outcome
        }
      })
      if (retryTexts.length > 0) {
        const retried = await this.translateMany(retryTexts, options)
        retryIndices.forEach((targetIndex, offset) => {
          outcomes[targetIndex] = retried[offset]
        })
      }
    }

    return outcomes.map(
      (outcome, index) => outcome ?? { ok: false, text: texts[index], provider: '' },
    )
  }

  private remember(text: string, outcome: TranslateOutcome): void {
    this.cache.delete(text)
    this.cache.set(text, outcome)
    if (this.cache.size <= CACHE_LIMIT) return
    const oldest = this.cache.keys().next()
    if (!oldest.done) this.cache.delete(oldest.value)
  }

  private async request(
    segments: string[],
    force = false,
    signal?: AbortSignal,
  ): Promise<TranslateResponse> {
    const fetchImpl = this.fetchImpl ?? globalThis.fetch
    const body: Record<string, unknown> = { segments }
    if (this.sessionId !== undefined) body.sessionId = this.sessionId
    if (force) body.force = true
    const response = await fetchImpl(this.endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: combineSignals(this.timeoutMs, signal),
    })
    if (!response.ok) throw new Error(`translate: HTTP ${response.status}`)
    const payload = (await response.json()) as TranslateResponse
    if (
      !Array.isArray(payload.translations) ||
      payload.translations.length !== segments.length ||
      typeof payload.provider !== 'string'
    ) {
      throw new Error('translate: malformed response')
    }
    return payload
  }
}

/** 按全局块下标分批：每批 ≤8 块、≤1200 字符。 */
function batchRanges(lengths: readonly number[]): Array<[number, number]> {
  const ranges: Array<[number, number]> = []
  let start = 0
  let chars = 0
  for (let index = 0; index < lengths.length; index += 1) {
    const length = lengths[index]
    if (
      index > start &&
      (index - start >= MAX_CHUNKS_PER_REQUEST || chars + length > MAX_CHARS_PER_REQUEST)
    ) {
      ranges.push([start, index])
      start = index
      chars = 0
    }
    chars += length
  }
  if (start < lengths.length) ranges.push([start, lengths.length])
  return ranges
}

/** 按原顺序拼回：技术片段原样，自然语言块保留原有首尾空白与换行（不吞代码前后空格与段落折行）。 */
function assemble(plan: Plan, translations: readonly string[]): string {
  let cursor = 0
  return plan.spans
    .map((span, spanIndex) => {
      if (!span.translate) return span.text
      const chunks = plan.perSpan[spanIndex]
      if (chunks === undefined || chunks.length === 0) return span.text
      const values: string[] = []
      for (let index = 0; index < chunks.length; index += 1) {
        const sourceChunk = chunks[index]
        const leading = sourceChunk.match(/^\s*/)?.[0] ?? ''
        const trailing = sourceChunk.match(/\s*$/)?.[0] ?? ''
        const translated = translations[plan.chunkIds[cursor]].trim()
        values.push(`${leading}${translated}${trailing}`)
        cursor += 1
      }
      return values.join('')
    })
    .join('')
}

/** 组件共用的默认实例（懒创建，避免模块加载时就摸 fetch）。 */
let shared: TextTranslator | undefined

export function sharedTranslator(): TextTranslator {
  shared ??= new TextTranslator()
  return shared
}
