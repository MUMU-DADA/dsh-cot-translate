/**
 * 本地推理服务的按需拉起（**headless，纯命令行，无 GUI**）。
 *
 * 支持两种本地运行时：
 * - `llama.cpp` 的 `llama-server`（默认，单文件二进制，Metal/Vulkan/CUDA/CPU 都能跑）；
 * - Ollama 的 `ollama serve`（可选，装了才用）。
 *
 * 行为：
 * - 先探一次健康端点，连不上且允许自启就 spawn 一次（detached、无窗口）；
 * - 启动期将 stderr 写入 `~/.dsh/cot-translate/llama-server.log` 并监听子进程提前退出：
 *   若进程崩溃（缺库/坏 GGUF/显存不足/端口冲突），立刻中止轮询并记录脱敏诊断信息，不再傻等 30 秒；
 * - 找不到二进制/模型时返回 `{ ready: false }`，由 provider 链继续降级。
 */

import { execFileSync, spawn } from 'node:child_process'
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  statSync,
} from 'node:fs'
import { connect } from 'node:net'
import { homedir, platform } from 'node:os'
import { basename, delimiter, join } from 'node:path'
import { managedLlamaServerBin } from './llama-install'
import { bundledDir, hasValidGgufHeader, managedDir } from './models'
import { dataDir } from './settings'

/** 只取 fetch 的可调用签名，便于单测注入。 */
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

/** 启动进程返回句柄：可只返 pid（向后兼容旧单测），或附带提前退出状态。 */
export interface LaunchHandle {
  pid?: number
  /** 若进程已提前退出则返回非 undefined 原因（如 `exit code 1`）。 */
  exitReason?: () => string | undefined
  /** 停止该进程（测试注入用；默认实现走 SIGTERM）。 */
  stop?: () => void
}

/** 自启行为的可注入依赖（测试用）。 */
export interface RuntimeDeps {
  /** 实际拉起进程（默认 detached spawn）；返回 pid 或句柄便于跟踪退出与停止。 */
  launch?: (bin: string, args: string[]) => void | number | LaunchHandle
  /** 停止进程钩子（单测注入时替代真实 `process.kill`，避免误伤宿主 PID）。 */
  stop?: (pid: number) => void
  /** 等待函数（测试里换成零等待）。 */
  sleep?: (ms: number) => Promise<void>
  /** 等待服务就绪的总时长（默认 45 秒：首次冷加载 7B 模型可能需要 10–30 秒；崩溃会立刻失败不傻等）。 */
  waitMs?: number
}

/** 拉起本地服务需要的可执行文件与参数。 */
export interface LaunchPlan {
  bin: string
  args: string[]
}

const READY_POLL_MS = 500
const PROBE_TIMEOUT_MS = 1500
const DEFAULT_WAIT_MS = 45_000

/** 已确认可用 / 拉起中的服务（按 baseURL + 探测路径区分）。 */
const inflight = new Map<string, Promise<EnsureResult>>()

/** 我们自己拉起的受管进程记录（按 baseURL），便于按需停掉与存活检查。 */
interface ManagedProcess {
  readonly pid: number
  readonly stop: () => boolean
  readonly isAlive: () => boolean
}

const managedProcesses = new Map<string, ManagedProcess>()

/** 各 baseURL 当前在飞的翻译请求数（> 0 时绝不触发闲置卸载）。 */
const activeLeases = new Map<string, number>()

/** 各 baseURL 排队的闲置自动释放定时器（全部 unref，不阻塞进程退出）。 */
const idleTimers = new Map<string, { timer: ReturnType<typeof setTimeout>; unloadAt: number }>()

/** 最近一次启动失败的脱敏原因（按 baseURL），供设置页诊断展示。 */
const lastErrors = new Map<string, string>()

/** 取消某地址排队的闲置定时器。 */
function clearIdleTimer(baseURL: string): void {
  const entry = idleTimers.get(baseURL)
  if (entry === undefined) return
  clearTimeout(entry.timer)
  idleTimers.delete(baseURL)
}

/** 某地址是否由本插件拉起且仍在运行（若外部已退出会自动清理记录）。 */
export function isManagedServerRunning(baseURL: string): boolean {
  const proc = managedProcesses.get(baseURL)
  if (proc === undefined) return false
  if (proc.isAlive()) return true
  managedProcesses.delete(baseURL)
  clearIdleTimer(baseURL)
  return false
}

/** 某地址已排队的闲置自动释放时间戳（未排队返回 undefined）。 */
export function idleUnloadAt(baseURL: string): number | undefined {
  return idleTimers.get(baseURL)?.unloadAt
}

/** 标记开始使用本地服务：立刻取消闲置倒计时并增加活跃计数。 */
export function beginLocalActivity(baseURL: string): void {
  clearIdleTimer(baseURL)
  activeLeases.set(baseURL, (activeLeases.get(baseURL) ?? 0) + 1)
}

/**
 * 为已由本插件拉起的本地服务安排闲置自动停止定时器。
 * - `idleUnloadMs <= 0`：取消自动停止（常驻模式）；
 * - 存在在飞请求或未托管进程：不排队；
 * - 定时器调用 `unref()`，绝不拖住 Node / DSH 进程退出。
 */
export function scheduleIdleUnload(
  baseURL: string,
  idleUnloadMs: number,
  onIdleStop?: () => void,
): void {
  clearIdleTimer(baseURL)
  if (idleUnloadMs <= 0) return
  if ((activeLeases.get(baseURL) ?? 0) > 0) return
  if (!isManagedServerRunning(baseURL)) return
  const unloadAt = Date.now() + idleUnloadMs
  const timer = setTimeout(() => {
    idleTimers.delete(baseURL)
    if ((activeLeases.get(baseURL) ?? 0) > 0) return
    if (stopLocalServer(baseURL)) {
      onIdleStop?.()
    }
  }, idleUnloadMs)
  if (typeof timer.unref === 'function') timer.unref()
  idleTimers.set(baseURL, { timer, unloadAt })
}

/** 标记一次本地服务请求结束：当活跃计数归零时按配置启动闲置倒计时。 */
export function endLocalActivity(
  baseURL: string,
  idleUnloadMs: number,
  onIdleStop?: () => void,
): void {
  const next = Math.max(0, (activeLeases.get(baseURL) ?? 0) - 1)
  if (next === 0) activeLeases.delete(baseURL)
  else activeLeases.set(baseURL, next)
  if (next === 0) {
    scheduleIdleUnload(baseURL, idleUnloadMs, onIdleStop)
  }
}

/** 取某地址最近一次本地服务启动失败的原因（无失败时返回 undefined）。 */
export function lastLocalServerError(baseURL: string): string | undefined {
  return lastErrors.get(baseURL)
}

/** 启动日志文件路径（每次启动截断覆盖，只保留本次启动输出）。 */
function startupLogPath(): string {
  return join(dataDir(), 'llama-server.log')
}

/** 读启动日志末尾几行用于排障（限制长度、避免把大段内容传给前端）。 */
function readStartupLogTail(filePath: string): string {
  try {
    if (!existsSync(filePath)) return ''
    const raw = readFileSync(filePath, 'utf8')
    const lines = raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line !== '')
    const interesting = lines.filter((line) => /error|fail|cannot|invalid|unable|bind|exit|killed/i.test(line))
    const picked = (interesting.length > 0 ? interesting : lines).slice(-3).join(' | ')
    return picked.slice(0, 320)
  } catch {
    return ''
  }
}

/** 默认拉起方式：完全脱离父进程、无窗口，同时捕获启动期错误与提前退出。 */
function defaultLaunch(bin: string, args: string[]): LaunchHandle {
  let logFd: number | undefined
  const logFile = startupLogPath()
  try {
    mkdirSync(dataDir(), { recursive: true })
    logFd = openSync(logFile, 'w')
  } catch {
    logFd = undefined
  }
  const child = spawn(bin, args, {
    detached: true,
    stdio: logFd === undefined ? 'ignore' : ['ignore', 'ignore', logFd],
    windowsHide: true,
  })
  if (logFd !== undefined) {
    try {
      closeSync(logFd)
    } catch {
      // 忽略关闭异常
    }
  }
  let earlyExit: string | undefined
  child.once('error', (error) => {
    earlyExit = error.message
  })
  child.once('exit', (code, signal) => {
    const tail = readStartupLogTail(logFile)
    const status = signal !== null ? `signal ${signal}` : `exit code ${String(code)}`
    earlyExit = tail === '' ? status : `${status}: ${tail}`
  })
  child.unref()
  return {
    ...(child.pid === undefined ? {} : { pid: child.pid }),
    exitReason: () => earlyExit,
  }
}

/**
 * 停掉本插件拉起的本地服务（闲置卸载/切换模型/改端口/禁用/退出时用）。
 * 只杀自己 spawn 的进程，不动用户手动起的实例。
 * @returns 是否实际向一个托管进程发送了终止信号。
 */
export function stopLocalServer(baseURL: string): boolean {
  clearIdleTimer(baseURL)
  const proc = managedProcesses.get(baseURL)
  managedProcesses.delete(baseURL)
  lastErrors.delete(baseURL)

  if (proc === undefined) return false
  return proc.stop()
}

/** 停掉所有由本插件拉起的本地服务（插件卸载 / 宿主退出清理）。 */
export function stopAllLocalServers(): void {
  for (const baseURL of Array.from(managedProcesses.keys())) {
    stopLocalServer(baseURL)
  }
  for (const baseURL of Array.from(idleTimers.keys())) {
    clearIdleTimer(baseURL)
  }
}

export interface EnsureResult {
  /** 本次是否拉起了进程。 */
  started: boolean
  /** 结束时服务是否可用。 */
  ready: boolean
  /** 未就绪时的脱敏失败原因（如进程提前退出或超时）。 */
  error?: string
}

export interface EnsureLocalServerOptions {
  baseURL: string
  /** 健康检查路径：llama.cpp 是 `/health`，Ollama 是 `/api/tags`。 */
  probePath: string
  fetchImpl: FetchLike
  /** 返回拉起计划；返回 undefined 表示“找不到东西可拉起”。 */
  plan: () => LaunchPlan | undefined
  deps?: RuntimeDeps
}

/**
 * 确保本地服务在跑；必要时拉起一次并等待就绪。同一服务并发调用只拉起一次。
 */
export async function ensureLocalServer(
  options: EnsureLocalServerOptions,
): Promise<EnsureResult> {
  const key = `${options.baseURL}|${options.probePath}`
  // 不做“永久 ready”缓存：本地服务可能被用户/系统结束，必须每次先探活，
  // 探活失败就允许重新拉起（只有并发请求用 inflight 去重）。
  const running = inflight.get(key)
  if (running !== undefined) return running
  const task = runEnsure(options)
    .then((result) => result)
    .finally(() => {
      inflight.delete(key)
    })
  inflight.set(key, task)
  return task
}

async function runEnsure(options: EnsureLocalServerOptions): Promise<EnsureResult> {
  const { baseURL, probePath, fetchImpl } = options
  const deps = options.deps ?? {}
  const sleep = deps.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)))

  const probe = async (): Promise<boolean> => {
    try {
      const response = await fetchImpl(`${baseURL}${probePath}`, {
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      })
      return response.ok
    } catch {
      return false
    }
  }

  if (await probe()) {
    lastErrors.delete(baseURL)
    return { started: false, ready: true }
  }

  const plan = options.plan()
  if (plan === undefined) return { started: false, ready: false }

  let handle: LaunchHandle | undefined
  const isCustomLaunch = deps.launch !== undefined
  try {
    const launched = (deps.launch ?? defaultLaunch)(plan.bin, plan.args)
    if (typeof launched === 'number') {
      handle = { pid: launched }
    } else if (typeof launched === 'object' && launched !== null) {
      handle = launched
    }
    if (typeof handle?.pid === 'number') {
      const pid = handle.pid
      const customStop = handle.stop ?? (deps.stop !== undefined ? () => deps.stop!(pid) : undefined)
      let stoppedMock = false
      managedProcesses.set(baseURL, {
        pid,
        stop: () => {
          if (isCustomLaunch) {
            if (stoppedMock) return false
            stoppedMock = true
            customStop?.()
            return true
          }
          try {
            process.kill(pid)
            return true
          } catch {
            return false
          }
        },
        isAlive: () => {
          if (handle?.exitReason?.() !== undefined) return false
          if (isCustomLaunch) return !stoppedMock
          try {
            process.kill(pid, 0)
            return true
          } catch {
            return false
          }
        },
      })
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    lastErrors.set(baseURL, message)
    return { started: false, ready: false, error: message }
  }

  const deadline = Date.now() + (deps.waitMs ?? DEFAULT_WAIT_MS)
  while (Date.now() < deadline) {
    const early = handle?.exitReason?.()
    if (early !== undefined) {
      managedProcesses.delete(baseURL)
      clearIdleTimer(baseURL)
      lastErrors.set(baseURL, early)
      return { started: true, ready: false, error: early }
    }
    await sleep(READY_POLL_MS)
    if (await probe()) {
      lastErrors.delete(baseURL)
      return { started: true, ready: true }
    }
  }
  const finalEarly = handle?.exitReason?.()
  const timeoutError = finalEarly ?? 'startup timeout waiting for local server health'
  if (finalEarly !== undefined) {
    managedProcesses.delete(baseURL)
    clearIdleTimer(baseURL)
  }
  lastErrors.set(baseURL, timeoutError)
  return { started: true, ready: false, error: timeoutError }
}

// ── 可执行文件 / 模型文件的默认发现 ─────────────────────────────────

/** 是否为存在的普通文件（排除同名目录）。 */
function isExistingFile(filePath: string): boolean {
  try {
    return existsSync(filePath) && statSync(filePath).isFile()
  } catch {
    return false
  }
}

/**
 * 解析用户显式配置的可执行文件路径：
 * - 若指向普通文件且存在，直接返回；
 * - 若用户误填了包含 `llama-server` 的目录，自动补全目录内的可执行文件；
 * - 不存在则返回 undefined（绝不静默回退到别处二进制，便于暴露配置错误）。
 */
export function resolveExplicitLlamaBin(input: string): string | undefined {
  const trimmed = input.trim()
  if (trimmed === '') return undefined
  if (isExistingFile(trimmed)) return trimmed
  try {
    if (existsSync(trimmed) && statSync(trimmed).isDirectory()) {
      const binName = platform() === 'win32' ? 'llama-server.exe' : 'llama-server'
      const direct = join(trimmed, binName)
      if (isExistingFile(direct)) return direct
      const nested = join(trimmed, 'build', 'bin', binName)
      if (isExistingFile(nested)) return nested
    }
  } catch {
    // 无权限/stat 失败视为无效路径
  }
  return undefined
}

/** 在环境变量 `PATH` 里查找可执行文件。 */
export function findInPath(binaryName: string, pathEnv: string | undefined = process.env.PATH): string | undefined {
  if (pathEnv === undefined || pathEnv === '') return undefined
  for (const rawDir of pathEnv.split(delimiter)) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, '$1')
    if (dir === '') continue
    const candidate = join(dir, binaryName)
    if (isExistingFile(candidate)) return candidate
  }
  return undefined
}

/**
 * llama-server 的常见位置。
 * 优先级：插件内置安装目录 → 常见用户/系统路径 → `$PATH` 全局查找。
 */
export function defaultLlamaServerBin(): string | undefined {
  const managed = managedLlamaServerBin()
  if (managed !== undefined) return managed

  const home = homedir()
  const isWin = platform() === 'win32'
  const binName = isWin ? 'llama-server.exe' : 'llama-server'
  const candidates = isWin
    ? [
        join(home, 'tools', 'llama.cpp', 'llama-server.exe'),
        join(home, 'llama.cpp', 'llama-server.exe'),
        join(home, 'tools', 'llama.cpp', 'build', 'bin', 'llama-server.exe'),
      ]
    : [
        // 与 README 一致：解压到 ~/tools/llama.cpp（含 build/bin 布局）
        join(home, 'tools', 'llama.cpp', 'llama-server'),
        join(home, 'tools', 'llama.cpp', 'build', 'bin', 'llama-server'),
        join(home, '.local', 'bin', 'llama-server'),
        '/opt/homebrew/bin/llama-server',
        '/usr/local/bin/llama-server',
        '/usr/bin/llama-server',
      ]
  for (const candidate of candidates) {
    if (isExistingFile(candidate)) return candidate
  }
  return findInPath(binName)
}

/** 在给定目录中挑选最优 GGUF 文件（优先 Hy-MT3，其次 Hy-MT2，同代优先 Q4_K_M）。 */
function pickGgufInDir(dir: string): string | undefined {
  if (!existsSync(dir)) return undefined
  try {
    const files = readdirSync(dir).filter(
      (name) => name.toLowerCase().endsWith('.gguf') && hasValidGgufHeader(join(dir, name)),
    )
    if (files.length === 0) return undefined
    const hy3 = files.filter((name) => /hy-mt3/i.test(name))
    const hy2 = files.filter((name) => /hy-mt2/i.test(name))
    const pool = hy3.length > 0 ? hy3 : hy2.length > 0 ? hy2 : files
    // 同族优先 Q4_K_M（显存小、质量够），其次 Q6/Q8。
    pool.sort((left, right) => score(left) - score(right))
    return join(dir, pool[0])
  } catch {
    return undefined
  }
}

/** 依次在 `~/.dsh/cot-translate/models`、插件 `models/` 与 `~/models` 中寻找 GGUF。 */
export function defaultModelPath(): string | undefined {
  const dirs = [managedDir(), bundledDir()]
  if (process.env.COTX_HOME === undefined || process.env.COTX_HOME === '') {
    dirs.push(join(homedir(), 'models'))
  }
  for (const dir of dirs) {
    const hit = pickGgufInDir(dir)
    if (hit !== undefined) return hit
  }
  return undefined
}

/** 量化档位打分：Q4_K_M < Q4 < Q5 < Q6_K < Q8_0 < 其它。 */
function score(name: string): number {
  const lower = name.toLowerCase()
  if (lower.includes('q4_k_m')) return 0
  if (lower.includes('q4')) return 1
  if (lower.includes('q5')) return 2
  if (lower.includes('q6')) return 3
  if (lower.includes('q8')) return 4
  return 5
}

/** 模型展示名（`Hy-MT2-1.8B-Q4_K_M.gguf` → `Hy-MT2-1.8B-Q4_K_M`）。 */
export function modelLabel(path: string): string {
  return basename(path).replace(/\.gguf$/i, '')
}

/** 本地服务默认端口：刻意避开常见端口（8080 实测被其他应用占用过）。 */
const DEFAULT_PORT = '28457'

/** 从 baseURL 取端口（非法时回退默认端口）。 */
export function portOf(baseURL: string): string {
  try {
    const url = new URL(baseURL)
    return url.port === '' ? DEFAULT_PORT : url.port
  } catch {
    return DEFAULT_PORT
  }
}

/**
 * 探测某个端口：是否空闲、占用者是不是我们的 llama-server。
 * 先 TCP connect（比 curl 快、不产生 HTTP 日志），连上了再探 `/health` 判断是不是自己人
 * （llama-server 加载模型期间返回 503 + `loading` 也视为自己人）。
 */
export async function probePort(
  port: number,
  fetchImpl: FetchLike = globalThis.fetch,
): Promise<{ free: boolean; ours: boolean }> {
  const occupied = await new Promise<boolean>((resolve) => {
    const socket = connect({ host: '127.0.0.1', port })
    const finish = (value: boolean): void => {
      socket.destroy()
      resolve(value)
    }
    socket.setTimeout(600, () => finish(false))
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
  })
  if (!occupied) return { free: true, ours: false }
  try {
    const response = await fetchImpl(`http://127.0.0.1:${port}/health`, {
      signal: AbortSignal.timeout(1200),
    })
    if (response.ok) return { free: false, ours: true }
    if (response.status === 503) {
      try {
        const text = await response.text()
        if (/loading/i.test(text)) return { free: false, ours: true }
      } catch {
        // 无法读 body 时保守视为非己方
      }
    }
    return { free: false, ours: false }
  } catch {
    return { free: false, ours: false }
  }
}

/** 加速后端类别。 */
export type AcceleratorBackend = 'metal' | 'vulkan' | 'cuda' | 'rocm' | 'sycl' | 'cpu' | 'unknown'

/** `llama-server --list-devices` 解析结果。 */
export interface AcceleratorInfo {
  gpu: boolean
  backend: AcceleratorBackend
  device: string
}

const deviceProbeCache = new Map<string, { mtimeMs: number; info: AcceleratorInfo }>()
const cpuFallbackBases = new Set<string>()

/** 记录某本地实例因 GPU 启动失败已自动降级为 CPU 模式。 */
export function markCpuFallback(baseURL: string, enabled: boolean): void {
  if (enabled) cpuFallbackBases.add(baseURL)
  else cpuFallbackBases.delete(baseURL)
}

/** 查询某本地实例当前是否处于 CPU 自动降级状态。 */
export function isCpuFallback(baseURL: string): boolean {
  return cpuFallbackBases.has(baseURL)
}

/** 清除某本地实例的 CPU 降级标记（切换模型/更新引擎/重启服务时重新尝试 GPU）。 */
export function clearCpuFallback(baseURL: string): void {
  cpuFallbackBases.delete(baseURL)
}

/** 解析 `llama-server --list-devices` 输出中的首选加速设备。 */
export function parseLlamaDevices(output: string): AcceleratorInfo {
  const lines = output.split(/\r?\n/).map((line) => line.trim())
  const gpuMatchers: ReadonlyArray<readonly [RegExp, AcceleratorBackend]> = [
    [/^MTL\d*:\s*(.+)$/i, 'metal'],
    [/^CUDA\d*:\s*(.+)$/i, 'cuda'],
    [/^Vulkan\d*:\s*(.+)$/i, 'vulkan'],
    [/^ROCm\d*:\s*(.+)$/i, 'rocm'],
    [/^HIP\d*:\s*(.+)$/i, 'rocm'],
    [/^SYCL\d*:\s*(.+)$/i, 'sycl'],
  ]
  for (const line of lines) {
    for (const [pattern, backend] of gpuMatchers) {
      const match = line.match(pattern)
      if (match === null) continue
      // 去掉尾部显存括号（如 "Apple M4 (16384 MiB, 16000 MiB free)" → "Apple M4"）
      const device = match[1].replace(/\s*\([^)]*MiB[^)]*\)\s*$/i, '').trim()
      return { gpu: true, backend, device: device === '' ? backend.toUpperCase() : device }
    }
  }
  if (lines.some((line) => /^Available devices:/i.test(line) || /^(BLAS|CPU)\d*:/i.test(line))) {
    return { gpu: false, backend: 'cpu', device: 'CPU' }
  }
  return { gpu: false, backend: 'unknown', device: '' }
}

/**
 * 探测 `llama-server` 识别到的 GPU/CPU 后端（按文件 mtime 缓存，只在首次/升级引擎时执行一次）。
 * 失败或老版本不支持 `--list-devices` 时静默返回 `unknown`，绝不影响启动与页面响应。
 */
export function probeLlamaDevices(binPath: string): AcceleratorInfo {
  if (binPath === '' || !existsSync(binPath)) {
    return { gpu: false, backend: 'unknown', device: '' }
  }
  let mtimeMs = 0
  try {
    mtimeMs = statSync(binPath).mtimeMs
  } catch {
    return { gpu: false, backend: 'unknown', device: '' }
  }
  const cached = deviceProbeCache.get(binPath)
  if (cached !== undefined && cached.mtimeMs === mtimeMs) {
    return cached.info
  }
  try {
    const stdout = execFileSync(binPath, ['--list-devices'], {
      timeout: 2500,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    const info = parseLlamaDevices(stdout)
    deviceProbeCache.set(binPath, { mtimeMs, info })
    return info
  } catch (caught) {
    // 某些平台/版本可能将设备列表输出到 stderr
    const stderr =
      typeof caught === 'object' &&
      caught !== null &&
      'stderr' in caught &&
      typeof (caught as { stderr?: unknown }).stderr === 'string'
        ? (caught as { stderr: string }).stderr
        : ''
    const info = stderr === '' ? { gpu: false, backend: 'unknown' as const, device: '' } : parseLlamaDevices(stderr)
    deviceProbeCache.set(binPath, { mtimeMs, info })
    return info
  }
}

/** 从 baseURL 取 host（默认回环）。 */
export function hostOf(baseURL: string): string {
  try {
    const url = new URL(baseURL)
    return url.hostname === '' ? '127.0.0.1' : url.hostname
  } catch {
    return '127.0.0.1'
  }
}

// ── Ollama（可选，保留兼容）────────────────────────────────────────

/** Ollama 的常见安装位置（含 `$PATH` 查找）。 */
export function defaultOllamaBin(): string | undefined {
  if (platform() === 'win32') {
    const local = process.env.LOCALAPPDATA
    if (local !== undefined && local !== '') {
      const candidate = join(local, 'Programs', 'Ollama', 'ollama.exe')
      if (isExistingFile(candidate)) return candidate
    }
    return findInPath('ollama.exe')
  }
  const candidates = [
    '/opt/homebrew/bin/ollama',
    '/usr/local/bin/ollama',
    '/usr/bin/ollama',
    join(homedir(), '.local', 'bin', 'ollama'),
    '/Applications/Ollama.app/Contents/Resources/ollama',
  ]
  for (const candidate of candidates) {
    if (isExistingFile(candidate)) return candidate
  }
  return findInPath('ollama')
}

/**
 * 确保 Ollama 服务在跑（可选路径；不装 Ollama 时不会被触发）。
 * 保留给仍然使用 Ollama 的用户，本机默认走 llama.cpp。
 */
export async function ensureOllamaServer(options: {
  baseURL: string
  bin?: string
  fetchImpl: FetchLike
  deps?: RuntimeDeps
}): Promise<EnsureResult> {
  return ensureLocalServer({
    baseURL: options.baseURL,
    probePath: '/api/tags',
    fetchImpl: options.fetchImpl,
    ...(options.deps === undefined ? {} : { deps: options.deps }),
    plan: () => {
      const executable =
        options.bin !== undefined && options.bin !== '' ? options.bin : defaultOllamaBin()
      return executable === undefined ? undefined : { bin: executable, args: ['serve'] }
    },
  })
}
