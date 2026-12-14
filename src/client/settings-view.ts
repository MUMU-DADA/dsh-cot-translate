/**
 * 设置页：DSH「设置 → 思维链翻译」整个页面（`settings.section` 槽位）。
 *
 * 纯 React + 原生控件（不依赖 ui-primitives），所有数据走自己的 host 路由：
 *   GET  /_cotx/state
 *   POST /_cotx/settings
 *   POST /_cotx/setup
 *   POST /_cotx/runtime/install
 *   POST /_cotx/models/download | /_cotx/models/cancel | /_cotx/models/delete
 *   POST /_cotx/restart | /_cotx/stop | /_cotx/cache/clear | /_cotx/selftest
 * 改动即时生效（host 会重建翻译器并按需重启本地服务，client 同步重建已展开的双语面板）。
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { createElement as h } from 'react'
import type { ReactElement } from 'react'
import { apiGet, apiPost } from './api'
import type { Translate } from './cordis'
import { currentLocale, fallbackTranslate, formatNumber, localize } from './locales'
import { bumpPrefsRevision, loadPrefs, setPrefs } from './prefs'

/** host `/state` 的形状（只声明用到的字段）。 */
interface ModelStatusLike {
  id: string
  label: string
  bundled: boolean
  note: string
  noteKey?: string
  sizeMB: number
  installed: boolean
  bytes: number
  license: string
  copyright: string
  source: string
}

interface DownloadStateLike {
  id: string
  phase: 'idle' | 'downloading' | 'done' | 'error'
  received: number
  total: number
  speedBps?: number
  error?: string
}

interface RuntimeInstallStateLike {
  phase: 'idle' | 'fetching' | 'downloading' | 'extracting' | 'done' | 'error'
  received: number
  total: number
  speedBps?: number
  version?: string
  error?: string
}

interface AcceleratorDiagnosticsLike {
  gpu: boolean
  backend: string
  device: string
  fallbackCpu: boolean
}

interface RuntimeDiagnosticsLike {
  binFound: boolean
  binPath: string
  managedBin: boolean
  modelReady: boolean
  modelPath: string
  activeModelId: string
  managedRunning?: boolean
  idleUnloadAt?: number
  lastError?: string
  accelerator?: AcceleratorDiagnosticsLike
  install: RuntimeInstallStateLike
}

interface SetupDiagnosticsLike {
  ready: boolean
  missing: Array<'runtime' | 'model'>
}

interface SettingsLike {
  enabled: boolean
  mode: 'semi' | 'auto'
  modelId: string
  useSessionModel: boolean
  allowOnline: boolean
  target: string
  localPort?: number
  llamaBin?: string
  idleMinutes?: number
}

interface CacheStatsLike {
  entries: number
  bytes: number
  limitBytes: number
  dir: string
}

interface LanguageLike {
  code: string
  en: string
  zh: string
}

interface StateLike {
  settings: SettingsLike
  models: ModelStatusLike[]
  download: DownloadStateLike[]
  chain: string[]
  enabled: boolean
  target: string
  bundledReady: boolean
  cache: CacheStatsLike
  languages: LanguageLike[]
  localPort: number
  runtime?: RuntimeDiagnosticsLike
  setup?: SetupDiagnosticsLike
}

interface PortStatusLike {
  port: number
  free: boolean
  ours: boolean
}

interface SelfTestLike {
  ok: boolean
  provider: string
  ms: number
  perSegmentMs: number
  segments: number
  errorCode?:
    | 'disabled'
    | 'missing-runtime'
    | 'missing-model'
    | 'port-busy'
    | 'runtime-error'
    | 'all-unavailable'
    | 'failed'
  error?: string
}

/** 构建时由 esbuild `define` 注入的插件版本号。 */
declare const __COTX_VERSION__: string

export interface SettingsSectionProps {
  /** 宿主的本地化函数（注册时声明了 locale 才有）。 */
  t?: Translate
  /** 订阅界面语言变化（让设置页在切换语言后立即重渲染）。 */
  subscribeLocale?: (callback: () => void) => () => void
}

/** 按大小显示（MB / GB）。 */
function sizeText(mb: number): string {
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`
}

/** 进度百分比（无总长时返回 0）。 */
function percent(received: number, total: number): number {
  if (total <= 0) return 0
  return Math.min(100, Math.round((received / total) * 100))
}

/** 字节数 → 人类可读（KB / MB / GB）。 */
function bytesText(bytes: number): string {
  const oneDecimal = { minimumFractionDigits: 1, maximumFractionDigits: 1 }
  if (bytes < 1024) return `${formatNumber(bytes)} B`
  if (bytes < 1024 * 1024) return `${formatNumber(bytes / 1024, oneDecimal)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${formatNumber(bytes / 1024 / 1024, oneDecimal)} MB`
  return `${formatNumber(bytes / 1024 / 1024 / 1024, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} GB`
}

/** 按当前 UI 语言格式化目标语言下拉项名称（中文界面用中文名，其它界面优先浏览器本地化名或英文名）。 */
function displayLanguageName(language: LanguageLike): string {
  const locale = currentLocale().toLowerCase()
  if (locale.startsWith('zh')) return language.zh
  try {
    if (typeof Intl !== 'undefined' && typeof Intl.DisplayNames === 'function') {
      const display = new Intl.DisplayNames([locale], { type: 'language' }).of(language.code)
      if (typeof display === 'string' && display !== '' && display !== language.code) {
        return `${display} (${language.en})`
      }
    }
  } catch {
    // 浏览器不支持该语言码：回退英文名
  }
  return language.en
}

/** 是否存在进行中的模型下载或引擎安装任务。 */
function isBackgroundBusy(state: StateLike | null): boolean {
  if (state === null) return false
  const modelActive = (state.download ?? []).some((item) => item.phase === 'downloading')
  const installPhase = state.runtime?.install.phase
  const runtimeActive =
    installPhase === 'fetching' || installPhase === 'downloading' || installPhase === 'extracting'
  return modelActive || runtimeActive
}

/** 设置页组件。 */
export function SettingsSection(props: SettingsSectionProps): ReactElement {
  const tr = props.t ?? fallbackTranslate
  const [state, setState] = useState<StateLike | null>(null)
  const [error, setError] = useState<string>('')
  const [busy, setBusy] = useState<string>('')
  const [test, setTest] = useState<SelfTestLike | null>(null)
  const [portDraft, setPortDraft] = useState<string>('')
  const [binDraft, setBinDraft] = useState<string>('')
  // 语言切换时强制重渲染（t 是按当前 locale 动态解析的）
  const [, setLocaleTick] = useState(0)
  const [portStatus, setPortStatus] = useState<PortStatusLike | null>(null)
  const polling = useRef<ReturnType<typeof setInterval> | undefined>(undefined)
  const wasBackgroundBusy = useRef<boolean>(false)

  const refresh = useCallback(async () => {
    try {
      const next = await apiGet<StateLike>('/_cotx/state')
      const nowBusy = isBackgroundBusy(next)
      if (wasBackgroundBusy.current && !nowBusy) {
        // 后台下载/安装刚刚结束：同步最新设置并通知已展开的双语面板立即重译。
        setPrefs(next.settings)
        bumpPrefsRevision()
      }
      wasBackgroundBusy.current = nowBusy
      setState(next)
      setError('')
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    }
  }, [])

  useEffect(() => {
    void refresh()
    return () => {
      if (polling.current !== undefined) clearInterval(polling.current)
    }
  }, [refresh])

  // 有模型下载或引擎安装任务时轮询进度
  const backgroundActive = isBackgroundBusy(state)
  useEffect(() => {
    if (!backgroundActive) {
      if (polling.current !== undefined) {
        clearInterval(polling.current)
        polling.current = undefined
      }
      return
    }
    if (polling.current !== undefined) return
    polling.current = setInterval(() => {
      void refresh()
    }, 500)
    return () => {
      if (polling.current !== undefined) {
        clearInterval(polling.current)
        polling.current = undefined
      }
    }
  }, [backgroundActive, refresh])

  const patch = useCallback(async (next: Partial<SettingsLike>) => {
    setBusy('save')
    try {
      const updated = await apiPost<StateLike>('/_cotx/settings', next)
      setState(updated)
      setPrefs(updated.settings)
      setError('')
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setBusy('')
    }
  }, [])

  const download = useCallback(
    async (id: string) => {
      setBusy(`download:${id}`)
      try {
        await apiPost('/_cotx/models/download', { id })
        wasBackgroundBusy.current = true
        await refresh()
      } catch (caught) {
        setError(caught instanceof Error ? caught.message : String(caught))
      } finally {
        setBusy('')
      }
    },
    [refresh],
  )

  const cancelDownload = useCallback(
    async (id: string) => {
      setBusy(`cancel:${id}`)
      try {
        const updated = await apiPost<StateLike>('/_cotx/models/cancel', { id })
        setState(updated)
        setError('')
      } catch (caught) {
        setError(caught instanceof Error ? caught.message : String(caught))
      } finally {
        setBusy('')
      }
    },
    [],
  )

  const installRuntime = useCallback(async () => {
    setBusy('runtime')
    try {
      await apiPost('/_cotx/runtime/install')
      wasBackgroundBusy.current = true
      await refresh()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setBusy('')
    }
  }, [refresh])

  const runSetup = useCallback(async () => {
    setBusy('setup')
    try {
      await apiPost('/_cotx/setup')
      wasBackgroundBusy.current = true
      await refresh()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setBusy('')
    }
  }, [refresh])

  const remove = useCallback(async (id: string) => {
    setBusy(`delete:${id}`)
    try {
      const updated = await apiPost<StateLike>('/_cotx/models/delete', { id })
      setState(updated)
      setPrefs(updated.settings)
      bumpPrefsRevision()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setBusy('')
    }
  }, [])

  useEffect(() => {
    const unsubscribe = props.subscribeLocale?.(() => {
      setLocaleTick((tick) => tick + 1)
    })
    return unsubscribe
  }, [props.subscribeLocale])

  const checkPort = useCallback(async (port: number) => {
    try {
      setPortStatus(await apiGet<PortStatusLike>(`/_cotx/port?port=${port}`))
    } catch {
      setPortStatus(null)
    }
  }, [])

  // 端口与自定义二进制草稿跟随设置；并探测一次端口状态（放在 checkPort 定义之后，避免 TDZ）
  useEffect(() => {
    if (state === null) return
    setPortDraft(String(state.localPort))
    void checkPort(state.localPort)
  }, [state?.localPort, checkPort])

  useEffect(() => {
    if (state === null) return
    setBinDraft(state.settings.llamaBin ?? '')
  }, [state?.settings.llamaBin])

  const applyPort = useCallback(async () => {
    const value = Number(portDraft)
    if (!Number.isInteger(value) || value < 1024 || value > 65535) {
      setError(tr('set.portInvalid'))
      return
    }
    setBusy('port')
    try {
      const updated = await apiPost<StateLike>('/_cotx/settings', { localPort: value })
      setState(updated)
      setPrefs(updated.settings)
      bumpPrefsRevision()
      setError('')
      await checkPort(value)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setBusy('')
    }
  }, [portDraft, checkPort, tr])

  const applyBin = useCallback(async () => {
    setBusy('bin')
    try {
      const updated = await apiPost<StateLike>('/_cotx/settings', { llamaBin: binDraft.trim() })
      setState(updated)
      setPrefs(updated.settings)
      bumpPrefsRevision()
      setError('')
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setBusy('')
    }
  }, [binDraft])

  const restartService = useCallback(async () => {
    setBusy('restart')
    try {
      const updated = await apiPost<StateLike>('/_cotx/restart')
      setState(updated)
      setPrefs(updated.settings)
      bumpPrefsRevision()
      setError('')
      await checkPort(updated.localPort)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setBusy('')
    }
  }, [checkPort])

  const stopService = useCallback(async () => {
    setBusy('stop')
    try {
      const updated = await apiPost<StateLike>('/_cotx/stop')
      setState(updated)
      setError('')
      await checkPort(updated.localPort)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setBusy('')
    }
  }, [checkPort])

  const clearCache = useCallback(async () => {
    setBusy('cache')
    try {
      const updated = await apiPost<StateLike>('/_cotx/cache/clear')
      setState(updated)
      setPrefs(updated.settings)
      bumpPrefsRevision()
      setError('')
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setBusy('')
    }
  }, [])

  const selftest = useCallback(async () => {
    setBusy('selftest')
    setTest(null)
    try {
      const result = await apiPost<SelfTestLike>('/_cotx/selftest', undefined, 180000)
      setTest(result)
      await loadPrefs()
      await refresh()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setBusy('')
    }
  }, [refresh])

  const heading = h('h2', { className: 'cotx-set-title' }, tr('set.title'))
  const intro = h('p', { className: 'cotx-set-intro' }, tr('set.intro'))

  if (state === null) {
    return h(
      'div',
      { className: 'cotx-set' },
      heading,
      h('p', { className: 'cotx-set-hint' }, error === '' ? tr('set.loading') : error),
    )
  }

  const settings = state.settings
  const runtime = state.runtime
  const setup = state.setup
  const needsSetup =
    setup !== undefined ? !setup.ready : !state.bundledReady && !state.models.some((m) => m.installed)
  const downloadOf = (id: string) => state.download.find((item) => item.id === id)
  const runtimeInstall = runtime?.install
  const runtimeInstalling =
    runtimeInstall?.phase === 'fetching' ||
    runtimeInstall?.phase === 'downloading' ||
    runtimeInstall?.phase === 'extracting'

  const toggleRow = (
    label: string,
    checked: boolean,
    onChange: (value: boolean) => void,
    hint?: string,
  ) =>
    h(
      'div',
      { className: 'cotx-set-row' },
      h(
        'div',
        { className: 'cotx-set-label' },
        label,
        hint === undefined ? null : h('div', { className: 'cotx-set-hint' }, hint),
      ),
      h(
        'label',
        { className: 'cotx-set-switch' },
        h('input', {
          type: 'checkbox',
          checked,
          onChange: (event: { target: { checked: boolean } }) => onChange(event.target.checked),
        }),
      ),
    )

  const formatTransfer = (
    received: number,
    total: number,
    speedBps: number | undefined,
    fallbackText: string,
  ): string => {
    const speedSuffix =
      speedBps !== undefined && speedBps > 0 ? ` · ${bytesText(speedBps)}/s` : ''
    if (total > 0) {
      return `${bytesText(received)} / ${bytesText(total)} · ${percent(received, total)}%${speedSuffix}`
    }
    if (received > 0) {
      return `${bytesText(received)}${speedSuffix}`
    }
    return fallbackText
  }

  const renderProgressTrack = (received: number, total: number, indeterminate: boolean): ReactElement =>
    h(
      'div',
      { className: 'cotx-set-bar-track', role: 'progressbar', 'aria-valuenow': indeterminate ? undefined : percent(received, total), 'aria-valuemin': 0, 'aria-valuemax': 100 },
      h('div', {
        className: indeterminate ? 'cotx-set-bar is-indeterminate' : 'cotx-set-bar',
        style: indeterminate ? undefined : { width: `${percent(received, total)}%` },
      }),
    )

  const activeModelDownloads = state.download.filter((item) => item.phase === 'downloading')
  const setupTasksActive = busy === 'setup' || runtimeInstalling || activeModelDownloads.length > 0

  const setupProgressItems: ReactElement[] = []
  if (runtimeInstalling && runtimeInstall !== undefined) {
    const indeterminate = runtimeInstall.phase !== 'downloading' || runtimeInstall.total <= 0
    const detailText =
      runtimeInstall.phase === 'fetching'
        ? tr('set.runtimeFetching')
        : runtimeInstall.phase === 'extracting'
          ? tr('set.runtimeExtracting')
          : formatTransfer(
              runtimeInstall.received,
              runtimeInstall.total,
              runtimeInstall.speedBps,
              tr('set.connecting'),
            )
    setupProgressItems.push(
      h(
        'div',
        { className: 'cotx-set-progress-card', key: 'setup-runtime' },
        h(
          'div',
          { className: 'cotx-set-progress-head' },
          h('span', null, tr('set.setupCheckRuntime')),
          h('span', { className: 'cotx-set-hint cotx-set-progress-text' }, detailText),
        ),
        renderProgressTrack(runtimeInstall.received, runtimeInstall.total, indeterminate),
      ),
    )
  }
  for (const item of activeModelDownloads) {
    const modelMeta = state.models.find((model) => model.id === item.id)
    const indeterminate = item.total <= 0
    const detailText = formatTransfer(
      item.received,
      item.total,
      item.speedBps,
      tr('set.connecting'),
    )
    setupProgressItems.push(
      h(
        'div',
        { className: 'cotx-set-progress-card', key: `setup-model-${item.id}` },
        h(
          'div',
          { className: 'cotx-set-progress-head' },
          h('span', null, modelMeta?.label ?? item.id),
          h(
            'div',
            { className: 'cotx-set-progress-meta' },
            h('span', { className: 'cotx-set-hint cotx-set-progress-text' }, detailText),
            h(
              'button',
              {
                type: 'button',
                className: 'cotx-set-btn cotx-set-btn-danger cotx-set-btn-sm',
                disabled: busy === `cancel:${item.id}`,
                onClick: () => {
                  void cancelDownload(item.id)
                },
              },
              tr('set.cancel'),
            ),
          ),
        ),
        renderProgressTrack(item.received, item.total, indeterminate),
      ),
    )
  }
  if (busy === 'setup' && setupProgressItems.length === 0) {
    setupProgressItems.push(
      h(
        'div',
        { className: 'cotx-set-progress-card', key: 'setup-starting' },
        h(
          'div',
          { className: 'cotx-set-progress-head' },
          h('span', null, tr('set.setupRunning')),
          h('span', { className: 'cotx-set-hint cotx-set-progress-text' }, tr('set.connecting')),
        ),
        renderProgressTrack(0, 0, true),
      ),
    )
  }

  const setupBanner = needsSetup
    ? h(
        'div',
        { className: 'cotx-set-banner' },
        h(
          'div',
          { className: 'cotx-set-banner-head' },
          h('div', { className: 'cotx-set-banner-title' }, tr('set.setupTitle')),
          h(
            'button',
            {
              type: 'button',
              className: 'cotx-set-btn cotx-set-btn-primary',
              disabled: busy === 'setup' || backgroundActive,
              onClick: () => {
                void runSetup()
              },
            },
            busy === 'setup' || backgroundActive ? tr('set.setupRunning') : tr('set.setupAction'),
          ),
        ),
        h('div', { className: 'cotx-set-hint' }, tr('set.setupHint')),
        h(
          'div',
          { className: 'cotx-set-checks' },
          runtime !== undefined
            ? h(
                'span',
                { className: runtime.binFound ? 'cotx-set-ok' : 'cotx-set-bad' },
                `${runtime.binFound ? '✓' : '✗'} ${tr('set.setupCheckRuntime')}`,
              )
            : null,
          h(
            'span',
            {
              className:
                (runtime?.modelReady ?? state.bundledReady) ? 'cotx-set-ok' : 'cotx-set-bad',
            },
            `${(runtime?.modelReady ?? state.bundledReady) ? '✓' : '✗'} ${tr('set.setupCheckModel')}`,
          ),
        ),
        setupTasksActive
          ? h('div', { className: 'cotx-set-setup-progress' }, ...setupProgressItems)
          : null,
      )
    : null

  const runtimeProgressText =
    runtimeInstall === undefined
      ? ''
      : formatTransfer(
          runtimeInstall.received,
          runtimeInstall.total,
          runtimeInstall.speedBps,
          tr('set.connecting'),
        )

  const runtimeInstallStatusText =
    runtimeInstall === undefined
      ? ''
      : runtimeInstall.phase === 'fetching'
        ? tr('set.runtimeFetching')
        : runtimeInstall.phase === 'downloading'
          ? `${tr('set.runtimeDownloading')} ${runtimeProgressText}`
          : runtimeInstall.phase === 'extracting'
            ? tr('set.runtimeExtracting')
            : runtimeInstall.phase === 'error' && runtimeInstall.error !== undefined
              ? `${tr('set.runtimeInstallFailed')}: ${runtimeInstall.error}`
              : ''

  const idleMinutes = settings.idleMinutes ?? 5
  const idlePresetValues = [1, 3, 5, 10, 30, 0]
  const idleOptions = idlePresetValues.includes(idleMinutes)
    ? idlePresetValues
    : [...idlePresetValues.slice(0, -1), idleMinutes, 0]

  const backendDisplayName = (backend: string): string => {
    if (backend === 'metal') return 'Metal GPU'
    if (backend === 'vulkan') return 'Vulkan GPU'
    if (backend === 'cuda') return 'CUDA GPU'
    if (backend === 'rocm') return 'ROCm GPU'
    if (backend === 'sycl') return 'SYCL GPU'
    return backend.toUpperCase()
  }

  const acceleratorText =
    runtime?.accelerator === undefined
      ? ''
      : runtime.accelerator.fallbackCpu
        ? tr('set.runtimeAccelCpuFallback')
        : runtime.accelerator.gpu
          ? tr('set.runtimeAccelGpu', {
              device: runtime.accelerator.device,
              backend: backendDisplayName(runtime.accelerator.backend),
            })
          : runtime.accelerator.backend === 'cpu'
            ? tr('set.runtimeAccelCpu')
            : ''

  const runtimeActivityText =
    runtime === undefined || !runtime.binFound
      ? ''
      : runtime.managedRunning === true
        ? idleMinutes === 0
          ? tr('set.runtimeRunningAlways')
          : tr('set.runtimeRunning', { minutes: idleMinutes })
        : tr('set.runtimeSleeping')

  const runtimeCard =
    runtime === undefined
      ? null
      : h(
          'div',
          { className: 'cotx-set-runtime-card' },
          h(
            'div',
            { className: 'cotx-set-runtime-top' },
            h(
              'div',
              { className: 'cotx-set-label' },
              tr('set.runtime'),
              h('div', { className: 'cotx-set-hint' }, tr('set.runtimeHint')),
              h(
                'div',
                { className: runtime.binFound ? 'cotx-set-ok cotx-set-path' : 'cotx-set-bad' },
                runtime.binFound
                  ? tr('set.runtimeFound', { path: runtime.binPath })
                  : tr('set.runtimeMissing'),
              ),
              acceleratorText === ''
                ? null
                : h('div', { className: 'cotx-set-hint' }, acceleratorText),
              runtimeActivityText === ''
                ? null
                : h('div', { className: 'cotx-set-hint' }, runtimeActivityText),
              runtime.lastError === undefined
                ? null
                : h(
                    'div',
                    { className: 'cotx-set-bad' },
                    tr('set.runtimeLastError', { detail: runtime.lastError }),
                  ),
              runtimeInstallStatusText === ''
                ? null
                : h(
                    'div',
                    {
                      className:
                        runtimeInstall?.phase === 'error' ? 'cotx-set-bad' : 'cotx-set-hint',
                    },
                    runtimeInstallStatusText,
                  ),
              runtimeInstalling || busy === 'runtime'
                ? h(
                    'div',
                    { className: 'cotx-set-progress' },
                    renderProgressTrack(
                      runtimeInstall?.received ?? 0,
                      runtimeInstall?.total ?? 0,
                      runtimeInstall?.phase !== 'downloading' || (runtimeInstall?.total ?? 0) <= 0,
                    ),
                  )
                : null,
            ),
            h(
              'div',
              { className: 'cotx-set-actions' },
              h(
                'button',
                {
                  type: 'button',
                  className: runtime.binFound ? 'cotx-set-btn' : 'cotx-set-btn cotx-set-btn-primary',
                  disabled: busy === 'runtime' || runtimeInstalling,
                  onClick: () => {
                    void installRuntime()
                  },
                },
                runtime.binFound ? tr('set.runtimeReinstall') : tr('set.runtimeInstall'),
              ),
              runtime.managedRunning === true
                ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'cotx-set-btn',
                      disabled: busy === 'stop',
                      onClick: () => {
                        void stopService()
                      },
                    },
                    tr('set.stopNow'),
                  )
                : null,
              h(
                'button',
                {
                  type: 'button',
                  className: 'cotx-set-btn',
                  disabled: busy === 'restart',
                  onClick: () => {
                    void restartService()
                  },
                },
                tr('set.restart'),
              ),
            ),
          ),
          h(
            'div',
            { className: 'cotx-set-runtime-path-row' },
            h('input', {
              type: 'text',
              className: 'cotx-set-input-wide',
              placeholder: tr('set.runtimeBinPlaceholder'),
              value: binDraft,
              onChange: (event: { target: { value: string } }) => setBinDraft(event.target.value),
              onKeyDown: (event: { key: string }) => {
                if (event.key === 'Enter') void applyBin()
              },
            }),
            h(
              'button',
              {
                type: 'button',
                className: 'cotx-set-btn',
                disabled: busy === 'bin',
                onClick: () => {
                  void applyBin()
                },
              },
              tr('set.runtimeSave'),
            ),
          ),
        )

  const modelOptions = state.models.map((model) =>
    h(
      'option',
      {
        key: model.id,
        value: model.id,
        disabled: !model.installed,
      },
      `${model.label}${model.installed ? '' : `（${tr('set.notDownloaded')}）`}`,
    ),
  )

  const modelRows = state.models.map((model) => {
    const progress = downloadOf(model.id)
    const downloading = progress?.phase === 'downloading'
    const startingDownload = busy === `download:${model.id}`
    const showProgress = downloading || startingDownload
    const canDownload = !startingDownload && !downloading
    const received = progress?.received ?? 0
    const total = progress?.total ?? 0
    const indeterminate = !downloading || total <= 0
    return h(
      'div',
      { className: 'cotx-set-model', key: model.id },
      h(
        'div',
        { className: 'cotx-set-model-main' },
        h(
          'div',
          { className: 'cotx-set-model-name' },
          model.label,
          model.bundled ? h('span', { className: 'cotx-set-badge' }, tr('set.bundled')) : null,
        ),
        h('div', { className: 'cotx-set-hint' }, localize(tr, model.noteKey, model.note)),
        h(
          'div',
          { className: 'cotx-set-hint' },
          `${model.license} · ${model.copyright} · ${model.source}`,
        ),
        h(
          'div',
          { className: 'cotx-set-hint' },
          model.installed
            ? `${tr('set.installed')} · ${bytesText(model.bytes)}`
            : `${tr('set.notInstalled')} · ${tr('set.aboutSize')} ${sizeText(model.sizeMB)}`,
          progress?.phase === 'error' && progress.error !== undefined
            ? ` · ${tr('set.downloadFailed')}: ${progress.error}`
            : null,
        ),
        showProgress
          ? h(
              'div',
              { className: 'cotx-set-progress' },
              renderProgressTrack(received, total, indeterminate),
              h(
                'span',
                { className: 'cotx-set-hint cotx-set-progress-text' },
                formatTransfer(received, total, progress?.speedBps, tr('set.connecting')),
              ),
            )
          : null,
      ),
      h(
        'div',
        { className: 'cotx-set-actions' },
        // 下载中展示「取消」按钮，空闲时展示单一操作按钮（未安装 → 下载；已安装 → 更新）。
        downloading
          ? h(
              'button',
              {
                type: 'button',
                className: 'cotx-set-btn cotx-set-btn-danger',
                disabled: busy === `cancel:${model.id}`,
                onClick: () => {
                  void cancelDownload(model.id)
                },
              },
              tr('set.cancel'),
            )
          : h(
              'button',
              {
                type: 'button',
                className:
                  !model.installed && model.bundled ? 'cotx-set-btn cotx-set-btn-primary' : 'cotx-set-btn',
                disabled: !canDownload,
                onClick: () => {
                  void download(model.id)
                },
              },
              model.installed ? tr('set.update') : tr('set.download'),
            ),
        !model.bundled && model.installed
          ? h(
              'button',
              {
                type: 'button',
                className: 'cotx-set-btn cotx-set-btn-danger',
                disabled: busy === `delete:${model.id}` || downloading,
                onClick: () => {
                  void remove(model.id)
                },
              },
              tr('set.delete'),
            )
          : null,
      ),
    )
  })

  const modeRow = h(
    'div',
    { className: 'cotx-set-row' },
    h(
      'div',
      { className: 'cotx-set-label' },
      tr('set.mode'),
      h('div', { className: 'cotx-set-hint' }, tr('set.modeHint')),
    ),
    h(
      'div',
      { className: 'cotx-set-segmented' },
      h(
        'label',
        { className: `cotx-set-seg${settings.mode === 'semi' ? ' is-active' : ''}` },
        h('input', {
          type: 'radio',
          name: 'cotx-mode',
          checked: settings.mode === 'semi',
          onChange: () => {
            void patch({ mode: 'semi' })
          },
        }),
        tr('set.modeSemi'),
      ),
      h(
        'label',
        { className: `cotx-set-seg${settings.mode === 'auto' ? ' is-active' : ''}` },
        h('input', {
          type: 'radio',
          name: 'cotx-mode',
          checked: settings.mode === 'auto',
          onChange: () => {
            void patch({ mode: 'auto' })
          },
        }),
        tr('set.modeAuto'),
      ),
    ),
  )

  const targetRow = h(
    'div',
    { className: 'cotx-set-row' },
    h(
      'div',
      { className: 'cotx-set-label' },
      tr('set.target'),
      h('div', { className: 'cotx-set-hint' }, tr('set.targetHint')),
    ),
    h(
      'select',
      {
        className: 'cotx-set-select',
        value: settings.target,
        onChange: (event: { target: { value: string } }) => {
          void patch({ target: event.target.value })
        },
      },
      settings.target === ''
        ? h('option', { key: 'unset', value: '' }, tr('set.targetUnset'))
        : null,
      state.languages.map((language) =>
        h('option', { key: language.code, value: language.code }, displayLanguageName(language)),
      ),
    ),
  )

  const portStatusText =
    portStatus === null
      ? ''
      : portStatus.free
        ? tr('set.portFree')
        : portStatus.ours
          ? tr('set.portOurs')
          : tr('set.portBusy')

  const portHealthy = portStatus !== null && (portStatus.free || portStatus.ours)

  const idleRow = h(
    'div',
    { className: 'cotx-set-row' },
    h(
      'div',
      { className: 'cotx-set-label' },
      tr('set.idle'),
      h('div', { className: 'cotx-set-hint' }, tr('set.idleHint')),
    ),
    h(
      'select',
      {
        className: 'cotx-set-select',
        value: String(idleMinutes),
        onChange: (event: { target: { value: string } }) => {
          void patch({ idleMinutes: Number(event.target.value) })
        },
      },
      idleOptions.map((minutes) =>
        h(
          'option',
          { key: String(minutes), value: String(minutes) },
          minutes === 0
            ? tr('set.idleOptionNever')
            : minutes === 5
              ? tr('set.idleOptionRecommended', { minutes })
              : tr('set.idleOptionMinutes', { minutes }),
        ),
      ),
    ),
  )

  const portRow = h(
    'div',
    { className: 'cotx-set-row' },
    h(
      'div',
      { className: 'cotx-set-label' },
      tr('set.port'),
      h('div', { className: 'cotx-set-hint' }, tr('set.portHint')),
      portStatusText === ''
        ? null
        : h(
            'div',
            {
              className: portHealthy ? 'cotx-set-ok' : 'cotx-set-bad',
            },
            portStatusText,
          ),
    ),
    h(
      'div',
      { className: 'cotx-set-actions' },
      h('input', {
        type: 'number',
        className: 'cotx-set-input',
        min: 1024,
        max: 65535,
        value: portDraft,
        onChange: (event: { target: { value: string } }) => setPortDraft(event.target.value),
        onKeyDown: (event: { key: string }) => {
          if (event.key === 'Enter') void applyPort()
        },
      }),
      h(
        'button',
        {
          type: 'button',
          className: 'cotx-set-btn',
          disabled: busy === 'port',
          onClick: () => {
            void applyPort()
          },
        },
        tr('set.portSave'),
      ),
    ),
  )

  const cacheRow = h(
    'div',
    { className: 'cotx-set-row' },
    h(
      'div',
      { className: 'cotx-set-label' },
      tr('set.cache'),
      h(
        'div',
        { className: 'cotx-set-hint' },
        tr('set.cacheHint', { limit: bytesText(state.cache.limitBytes) }),
      ),
      h(
        'div',
        { className: 'cotx-set-hint' },
        tr('set.cacheUsage', {
          used: bytesText(state.cache.bytes),
          limit: bytesText(state.cache.limitBytes),
          entries: String(state.cache.entries),
        }),
      ),
    ),
    h(
      'div',
      { className: 'cotx-set-actions' },
      h(
        'button',
        {
          type: 'button',
          className: 'cotx-set-btn',
          disabled: busy === 'cache' || state.cache.entries === 0,
          onClick: () => {
            void clearCache()
          },
        },
        busy === 'cache' ? tr('set.cacheCleared') : tr('set.cacheClear'),
      ),
    ),
  )

  const formatSelfTestError = (result: SelfTestLike): string => {
    if (result.errorCode === 'missing-runtime') return tr('set.selftestMissingRuntime')
    if (result.errorCode === 'missing-model') return tr('set.selftestMissingModel')
    if (result.errorCode === 'port-busy') return tr('set.selftestPortBusy')
    if (result.errorCode === 'runtime-error') {
      return tr('set.selftestRuntimeError', { detail: result.error ?? '' })
    }
    if (result.errorCode === 'all-unavailable') return tr('set.selftestAllUnavailable')
    return result.error ?? ''
  }

  const testRow = h(
    'div',
    { className: 'cotx-set-row' },
    h(
      'div',
      { className: 'cotx-set-label' },
      tr('set.selftest'),
      h('div', { className: 'cotx-set-hint' }, tr('set.selftestHint')),
    ),
    h(
      'div',
      { className: 'cotx-set-actions' },
      h(
        'button',
        {
          type: 'button',
          className: 'cotx-set-btn',
          disabled: busy === 'selftest',
          onClick: () => {
            void selftest()
          },
        },
        busy === 'selftest' ? tr('set.selftestRunning') : tr('set.selftestStart'),
      ),
      test === null
        ? null
        : h(
            'span',
            { className: test.ok ? 'cotx-set-ok' : 'cotx-set-bad' },
            test.ok
              ? tr('set.selftestResult', {
                  api: localize(tr, `provider.${test.provider}`, test.provider),
                  ms: test.perSegmentMs,
                })
              : `${tr('set.selftestFailed')}: ${formatSelfTestError(test)}`,
          ),
    ),
  )

  const footer = h(
    'div',
    { className: 'cotx-set-footer' },
    h('div', null, tr('set.copyright')),
    h(
      'div',
      { className: 'cotx-set-footer-sub' },
      typeof __COTX_VERSION__ === 'string'
        ? tr('set.version', { version: __COTX_VERSION__ })
        : tr('set.versionUnknown'),
    ),
    h('div', { className: 'cotx-set-footer-sub' }, tr('set.thirdParty')),
  )

  return h(
    'div',
    { className: 'cotx-set' },
    heading,
    intro,
    error === '' ? null : h('p', { className: 'cotx-set-bad' }, error),
    setupBanner,
    toggleRow(
      tr('set.enabled'),
      settings.enabled,
      (value) => {
        void patch({ enabled: value })
      },
      tr('set.enabledHint'),
    ),
    modeRow,
    targetRow,
    runtimeCard,
    h(
      'div',
      { className: 'cotx-set-row' },
      h(
        'div',
        { className: 'cotx-set-label' },
        tr('set.model'),
        h('div', { className: 'cotx-set-hint' }, tr('set.modelHint')),
      ),
      h(
        'select',
        {
          className: 'cotx-set-select',
          value: settings.modelId,
          onChange: (event: { target: { value: string } }) => {
            void patch({ modelId: event.target.value })
          },
        },
        modelOptions,
      ),
    ),
    h('div', { className: 'cotx-set-models' }, ...modelRows),
    h(
      'div',
      { className: 'cotx-set-row' },
      h(
        'div',
        { className: 'cotx-set-label' },
        tr('set.sessionModel'),
        h('div', { className: 'cotx-set-hint' }, tr('set.sessionModelHint')),
      ),
      h(
        'label',
        { className: 'cotx-set-switch' },
        h('input', {
          type: 'checkbox',
          checked: settings.useSessionModel,
          onChange: (event: { target: { checked: boolean } }) => {
            void patch({ useSessionModel: event.target.checked })
          },
        }),
      ),
    ),
    toggleRow(
      tr('set.allowOnline'),
      settings.allowOnline === true,
      (value) => {
        void patch({ allowOnline: value })
      },
      tr('set.allowOnlineHint'),
    ),
    cacheRow,
    idleRow,
    portRow,
    testRow,
    h(
      'p',
      { className: 'cotx-set-hint' },
      `${tr('set.chain')}: ${state.chain
        .map((id) => localize(tr, `provider.${id}`, id))
        .join(' → ')}`,
    ),
    footer,
  )
}
