// @ts-ignore Node built-in
import { Buffer } from 'node:buffer'
// @ts-ignore Node built-in
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
// @ts-ignore Node built-in
import { tmpdir } from 'node:os'
// @ts-ignore Node built-in
import { basename, join, resolve } from 'node:path'
// @ts-ignore Node built-in
import { fileURLToPath } from 'node:url'
// @ts-ignore Node built-in
import { runInNewContext } from 'node:vm'
// @ts-ignore Node built-in
import { randomBytes, randomUUID, webcrypto } from 'node:crypto'
import { assert as orcaAssert, mockHost, mountWorker, test } from 'orca/testing'
import {
  appendAttachments, createAttachmentUploads, formatAttachmentManifest, MAX_ATTACHMENT_BYTES, normalizeAttachments,
  resolveTextOrAttachments, sanitizeAttachmentName, saveAttachment
} from './attachments'
import { createWorker } from './worker'
import { BACKGROUND_CHAT_TITLE } from './background-chat'
import {
  extractClipboardFiles, fileLocalPath, fileTypeLabel, formatBytesLabel, isLikelyImage
} from './attachment-helpers'
import type { KernelTask } from './kernel-client'
import { ATTACHMENT_CHUNK_BASE64_CHARS } from './protocol'
import type { AttachmentChunkRequest, AttachmentSaveRequest, AttachmentSaveResult } from './protocol'

type FullAssert = typeof orcaAssert & {
  doesNotMatch(value: string, pattern: RegExp): void
  throws(fn: () => unknown, pattern?: RegExp): void
}
const assert: FullAssert = orcaAssert as FullAssert

const srcDir = fileURLToPath(new URL('.', import.meta.url))
const htmlPath = join(srcDir, 'panel.html')
const PNG_1X1_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

function withTempDir(fn: (dir: string) => void | Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'pq-att-test-'))
  const cleanup = () => rmSync(dir, { recursive: true, force: true })
  try {
    const out = fn(dir)
    if (out && typeof (out as Promise<void>).then === 'function') {
      return (out as Promise<void>).finally(cleanup)
    }
    cleanup()
  } catch (err) {
    cleanup()
    throw err
  }
}

test('sanitizeAttachmentName 清洗非法字符、Windows 保留名并拦截路径穿越', () => {
  assert.equal(sanitizeAttachmentName('../../etc/passwd'), 'passwd')
  assert.equal(sanitizeAttachmentName('..\\..\\Windows\\System32\\cmd.exe'), 'cmd.exe')
  assert.equal(sanitizeAttachmentName('C:\\foo\\bar\\shot<1>:?.png'), 'shot_1___.png')
  assert.equal(sanitizeAttachmentName('CON.png'), '_con.png'.replace('con', 'CON'))
  assert.equal(sanitizeAttachmentName('...', 'image/png'), 'screenshot.png')
  assert.equal(sanitizeAttachmentName('', 'image/webp'), 'screenshot.webp')
  assert.equal(sanitizeAttachmentName('', 'application/pdf'), 'attachment.pdf')
  assert.equal(sanitizeAttachmentName('demo', 'image/png'), 'demo.png')
  assert.equal(sanitizeAttachmentName('screen\0shot\n.PNG'), 'screenshot.png')
})

test('saveAttachment 本地路径直通复用、不拷贝且拒绝目录/不存在/相对路径', () => withTempDir(dir => {
  const rootDir = join(dir, 'store')
  const videoPath = join(dir, 'demo.mp4')
  const content = Buffer.alloc(1024, 7)
  writeFileSync(videoPath, content)

  const saved = saveAttachment({ localPath: videoPath }, { rootDir, maxBytes: 128 })
  assert.equal(saved.path, resolve(videoPath))
  assert.equal(saved.name, 'demo.mp4')
  assert.equal(saved.mimeType, 'video/mp4')
  assert.equal(saved.size, 1024)
  assert.equal(saved.isImage, false)
  // Zero-copy: store dir must not even be created for localPath reuse.
  assert.equal(existsSync(rootDir), false)

  const subDir = join(dir, 'folder')
  mkdirSync(subDir)
  assert.throws(() => saveAttachment({ localPath: subDir }, { rootDir }), /常规文件/)
  assert.throws(() => saveAttachment({ localPath: join(dir, 'missing.png') }, { rootDir }), /找不到本地附件文件/)
  assert.throws(() => saveAttachment({ localPath: 'relative/file.png' }, { rootDir }), /绝对路径/)
  assert.throws(() => saveAttachment({ localPath: videoPath + '\0x' }, { rootDir }), /非法字符/)
}))

test('saveAttachment base64 截图落盘至 YYYY-MM-DD 目录并拦超大/空/非法参数', () => withTempDir(dir => {
  const rootDir = join(dir, 'store')
  const fixedNow = new Date(2026, 11, 22, 10, 30, 0).getTime()
  const saved = saveAttachment({
    dataBase64: `data:image/png;base64,${PNG_1X1_BASE64}`,
    name: '../../evil/../shot.png',
    mimeType: 'image/png'
  }, { rootDir, now: () => fixedNow, randomHex: () => 'ab12cd34' })

  assert.equal(saved.name, 'shot.png')
  assert.equal(saved.mimeType, 'image/png')
  assert.equal(saved.isImage, true)
  assert.equal(saved.size, Buffer.from(PNG_1X1_BASE64, 'base64').length)
  assert.ok(saved.path.includes(join('2026-12-22', `${fixedNow}-ab12cd34-shot.png`)))
  assert.equal(readFileSync(saved.path).toString('base64'), PNG_1X1_BASE64)

  // Oversized byte stream rejected cleanly in Chinese.
  const bigBase64 = Buffer.alloc(200, 1).toString('base64')
  assert.throws(
    () => saveAttachment({ dataBase64: bigBase64, name: 'big.bin' }, { rootDir, maxBytes: 100 }),
    /超过.*上限/
  )

  // Invalid / empty arguments.
  assert.throws(() => saveAttachment(undefined, { rootDir }), /缺少附件参数/)
  assert.throws(() => saveAttachment({}, { rootDir }), /缺少附件内容/)
  assert.throws(() => saveAttachment({ dataBase64: '   ' }, { rootDir }), /为空/)
  assert.throws(() => saveAttachment({ dataBase64: 'not!!valid==base64' }, { rootDir }), /编码无效/)
}))

test('附件清单拼装与纯附件提交校验（未传时 100% 向后兼容）', () => {
  assert.equal(formatAttachmentManifest(undefined), '')
  assert.equal(formatAttachmentManifest([]), '')
  assert.equal(appendAttachments('  只发文字  ', []), '只发文字')
  assert.throws(() => resolveTextOrAttachments('   ', []), /请先填写内容或添加附件/)

  const atts = normalizeAttachments([
    { name: 'shot.png', path: 'C:\\Users\\SC990785\\.orca\\bots\\bot-3\\attachments\\2026-12-22\\1-a-shot.png', mimeType: 'image/png', size: 2048 },
    { name: 'demo.mp4', path: 'D:\\videos\\demo.mp4', mimeType: 'video/mp4', size: 1024 * 1024 * 3 }
  ])
  const onlyAtt = resolveTextOrAttachments('', atts)
  assert.match(onlyAtt.combined, /仅发送了附件/)
  assert.match(onlyAtt.combined, /【附件绝对路径清单（共 2 个/)
  assert.match(onlyAtt.combined, /C:\\Users\\SC990785\\\.orca\\bots\\bot-3\\attachments\\2026-12-22\\1-a-shot\.png/)
  assert.match(onlyAtt.combined, /D:\\videos\\demo\.mp4/)

  const mixed = resolveTextOrAttachments('请修这个报错', atts)
  assert.ok(mixed.combined.startsWith('请修这个报错\n\n【附件绝对路径清单'))
  assert.throws(() => normalizeAttachments([{ name: 'x.png', path: '' }]), /有效的文件路径/)
})

test('worker 端到端：attachments.save 与全部 5 个输入 RPC 支持纯附件与路径清单注入', () => withTempDir(async dir => {
  const attRoot = join(dir, 'attachments')
  const localFile = join(dir, 'spec.pdf')
  writeFileSync(localFile, Buffer.from('%PDF-1.4 test'))
  const kernelConfigPath = join(dir, 'client.json')
  const token = randomUUID()
  writeFileSync(kernelConfigPath, JSON.stringify({ url: 'http://127.0.0.1:7420', token }), 'utf8')

  const kernelCalls: { route: string; body: Record<string, unknown> }[] = []
  const botSends: string[] = []
  const tasks: KernelTask[] = [
    { id: 't-run', projectId: 'k-alpha', title: '正在运行任务', status: 'running', priority: 1, queueOrder: 1, createdAt: 1, updatedAt: 1 },
    { id: 't-ver', projectId: 'k-alpha', title: '验货中任务', status: 'verifying', priority: 1, queueOrder: 2, createdAt: 1, updatedAt: 1 }
  ]
  const decisions = [
    { id: 'd-1', projectId: 'k-alpha', taskId: 't-run', kind: 'decide', title: '内核待拍板', question: '请选择下一步方案？',
      contextMd: '背景', options: ['继续推进', '先暂停核查'], recommendedOption: '继续推进', status: 'open', answerText: null, answeredAt: null, createdAt: 100 }
  ]

  const fetcher: typeof fetch = async (input, init) => {
    const address = new URL(String(input))
    const route = (init?.method ?? 'GET') + ' ' + address.pathname
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    kernelCalls.push({ route, body })
    if (route === 'GET /health') return Response.json({ status: 'ok', now: new Date().toISOString(), activeTasks: 1, pendingDecisions: decisions.filter(d => d.status === 'open').length })
    if (route === 'GET /api/projects') return Response.json([{ id: 'k-alpha', name: 'alpha', repoPath: '/repos/alpha', status: 'active', maxConcurrency: 1, createdAt: 1, updatedAt: 1 }])
    if (route === 'GET /api/tasks') return Response.json({ tasks })
    if (route === 'GET /api/decisions') return Response.json(decisions.filter(d => d.status === 'open'))
    if (route === 'GET /api/events') return Response.json([])
    if (route === 'GET /api/collisions') return Response.json({ collisions: [] })
    if (route === 'POST /api/decisions/d-1/answer') {
      decisions[0].status = 'answered'
      return Response.json({ ok: true })
    }
    if (route === 'POST /api/tasks') {
      const created: KernelTask = { id: 't-' + (tasks.length + 1), projectId: String(body.projectId), title: String(body.title), status: 'queued', priority: Number(body.priority ?? 0), queueOrder: tasks.length + 1, createdAt: 2, updatedAt: 2 }
      tasks.push(created)
      return Response.json(created, { status: 201 })
    }
    if (route === 'POST /api/requests') return Response.json({ id: 'req-1', taskIds: ['t-req-1'] }, { status: 201 })
    if (route === 'POST /api/workflows/fanout') return Response.json({ batchId: 'b1', projectId: 'k-alpha', taskIds: ['f1'], joinTaskId: 'fj', edges: [] }, { status: 201 })
    if (route === 'POST /api/tasks/t-run/steer' || route === 'POST /api/tasks/t-ver/steer') {
      return Response.json({ signalId: 'sig-1', taskId: 't-run', status: 'queued' })
    }
    return Response.json({}, { status: 404 })
  }

  const worker = createWorker(
    async args => {
      if (args[0] === 'bot' && args[1] === 'item') {
        return { items: [{ number: 501, status: 'needs_you', title: '发布确认', question: '请看图确认是否发布？\n- 确认发布\n- 暂缓', chat: { id: 'chat-bot', title: 'alpha' }, lastEventId: 'ev-501', updatedAt: 200 }] }
      }
      if (args[0] === 'bot' && args[1] === 'chats') {
        return { chats: [{ id: 'queue-bg', title: BACKGROUND_CHAT_TITLE, home: false, closed: false }] }
      }
      if (args[0] === 'repo' && args[1] === 'list') {
        return { repos: [{ id: 'r1', kind: 'git', path: '/repos/beta', displayName: 'beta' }] }
      }
      if (args[0] === 'orchestration' && args[1] === 'send') {
        botSends.push(args[args.indexOf('--body') + 1] || '')
        return { messageId: 'm-' + botSends.length }
      }
      return { worktrees: [], runs: [], workers: [] }
    },
    () => new Date(2026, 11, 22, 11, 0, 0).getTime(),
    () => ({ groups: [{ name: 'beta', members: ['beta'], terms: [] }], stages: {}, archived: [] }),
    () => {},
    () => {},
    {
      botMetaLoader: name => ({ name, exists: name === '项目', agent: 'antigravity' }),
      modelConfigLoader: () => ({ config: { version: 1, roles: { backend: { agent: 'codex', model: 'm', effort: 'default' }, frontend: { agent: 'codex', model: 'm', effort: 'default' }, council: [] }, projectOverrides: {} } }),
      kernelFetch: fetcher,
      attachmentsRoot: attRoot
    }
  )

  const mounted = await mountWorker(worker, { host: mockHost({ settings: { dataSourceMode: 'hybrid', kernelConfigPath, stallWatchMode: 'off' } }) })
  await worker.whenInitialRefreshDone()

  try {
    // 1. attachments.save (localPath + base64)
    const savedLocal = await mounted.request('attachments.save', { localPath: localFile })
    assert.equal(savedLocal.path, resolve(localFile))
    assert.equal(savedLocal.isImage, false)

    const savedShot = await mounted.request('attachments.save', {
      dataBase64: PNG_1X1_BASE64, name: '../bug.png', mimeType: 'image/png'
    })
    assert.equal(savedShot.name, 'bug.png')
    assert.equal(savedShot.isImage, true)
    assert.ok(savedShot.path.startsWith(resolve(attRoot)))
    assert.ok(existsSync(savedShot.path))

    const atts = [
      { name: savedShot.name, path: savedShot.path, mimeType: savedShot.mimeType, size: savedShot.size },
      { name: savedLocal.name, path: savedLocal.path, mimeType: savedLocal.mimeType, size: savedLocal.size }
    ]

    // 2. queue.respond pure-attachment -> Kernel
    const view = await mounted.request('queue.getState', { tab: 'queue' })
    const kCard = view.activeQueue.find(c => c.decisionId === 'd-1')!
    assert.ok(kCard)
    await mounted.request('queue.respond', {
      itemNumber: kCard.number, botName: kCard.botName, decisionId: kCard.decisionId,
      eventId: kCard.eventId, projectName: kCard.projectName, itemTitle: kCard.title,
      chatId: kCard.chatId, responseText: '', attachments: atts
    })
    const kAns = kernelCalls.find(c => c.route === 'POST /api/decisions/d-1/answer')!
    assert.ok(String(kAns.body.answer).includes(savedShot.path))
    assert.ok(String(kAns.body.answer).includes(savedLocal.path))

    // 3. queue.respond pure-attachment -> Bot
    const bCard = view.activeQueue.find(c => c.number === 501)!
    assert.ok(bCard)
    await mounted.request('queue.respond', {
      itemNumber: bCard.number, botName: bCard.botName, eventId: bCard.eventId,
      projectName: bCard.projectName, itemTitle: bCard.title, chatId: bCard.chatId,
      responseText: '', attachments: atts
    })
    assert.ok(botSends[0].includes(savedShot.path))
    assert.ok(botSends[0].includes(savedLocal.path))

    // 4. queue.addTask pure-attachment -> Kernel & Bot
    await mounted.request('queue.addTask', {
      projectName: 'alpha', projectId: 'k-alpha', source: 'kernel', taskText: '', attachments: [atts[0]]
    })
    const addKernel = kernelCalls.find(c => c.route === 'POST /api/tasks')!
    assert.equal(addKernel.body.title, `查看附件：${basename(savedShot.path).split('-').slice(2).join('-')}`)
    assert.ok(String((addKernel.body.spec as Record<string, unknown>).description).includes(savedShot.path))

    await mounted.request('queue.addTask', {
      projectName: 'beta', source: 'bot', repoName: 'beta', taskText: '', attachments: [atts[1]]
    })
    assert.ok(botSends[1].includes(savedLocal.path))

    // 5. canvas.batchDispatch pure-attachment (list + request + fanout join)
    await mounted.request('canvas.batchDispatch', { projectId: 'k-alpha', mode: 'request', prompt: '', attachments: atts })
    const reqCall = kernelCalls.find(c => c.route === 'POST /api/requests')!
    assert.ok(String(reqCall.body.prompt).includes(savedShot.path))

    await mounted.request('canvas.batchDispatch', { projectId: 'k-alpha', mode: 'list', tasks: [], attachments: [atts[0]] })
    const listTaskCall = kernelCalls.filter(c => c.route === 'POST /api/tasks')[1]
    assert.ok(String((listTaskCall.body.spec as Record<string, unknown>).description).includes(savedShot.path))

    await mounted.request('canvas.batchDispatch', {
      projectId: 'k-alpha', mode: 'list', tasks: [{ title: '子任务' }], joinTaskTitle: '汇总单', attachments: [atts[0]]
    })
    const fanoutCall = kernelCalls.find(c => c.route === 'POST /api/workflows/fanout')!
    const joinSpec = (fanoutCall.body.joinTask as Record<string, unknown>).spec as Record<string, unknown>
    assert.ok(String(joinSpec.description).includes(savedShot.path))

    // 6. canvas.quickAdd pure-attachment
    await mounted.request('canvas.quickAdd', { projectId: 'k-alpha', title: '', verifyProfile: 'fast', attachments: [atts[1]] })
    const quickCall = kernelCalls.filter(c => c.route === 'POST /api/tasks').at(-1)!
    assert.ok(String((quickCall.body.spec as Record<string, unknown>).goal).includes(savedLocal.path))

    // 7. canvas.steerTask pure-attachment (running steer + rework_guide + stop_verify)
    await mounted.request('canvas.getState', undefined)
    await mounted.request('canvas.steerTask', { taskId: 't-run', text: '', mode: 'follow_up', attachments: [atts[0]] })
    const steerCall = kernelCalls.find(c => c.route === 'POST /api/tasks/t-run/steer')!
    assert.ok(String(steerCall.body.message).includes(savedShot.path))

    const rg = await mounted.request('canvas.steerTask', { taskId: 't-ver', text: '', mode: 'rework_guide', attachments: [atts[1]] })
    assert.ok(rg.savedGuide?.text.includes(savedLocal.path))

    await mounted.request('canvas.steerTask', { taskId: 't-ver', text: '', mode: 'steer', interruptVerify: true, attachments: [atts[0]] })
    const stopVerifyCall = kernelCalls.find(c => c.route === 'POST /api/tasks/t-ver/steer')!
    assert.ok(String(stopVerifyCall.body.message).includes(savedShot.path))
  } finally {
    await mounted.deactivate()
  }
}))

test('2–4 MB 高清 PNG 通过面板分片 RPC 无损落盘，超限及中断清理临时文件', () => withTempDir(async dir => {
  const worker = createWorker(async () => ({}), Date.now, () => ({ groups: [], stages: {}, archived: [] }),
    () => {}, () => {}, {
      attachmentsRoot: dir,
      botMetaLoader: name => ({ name, exists: name === '项目', agent: 'antigravity' })
    })
  const mounted = await mountWorker(worker, { host: mockHost({ settings: { dataSourceMode: 'bots' } }) })
  try {
    const stage = join(dir, '.pending-attachments')
    mkdirSync(stage)
    const orphan = join(stage, 'a'.repeat(32) + '.part')
    writeFileSync(orphan, 'old partial upload')
    utimesSync(orphan, new Date(0), new Date(0))

    const html = readFileSync(htmlPath, 'utf8')
    const start = html.indexOf('const PANEL_ATTACHMENT_CHUNK_CHARS')
    const end = html.indexOf('async function uploadPanelFiles', start)
    let frameCount = 0
    let failTransport = false
    const savePanelFile = runInNewContext(html.slice(start, end) + '\nsavePanelFile', {
      crypto: webcrypto,
      async request(name: string, input: AttachmentChunkRequest) {
        if (name === 'attachments.cancelUpload') return mounted.request(name, { uploadId: input.uploadId })
        assert.equal(name, 'attachments.saveChunk')
        assert.ok(Buffer.byteLength(JSON.stringify({ method: name, params: [input] })) < 200_000)
        assert.ok(input.dataBase64.length <= ATTACHMENT_CHUNK_BASE64_CHARS)
        frameCount++
        if (failTransport && input.chunkIndex === 1) throw new Error('模拟上传中断')
        return mounted.request('attachments.saveChunk', input)
      }
    }) as (input: AttachmentSaveRequest, size: number) => Promise<AttachmentSaveResult>

    for (const size of [2 * 1024 * 1024, 4 * 1024 * 1024]) {
      const original = randomBytes(size)
      Buffer.from(PNG_1X1_BASE64, 'base64').copy(original)
      const dataBase64 = original.toString('base64')
      frameCount = 0
      const saved = await savePanelFile({ name: '../screen.png', mimeType: 'image/png', dataBase64 }, size)
      assert.equal(frameCount, Math.ceil(dataBase64.length / ATTACHMENT_CHUNK_BASE64_CHARS))
      assert.equal(saved.name, 'screen.png')
      assert.equal(saved.size, size)
      assert.ok(saved.isImage)
      assert.ok(readFileSync(saved.path).equals(original))
      assert.deepEqual(readdirSync(stage), [])
    }

    const dataBase64 = 'A'.repeat(ATTACHMENT_CHUNK_BASE64_CHARS)
    const chunk = {
      uploadId: randomUUID().replace(/-/g, ''), chunkIndex: 0, totalChunks: 2, sizeBytes: dataBase64.length * 3 / 2, dataBase64
    }
    await mounted.request('attachments.saveChunk', chunk)
    assert.equal(readdirSync(stage).length, 1)
    await assert.rejects(mounted.request('attachments.saveChunk', {
      ...chunk, chunkIndex: 1, sizeBytes: MAX_ATTACHMENT_BYTES + 1
    }), /超过 25 MB/)
    assert.deepEqual(readdirSync(stage), [])
    await assert.rejects(mounted.request('attachments.saveChunk', {
      ...chunk, uploadId: '../escape'
    }), /编号无效/)
    assert.deepEqual(readdirSync(stage), [])

    failTransport = true
    await assert.rejects(savePanelFile({ dataBase64: dataBase64.repeat(2) }, chunk.sizeBytes), /模拟上传中断/)
    assert.deepEqual(readdirSync(stage), [])
  } finally {
    await mounted.deactivate()
  }
}))

test('12 KB RPC 限制下自动缩片，首次直传失败也能继续上传，并缓存可用片长', () => withTempDir(async dir => {
  const uploads = createAttachmentUploads({ rootDir: dir })
  const stage = join(dir, '.pending-attachments')
  const attempts: number[] = []
  const cancelled: string[] = []
  const rejectedIds: string[] = []
  let directCalls = 0
  const html = readFileSync(htmlPath, 'utf8')
  const start = html.indexOf('const PANEL_ATTACHMENT_CHUNK_CHARS')
  const end = html.indexOf('async function uploadPanelFiles', start)

  function makePanelUploader() {
    return runInNewContext(html.slice(start, end) + '\nsavePanelFile', {
      crypto: webcrypto,
      async request(method: string, input: AttachmentChunkRequest & AttachmentSaveRequest) {
        if (method === 'attachments.cancelUpload') {
          cancelled.push(input.uploadId)
          uploads.cancel(input.uploadId)
          return
        }
        if (method === 'attachments.save') directCalls++
        if (method === 'attachments.saveChunk' && input.chunkIndex === 0) attempts.push(input.dataBase64.length)
        if (Buffer.byteLength(JSON.stringify({ method, params: [input] })) > 12_000) {
          if (input.uploadId) rejectedIds.push(input.uploadId)
          if (method === 'attachments.save') throw { code: 'too_large', message: 'request failed' }
          throw new Error('message too large')
        }
        if (method === 'attachments.save') return saveAttachment(input, { rootDir: dir })
        return uploads.saveChunk(input)
      }
    }) as (input: AttachmentSaveRequest, size: number) => Promise<AttachmentSaveResult>
  }

  async function verifyUpload(save: ReturnType<typeof makePanelUploader>, size: number) {
    const original = randomBytes(size)
    const attachment = await save({ name: 'screenshot.jpg', mimeType: 'image/jpeg',
      dataBase64: original.toString('base64') }, size)
    assert.ok(readFileSync(attachment.path).equals(original))
    assert.deepEqual(readdirSync(stage), [])
  }

  try {
    const save = makePanelUploader()
    await verifyUpload(save, 153 * 1024)
    assert.deepEqual(attempts, [24_000, 12_000, 6_000])
    assert.deepEqual(cancelled, rejectedIds)
    assert.equal(new Set(cancelled).size, 2)
    assert.equal(directCalls, 0)
    await verifyUpload(save, 13_000)
    assert.deepEqual(attempts, [24_000, 12_000, 6_000, 6_000])
    assert.equal(directCalls, 0)

    // A fresh panel tries the small-file path once, then switches to chunks even if its next limit would allow it.
    attempts.length = 0
    await verifyUpload(makePanelUploader(), 13_000)
    assert.equal(directCalls, 1)
    assert.deepEqual(attempts, [12_000, 6_000])
  } finally {
    uploads.dispose()
  }
}))

test('worker 支持不等长分片，拒绝乱序、变更总片数、无效编码及累计长度错误并清理', () => withTempDir(dir => {
  const uploads = createAttachmentUploads({ rootDir: dir })
  const stage = join(dir, '.pending-attachments')
  const first = {
    uploadId: randomUUID().replace(/-/g, ''), totalChunks: 2, sizeBytes: 6,
    name: 'file.txt', chunkIndex: 0, dataBase64: 'YQ=='
  }
  const last = { ...first, chunkIndex: 1, dataBase64: 'YmNkZWY=' }
  try {
    uploads.saveChunk(first)
    const { attachment } = uploads.saveChunk(last)
    assert.ok(attachment)
    assert.equal(readFileSync(attachment.path, 'utf8'), 'abcdef')
    for (const invalid of [
      { ...last, chunkIndex: 0 },
      { ...last, totalChunks: 3 },
      { ...last, dataBase64: 'YmNkZ#Y=' },
      { ...last, dataBase64: 'Yg==' },
      { ...last, dataBase64: 'YmNkZWZn' }
    ]) {
      uploads.saveChunk(first)
      assert.throws(() => uploads.saveChunk(invalid), /分片|总大小/)
      assert.deepEqual(readdirSync(stage), [])
    }
  } finally {
    uploads.dispose()
  }
}))

test('panel.html 附件交互：渲染按钮、纯文本粘贴不拦截、粘图/拖拽保存、纯附件发送与失败保留草稿', async () => {
  const html = readFileSync(htmlPath, 'utf8')
  const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1]
  assert.ok(script)
  // Guard existing test invariant: only one literal window.orca.plugin.request( call.
  assert.equal([...script.matchAll(/window\.orca\.plugin\.request\(/g)].length, 1)
  assert.match(html, /data-act="pick-attach"/)
  assert.match(html, /data-attach-file=/)
  assert.match(html, /data-attach-scope="queue"/)
  assert.match(html, /data-attach-scope="task"/)

  const root = { innerHTML: '' }
  const listeners: Record<string, ((e: Record<string, unknown>) => void)[]> = {}
  const requests: { name: string; input: Record<string, unknown> }[] = []
  let failRespond = false

  const state = {
    tab: 'queue', activeCount: 1, revision: 1,
    activeQueue: [{
      source: 'kernel', decisionId: 'd-1', number: -1, eventId: 'ev-1',
      botName: '项目', projectName: 'alpha', title: '确认界面',
      question: '这个截图对吗？', summary: '背景', kind: 'decide',
      at: 1000, chatId: null, replies: [{ label: '可以', recommended: true }], decisionCount: 1
    }],
    projects: []
  }

  class MockFileReader {
    result = ''
    onload: (() => void) | null = null
    onerror: (() => void) | null = null
    readAsDataURL() {
      this.result = `data:image/png;base64,${PNG_1X1_BASE64}`
      setTimeout(() => this.onload?.(), 0)
    }
  }

  const panel = runInNewContext(script + '\n({ loadView, ui, submitDraft });', {
    document: {
      addEventListener(name: string, fn: (e: Record<string, unknown>) => void) {
        (listeners[name] ??= []).push(fn)
      },
      getElementById: (id: string) => id === 'app' ? root : null,
      querySelector: () => null
    },
    window: {
      orca: {
        on() {},
        plugin: {
          on() {},
          request: async (name: string, input: Record<string, unknown>) => {
            requests.push({ name, input })
            if (name === 'attachments.save') {
              return { name: 'paste.png', path: 'C:\\att\\paste.png', mimeType: 'image/png', size: 70, isImage: true }
            }
            if (name === 'queue.respond' && failRespond) {
              throw new Error('模拟网络中断')
            }
            return state
          }
        }
      }
    },
    FileReader: MockFileReader,
    URL: { createObjectURL: () => 'blob:mock-1', revokeObjectURL: () => {} },
    setInterval() {},
    setTimeout,
    clearTimeout
  })

  await panel.loadView()
  assert.match(root.innerHTML, /data-act="pick-attach"[^>]*aria-label="添加附件"/)
  assert.match(root.innerHTML, /id="queue-send-btn"[^>]*disabled/)

  const key = Object.values(panel.ui.view.activeQueue)[0]
    ? JSON.stringify(['kernel', '项目', -1, 'ev-1']) : ''

  // 1. Pure text paste must NOT call preventDefault.
  let textPrevented = false
  listeners.paste[0]({
    target: { dataset: { draft: key } },
    clipboardData: { items: [{ kind: 'string', getAsFile: () => null }], files: [] },
    preventDefault: () => { textPrevented = true }
  })
  assert.equal(textPrevented, false)

  // 2. Image paste calls preventDefault, saves attachment, shows thumbnail & enables send button!
  let imgPrevented = false
  listeners.paste[0]({
    target: { dataset: { draft: key } },
    clipboardData: {
      items: [{ kind: 'file', getAsFile: () => ({ name: 'paste.png', type: 'image/png', size: 70 }) }],
      files: []
    },
    preventDefault: () => { imgPrevented = true }
  })
  assert.equal(imgPrevented, true)
  await new Promise(r => setTimeout(r, 20))
  const saveCalls1 = requests.filter(r => r.name === 'attachments.save')
  assert.equal(saveCalls1.length, 1)
  assert.match(root.innerHTML, /att-thumb[^>]*src="blob:mock-1"/)
  assert.match(root.innerHTML, /paste\.png/)
  assert.doesNotMatch(root.innerHTML, /id="queue-send-btn"[^>]*disabled/)

  // 3. Drag & drop highlights border and saves dropped localPath file.
  const classes = new Set<string>()
  const dropBox = {
    dataset: { attachScope: 'queue', attachKey: key },
    classList: { add: (c: string) => classes.add(c), remove: (c: string) => classes.delete(c) },
    contains: () => false
  }
  let dropPrevented = false
  listeners.dragover[0]({
    target: { closest: () => dropBox },
    dataTransfer: { types: ['Files'], dropEffect: '' },
    preventDefault: () => {}
  })
  assert.ok(classes.has('is-dragover'))
  listeners.drop[0]({
    target: { closest: () => dropBox },
    dataTransfer: { files: [{ name: 'clip.mp4', type: 'video/mp4', size: 99999999, path: 'D:\\clip.mp4' }] },
    preventDefault: () => { dropPrevented = true },
    stopPropagation: () => {}
  })
  assert.equal(dropPrevented, true)
  assert.equal(classes.has('is-dragover'), false)
  await new Promise(r => setTimeout(r, 20))
  const saveCalls2 = requests.filter(r => r.name === 'attachments.save')
  assert.equal(saveCalls2.length, 2)
  assert.equal(saveCalls2[1].input.localPath, 'D:\\clip.mp4')

  // 4. Failed send preserves both typed text and attachments.
  panel.ui.drafts[key] = '别丢我的文字'
  failRespond = true
  panel.submitDraft(-1, key, '别丢我的文字')
  await new Promise(r => setTimeout(r, 20))
  assert.equal(panel.ui.drafts[key], '别丢我的文字')
  assert.equal(panel.ui.draftAttachments[key].length, 2)
  assert.match(root.innerHTML, /模拟网络中断/)

  // 5. Pure-attachment send succeeds and clears both text and attachments.
  failRespond = false
  panel.ui.drafts[key] = ''
  panel.submitDraft(-1, key, '')
  await new Promise(r => setTimeout(r, 20))
  const lastRespond = requests.filter(r => r.name === 'queue.respond').at(-1)!
  assert.equal(lastRespond.input.responseText, '')
  assert.equal((lastRespond.input.attachments as unknown[]).length, 2)
  assert.equal(panel.ui.draftAttachments[key], undefined)
})

test('workbench / canvas 附件工具函数与全部输入入口接线校验', () => {
  const file = { name: 'a.png', path: ' D:\\a.png ' }
  assert.equal(fileLocalPath(file), 'D:\\a.png')
  assert.equal(fileLocalPath({ name: 'a.png' } as unknown as { path?: unknown }), '')
  assert.equal(isLikelyImage({ type: 'image/png', name: 'x' }), true)
  assert.equal(isLikelyImage({ type: '', name: 'photo.WEBP' }), true)
  assert.equal(isLikelyImage({ type: 'video/mp4', name: 'clip.mp4' }), false)
  assert.equal(fileTypeLabel('report.pdf', 'application/pdf'), 'PDF')
  assert.equal(fileTypeLabel('video', 'video/mp4'), '视频')
  assert.equal(formatBytesLabel(2048), '2.0 KB')
  const f = { name: 'clip.png' } as File
  assert.deepEqual(extractClipboardFiles({
    items: [{ kind: 'string', getAsFile: () => null }, { kind: 'file', getAsFile: () => f }],
    files: []
  } as unknown as DataTransfer), [f])

  const wb = readFileSync(join(srcDir, 'workbench.tsx'), 'utf8')
  const cv = readFileSync(join(srcDir, 'canvas.tsx'), 'utf8')
  assert.match(wb, /const steerAtt = useAttachments\(\)/)
  assert.match(cv, /function DispatchModal[\s\S]*?const att = useAttachments\(\)/)
  assert.match(cv, /function SteerComposer[\s\S]*?const att = useAttachments\(\)/)
  assert.match(cv, /const quickAtt = useAttachments\(\)/)
  assert.match(cv, /<SteerComposer[\s\S]*?variant="idle"/)
})
