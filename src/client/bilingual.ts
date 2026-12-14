/**
 * 双语对照面板：左原文 / 右译文，逐段成行，悬停整行高亮（CSS 实现，无需 JS）。
 *
 * 面板是**纯 DOM**（不用 React）：它被注入到 shell 自己渲染的思考块里，
 * 走自己的 DOM 生命周期，避免和 shell 的 React 树互相踩。
 *
 * 出译文的节奏是**逐段**的：每个段落单独发一次翻译请求（最多 2 个并发），
 * 谁先回来谁先显示 —— 不用等整段思考全部翻完。流式思考的尾巴仍然等它
 * 稳定（`tailSettleMs`）再翻，避免每个 token 打一次模型。
 *
 * 失败语义：单段翻译失败 → 右栏显示“翻译不可用”；纯代码段落 → 右栏显示
 * “技术内容，不翻译”（fail-open，原文永远在左栏）。
 */

import type { TranslateFailureCode } from '../shared'
import type { Translate } from './cordis'
import { fallbackTranslate, localize } from './locales'
import { isTechnicalOnly, normalizeMarkdownLite, paragraphsOf, renderSpansInto } from './text'
import type { TextTranslator, TranslateCallOptions, TranslateOutcome } from './translate'

export type PanelViewMode = 'dual' | 'dst' | 'src'

export interface BilingualPanelOptions {
  document: Document
  translator: TextTranslator
  t?: Translate
  /**
   * 运行中思考块的“尾巴稳定”判定窗口（毫秒）：最后一段这么久没再增长才送翻。
   * 默认 400ms；测试里调小。
   */
  tailSettleMs?: number
}

export interface BilingualPanel {
  readonly element: HTMLElement
  /**
   * 用最新原文刷新；内容没变则什么都不做。
   * @param running - 该思考块是否仍在流式输出。运行中时最后一段要“稳定”下来才送翻，
   *   否则每个 token 都会打一次模型。
   */
  update(text: string, running?: boolean): void
  /** 取消回填、移除 DOM。 */
  dispose(): void
}

/** 一行对照的 DOM 与状态。 */
interface Row {
  readonly root: HTMLElement
  readonly src: HTMLElement
  readonly dst: HTMLElement
  /** 本行当前对应的原文（去 Markdown 后的段落）。 */
  text: string
  /** 本行最近一次可复制的译文（纯技术/同语种段落则为原文）。 */
  translated?: string
  /** 文本版本：文本被改写就 +1，旧请求的结果据此丢弃。 */
  version: number
  /** 本次请求是否由用户显式点击「重试」触发（绕过宿主负缓存）。 */
  force?: boolean
}

/** 同时最多发几个段落请求（llama-server 默认有 4 个 slot）。 */
const MAX_CONCURRENT_REQUESTS = 2

/**
 * 创建面板（但尚未插入 DOM）。
 * 调用方负责把 `element` 放进思考块，并在卸载时调用 `dispose`。
 */
export function createBilingualPanel(options: BilingualPanelOptions): BilingualPanel {
  const { document: doc, translator } = options
  const tr = options.t ?? fallbackTranslate
  const controller = new AbortController()

  const root = doc.createElement('div')
  root.className = 'cotx-bi'
  root.setAttribute('data-cot-panel', '1')
  root.setAttribute('data-cot-view', 'dual')

  let rows: Row[] = []
  let lastText = ''
  let disposed = false
  let activeProvider = ''
  let copyTimer: ReturnType<typeof setTimeout> | undefined

  // 顶部轻量工具栏：视图切换（双栏 / 仅译文 / 仅原文）+ 一键复制译文
  const bar = doc.createElement('div')
  bar.className = 'cotx-bi-bar'

  const tabs = doc.createElement('div')
  tabs.className = 'cotx-bi-tabs'
  tabs.setAttribute('role', 'group')

  const viewDefs: ReadonlyArray<readonly [PanelViewMode, string]> = [
    ['dual', 'bi.viewDual'],
    ['dst', 'bi.viewDst'],
    ['src', 'bi.viewSrc'],
  ]
  const tabButtons = new Map<PanelViewMode, HTMLButtonElement>()
  const setViewMode = (mode: PanelViewMode): void => {
    root.setAttribute('data-cot-view', mode)
    for (const [key, button] of tabButtons) {
      const activeMode = key === mode
      button.className = activeMode ? 'cotx-bi-tab is-active' : 'cotx-bi-tab'
      button.setAttribute('aria-pressed', activeMode ? 'true' : 'false')
    }
  }
  for (const [mode, labelKey] of viewDefs) {
    const button = doc.createElement('button')
    button.type = 'button'
    button.className = mode === 'dual' ? 'cotx-bi-tab is-active' : 'cotx-bi-tab'
    button.setAttribute('data-cot-view-btn', mode)
    button.setAttribute('aria-pressed', mode === 'dual' ? 'true' : 'false')
    button.textContent = tr(labelKey)
    button.addEventListener('click', (event) => {
      event.stopPropagation()
      if (!disposed) setViewMode(mode)
    })
    tabButtons.set(mode, button)
    tabs.appendChild(button)
  }
  bar.appendChild(tabs)

  const copyBtn = doc.createElement('button')
  copyBtn.type = 'button'
  copyBtn.className = 'cotx-bi-copy'
  copyBtn.textContent = tr('bi.copy')
  copyBtn.addEventListener('click', (event) => {
    event.stopPropagation()
    if (disposed) return
    const output = rows.map((row) => row.translated ?? row.text).join('\n\n')
    const clipboard = doc.defaultView?.navigator?.clipboard ?? globalThis.navigator?.clipboard
    if (clipboard !== undefined && typeof clipboard.writeText === 'function') {
      void clipboard.writeText(output).catch(() => {})
    }
    copyBtn.textContent = tr('bi.copied')
    if (copyTimer !== undefined) clearTimeout(copyTimer)
    copyTimer = setTimeout(() => {
      copyTimer = undefined
      if (!disposed) copyBtn.textContent = tr('bi.copy')
    }, 1500)
  })
  bar.appendChild(copyBtn)
  root.appendChild(bar)

  const head = doc.createElement('div')
  head.className = 'cotx-bi-head'
  for (const key of ['bi.original', 'bi.translation'] as const) {
    const cell = doc.createElement('span')
    cell.className = 'cotx-bi-head-cell'
    cell.textContent = tr(key)
    head.appendChild(cell)
  }
  root.appendChild(head)

  const rowsBox = doc.createElement('div')
  rowsBox.className = 'cotx-bi-rows'
  root.appendChild(rowsBox)

  const note = doc.createElement('div')
  note.className = 'cotx-bi-note'
  note.textContent = tr('bi.note')
  root.appendChild(note)

  /** 实时在底部提示条追加当前实际使用的翻译引擎 / 缓存来源。 */
  const updateNoteProvider = (provider: string): void => {
    if (provider === '' || provider === 'none' || provider === 'same-language') return
    if (activeProvider !== '' && activeProvider !== 'cache' && provider === 'cache') return
    if (activeProvider === provider) return
    activeProvider = provider
    const label = localize(tr, `provider.${provider}`, provider)
    note.textContent = `${tr('bi.note')} · ${label}`
  }

  /** 等待发送的行；`active` 是正在飞的请求数。 */
  const pending: Row[] = []
  let active = 0

  /**
   * 运行中的思考块：最后一段还在增长，要等它**停止增长一小段时间**才送翻，
   * 否则每个 token 都会打一次模型。用定时器而不是“扫描轮数”，
   * 这样不会被我们自己的 DOM 写入触发的观察回调误判为“稳定”。
   */
  let settledTail: string | undefined
  let tailTimer: ReturnType<typeof setTimeout> | undefined
  const tailSettleMs = options.tailSettleMs ?? 400

  const setCell = (
    row: Row,
    state: 'loading' | 'done' | 'failed' | 'technical' | 'same-language',
    text: string,
  ) => {
    row.dst.setAttribute('data-cot-state', state)
    if (state === 'done') {
      renderSpansInto(doc, row.dst, text)
      return
    }
    row.dst.textContent = text
  }

  /** 根据 host 故障码给出可读提示，并附带单行「重试」按钮。 */
  const failureMessage = (code: TranslateFailureCode | undefined): string => {
    if (code === 'missing-runtime') return tr('bi.missingRuntime')
    if (code === 'missing-model') return tr('bi.missingModel')
    if (code === 'port-busy') return tr('bi.portBusy')
    return tr('bi.failed')
  }

  const renderFailedCell = (row: Row, code: TranslateFailureCode | undefined): void => {
    row.dst.setAttribute('data-cot-state', 'failed')
    row.dst.textContent = ''
    const label = doc.createElement('span')
    label.textContent = failureMessage(code)
    row.dst.appendChild(label)

    const retry = doc.createElement('button')
    retry.type = 'button'
    retry.className = 'cotx-bi-retry'
    retry.textContent = tr('bi.retry')
    retry.addEventListener('click', (event) => {
      event.stopPropagation()
      if (disposed) return
      row.version += 1
      row.force = true
      row.translated = undefined
      setCell(row, 'loading', tr('bi.loading'))
      const rowIndex = rows.indexOf(row)
      if (rowIndex >= 0) enqueue([rowIndex])
    })
    row.dst.appendChild(retry)
  }

  /** 建一行（左右两栏），左栏先渲染原文。 */
  const makeRow = (text: string, index: number): Row => {
    const row = doc.createElement('div')
    row.className = 'cotx-bi-row'
    row.setAttribute('data-cot-pair', String(index))

    const src = doc.createElement('div')
    src.className = 'cotx-bi-cell cotx-bi-src'
    renderSpansInto(doc, src, text)

    const dst = doc.createElement('div')
    dst.className = 'cotx-bi-cell cotx-bi-dst'
    dst.setAttribute('data-cot-state', 'loading')
    dst.textContent = tr('bi.loading')

    row.appendChild(src)
    row.appendChild(dst)
    rowsBox.appendChild(row)
    return { root: row, src, dst, text, version: 0 }
  }

  /** 铺结果：失败 / 纯技术 / 已是目标语言 / 正常译文四种状态。 */
  const applyOutcome = (row: Row, outcome: TranslateOutcome | undefined): void => {
    if (outcome === undefined || !outcome.ok) {
      if (controller.signal.aborted) return
      row.translated = undefined
      renderFailedCell(row, outcome?.errorCode)
      return
    }
    if (outcome.provider === 'none') {
      row.translated = row.text
      setCell(row, 'technical', tr('bi.technical'))
      return
    }
    if (outcome.provider === 'same-language') {
      row.translated = row.text
      setCell(row, 'same-language', tr('bi.sameLanguage'))
      return
    }
    row.translated = outcome.text
    setCell(row, 'done', outcome.text)
    updateNoteProvider(outcome.provider)
  }

  /** 发一个段落请求；文本在飞的过程中被改写或面板销毁时丢弃旧结果并中止请求。 */
  const startRequest = (row: Row): void => {
    const version = row.version
    const text = row.text
    const force = row.force === true
    row.force = false
    const callOptions: TranslateCallOptions = {
      ...(force ? { force: true } : {}),
      signal: controller.signal,
    }
    active += 1
    translator
      .translateMany([text], callOptions)
      .then((outcomes) => {
        if (disposed || controller.signal.aborted || row.version !== version) return
        applyOutcome(row, outcomes[0])
      })
      .catch(() => {
        if (disposed || controller.signal.aborted || row.version !== version) return
        renderFailedCell(row, undefined)
      })
      .finally(() => {
        active -= 1
        pump()
      })
  }

  /** 从队列里按并发上限往外发。 */
  const pump = (): void => {
    while (!disposed && active < MAX_CONCURRENT_REQUESTS && pending.length > 0) {
      const row = pending.shift()
      if (row === undefined) continue
      if (!row.root.isConnected) continue
      startRequest(row)
    }
  }

  /** 把若干行排进发送队列（已翻好的行跳过）。 */
  const enqueue = (indexes: readonly number[]): void => {
    for (const index of indexes) {
      const row = rows[index]
      if (row === undefined) continue
      if (row.dst.getAttribute('data-cot-state') !== 'loading') continue
      if (!pending.includes(row)) pending.push(row)
    }
    pump()
  }

  /** 该行若还在队列里就摘掉（文本变了要重新排队）。 */
  const forgetPending = (row: Row): void => {
    const index = pending.indexOf(row)
    if (index >= 0) pending.splice(index, 1)
  }

  /** 延迟补翻：每次尾巴变化都重置计时器，真正等它稳定满 `tailSettleMs` 才送翻。 */
  const scheduleTailFlush = (): void => {
    cancelTailFlush()
    tailTimer = setTimeout(() => {
      tailTimer = undefined
      if (!disposed) flushTail()
    }, tailSettleMs)
  }

  /** 把被压住的最后一段补翻（若已稳定）。 */
  const flushTail = (): void => {
    const tail = rows.length - 1
    if (tail < 0 || settledTail === undefined) {
      settledTail = undefined
      return
    }
    const row = rows[tail]
    if (row.text !== settledTail || row.dst.getAttribute('data-cot-state') !== 'loading') {
      settledTail = undefined
      return
    }
    settledTail = undefined
    enqueue([tail])
  }

  /** 取消待执行的尾巴补翻。 */
  const cancelTailFlush = (): void => {
    if (tailTimer === undefined) return
    clearTimeout(tailTimer)
    tailTimer = undefined
  }

  const update = (text: string, running = false): void => {
    if (disposed) return
    if (text === lastText) {
      // 文本这一轮没变；运行中交给定时器判断“稳定”，停止流式则立刻补翻。
      if (settledTail === undefined) return
      if (!running) {
        cancelTailFlush()
        flushTail()
      }
      return
    }
    lastText = text
    const paragraphs = paragraphsOf(text)
      .map((paragraph) => normalizeMarkdownLite(paragraph))
      .filter((paragraph) => paragraph !== '')

    const dirty: number[] = []
    const tailIndex = paragraphs.length - 1
    for (let index = 0; index < paragraphs.length; index += 1) {
      const paragraph = paragraphs[index]
      const existing = rows[index]
      if (existing === undefined) {
        const row = makeRow(paragraph, index)
        rows.push(row)
        // 运行中的最后一段先压住，等它停止增长再翻。
        if (running && index === tailIndex) {
          settledTail = paragraph
        } else {
          dirty.push(index)
        }
        continue
      }
      if (existing.text === paragraph) continue
      existing.text = paragraph
      existing.translated = undefined
      existing.version += 1
      forgetPending(existing)
      renderSpansInto(doc, existing.src, paragraph)
      setCell(existing, 'loading', tr('bi.loading'))
      if (running && index === tailIndex) {
        settledTail = paragraph
        continue
      }
      dirty.push(index)
    }
    if (!running) {
      settledTail = undefined
      cancelTailFlush()
    }
    if (rows.length > paragraphs.length) {
      for (const row of rows.slice(paragraphs.length)) row.root.remove()
      rows = rows.slice(0, paragraphs.length)
    }
    if (settledTail !== undefined) scheduleTailFlush()
    enqueue(dirty)
  }

  return {
    element: root,
    update,
    dispose() {
      disposed = true
      controller.abort()
      pending.length = 0
      cancelTailFlush()
      if (copyTimer !== undefined) {
        clearTimeout(copyTimer)
        copyTimer = undefined
      }
      root.remove()
    },
  }
}

/** 供测试断言：某行是否只含技术内容。 */
export { isTechnicalOnly }
