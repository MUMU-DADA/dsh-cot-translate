/**
 * 零原生依赖的 `llama-server` 运行时自动安装器（从 ggml-org/llama.cpp 官方 Release 获取）。
 *
 * 设计要点：
 * - 遵守 AGENTS.md 红线：纯 Node 标准库 + 系统自带解压工具（`tar` / Windows `Expand-Archive`），
 *   不引入原生 npm 依赖、不装 GUI、不写注册表、不注册开机自启；
 * - 落盘位置：`~/.dsh/cot-translate/runtime/llama.cpp/`（与插件升级解耦，删目录即卸载）；
 * - 保留同目录的伴随动态库（`.dylib` / `.so` / `.dll`），避免 `llama-server` 因缺库启动崩溃；
 * - 跳过无二进制资产的特殊 release（如 `v1.1.1`），从最新 10 个 release 中选第一个匹配平台/架构的包。
 */

import { execFile } from 'node:child_process'
import {
  chmodSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
} from 'node:fs'
import { arch, platform } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import { dataDir } from './settings'

const execFileAsync = promisify(execFile)

const DEFAULT_RELEASES_API = 'https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=10'

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

/** GitHub Release 资产最小形状。 */
export interface ReleaseAssetLike {
  name: string
  browser_download_url: string
  size?: number
}

/** GitHub Release 最小形状。 */
export interface ReleaseLike {
  tag_name: string
  draft?: boolean
  assets?: ReleaseAssetLike[]
}

/** 选中的平台二进制发布包。 */
export interface SelectedReleaseAsset {
  tag: string
  name: string
  url: string
  size: number
}

/** 运行时安装进度（内存态，供设置页轮询）。 */
export interface RuntimeInstallState {
  phase: 'idle' | 'fetching' | 'downloading' | 'extracting' | 'done' | 'error'
  received: number
  total: number
  /** 实时下载速率（字节/秒，仅下载中提供）。 */
  speedBps?: number
  version?: string
  error?: string
}

/** 托管的 llama.cpp 目录。 */
export function managedRuntimeDir(): string {
  return join(dataDir(), 'runtime', 'llama.cpp')
}

/** 平台对应的 llama-server 文件名。 */
export function llamaBinaryName(osPlatform: string = platform()): string {
  return osPlatform === 'win32' ? 'llama-server.exe' : 'llama-server'
}

/** 在目录树内查找包含 `llama-server(.exe)` 的目录（限 4 层，避免深层遍历）。 */
export function findBinaryDir(root: string, binaryName: string, depth = 0): string | undefined {
  if (depth > 4 || !existsSync(root)) return undefined
  const direct = join(root, binaryName)
  try {
    if (existsSync(direct) && statSync(direct).isFile()) return root
  } catch {
    // 忽略 stat 错误
  }
  let entries: string[]
  try {
    entries = readdirSync(root)
  } catch {
    return undefined
  }
  for (const name of entries) {
    const child = join(root, name)
    try {
      if (!statSync(child).isDirectory()) continue
    } catch {
      continue
    }
    const found = findBinaryDir(child, binaryName, depth + 1)
    if (found !== undefined) return found
  }
  return undefined
}

/** 返回插件托管目录下已安装的 `llama-server` 路径（不存在则 undefined）。 */
export function managedLlamaServerBin(osPlatform: string = platform()): string | undefined {
  const binaryName = llamaBinaryName(osPlatform)
  const dir = findBinaryDir(managedRuntimeDir(), binaryName)
  return dir === undefined ? undefined : join(dir, binaryName)
}

/** 检测本机是否具备 Vulkan GPU 运行环境（Windows 看 vulkan-1.dll；Linux 看 GPU 设备节点 + libvulkan.so.1）。 */
export function detectVulkanSupport(osPlatform: string = platform()): boolean {
  if (osPlatform === 'win32') {
    const sysRoot = process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows'
    return existsSync(join(sysRoot, 'System32', 'vulkan-1.dll'))
  }
  if (osPlatform === 'linux') {
    const hasGpuNode = existsSync('/dev/dri') || existsSync('/dev/nvidia0')
    if (!hasGpuNode) return false
    const vulkanLibs = [
      '/usr/lib/x86_64-linux-gnu/libvulkan.so.1',
      '/usr/lib/aarch64-linux-gnu/libvulkan.so.1',
      '/usr/lib64/libvulkan.so.1',
      '/usr/lib/libvulkan.so.1',
      '/lib/x86_64-linux-gnu/libvulkan.so.1',
      '/lib/aarch64-linux-gnu/libvulkan.so.1',
    ]
    return vulkanLibs.some((libPath) => existsSync(libPath))
  }
  return false
}

/** 各平台/架构的官方 Release 包匹配优先级（按是否具备 GPU 加速自动排序）。 */
function assetPatternsFor(osPlatform: string, osArch: string, hasVulkan?: boolean): RegExp[] {
  if (osPlatform === 'darwin' && osArch === 'arm64') {
    return [/^llama-.*-bin-macos-arm64\.(tar\.gz|tgz|zip)$/i]
  }
  if (osPlatform === 'darwin' && osArch === 'x64') {
    return [/^llama-.*-bin-macos-x64\.(tar\.gz|tgz|zip)$/i]
  }
  if (osPlatform === 'win32' && osArch === 'x64') {
    // 有 Vulkan 驱动时优先 Vulkan（一套包兼容 NVIDIA/AMD/Intel，仅 ~29MB）；无驱动环境优先 CPU 避免缺库。
    const preferVulkan = hasVulkan ?? (osPlatform === platform() ? detectVulkanSupport('win32') : true)
    return preferVulkan
      ? [/^llama-.*-bin-win-vulkan-x64\.zip$/i, /^llama-.*-bin-win-cpu-x64\.zip$/i]
      : [/^llama-.*-bin-win-cpu-x64\.zip$/i, /^llama-.*-bin-win-vulkan-x64\.zip$/i]
  }
  if (osPlatform === 'win32' && osArch === 'arm64') {
    const preferVulkan = hasVulkan ?? (osPlatform === platform() ? detectVulkanSupport('win32') : true)
    return preferVulkan
      ? [/^llama-.*-bin-win-vulkan-arm64\.zip$/i, /^llama-.*-bin-win-cpu-arm64\.zip$/i]
      : [/^llama-.*-bin-win-cpu-arm64\.zip$/i, /^llama-.*-bin-win-vulkan-arm64\.zip$/i]
  }
  if (osPlatform === 'linux' && osArch === 'x64') {
    // Linux 检测到 GPU 设备节点 + libvulkan.so.1 时优先 Vulkan 加速，否则回退纯 CPU 构建。
    const preferVulkan = hasVulkan ?? (osPlatform === platform() ? detectVulkanSupport('linux') : false)
    return preferVulkan
      ? [/^llama-.*-bin-ubuntu-vulkan-x64\.tar\.gz$/i, /^llama-.*-bin-ubuntu-x64\.tar\.gz$/i]
      : [/^llama-.*-bin-ubuntu-x64\.tar\.gz$/i, /^llama-.*-bin-ubuntu-vulkan-x64\.tar\.gz$/i]
  }
  if (osPlatform === 'linux' && osArch === 'arm64') {
    const preferVulkan = hasVulkan ?? (osPlatform === platform() ? detectVulkanSupport('linux') : false)
    return preferVulkan
      ? [/^llama-.*-bin-ubuntu-vulkan-arm64\.tar\.gz$/i, /^llama-.*-bin-ubuntu-arm64\.tar\.gz$/i]
      : [/^llama-.*-bin-ubuntu-arm64\.tar\.gz$/i, /^llama-.*-bin-ubuntu-vulkan-arm64\.tar\.gz$/i]
  }
  return []
}

/**
 * 从 GitHub Releases 列表中选出首个包含当前平台二进制资产的正式发布。
 * 自动跳过 draft 以及无二进制包的版本标签（如仅有源码的 tag）。
 */
export function selectReleaseAsset(
  releases: readonly ReleaseLike[],
  osPlatform: string = platform(),
  osArch: string = arch(),
  hasVulkan?: boolean,
): SelectedReleaseAsset | undefined {
  const patterns = assetPatternsFor(osPlatform, osArch, hasVulkan)
  if (patterns.length === 0) return undefined
  for (const release of releases) {
    if (release.draft === true) continue
    const assets = Array.isArray(release.assets) ? release.assets : []
    for (const pattern of patterns) {
      const hit = assets.find(
        (asset) =>
          typeof asset.name === 'string' &&
          typeof asset.browser_download_url === 'string' &&
          pattern.test(asset.name),
      )
      if (hit !== undefined) {
        return {
          tag: release.tag_name,
          name: hit.name,
          url: hit.browser_download_url,
          size: typeof hit.size === 'number' ? hit.size : 0,
        }
      }
    }
  }
  return undefined
}

/** 解压 `.tar.gz` / `.zip` 到指定目录（优先系统自带 `tar`，Windows zip 兜底 PowerShell）。 */
async function defaultExtractArchive(
  archivePath: string,
  destDir: string,
  archiveName: string,
): Promise<void> {
  mkdirSync(destDir, { recursive: true })
  const lower = archiveName.toLowerCase()
  if (lower.endsWith('.tar.gz') || lower.endsWith('.tgz')) {
    await execFileAsync('tar', ['-xzf', archivePath, '-C', destDir], { timeout: 120_000 })
    return
  }
  if (lower.endsWith('.zip')) {
    if (platform() === 'win32') {
      try {
        await execFileAsync('tar', ['-xf', archivePath, '-C', destDir], { timeout: 120_000 })
        return
      } catch {
        const escapedSrc = archivePath.replace(/'/g, "''")
        const escapedDst = destDir.replace(/'/g, "''")
        await execFileAsync(
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            `Expand-Archive -LiteralPath '${escapedSrc}' -DestinationPath '${escapedDst}' -Force`,
          ],
          { timeout: 120_000 },
        )
        return
      }
    }
    try {
      await execFileAsync('unzip', ['-qo', archivePath, '-d', destDir], { timeout: 120_000 })
    } catch {
      await execFileAsync('tar', ['-xf', archivePath, '-C', destDir], { timeout: 120_000 })
    }
    return
  }
  throw new Error(`unsupported archive format: ${archiveName}`)
}

let installState: RuntimeInstallState = { phase: 'idle', received: 0, total: 0 }
let inflightInstall: Promise<string> | undefined

/** 当前 `llama-server` 安装进度快照。 */
export function runtimeInstallState(): RuntimeInstallState {
  return { ...installState }
}

/** 仅供测试复位安装状态。 */
export function resetRuntimeInstallState(): void {
  installState = { phase: 'idle', received: 0, total: 0 }
  inflightInstall = undefined
}

export interface InstallRuntimeOptions {
  fetchImpl?: FetchLike
  extract?: (archivePath: string, destDir: string, archiveName: string) => Promise<void>
  releasesUrl?: string
  osPlatform?: string
  osArch?: string
  /** 覆盖 Vulkan 硬件检测结果（测试用）。 */
  hasVulkan?: boolean
  /** 替换托管目录前触发（如先停止正在运行的旧版 llama-server，避免 Windows 文件锁）。 */
  onBeforeReplace?: () => void | Promise<void>
}

/**
 * 自动下载并安装当前平台对应的 `llama-server` 到 `~/.dsh/cot-translate/runtime/llama.cpp/`。
 * 并发调用自动复用同一任务。
 */
export async function installLlamaRuntime(options: InstallRuntimeOptions = {}): Promise<string> {
  if (inflightInstall !== undefined) return inflightInstall
  const task = runInstall(options).finally(() => {
    inflightInstall = undefined
  })
  inflightInstall = task
  return task
}

async function runInstall(options: InstallRuntimeOptions): Promise<string> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const extract = options.extract ?? defaultExtractArchive
  const osPlatform = options.osPlatform ?? platform()
  const osArch = options.osArch ?? arch()
  const releasesUrl =
    options.releasesUrl ??
    (process.env.LLAMA_RELEASES_URL?.trim() || DEFAULT_RELEASES_API)

  const runtimeRoot = join(dataDir(), 'runtime')
  const stagingDir = join(runtimeRoot, 'staging')
  const targetDir = managedRuntimeDir()
  let archivePath = ''

  installState = { phase: 'fetching', received: 0, total: 0 }

  try {
    const headers: Record<string, string> = {
      'user-agent': 'dsh-cot-translate',
      accept: 'application/vnd.github+json',
    }
    const token = process.env.GITHUB_TOKEN?.trim()
    if (token !== undefined && token !== '') headers.authorization = `Bearer ${token}`

    const listResp = await fetchImpl(releasesUrl, {
      headers,
      signal: AbortSignal.timeout(20_000),
    })
    if (!listResp.ok) {
      throw new Error(`release lookup HTTP ${listResp.status}`)
    }
    const rawReleases = (await listResp.json()) as unknown
    const releases: ReleaseLike[] = Array.isArray(rawReleases)
      ? (rawReleases as ReleaseLike[])
      : typeof rawReleases === 'object' && rawReleases !== null
        ? [rawReleases as ReleaseLike]
        : []
    const asset = selectReleaseAsset(releases, osPlatform, osArch, options.hasVulkan)
    if (asset === undefined) {
      throw new Error(`no prebuilt llama.cpp binary for ${osPlatform}/${osArch}`)
    }

    mkdirSync(runtimeRoot, { recursive: true })
    archivePath = join(runtimeRoot, `${asset.name}.part`)
    installState = {
      phase: 'downloading',
      received: 0,
      total: asset.size,
      version: asset.tag,
    }

    const downloadResp = await fetchImpl(asset.url, {
      headers: { 'user-agent': 'dsh-cot-translate' },
    })
    if (!downloadResp.ok || downloadResp.body === null) {
      throw new Error(`download HTTP ${downloadResp.status}`)
    }
    const contentLength = Number(downloadResp.headers.get('content-length') ?? 0) || asset.size
    installState.total = contentLength

    const stream = Readable.fromWeb(downloadResp.body as Parameters<typeof Readable.fromWeb>[0])
    let lastSampleAt = Date.now()
    let lastSampleBytes = 0
    stream.on('data', (chunk: Buffer) => {
      installState.received += chunk.length
      const now = Date.now()
      const elapsed = now - lastSampleAt
      if (elapsed >= 400) {
        const instant = ((installState.received - lastSampleBytes) * 1000) / elapsed
        installState.speedBps =
          installState.speedBps === undefined
            ? Math.round(instant)
            : Math.round(installState.speedBps * 0.4 + instant * 0.6)
        lastSampleAt = now
        lastSampleBytes = installState.received
      }
    })
    await pipeline(stream, createWriteStream(archivePath))

    installState = {
      phase: 'extracting',
      received: installState.received,
      total: installState.total === 0 ? installState.received : installState.total,
      version: asset.tag,
    }

    rmSync(stagingDir, { recursive: true, force: true })
    await extract(archivePath, stagingDir, asset.name)

    const binaryName = llamaBinaryName(osPlatform)
    const binDir = findBinaryDir(stagingDir, binaryName)
    if (binDir === undefined) {
      throw new Error(`archive did not contain ${binaryName}`)
    }

    // 保留整个 bin 目录（含同级 .dylib / .so / .dll 依赖），替换旧托管目录。
    if (options.onBeforeReplace !== undefined) {
      await options.onBeforeReplace()
    }
    rmSync(targetDir, { recursive: true, force: true })
    mkdirSync(runtimeRoot, { recursive: true })
    renameSync(binDir, targetDir)

    const finalBin = join(targetDir, binaryName)
    if (osPlatform !== 'win32') {
      try {
        chmodSync(finalBin, 0o755)
      } catch {
        // 忽略权限调整异常
      }
    }

    installState = {
      phase: 'done',
      received: installState.received,
      total: installState.total === 0 ? installState.received : installState.total,
      version: asset.tag,
    }
    return finalBin
  } catch (error) {
    installState = {
      phase: 'error',
      received: installState.received,
      total: installState.total,
      ...(installState.version === undefined ? {} : { version: installState.version }),
      error: error instanceof Error ? error.message : String(error),
    }
    throw error
  } finally {
    try {
      if (archivePath !== '' && existsSync(archivePath)) unlinkSync(archivePath)
    } catch {
      // 忽略清理失败
    }
    try {
      rmSync(stagingDir, { recursive: true, force: true })
    } catch {
      // 忽略清理失败
    }
  }
}
