/**
 * 设置页渲染冒烟（jsdom + React）：确认 `SettingsSection` 能挂载、读到 `/_cotx/state`
 * 并渲染开关、模型、端口、缓存以及底部的版权信息。真实数据来自 host，这里用假 fetch。
 */

import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import test from 'node:test'
import { JSDOM } from 'jsdom'

const REQUIRE = createRequire(import.meta.url)
const SOURCE = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8')

/** 假状态：一个自带模型（已安装）+ 一个预选（未安装）。 */
const STATE = {
  settings: {
    enabled: true,
    mode: 'semi',
    modelId: 'hy-mt3-1.8b-q4',
    useSessionModel: false,
    target: 'zh-Hans',
  },
  models: [
    {
      id: 'hy-mt3-1.8b-q4',
      label: 'Hy-MT3 1.8B Q4_K_M',
      bundled: true,
      note: 'Bundled fallback model (cannot delete); fastest, ~1.5 GB VRAM',
      noteKey: 'model.note.bundled',
      sizeMB: 1286.0,
      installed: true,
      bytes: 1348470784,
      license: 'Apache-2.0',
      copyright: '© Tencent Hunyuan',
      source: 'tencent/Hy-MT3-1.8B-GGUF',
    },
    {
      id: 'hy-mt3-7b-q4',
      label: 'Hy-MT3 7B Q4_K_M',
      bundled: false,
      note: 'Best quality, ~5 GB VRAM, 3–5× slower than 1.8B',
      noteKey: 'model.note.7b',
      sizeMB: 4907.2,
      installed: false,
      bytes: 0,
      license: 'Apache-2.0',
      copyright: '© Tencent Hunyuan',
      source: 'tencent/Hy-MT3-7B-GGUF',
    },
  ],
  download: [
    { id: 'hy-mt3-1.8b-q4', phase: 'idle', received: 0, total: 0 },
    { id: 'hy-mt3-7b-q4', phase: 'idle', received: 0, total: 0 },
  ],
  chain: ['llamacpp', 'google'],
  enabled: true,
  target: 'zh-Hans',
  bundledReady: true,
  cache: {
    entries: 12,
    bytes: 3 * 1024 * 1024,
    limitBytes: 50 * 1024 * 1024,
    dir: 'C:/tmp/cache',
  },
  languages: [
    { code: 'zh-Hans', en: 'Simplified Chinese', zh: '简体中文' },
    { code: 'en', en: 'English', zh: '英语' },
    { code: 'ja', en: 'Japanese', zh: '日语' },
  ],
  localPort: 28457,
}

test('设置页：挂载后渲染开关、时机、模型、端口、缓存与版权信息', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    pretendToBeVisual: true,
  })
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    fetch: globalThis.fetch,
  }
  globalThis.window = dom.window
  globalThis.document = dom.window.document

  const fetchStub = async (url) => {
    if (String(url).includes('/_cotx/port')) {
      return { ok: true, status: 200, json: async () => ({ port: 28457, free: true, ours: false }) }
    }
    return { ok: true, status: 200, json: async () => STATE }
  }
  globalThis.fetch = fetchStub
  dom.window.fetch = fetchStub
  let root

  try {
    // jsdom 的 AbortSignal 未必实现静态 timeout；apiGet 会用到它。
    if (typeof dom.window.AbortSignal.timeout !== 'function') {
      Object.defineProperty(dom.window.AbortSignal, 'timeout', {
        value: () => new dom.window.AbortController().signal,
        configurable: true,
      })
    }
    let captured
    dom.window.__ModuleLoader__ = {
      load(options) {
        captured = options
      },
    }
    dom.window.eval(SOURCE)
    const client = captured.factory(REQUIRE)

    const React = REQUIRE('react')
    const { createRoot } = REQUIRE('react-dom/client')
    const container = dom.window.document.getElementById('root')
    root = createRoot(container)
    root.render(React.createElement(client.SettingsSection, { t: client.fallbackTranslate }))

    for (let attempt = 0; attempt < 80; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0))
      // 等异步的端口探测也回填（状态行出现）
      if (
        container.textContent.includes('本地服务端口') &&
        container.textContent.includes('端口空闲')
      ) {
        break
      }
    }

    const text = container.textContent
    assert.ok(text.includes('思维链翻译'), `应渲染标题: ${text.slice(0, 200)}`)
    assert.ok(text.includes('启用翻译'), `应有翻译开关: ${text.slice(0, 400)}`)
    assert.ok(text.includes('允许在线翻译'), '应有在线翻译开关')
    assert.ok(text.includes('半自动'), '应有时机切换')
    assert.ok(text.includes('Hy-MT3 1.8B Q4_K_M'), '应列出模型')
    assert.ok(text.includes('下载'), '未安装模型应有下载按钮')
    assert.ok(text.includes('本地 Hy-MT3（llama.cpp） → 免费 Google 翻译'), '应显示本地化后的翻译链')
    assert.ok(text.includes('3.0 MB / 50.0 MB'), '应显示缓存用量')
    assert.ok(text.includes('清理缓存'), '应有清理缓存按钮')
    assert.ok(text.includes('译文语言'), '应有目标语言选择')
    assert.ok(text.includes('本地服务端口'), '应有服务端口设置')
    assert.ok(text.includes('端口空闲'), '应显示端口状态')
    assert.ok(text.includes('© 2026 dsh-cot-translate contributors'), '底部应有版权信息')
    assert.ok(text.includes('MIT License'), '底部应显示许可证')
    assert.ok(/v\d+\.\d+\.\d+/.test(text), '底部应显示版本号')
    assert.ok(text.includes('Apache-2.0'), '模型行应显示许可证')
    assert.ok(text.includes('© Tencent Hunyuan'), '模型行应显示版权')
    assert.ok(text.includes('tencent/Hy-MT3-1.8B-GGUF'), '模型行应显示来源仓库')
    assert.ok(text.includes('第三方组件'), '底部应有第三方组件许可摘要')
    // en 字典应覆盖同一批 key（i18n 完整性）
    const zhKeys = Object.keys(client.LOCALES.zh).sort()
    const enKeys = Object.keys(client.LOCALES.en).sort()
    assert.deepEqual(enKeys, zhKeys, 'zh/en key 必须一致')
    for (const pack of client.LOCALE_PACKS) {
      assert.ok(client.LOCALES[pack.id] !== undefined, `${pack.id} 应有字典文件`)
      for (const key of Object.keys(client.LOCALES[pack.id])) {
        assert.ok(zhKeys.includes(key), `${pack.id} 出现未知 key: ${key}`)
      }
    }
    // 插值位必须与基准一致（否则 {version}/{limit} 这类会显示成字面量）
    const placeholders = (text) =>
      [...String(text).matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort()
    for (const [id, dictionary] of Object.entries(client.LOCALES)) {
      for (const [key, value] of Object.entries(dictionary)) {
        assert.deepEqual(
          placeholders(value),
          placeholders(client.LOCALES.zh[key]),
          `${id} 的 ${key} 插值位不一致`,
        )
      }
    }
  } finally {
    try {
      root.unmount()
    } catch {
      // 卸载失败不影响断言结果
    }
    globalThis.window = previous.window
    globalThis.document = previous.document
    globalThis.fetch = previous.fetch
    dom.window.close()
  }
})

test('设置页：切到英文后渲染英文文案（i18n）', async () => {
  const dom = new JSDOM('<!doctype html><html lang="en"><body><div id="root"></div></body></html>', {
    pretendToBeVisual: true,
  })
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    fetch: globalThis.fetch,
  }
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  const fetchStub = async (url) => {
    if (String(url).includes('/_cotx/port')) {
      return { ok: true, status: 200, json: async () => ({ port: 28457, free: true, ours: false }) }
    }
    return { ok: true, status: 200, json: async () => STATE }
  }
  globalThis.fetch = fetchStub
  dom.window.fetch = fetchStub
  let root
  try {
    if (typeof dom.window.AbortSignal.timeout !== 'function') {
      Object.defineProperty(dom.window.AbortSignal, 'timeout', {
        value: () => new dom.window.AbortController().signal,
        configurable: true,
      })
    }
    let captured
    dom.window.__ModuleLoader__ = { load(options) { captured = options } }
    dom.window.eval(SOURCE)
    const client = captured.factory(REQUIRE)
    const en = client.LOCALES.en
    const t = (key, params) => {
      const template = en[key] ?? key
      if (params === undefined) return template
      return template.replace(/\{(\w+)\}/g, (_match, name) =>
        params[name] === undefined ? `{${name}}` : String(params[name]),
      )
    }
    const React = REQUIRE('react')
    const { createRoot } = REQUIRE('react-dom/client')
    root = createRoot(dom.window.document.getElementById('root'))
    root.render(React.createElement(client.SettingsSection, { t }))
    const container = dom.window.document.getElementById('root')
    for (let attempt = 0; attempt < 80; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0))
      if (
        container.textContent.includes('Local service port') &&
        container.textContent.includes('Port is free')
      ) {
        break
      }
    }
    const text = container.textContent
    assert.ok(text.includes('Chain-of-thought translation'), '英文标题')
    assert.ok(text.includes('Enable translation'), '英文开关')
    assert.ok(text.includes('Local service port'), '英文端口设置')
    assert.ok(text.includes('Translation cache'), '英文缓存标题')
    assert.ok(text.includes('Bundled fallback model'), '英文模型说明（noteKey 本地化）')
    assert.ok(text.includes('Local Hy-MT3 (llama.cpp)'), '英文 provider 名')
  } finally {
    try { root?.unmount() } catch {}
    globalThis.window = previous.window
    globalThis.document = previous.document
    globalThis.fetch = previous.fetch
    dom.window.close()
  }
})
test('设置页：日文渲染（第 3 种语言端到端）', async () => {
  const dom = new JSDOM('<!doctype html><html lang="ja"><body><div id="root"></div></body></html>', {
    pretendToBeVisual: true,
  })
  const previous = { window: globalThis.window, document: globalThis.document, fetch: globalThis.fetch }
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  const fetchStub = async (url) => {
    if (String(url).includes('/_cotx/port')) {
      return { ok: true, status: 200, json: async () => ({ port: 28457, free: true, ours: false }) }
    }
    return { ok: true, status: 200, json: async () => STATE }
  }
  globalThis.fetch = fetchStub
  dom.window.fetch = fetchStub
  let root
  try {
    if (typeof dom.window.AbortSignal.timeout !== 'function') {
      Object.defineProperty(dom.window.AbortSignal, 'timeout', {
        value: () => new dom.window.AbortController().signal,
        configurable: true,
      })
    }
    let captured
    dom.window.__ModuleLoader__ = { load(options) { captured = options } }
    dom.window.eval(SOURCE)
    const client = captured.factory(REQUIRE)
    const ja = client.LOCALES.ja
    const t = (key, params) => {
      const template = ja[key] ?? key
      if (params === undefined) return template
      return template.replace(/\{(\w+)\}/g, (_match, name) =>
        params[name] === undefined ? `{${name}}` : String(params[name]),
      )
    }
    const React = REQUIRE('react')
    const { createRoot } = REQUIRE('react-dom/client')
    root = createRoot(dom.window.document.getElementById('root'))
    root.render(React.createElement(client.SettingsSection, { t }))
    const container = dom.window.document.getElementById('root')
    for (let attempt = 0; attempt < 80; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0))
      if (container.textContent.includes('ローカルサービスポート')) break
    }
    const text = container.textContent
    assert.ok(text.includes('思考プロセス（CoT）翻訳'), `日文标题: ${text.slice(0, 120)}`)
    assert.ok(text.includes('ローカルサービスポート'), '日文端口设置')
    assert.ok(text.includes('翻訳キャッシュ'), '日文缓存标题')
    assert.ok(text.includes('同梱の標準モデル'), '日文模型说明（noteKey）')
    assert.ok(text.includes('ローカル Hy-MT3（llama.cpp）'), '日文 provider 名')
    assert.ok(text.includes('{limit}') === false, '插值位应已替换，不能残留 {limit}')
  } finally {
    try { root?.unmount() } catch {}
    globalThis.window = previous.window
    globalThis.document = previous.document
    globalThis.fetch = previous.fetch
    dom.window.close()
  }
})

test('设置页：全新环境引导卡、无重复更新按钮、己方端口绿色高亮与英文语言下拉', async () => {
  const FRESH_STATE = {
    ...STATE,
    bundledReady: false,
    models: [
      { ...STATE.models[0], installed: false, bytes: 0 },
      { ...STATE.models[1], installed: true, bytes: 4624648896 },
    ],
    download: [
      { id: 'hy-mt3-1.8b-q4', phase: 'idle', received: 0, total: 0 },
      // 已安装模型更新失败：验证不再渲染两个重复的「更新」按钮
      { id: 'hy-mt3-7b-q4', phase: 'error', received: 0, total: 0, error: 'HTTP 502' },
    ],
    runtime: {
      binFound: false,
      binPath: '',
      managedBin: false,
      modelReady: false,
      modelPath: '',
      activeModelId: '',
      managedRunning: true,
      lastError: 'exit code 1: missing lib',
      install: { phase: 'idle', received: 0, total: 0 },
    },
    setup: {
      ready: false,
      missing: ['runtime', 'model'],
    },
  }

  const dom = new JSDOM('<!doctype html><html lang="en"><body><div id="root"></div></body></html>', {
    pretendToBeVisual: true,
  })
  const previous = { window: globalThis.window, document: globalThis.document, fetch: globalThis.fetch }
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  const fetchStub = async (url) => {
    if (String(url).includes('/_cotx/port')) {
      return { ok: true, status: 200, json: async () => ({ port: 28457, free: false, ours: true }) }
    }
    return { ok: true, status: 200, json: async () => FRESH_STATE }
  }
  globalThis.fetch = fetchStub
  dom.window.fetch = fetchStub
  let root
  try {
    if (typeof dom.window.AbortSignal.timeout !== 'function') {
      Object.defineProperty(dom.window.AbortSignal, 'timeout', {
        value: () => new dom.window.AbortController().signal,
        configurable: true,
      })
    }
    let captured
    dom.window.__ModuleLoader__ = { load(options) { captured = options } }
    dom.window.eval(SOURCE)
    const client = captured.factory(REQUIRE)
    const en = client.LOCALES.en
    const t = (key, params) => {
      const template = en[key] ?? key
      if (params === undefined) return template
      return template.replace(/\{(\w+)\}/g, (_m, name) =>
        params[name] === undefined ? `{${name}}` : String(params[name]),
      )
    }
    const React = REQUIRE('react')
    const { createRoot } = REQUIRE('react-dom/client')
    root = createRoot(dom.window.document.getElementById('root'))
    root.render(React.createElement(client.SettingsSection, { t }))
    const container = dom.window.document.getElementById('root')
    for (let attempt = 0; attempt < 80; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0))
      if (container.textContent.includes('Used by our local service')) break
    }
    const text = container.textContent
    assert.ok(text.includes('First-time setup'), '全新环境应显示顶部一键配置引导卡')
    assert.ok(text.includes('One-click setup'), '应显示一键配置按钮')
    assert.ok(text.includes('llama-server executable not found'), '应显示缺失 llama-server 诊断')
    assert.ok(text.includes('missing lib'), '应显示最近启动失败原因')
    assert.ok(text.includes('Auto-unload when idle'), '应显示闲置自动释放内存设置行')
    assert.ok(text.includes('Release memory'), '运行中时应显示立即释放内存按钮')
    // 己方占用端口应是绿色 cotx-set-ok，不是红色 cotx-set-bad
    const portOk = Array.from(container.querySelectorAll('.cotx-set-ok')).find((el) =>
      el.textContent.includes('Used by our local service'),
    )
    assert.ok(portOk !== undefined, '己方使用中的端口应使用绿色状态样式')
    // 7B 模型更新失败时，该行只应有 1 个 Update 按钮 + 1 个 Delete 按钮
    const modelCards = Array.from(container.querySelectorAll('.cotx-set-model'))
    const sevenBButtons = Array.from(modelCards[1].querySelectorAll('button')).map((b) => b.textContent)
    assert.deepEqual(sevenBButtons, ['Update', 'Delete'], '更新失败时不应出现重复的 Update 按钮')
    // 英文 UI 下目标语言下拉项应显示英文/本地化名而非硬编码中文
    const targetOptions = Array.from(container.querySelectorAll('select')[0].querySelectorAll('option')).map(
      (opt) => opt.textContent,
    )
    assert.ok(
      targetOptions.every((label) => !label.includes('简体中文')),
      `英文界面下目标语言不应硬编码中文: ${targetOptions.join(', ')}`,
    )
  } finally {
    try { root?.unmount() } catch {}
    globalThis.window = previous.window
    globalThis.document = previous.document
    globalThis.fetch = previous.fetch
    dom.window.close()
  }
})

test('设置页：模型下载中展示字节传输进度与「取消」按钮', async () => {
  const DOWNLOADING_STATE = {
    ...STATE,
    download: [
      { id: 'hy-mt3-1.8b-q4', phase: 'idle', received: 0, total: 0 },
      {
        id: 'hy-mt3-7b-q4',
        phase: 'downloading',
        received: 512 * 1024 * 1024,
        total: 1024 * 1024 * 1024,
      },
    ],
  }
  const dom = new JSDOM('<!doctype html><html lang="zh"><body><div id="root"></div></body></html>', {
    pretendToBeVisual: true,
  })
  const previous = { window: globalThis.window, document: globalThis.document, fetch: globalThis.fetch }
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  const posted = []
  const fetchStub = async (url, init) => {
    if (String(url).includes('/_cotx/port')) {
      return { ok: true, status: 200, json: async () => ({ port: 28457, free: true, ours: false }) }
    }
    if (String(url).includes('/_cotx/models/cancel')) {
      posted.push(JSON.parse(init.body))
      return { ok: true, status: 200, json: async () => STATE }
    }
    return { ok: true, status: 200, json: async () => DOWNLOADING_STATE }
  }
  globalThis.fetch = fetchStub
  dom.window.fetch = fetchStub
  let root
  try {
    if (typeof dom.window.AbortSignal.timeout !== 'function') {
      Object.defineProperty(dom.window.AbortSignal, 'timeout', {
        value: () => new dom.window.AbortController().signal,
        configurable: true,
      })
    }
    let captured
    dom.window.__ModuleLoader__ = { load(options) { captured = options } }
    dom.window.eval(SOURCE)
    const client = captured.factory(REQUIRE)
    const React = REQUIRE('react')
    const { createRoot } = REQUIRE('react-dom/client')
    root = createRoot(dom.window.document.getElementById('root'))
    root.render(React.createElement(client.SettingsSection, { t: client.fallbackTranslate }))
    const container = dom.window.document.getElementById('root')
    for (let attempt = 0; attempt < 80; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0))
      if (container.textContent.includes('512.0 MB / 1.00 GB')) break
    }
    assert.ok(container.textContent.includes('512.0 MB / 1.00 GB · 50%'), '应显示格式化后的下载字节进度')
    const modelCards = Array.from(container.querySelectorAll('.cotx-set-model'))
    const cancelBtn = Array.from(modelCards[1].querySelectorAll('button')).find(
      (btn) => btn.textContent === '取消',
    )
    assert.ok(cancelBtn !== undefined, '下载中的模型应显示「取消」按钮')
    cancelBtn.click()
    for (let attempt = 0; attempt < 40; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0))
      if (posted.length > 0) break
    }
    assert.deepEqual(posted, [{ id: 'hy-mt3-7b-q4' }], '点击取消应调用 POST /_cotx/models/cancel')
  } finally {
    try { root?.unmount() } catch {}
    globalThis.window = previous.window
    globalThis.document = previous.document
    globalThis.fetch = previous.fetch
    dom.window.close()
  }
})

test('设置页：首次初始化顶部引导卡直接展示引擎与模型进度条、速率与取消按钮', async () => {
  const SETUP_PROGRESS_STATE = {
    ...STATE,
    bundledReady: false,
    models: [
      { ...STATE.models[0], installed: false, bytes: 0 },
      { ...STATE.models[1], installed: false, bytes: 0 },
    ],
    download: [
      {
        id: 'hy-mt3-1.8b-q4',
        phase: 'downloading',
        received: 256 * 1024 * 1024,
        total: 1024 * 1024 * 1024,
        speedBps: 12.5 * 1024 * 1024,
      },
      {
        id: 'hy-mt3-7b-q4',
        phase: 'downloading',
        received: 0,
        total: 0,
      },
    ],
    runtime: {
      binFound: false,
      binPath: '',
      managedBin: false,
      modelReady: false,
      modelPath: '',
      activeModelId: '',
      managedRunning: false,
      accelerator: {
        gpu: true,
        backend: 'metal',
        device: 'Apple M4 Pro',
        fallbackCpu: false,
      },
      install: {
        phase: 'downloading',
        received: 8 * 1024 * 1024,
        total: 16 * 1024 * 1024,
        speedBps: 4 * 1024 * 1024,
        version: 'b13267',
      },
    },
    setup: {
      ready: false,
      missing: ['runtime', 'model'],
    },
  }
  const dom = new JSDOM('<!doctype html><html lang="zh"><body><div id="root"></div></body></html>', {
    pretendToBeVisual: true,
  })
  const previous = { window: globalThis.window, document: globalThis.document, fetch: globalThis.fetch }
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  const fetchStub = async (url) => {
    if (String(url).includes('/_cotx/port')) {
      return { ok: true, status: 200, json: async () => ({ port: 28457, free: true, ours: false }) }
    }
    return { ok: true, status: 200, json: async () => SETUP_PROGRESS_STATE }
  }
  globalThis.fetch = fetchStub
  dom.window.fetch = fetchStub
  let root
  try {
    if (typeof dom.window.AbortSignal.timeout !== 'function') {
      Object.defineProperty(dom.window.AbortSignal, 'timeout', {
        value: () => new dom.window.AbortController().signal,
        configurable: true,
      })
    }
    let captured
    dom.window.__ModuleLoader__ = { load(options) { captured = options } }
    dom.window.eval(SOURCE)
    const client = captured.factory(REQUIRE)
    const React = REQUIRE('react')
    const { createRoot } = REQUIRE('react-dom/client')
    root = createRoot(dom.window.document.getElementById('root'))
    root.render(React.createElement(client.SettingsSection, { t: client.fallbackTranslate }))
    const container = dom.window.document.getElementById('root')
    for (let attempt = 0; attempt < 80; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0))
      if (container.querySelector('.cotx-set-setup-progress') !== null) break
    }
    const banner = container.querySelector('.cotx-set-banner')
    assert.ok(banner !== null, '应渲染顶部引导卡')
    const bannerBars = banner.querySelectorAll('[role="progressbar"]')
    assert.equal(bannerBars.length, 3, '顶部引导卡应同时渲染引擎 + 两个活跃模型下载进度条')
    assert.ok(banner.textContent.includes('256.0 MB / 1.00 GB · 25% · 12.5 MB/s'), '应展示模型字节进度、百分比与速率')
    assert.ok(banner.textContent.includes('8.0 MB / 16.0 MB · 50% · 4.0 MB/s'), '应展示引擎下载进度与速率')
    assert.ok(banner.textContent.includes('正在连接…'), '尚未收到首字节时应显示「正在连接…」与不确定态进度条')
    assert.ok(
      banner.querySelector('.cotx-set-bar.is-indeterminate') !== null,
      '首字节到达前应使用动态滑动进度条避免卡死感',
    )
    assert.ok(
      container.textContent.includes('加速设备：Apple M4 Pro（Metal GPU，显存自适应）'),
      '引擎卡片应展示探测到的 GPU 加速设备',
    )
  } finally {
    try { root?.unmount() } catch {}
    globalThis.window = previous.window
    globalThis.document = previous.document
    globalThis.fetch = previous.fetch
    dom.window.close()
  }
})