/**
 * Client 翻译流水线冒烟：切分 / 分批 / 拼回 / fail-open。
 *
 * 同样直接加载构建产物 `lib/client.js`（假 DOM + 假 window 让
 * `__ModuleLoader__` 外壳能跑），纯逻辑一并导出复用。
 */

import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import test from 'node:test'
import vm from 'node:vm'

const REQUIRE = createRequire(import.meta.url)
const SOURCE = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8')

/** 在假 DOM 里执行 bundle，返回模块导出。 */
function loadClient() {
  let captured
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(options) {
          captured = options
        },
      },
    },
    document: {
      head: { appendChild() {} },
      querySelector: () => null,
      createElement: () => ({ textContent: '', setAttribute() {}, remove() {} }),
    },
    // 浏览器里由 Web 平台提供的全局；vm 沙箱没有，手动补上。
    AbortSignal,
    AbortController,
    console,
  }
  vm.runInContext(SOURCE, vm.createContext(sandbox))
  return captured.factory(REQUIRE)
}

const client = loadClient()

/** 假 fetch：把每段包上「译:」前缀返回，并记录请求。 */
function fakeFetch(handler) {
  const calls = []
  const fetchImpl = async (url, init) => {
    const body = init?.body === undefined ? undefined : JSON.parse(init.body)
    calls.push({ url, body })
    return handler(body, calls.length)
  }
  fetchImpl.calls = calls
  return fetchImpl
}

function okPayload(segments) {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      translations: segments.map((segment) => `译:${segment.trim()}`),
      provider: 'ollama',
    }),
  }
}

test('splitForTranslation：技术片段原样保留，拼接可还原原文', () => {
  const text =
    'Check `config.ts` and https://example.com/docs, then run C:\\tools\\run.exe.\n' +
    '```bash\nnpm test\n```\nFinally read /usr/local/notes.txt.'
  const spans = client.splitForTranslation(text)

  assert.equal(
    spans.map((span) => span.text).join(''),
    text,
    '所有片段拼回去必须逐字等于原文',
  )
  const kept = spans.filter((span) => !span.translate).map((span) => span.text)
  assert.ok(kept.includes('`config.ts`'))
  assert.ok(kept.includes('https://example.com/docs,'))
  assert.ok(kept.includes('C:\\tools\\run.exe.'))
  assert.ok(kept.includes('/usr/local/notes.txt.'))
  assert.ok(kept.some((item) => item.startsWith('```bash')))
  assert.ok(spans.some((span) => span.translate && span.text.includes('Check')))
})

test('sentenceChunks：拼接还原、单块不超限', () => {
  const text = 'First sentence here. Second one follows! 第三句在这里。'
  const chunks = client.sentenceChunks(text)
  assert.equal(chunks.join(''), text)

  const long = 'x'.repeat(700)
  const pieces = client.sentenceChunks(long, 240)
  assert.ok(pieces.length >= 3)
  for (const piece of pieces) assert.ok(piece.length <= 240)
  assert.equal(pieces.join(''), long)
})

test('batchChunks：每批段数与字符数都受限', () => {
  const chunks = Array.from({ length: 20 }, (_, index) => `${index}`.padEnd(200, 'a'))
  const batches = client.batchChunks(chunks)
  assert.ok(batches.every((batch) => batch.length <= client.MAX_CHUNKS_PER_REQUEST))
  assert.ok(
    batches.every((batch) =>
      batch.reduce((total, chunk) => total + chunk.length, 0) <= client.MAX_CHARS_PER_REQUEST),
  )
  assert.equal(batches.flat().length, chunks.length)
})

test('TextTranslator：成功后按原位拼回，代码块保持原样', async () => {
  const fetchImpl = fakeFetch((body) => okPayload(body.segments))
  const translator = new client.TextTranslator({ fetchImpl })

  const text = 'Run `npm test` now, then open https://example.com.'
  const outcome = await translator.translate(text)

  assert.equal(outcome.ok, true)
  assert.equal(outcome.provider, 'ollama')
  assert.ok(outcome.text.includes('`npm test`'), '行内代码必须原样保留')
  assert.ok(outcome.text.includes('https://example.com.'), 'URL 必须原样保留')
  assert.ok(outcome.text.includes('译:Run'), '自然语言部分应被翻译')
  assert.ok(!fetchImpl.calls[0].body.segments.some((segment) => segment.includes('https://')))

  // 第二次同文本命中 client 缓存，不再发请求。
  const before = fetchImpl.calls.length
  const cached = await translator.translate(text)
  assert.equal(cached.ok, true)
  assert.equal(fetchImpl.calls.length, before, '同文本应命中 client 缓存')
})

test('TextTranslator：provider 失败时 fail-open 返回原文', async () => {
  const fetchImpl = fakeFetch(() => ({
    ok: false,
    status: 503,
    json: async () => ({ error: 'unavailable' }),
  }))
  const translator = new client.TextTranslator({ fetchImpl })
  const text = 'Some reasoning text.'
  const outcome = await translator.translate(text)
  assert.equal(outcome.ok, false)
  assert.equal(outcome.text, text, '失败必须原样返回原文')
})

test('TextTranslator：纯技术文本不发请求', async () => {
  const fetchImpl = fakeFetch((body) => okPayload(body.segments))
  const translator = new client.TextTranslator({ fetchImpl })
  const text = '`npm run build` /usr/local/bin https://example.com'
  const outcome = await translator.translate(text)
  assert.equal(outcome.ok, true)
  assert.equal(outcome.provider, 'none')
  assert.equal(fetchImpl.calls.length, 0)
  assert.equal(outcome.text, text)
})

test('sentenceChunks preserves leading punctuation and blank lines in long text', () => {
  for (const prefix of ['...\n\n', '！？\n', '\n\n']) {
    const source = prefix + 'A long paragraph with words. '.repeat(30)
    const chunks = client.sentenceChunks(source, 80)
    assert.equal(chunks.join(''), source)
    assert.ok(chunks.every(chunk => chunk.length <= 80))
  }
})

test('TextTranslator：保留代码前后空格与段落折行，且透传 errorCode 与 force', async () => {
  const fetchImpl = fakeFetch((body) => okPayload(body.segments))
  const translator = new client.TextTranslator({ fetchImpl })
  const text = 'Run `npm test` now.\nSecond line.'
  const outcome = await translator.translate(text)
  assert.equal(outcome.ok, true)
  assert.ok(outcome.text.includes(' `npm test` '), `应保留行内代码前后空格: ${JSON.stringify(outcome.text)}`)
  assert.ok(outcome.text.includes('\n'), `应保留原有换行: ${JSON.stringify(outcome.text)}`)

  // 本地模式下切换会话不清空客户端缓存
  const beforeCalls = fetchImpl.calls.length
  translator.setSessionId('session-a')
  translator.setSessionId('session-b')
  await translator.translate(text)
  assert.equal(fetchImpl.calls.length, beforeCalls, '本地模型切换会话不应清空缓存')

  // 失败时透传 errorCode，force=true 绕过缓存并写入请求体
  const errFetch = fakeFetch(() => ({
    ok: true,
    status: 200,
    json: async () => ({ translations: [''], provider: '', errorCode: 'missing-model' }),
  }))
  const errTranslator = new client.TextTranslator({ fetchImpl: errFetch })
  const failed = await errTranslator.translate('Need model', { force: true })
  assert.equal(failed.ok, false)
  assert.equal(failed.errorCode, 'missing-model')
  assert.equal(errFetch.calls[0].body.force, true)
})

test('TextTranslator：同语种自动跳过（0 请求）、在飞去重与信号取消互不误伤', async () => {
  client.setPrefs({ target: 'zh-Hans' })
  try {
    // 1) 已经是目标语言（中文）→ 0 次网络请求
    const skipFetch = fakeFetch((body) => okPayload(body.segments))
    const skipTranslator = new client.TextTranslator({ fetchImpl: skipFetch })
    const same = await skipTranslator.translate('先确认 `package.json` 的依赖版本。')
    assert.equal(same.ok, true)
    assert.equal(same.provider, 'same-language')
    assert.equal(skipFetch.calls.length, 0, '同语种段落不应触发任何请求')

    // 2) 并发重复请求去重：两个并发调用只发 1 次 fetch
    let releaseFirst
    let fetchCount = 0
    const dedupFetch = async (_url, init) => {
      fetchCount += 1
      const body = JSON.parse(init.body)
      if (fetchCount === 1) {
        await new Promise((resolve) => {
          releaseFirst = resolve
        })
      }
      return okPayload(body.segments)
    }
    const dedupTranslator = new client.TextTranslator({ fetchImpl: dedupFetch })
    const p1 = dedupTranslator.translate('Shared English reasoning.')
    const p2 = dedupTranslator.translate('Shared English reasoning.')
    releaseFirst()
    const [r1, r2] = await Promise.all([p1, p2])
    assert.equal(fetchCount, 1, '并发相同文本应去重合并为 1 次 HTTP 请求')
    assert.equal(r1.ok, true)
    assert.equal(r2.text, r1.text)

    // 3) 首个调用者主动 abort 不应拖垮已合并等待的第二个调用者
    let abortFetchCalls = 0
    const abortFetch = async (_url, init) => {
      abortFetchCalls += 1
      const body = JSON.parse(init.body)
      if (abortFetchCalls === 1) {
        return new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new Error('aborted')))
        })
      }
      return okPayload(body.segments)
    }
    const abortTranslator = new client.TextTranslator({ fetchImpl: abortFetch })
    const ctrl1 = new AbortController()
    const ctrl2 = new AbortController()
    const firstCall = abortTranslator.translate('Joined sentence.', { signal: ctrl1.signal })
    const secondCall = abortTranslator.translate('Joined sentence.', { signal: ctrl2.signal })
    ctrl1.abort()
    const [firstOut, secondOut] = await Promise.all([firstCall, secondCall])
    assert.equal(firstOut.ok, false, '主动取消的调用者应 fail-open 返回原文')
    assert.equal(secondOut.ok, true, '仍在等待的第二个调用者应自动接管完成翻译')
    assert.equal(abortFetchCalls, 2)
  } finally {
    client.setPrefs({ target: '' })
  }
})
