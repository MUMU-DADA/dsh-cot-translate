/**
 * 本地模型目录与下载管理。
 *
 * 两种模型角色：
 * - **bundled / default**：默认兜底模型（Hy-MT2 1.8B Q4_K_M），**不可删除**；
 * - **preset**：可选更高精度/更大模型（1.8B Q8_0 / 7B Q4_K_M），可下载/更新/删除。
 *
 * 持久化路径约定（重要）：
 * - 所有通过设置页下载的模型**统一落盘到 `~/.dsh/cot-translate/models/`**（`managedDir()`），
 *   绝不写进 `node_modules/<pkg>/models/` —— 否则 pnpm 只读存储会写失败，或每次升级/重装插件
 *   都会把用户辛辛苦苦下的 1.1GB 模型清空；
 * - 查找模型时依次兼容：`managedDir()` → 插件根目录 `models/`（离线预置包）→ `~/models/`（旧版目录）；
 * - 下载走 HF 直链（支持 `HF_ENDPOINT` 镜像环境变量），写 `.part` 并校验 4 字节 `GGUF` 魔数后再 rename，
 *   避免代理/网络异常返回 HTML 错误页被误当成有效模型。
 */

import {
  closeSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { canonicalModelId, dataDir } from './settings'

/** 一个可选模型。 */
export interface ModelEntry {
  id: string
  label: string
  /** GGUF 文件名。 */
  file: string
  /** 下载地址（默认 HuggingFace 官方直链）。 */
  url: string
  /** 大致体积（MB），用于 UI 预估。 */
  sizeMB: number
  /** 默认兜底模型、不可删除。 */
  bundled: boolean
  /** 英文后备说明（客户端本地化失败时用）。 */
  note: string
  /** 说明文案的 i18n key（`model.note.*`）。 */
  noteKey: string
  /** 模型许可证（展示用，下载页/设置页显示）。 */
  license: string
  /** 版权归属（展示用）。 */
  copyright: string
  /** 模型来源仓库（展示用）。 */
  source: string
}

const DEFAULT_HF_BASE = 'https://huggingface.co'
const HF_18B = `${DEFAULT_HF_BASE}/tencent/Hy-MT3-1.8B-GGUF/resolve/main`
const HF_7B = `${DEFAULT_HF_BASE}/tencent/Hy-MT3-7B-GGUF/resolve/main`

/** 内置目录：第一个是默认兜底模型（腾讯最新一代 Hy-MT3）。 */
export const MODEL_CATALOG: readonly ModelEntry[] = [
  {
    id: 'hy-mt3-1.8b-q4',
    label: 'Hy-MT3 1.8B Q4_K_M',
    file: 'Hy-MT3-1.8B-Q4_K_M.gguf',
    url: `${HF_18B}/Hy-MT3-1.8B-Q4_K_M.gguf`,
    sizeMB: 1286.0,
    bundled: true,
    note: 'Bundled fallback model (cannot delete); fastest, ~1.5 GB VRAM',
    noteKey: 'model.note.bundled',
    license: 'Apache-2.0',
    copyright: '© Tencent Hunyuan',
    source: 'tencent/Hy-MT3-1.8B-GGUF',
  },
  {
    id: 'hy-mt3-1.8b-q8',
    label: 'Hy-MT3 1.8B Q8_0',
    file: 'Hy-MT3-1.8B-Q8_0.gguf',
    url: `${HF_18B}/Hy-MT3-1.8B-Q8_0.gguf`,
    sizeMB: 1820.1,
    bundled: false,
    note: 'Higher precision, ~2.3 GB VRAM, a bit slower',
    noteKey: 'model.note.q8',
    license: 'Apache-2.0',
    copyright: '© Tencent Hunyuan',
    source: 'tencent/Hy-MT3-1.8B-GGUF',
  },
  {
    id: 'hy-mt3-7b-q4',
    label: 'Hy-MT3 7B Q4_K_M',
    file: 'Hy-MT3-7B-Q4_K_M.gguf',
    url: `${HF_7B}/Hy-MT3-7B-Q4_K_M.gguf`,
    sizeMB: 4907.2,
    bundled: false,
    note: 'Best quality, ~5 GB VRAM, 3–5× slower than 1.8B',
    noteKey: 'model.note.7b',
    license: 'Apache-2.0',
    copyright: '© Tencent Hunyuan',
    source: 'tencent/Hy-MT3-7B-GGUF',
  },
]

/** 找不到模型 id 时返回 undefined（兼容旧 hy-mt2-* id 映射）。 */
export function findModel(id: string): ModelEntry | undefined {
  const canonical = canonicalModelId(id)
  return MODEL_CATALOG.find((entry) => entry.id === canonical)
}

/** 插件目录内嵌模型位置（开发目录/离线预置包兼容）。 */
export function bundledDir(): string {
  // lib/index.js → ../models = 包根目录下的 models/
  return fileURLToPath(new URL('../models/', import.meta.url))
}

/** 下载的模型目录（用户数据目录，跨插件升级保留）。 */
export function managedDir(): string {
  return join(dataDir(), 'models')
}

/** 该模型下载后应落盘的路径（统一放用户数据目录，避免写进只读/易被覆盖的 node_modules）。 */
export function filePathOf(entry: ModelEntry): string {
  return join(managedDir(), entry.file)
}

/** 某个模型的所有可能磁盘位置（按优先级：用户数据目录 → 插件目录 → 旧版 ~/models）。 */
function candidatePathsOf(entry: ModelEntry): string[] {
  const paths = [join(managedDir(), entry.file)]
  if (entry.bundled) paths.push(join(bundledDir(), entry.file))
  // 测试设置 COTX_HOME 时隔离宿主真实 ~/models，避免本机环境污染测试。
  if (process.env.COTX_HOME === undefined || process.env.COTX_HOME === '') {
    paths.push(join(homedir(), 'models', entry.file))
  }
  return paths
}

/** 校验文件头部是否为合法 GGUF 魔数（`47 47 55 46` = "GGUF"）。 */
export function hasValidGgufHeader(filePath: string): boolean {
  let fd: number | undefined
  try {
    fd = openSync(filePath, 'r')
    const magic = Buffer.alloc(4)
    const read = readSync(fd, magic, 0, 4, 0)
    return read === 4 && magic.toString('ascii') === 'GGUF'
  } catch {
    return false
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // 忽略关闭异常
      }
    }
  }
}

/** 已安装（且为合法非空 GGUF）则返回实际路径。 */
export function resolveModelPath(id: string): string | undefined {
  const entry = findModel(id)
  if (entry === undefined) return undefined
  for (const path of candidatePathsOf(entry)) {
    if (!existsSync(path)) continue
    try {
      const stat = statSync(path)
      if (stat.isFile() && stat.size > 0 && hasValidGgufHeader(path)) return path
    } catch {
      // 无权限/坏文件继续看下一个位置
    }
  }
  return undefined
}

/**
 * 解析可用模型：先找用户选中的 modelId；缺失时回退到目录里任意其它已安装模型，
 * 避免“下了 7B 或 Q8 但默认配置仍指向未下载的 1.8B Q4”导致本地翻译直接失效。
 */
export function resolveFallbackModel(preferredId: string): { id: string; path: string } | undefined {
  const direct = resolveModelPath(preferredId)
  if (direct !== undefined) return { id: preferredId, path: direct }
  for (const entry of MODEL_CATALOG) {
    if (entry.id === preferredId) continue
    const candidate = resolveModelPath(entry.id)
    if (candidate !== undefined) return { id: entry.id, path: candidate }
  }
  return undefined
}

/** 根据环境变量 `HF_ENDPOINT` 构造实际下载地址（便于国内镜像加速）。 */
export function resolveDownloadUrl(entry: ModelEntry): string {
  const mirror = process.env.HF_ENDPOINT?.trim().replace(/\/+$/, '')
  if (mirror !== undefined && mirror !== '' && /^https?:\/\//i.test(mirror)) {
    if (entry.url.startsWith(`${DEFAULT_HF_BASE}/`)) {
      return `${mirror}${entry.url.slice(DEFAULT_HF_BASE.length)}`
    }
  }
  return entry.url
}

/** UI 用的模型状态。 */
export interface ModelStatus {
  id: string
  label: string
  bundled: boolean
  note: string
  sizeMB: number
  installed: boolean
  /** 已安装文件的实际字节数（未安装为 0）。 */
  bytes: number
  /** 下载地址（UI 不展示，仅本地排障用）。 */
  url: string
  /** 说明的 i18n key（客户端本地化用）。 */
  noteKey: string
  /** 许可证（设置页展示，如 Apache-2.0）。 */
  license: string
  /** 版权归属。 */
  copyright: string
  /** 来源仓库。 */
  source: string
}

/** 当前模型状态列表。 */
export function listModels(): ModelStatus[] {
  return MODEL_CATALOG.map((entry) => {
    const resolved = resolveModelPath(entry.id)
    const installed = resolved !== undefined
    return {
      id: entry.id,
      label: entry.label,
      bundled: entry.bundled,
      note: entry.note,
      sizeMB: entry.sizeMB,
      installed,
      bytes: installed ? statSync(resolved).size : 0,
      url: resolveDownloadUrl(entry),
      noteKey: entry.noteKey,
      license: entry.license,
      copyright: entry.copyright,
      source: entry.source,
    }
  })
}

/** 一次下载的进度（内存态，重启即清空）。 */
export interface DownloadState {
  id: string
  phase: 'idle' | 'downloading' | 'done' | 'error'
  received: number
  total: number
  /** 实时下载速率（字节/秒，仅下载中提供）。 */
  speedBps?: number
  error?: string
}

const downloads = new Map<string, DownloadState>()
const downloadControllers = new Map<string, AbortController>()

/** 某模型的下载状态。 */
export function downloadStateOf(id: string): DownloadState {
  const canonical = canonicalModelId(id)
  return downloads.get(canonical) ?? { id: canonical, phase: 'idle', received: 0, total: 0 }
}

/** 取消正在进行的模型下载（若未在下载返回 false）。 */
export function cancelModelDownload(id: string): boolean {
  const canonical = canonicalModelId(id)
  const controller = downloadControllers.get(canonical)
  if (controller === undefined) return false
  downloadControllers.delete(canonical)
  // 立即重置为 idle，让 POST /_cotx/models/cancel 的即时返回值直接刷新前端 UI。
  downloads.set(canonical, { id: canonical, phase: 'idle', received: 0, total: 0 })
  controller.abort()
  return true
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

/**
 * 下载（或更新）一个模型到用户数据目录（`~/.dsh/cot-translate/models/`）。
 * - 已有同名文件会被新文件替换；
 * - 写入 `<file>.part` → 校验 GGUF 魔数 → rename，避免半截文件或 HTML 错误页被当成模型；
 * - 支持通过 `cancelModelDownload(id)` 随时取消并清理 `.part`；
 * - 状态写进内存，UI 轮询 `downloadStateOf`。
 */
export async function downloadModel(
  id: string,
  fetchImpl: FetchLike = globalThis.fetch,
): Promise<void> {
  const entry = findModel(id)
  if (entry === undefined) throw new Error(`unknown model: ${id}`)
  const canonical = entry.id
  const current = downloads.get(canonical)
  if (current?.phase === 'downloading') return

  const target = filePathOf(entry)
  const temp = `${target}.part`
  mkdirSync(managedDir(), { recursive: true })
  const state: DownloadState = { id: canonical, phase: 'downloading', received: 0, total: 0 }
  downloads.set(canonical, state)
  const controller = new AbortController()
  downloadControllers.set(canonical, controller)

  try {
    const url = resolveDownloadUrl(entry)
    const response = await fetchImpl(url, { signal: controller.signal })
    if (!response.ok || response.body === null) {
      throw new Error(`HTTP ${response.status}`)
    }
    const total = Number(response.headers.get('content-length') ?? 0) || 0
    state.total = total
    const body = Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0])
    let lastSampleAt = Date.now()
    let lastSampleBytes = 0
    body.on('data', (chunk: Buffer) => {
      state.received += chunk.length
      const now = Date.now()
      const elapsed = now - lastSampleAt
      if (elapsed >= 400) {
        const instant = ((state.received - lastSampleBytes) * 1000) / elapsed
        state.speedBps =
          state.speedBps === undefined
            ? Math.round(instant)
            : Math.round(state.speedBps * 0.4 + instant * 0.6)
        lastSampleAt = now
        lastSampleBytes = state.received
      }
    })
    await pipeline(body, createWriteStream(temp), { signal: controller.signal })
    if (controller.signal.aborted) {
      throw new Error('download cancelled')
    }
    if (!hasValidGgufHeader(temp)) {
      throw new Error('downloaded file is not a valid GGUF model')
    }
    renameSync(temp, target)
    state.phase = 'done'
    state.total = state.total === 0 ? state.received : state.total
    delete state.speedBps
  } catch (error) {
    if (controller.signal.aborted) {
      // 用户主动取消：回到 idle 状态，不作为报错残留。
      downloads.set(canonical, { id: canonical, phase: 'idle', received: 0, total: 0 })
    } else {
      state.phase = 'error'
      state.error = error instanceof Error ? error.message : String(error)
      delete state.speedBps
    }
    try {
      if (existsSync(temp)) unlinkSync(temp)
    } catch {
      // 清理失败不影响报错
    }
    if (!controller.signal.aborted) throw error
  } finally {
    if (downloadControllers.get(canonical) === controller) {
      downloadControllers.delete(canonical)
    }
  }
}

/** 删除一个已下载的模型；默认兜底模型不可删除。 */
export function deleteModel(id: string): boolean {
  const entry = findModel(id)
  if (entry === undefined || entry.bundled) return false
  const path = filePathOf(entry)
  if (existsSync(path)) unlinkSync(path)
  downloads.delete(id)
  return true
}

/**
 * 保留导出以兼容旧版调用；不再移动用户 `~/models/` 下的文件。
 * `resolveModelPath()` 会直接只读兼容 `managedDir()` → 插件目录 `models/` → `~/models/`，
 * 避免越界改动用户外部目录或影响与其它工具共享的模型文件。
 */
export function adoptLegacyModel(): void {
  // 无副作用：所有写入严格限定在 ~/.dsh/cot-translate/（或 COTX_HOME）内。
}
