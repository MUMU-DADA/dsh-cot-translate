/**
 * 设置/模型/运行时安装/自测的编排层：host 路由背后的大脑。
 *
 * 职责：
 * - 持有当前设置（持久化在 `~/.dsh/cot-translate/settings.json`）；
 * - 按设置重建 `Translator`（模型/端口/运行时/在线开关变化立即生效，并清空负缓存与内存 LRU）；
 * - 提供模型列表/下载/删除、llama-server 一键安装、首次一键配置（setup）、速度自测、诊断状态。
 */

import { existsSync } from 'node:fs'
import type { ProviderState, TranslateFailureCode, TranslateResponse } from '../shared'
import { Translator } from './chain'
import type { CotConfig, ProviderId } from './config'
import { normalizeConfig } from './config'
import { LANGUAGES, type Language } from './languages'
import {
  installLlamaRuntime,
  managedLlamaServerBin,
  runtimeInstallState,
  type InstallRuntimeOptions,
  type RuntimeInstallState,
} from './llama-install'
import {
  adoptLegacyModel,
  cancelModelDownload,
  deleteModel,
  downloadModel,
  downloadStateOf,
  findModel,
  listModels,
  resolveFallbackModel,
  resolveModelPath,
  type DownloadState,
  type ModelStatus,
} from './models'
import { PersistentCache, type CacheStats } from './persistent-cache'
import type { FetchLike, TranslateContext } from './providers'
import {
  clearCpuFallback,
  defaultLlamaServerBin,
  defaultModelPath,
  idleUnloadAt,
  isCpuFallback,
  isManagedServerRunning,
  lastLocalServerError,
  probeLlamaDevices,
  probePort,
  resolveExplicitLlamaBin,
  scheduleIdleUnload,
  stopLocalServer,
  type AcceleratorBackend,
  type RuntimeDeps,
} from './runtime'
import { createSessionModelProvider, type SessionModelHooks } from './session-model'
import {
  DEFAULT_MODEL_ID,
  FALLBACK_TARGET,
  loadSettings,
  patchSettings,
  type CotSettings,
} from './settings'

export interface ControlDeps {
  /** profile patch 里的静态配置（baseURL、timeout 等）。 */
  staticConfig?: unknown
  fetchImpl?: FetchLike
  log?: (message: string) => void
  /**
   * 「用当前对话的模型翻译」的宿主能力。用 getter 而不是对象：宿主服务是异步
   * 就绪的（`ctx.inject(['llm','sessions'])` 回调里才拿到），拿到后 `refresh()` 即可。
   */
  sessionModel?: () => SessionModelHooks | undefined
  /** 本地服务拉起/停止的测试注入。 */
  launchDeps?: RuntimeDeps
  /** `llama-server` 自动安装器的测试注入。 */
  runtimeInstallDeps?: InstallRuntimeOptions
}

/** 本地硬件加速诊断快照（供设置页展示当前实际使用的 GPU / CPU 回退状态）。 */
export interface AcceleratorDiagnostics {
  gpu: boolean
  backend: AcceleratorBackend
  device: string
  fallbackCpu: boolean
}

/** 本地推理运行时的诊断快照（不含密钥、不含原文）。 */
export interface RuntimeDiagnostics {
  /** 是否找到可用的 `llama-server` 可执行文件。 */
  binFound: boolean
  /** 实际命中的可执行文件路径（未找到为空串）。 */
  binPath: string
  /** 是否为插件内置安装器托管的二进制。 */
  managedBin: boolean
  /** 是否存在可用的本地 GGUF 模型文件。 */
  modelReady: boolean
  /** 当前实际使用的模型路径（未就绪为空串）。 */
  modelPath: string
  /** 当前实际生效的目录模型 id（缺失为空串）。 */
  activeModelId: string
  /** 插件拉起的本地服务是否正在运行（false 表示已休眠、0 显存/内存占用）。 */
  managedRunning: boolean
  /** 计划闲置自动卸载的时间戳（ms；未排队或常驻模式为 undefined）。 */
  idleUnloadAt?: number
  /** 最近一次启动本地服务失败的脱敏原因（无错误为 undefined）。 */
  lastError?: string
  /** 探测到的 GPU / CPU 加速后端信息。 */
  accelerator?: AcceleratorDiagnostics
  /** `llama-server` 下载/安装进度。 */
  install: RuntimeInstallState
}

/** 首次安装 / 缺失依赖摘要，驱动设置页顶部一键配置引导。 */
export interface SetupDiagnostics {
  ready: boolean
  missing: Array<'runtime' | 'model'>
}

/** 设置页一次读取的全部状态。 */
export interface ControlState {
  settings: CotSettings
  models: ModelStatus[]
  download: DownloadState[]
  /** 当前生效的 provider 链（排障用）。 */
  chain: string[]
  enabled: boolean
  target: string
  /** 插件默认兜底模型是否就位（缺失时设置页引导下载）。 */
  bundledReady: boolean
  /** 磁盘译文缓存的占用情况。 */
  cache: CacheStats
  /** 本地服务端口（设置页显示/调整）。 */
  localPort: number
  /** 可选的目标语言（设置页下拉用）。 */
  languages: readonly Language[]
  /** 本地推理引擎与模型就绪诊断。 */
  runtime: RuntimeDiagnostics
  /** 首次环境检查摘要。 */
  setup: SetupDiagnostics
}

/** 自测结果。 */
export interface SelfTestResult {
  ok: boolean
  provider: string
  /** 整批耗时（毫秒）。 */
  ms: number
  /** 平均每段耗时（毫秒）。 */
  perSegmentMs: number
  segments: number
  /** 给客户端本地化用的稳定错误码。 */
  errorCode?: TranslateFailureCode | 'failed'
  error?: string
}

/** 自测用的固定样本（短、含术语与代码），不涉及用户内容。 */
const SELF_TEST_SAMPLES = [
  'I should check the repository layout first.',
  'The failing test is caused by a stale lockfile.',
  'Run `npm test` before touching the host half.',
]

export class Control {
  private settings: CotSettings
  private translator: Translator
  private readonly persistent: PersistentCache

  constructor(private readonly deps: ControlDeps = {}) {
    adoptLegacyModel()
    this.settings = loadSettings()
    this.persistent = new PersistentCache()
    this.translator = this.buildTranslator()
  }

  /** 解析实际可用的 llama-server 二进制路径（设置显式路径优先；留空时走 patch 配置 → 自动发现）。 */
  private resolveBin(base: CotConfig): string {
    if (this.settings.llamaBin !== '') {
      // 用户显式填了自定义路径时只认该路径（支持填目录自动补文件名），不静默回退到别处。
      return resolveExplicitLlamaBin(this.settings.llamaBin) ?? ''
    }
    if (base.llamacpp.bin !== '') {
      return resolveExplicitLlamaBin(base.llamacpp.bin) ?? ''
    }
    return defaultLlamaServerBin() ?? ''
  }

  /** 解析实际可用的本地模型（首选 modelId → patch 静态路径 → 目录内其它已装模型 → 自动扫描）。 */
  private resolveActiveModel(base: CotConfig): { id: string; path: string } {
    const exact = resolveModelPath(this.settings.modelId)
    if (exact !== undefined) return { id: this.settings.modelId, path: exact }
    if (base.llamacpp.modelPath !== '' && existsSync(base.llamacpp.modelPath)) {
      return { id: '', path: base.llamacpp.modelPath }
    }
    const fallback = resolveFallbackModel(this.settings.modelId)
    if (fallback !== undefined) return fallback
    const scanned = defaultModelPath()
    if (scanned !== undefined) return { id: '', path: scanned }
    return { id: '', path: '' }
  }

  /** 设置 → Translator 配置。 */
  private buildConfig(): CotConfig {
    const base = normalizeConfig(this.deps.staticConfig)
    const activeModel = this.resolveActiveModel(base)
    // 用户或静态配置显式指定了路径时原样透传（含无效路径，交给 provider 报 missing-runtime 而非静默回退）。
    const bin =
      this.settings.llamaBin !== ''
        ? this.settings.llamaBin
        : base.llamacpp.bin !== ''
          ? base.llamacpp.bin
          : this.resolveBin(base)
    // 空 target = 客户端还没初始化：先用兜底语言，等客户端写入真正语言。
    const target = this.settings.target === '' ? FALLBACK_TARGET : this.settings.target
    // 端口以设置为准（设置页可改），覆盖 patch 里的默认地址。
    const baseURL = `http://127.0.0.1:${this.settings.localPort}`
    // 静态配置里的 chain 是底线（测试/自定义部署用它锁定来源）；
    // 「用对话模型翻译」只会在最前面插一档。
    // 隐私默认：未显式允许在线翻译时，Google 档不进入实际链路，
    // 本地失败就 fail-open 显示原文，绝不静默把思考内容发给第三方。
    const allowOnline = this.settings.allowOnline
    const chain: ProviderId[] = base.chain.filter(
      (id) => id !== 'google' || (allowOnline && base.google.enabled),
    )
    if (this.settings.useSessionModel && this.sessionHooks() !== undefined) {
      if (!chain.includes('session')) chain.unshift('session')
    } else {
      const index = chain.indexOf('session')
      if (index >= 0) chain.splice(index, 1)
    }
    return {
      ...base,
      enabled: base.enabled && this.settings.enabled,
      target,
      chain,
      google: { ...base.google, enabled: base.google.enabled && allowOnline },
      llamacpp: {
        ...base.llamacpp,
        bin,
        modelPath: activeModel.path,
        baseURL,
        idleUnloadMs: this.settings.idleMinutes * 60_000,
      },
    }
  }

  /** 当前的会话模型钩子（宿主服务就绪后才有）。 */
  private sessionHooks(): SessionModelHooks | undefined {
    try {
      return this.deps.sessionModel?.()
    } catch {
      return undefined
    }
  }

  /** 用当前设置重建 Translator（同时清空内存 LRU 与负缓存）。 */
  private buildTranslator(): Translator {
    const config = this.buildConfig()
    const hooks = this.sessionHooks()
    const extraProviders = hooks === undefined ? [] : [createSessionModelProvider(hooks)]
    return new Translator({
      config,
      ...(this.deps.fetchImpl === undefined ? {} : { fetchImpl: this.deps.fetchImpl }),
      ...(this.deps.log === undefined ? {} : { log: this.deps.log }),
      ...(this.deps.launchDeps === undefined ? {} : { localRuntime: this.deps.launchDeps }),
      extraProviders,
      persistent: this.persistent,
    })
  }

  /** 只停掉本插件拉起的本地服务（换模型/改端口/重启时）。 */
  private stopLocal(): void {
    stopLocalServer(this.buildConfig().llamacpp.baseURL)
  }

  /** 当前生效配置（路由要读 enabled/target/chain）。 */
  configView(): CotConfig {
    return this.buildConfig()
  }

  /** 设置页需要的完整状态与本地环境诊断。 */
  state(): ControlState {
    const base = normalizeConfig(this.deps.staticConfig)
    const config = this.buildConfig()
    const models = listModels()
    const binPath = this.resolveBin(base)
    const binFound = binPath !== ''
    const managedBinPath = managedLlamaServerBin()
    const activeModel = this.resolveActiveModel(base)
    const modelReady = activeModel.path !== ''
    const lastError = lastLocalServerError(config.llamacpp.baseURL)
    const managedRunning = isManagedServerRunning(config.llamacpp.baseURL)
    const unloadAt = managedRunning ? idleUnloadAt(config.llamacpp.baseURL) : undefined
    const fallbackCpu = isCpuFallback(config.llamacpp.baseURL)
    const probed = binFound ? probeLlamaDevices(binPath) : undefined
    const accelerator: AcceleratorDiagnostics | undefined =
      probed !== undefined && (probed.backend !== 'unknown' || fallbackCpu)
        ? { ...probed, fallbackCpu }
        : undefined
    const missing: Array<'runtime' | 'model'> = []
    if (!binFound) missing.push('runtime')
    if (!modelReady) missing.push('model')

    return {
      settings: this.settings,
      models,
      download: models.map((model) => downloadStateOf(model.id)),
      chain: [...config.chain],
      enabled: config.enabled,
      target: config.target,
      bundledReady: models.some((model) => model.bundled && model.installed),
      cache: this.persistent.stats(),
      localPort: this.settings.localPort,
      languages: LANGUAGES,
      runtime: {
        binFound,
        binPath,
        managedBin: managedBinPath !== undefined && binPath === managedBinPath,
        modelReady,
        modelPath: activeModel.path,
        activeModelId: activeModel.id,
        managedRunning,
        ...(unloadAt === undefined ? {} : { idleUnloadAt: unloadAt }),
        ...(lastError === undefined ? {} : { lastError }),
        ...(accelerator === undefined ? {} : { accelerator }),
        install: runtimeInstallState(),
      },
      setup: {
        ready: missing.length === 0,
        missing,
      },
    }
  }

  /** 探测端口状态（设置页用）。 */
  portStatus(port: number): Promise<{ port: number; free: boolean; ours: boolean }> {
    return probePort(port, this.deps.fetchImpl).then((status) => ({ port, ...status }))
  }

  /** 清空磁盘译文缓存 + 内存 LRU（重建 Translator 才会真正丢内存缓存）。 */
  clearCache(): ControlState {
    this.persistent.clear()
    this.translator = this.buildTranslator()
    return this.state()
  }

  /** 合并设置并立即生效。 */
  update(patch: unknown): ControlState {
    const previous = this.settings
    this.settings = patchSettings(patch)
    const modelChanged = previous.modelId !== this.settings.modelId
    const portChanged = previous.localPort !== this.settings.localPort
    const binChanged = previous.llamaBin !== this.settings.llamaBin
    const idleChanged = previous.idleMinutes !== this.settings.idleMinutes
    const turnedOff = previous.enabled && !this.settings.enabled
    const switchedToSession = !previous.useSessionModel && this.settings.useSessionModel
    const behaviorChanged =
      previous.useSessionModel !== this.settings.useSessionModel ||
      previous.allowOnline !== this.settings.allowOnline ||
      previous.enabled !== this.settings.enabled ||
      previous.target !== this.settings.target ||
      modelChanged ||
      portChanged ||
      binChanged ||
      idleChanged
    if (modelChanged || binChanged || turnedOff || switchedToSession) {
      // 关闭翻译、改用对话 API 模型、换模型或改引擎时立即释放本地模型内存。
      this.stopLocal()
      if (modelChanged || binChanged) {
        clearCpuFallback(this.buildConfig().llamacpp.baseURL)
      }
    }
    if (portChanged) {
      // 旧端口上的服务是我们拉起来的就停掉；下次请求按新端口重新拉起。
      stopLocalServer(`http://127.0.0.1:${previous.localPort}`)
      clearCpuFallback(`http://127.0.0.1:${previous.localPort}`)
    }
    if (idleChanged) {
      const url = this.buildConfig().llamacpp.baseURL
      scheduleIdleUnload(url, this.settings.idleMinutes * 60_000, () => {
        this.deps.log?.('[cotx] local llama-server idle timeout -> stopped to release memory')
      })
    }
    if (behaviorChanged) this.translator = this.buildTranslator()
    return this.state()
  }

  /** 翻译入口（路由调用）。 */
  translate(
    segments: readonly string[],
    target?: string,
    sessionId?: string,
    force?: boolean,
    signal?: AbortSignal,
  ): Promise<TranslateResponse> {
    const context: TranslateContext | undefined =
      (sessionId === undefined || sessionId === '') && force !== true && signal === undefined
        ? undefined
        : {
            ...(sessionId === undefined || sessionId === '' ? {} : { sessionId }),
            ...(force === true ? { force: true } : {}),
            ...(signal === undefined ? {} : { signal }),
          }
    // 目标语言可能还没被客户端初始化（空串），这里必须换成兜底语言，
    // 否则提示词会变成 "Translate into ."，模型只能乱译。
    const resolved = target === undefined || target === '' ? this.buildConfig().target : target
    return this.translator.translate(segments, resolved, context)
  }

  /** 取消正在进行的模型下载并返回最新状态。 */
  cancelDownload(id: string): ControlState {
    cancelModelDownload(id)
    return this.state()
  }

  /**
   * 下载/更新模型。返回的 promise 结束后会按需自动选中、重启本地服务并清空负缓存。
   * 下载进度通过 `downloadStateOf` 轮询（路由不阻塞等待）。
   */
  async download(id: string): Promise<void> {
    await downloadModel(id, this.deps.fetchImpl)
    // 用户中途取消时直接返回，不切模型也不重启服务。
    if (downloadStateOf(id).phase !== 'done') return
    // 若当前选中的模型还没装（例如全新环境直接下载了 7B/Q8），自动切到刚下好的模型。
    if (resolveModelPath(this.settings.modelId) === undefined) {
      this.settings = patchSettings({ modelId: id })
    }
    if (id === this.settings.modelId) {
      this.stopLocal()
    }
    clearCpuFallback(this.buildConfig().llamacpp.baseURL)
    // 无论下的是哪个模型都重建 Translator：清空之前的 missing-model 负缓存，立即生效。
    this.translator = this.buildTranslator()
  }

  /** 自动下载并安装 `llama-server` 到 `~/.dsh/cot-translate/runtime/llama.cpp/`。 */
  async installRuntime(): Promise<string> {
    const bin = await installLlamaRuntime({
      ...(this.deps.fetchImpl === undefined ? {} : { fetchImpl: this.deps.fetchImpl }),
      ...(this.deps.runtimeInstallDeps ?? {}),
      onBeforeReplace: async () => {
        if (stopLocalServer(this.buildConfig().llamacpp.baseURL)) {
          await new Promise((resolve) => setTimeout(resolve, 250))
        }
      },
    })
    // 若之前填过失效的自定义路径，安装托管引擎后自动清空以便立即生效。
    if (this.settings.llamaBin !== '' && resolveExplicitLlamaBin(this.settings.llamaBin) === undefined) {
      this.settings = patchSettings({ llamaBin: '' })
    }
    clearCpuFallback(this.buildConfig().llamacpp.baseURL)
    this.translator = this.buildTranslator()
    return bin
  }

  /**
   * 首次一键配置：缺失 `llama-server` 时自动安装运行时，缺失本地模型时自动下载默认兜底模型。
   * 两者独立并行下载，任意一项完成都会立即刷新翻译器。
   */
  async setup(): Promise<void> {
    const current = this.state()
    const tasks: Array<Promise<unknown>> = []
    if (!current.runtime.binFound) {
      tasks.push(this.installRuntime())
    }
    if (!current.runtime.modelReady) {
      const targetModelId = findModel(this.settings.modelId)?.id ?? DEFAULT_MODEL_ID
      tasks.push(this.download(targetModelId))
    }
    if (tasks.length === 0) return
    const results = await Promise.allSettled(tasks)
    this.translator = this.buildTranslator()
    const firstFailure = results.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    )
    if (firstFailure !== undefined) throw firstFailure.reason
  }

  /** 删除一个下载的模型；默认兜底模型不可删。删掉的若是当前模型则回退默认模型。 */
  remove(id: string): ControlState {
    const removed = deleteModel(id)
    if (removed && id === this.settings.modelId) {
      this.update({ modelId: DEFAULT_MODEL_ID })
    }
    return this.state()
  }

  /** 宿主服务就绪后调用：按当前设置重建翻译器（让新能力生效）。 */
  refresh(): ControlState {
    this.translator = this.buildTranslator()
    return this.state()
  }

  /** 停掉本地服务以立即释放显存/内存（保留译文缓存；下次未命中缓存时自动重新拉起）。 */
  stop(): ControlState {
    this.stopLocal()
    return this.state()
  }

  /** 插件卸载 / 宿主退出时清理本插件拉起的本地服务与定时器。 */
  dispose(): void {
    this.stopLocal()
  }

  /** 停掉本地服务并清空缓存；下次请求会按当前设置重新拉起。 */
  restart(): ControlState {
    this.stopLocal()
    clearCpuFallback(this.buildConfig().llamacpp.baseURL)
    this.translator = this.buildTranslator()
    return this.state()
  }

  /** 本地模型速度自测（固定样本，不碰用户内容）。 */
  async selftest(): Promise<SelfTestResult> {
    const started = Date.now()
    try {
      const result = await this.translator.translate(SELF_TEST_SAMPLES)
      const ms = Date.now() - started
      if (result.provider === '') {
        const errorCode = result.errorCode ?? 'all-unavailable'
        const runtimeError = lastLocalServerError(this.buildConfig().llamacpp.baseURL)
        return {
          ok: false,
          provider: '',
          ms,
          perSegmentMs: Math.round(ms / SELF_TEST_SAMPLES.length),
          segments: SELF_TEST_SAMPLES.length,
          errorCode,
          error:
            errorCode === 'runtime-error' && runtimeError !== undefined
              ? runtimeError
              : errorCode,
        }
      }
      return {
        ok: true,
        provider: result.provider,
        ms,
        perSegmentMs: Math.round(ms / SELF_TEST_SAMPLES.length),
        segments: SELF_TEST_SAMPLES.length,
      }
    } catch (error) {
      const ms = Date.now() - started
      return {
        ok: false,
        provider: '',
        ms,
        perSegmentMs: ms,
        segments: SELF_TEST_SAMPLES.length,
        errorCode: 'failed',
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }

  /** 各 provider 的健康状态。 */
  providerStates(): Promise<ProviderState[]> {
    return this.translator.providerStates()
  }

  /** 本地模型列表（llama-server 或 ollama）。 */
  modelsList(): Promise<string[]> {
    return this.translator.models()
  }
}
