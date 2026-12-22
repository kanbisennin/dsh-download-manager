import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  DownloadManager,
  fileNameFromDisposition,
  fileNameFromUrl,
  formatBytes,
  formatEta,
  progressLine,
  sanitizeFileName,
} from '../lib/download-manager.js'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function waitFor(predicate, { timeoutMs = 8000, intervalMs = 20 } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await predicate()
    if (value) return value
    await sleep(intervalMs)
  }
  throw new Error('timed out waiting for download state')
}

/** A small in-memory stand-in for the DSH job registry's producer-facing surface. */
function createFakeJobs() {
  const records = new Map()
  let counter = 0

  const jobs = {
    records,
    start(spec) {
      const id = `download-${String(++counter).padStart(16, '0')}`
      const record = {
        id, spec, owner: spec.owner, status: 'running', progress: undefined, output: [],
        done: false, outcome: undefined, killReason: undefined,
      }
      const handle = {
        id,
        append(text) { record.output.push(text) },
        updateProgress(line) { record.progress = line },
      }
      const hooks = spec.run(handle)
      record.hooks = hooks
      records.set(id, record)
      hooks.done.then(outcome => {
        record.done = true
        record.outcome = outcome
        record.status = outcome.status === 'completed' ? 'completed' : outcome.status === 'killed' ? 'killed' : 'failed'
        record.detail = outcome.detail
        record.result = outcome.result
      })
      return id
    },
    kill(id, caller, reason) {
      const record = records.get(id)
      assert.ok(record, `unknown job ${id}`)
      assert.equal(caller, record.owner, 'owner fence')
      if (record.done) return 'already-finished'
      record.killReason = reason
      record.status = 'stopping'
      record.hooks.cancel(reason)
      return 'requested'
    },
  }
  return jobs
}

async function fixtureServer(body, { chunkSize = 48 * 1024, delayMs = 25, supportsRange = true, disposition } = {}) {
  const stats = { ranges: [], requests: 0 }
  const server = http.createServer((req, res) => {
    stats.requests += 1
    if (req.url === '/missing') {
      res.writeHead(404, { 'content-type': 'text/plain' })
      res.end('not here')
      return
    }
    stats.ranges.push(typeof req.headers.range === 'string' ? req.headers.range : null)
    const range = /^bytes=(\d+)-$/.exec(req.headers.range ?? '')
    let start = 0
    let status = 200
    // A server without Range support must ignore the header entirely and
    // send the complete representation with 200, not the tail with a 200.
    if (range !== null && supportsRange) {
      start = Number(range[1])
      if (start >= body.length) {
        res.writeHead(416, { 'content-range': `bytes */${body.length}` })
        res.end()
        return
      }
      status = 206
      res.setHeader('content-range', `bytes ${start}-${body.length - 1}/${body.length}`)
    }
    const length = body.length - start
    res.writeHead(status, {
      'content-length': String(length),
      'content-type': 'application/octet-stream',
      'accept-ranges': supportsRange ? 'bytes' : 'none',
      ...(disposition ? { 'content-disposition': disposition } : {}),
    })
    let offset = start
    let stopped = false
    let timer = null
    res.on('close', () => { stopped = true; if (timer !== null) clearTimeout(timer) })
    const push = () => {
      if (stopped || res.destroyed) return
      if (offset >= body.length) { res.end(); return }
      const chunk = body.subarray(offset, Math.min(offset + chunkSize, body.length))
      offset += chunk.length
      res.write(chunk)
      timer = setTimeout(push, delayMs)
    }
    timer = setTimeout(push, delayMs)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  return {
    stats,
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise(resolve => server.close(resolve)),
  }
}

async function withDownloadWorkspace(run) {
  const directory = await mkdtemp(path.join(tmpdir(), 'dsh-download-manager-test-'))
  try {
    return await run(directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

const SESSION = 'session-download-test'

test('formatters and filename sanitizers cover the public helpers', () => {
  assert.equal(formatBytes(0), '0 B')
  assert.equal(formatBytes(1536), '1.50 KB')
  assert.equal(formatBytes(5 * 1024 * 1024), '5.00 MB')
  assert.equal(formatEta(0), '< 1 秒')
  assert.equal(formatEta(125), '2 分 05 秒')
  assert.equal(formatEta(3661), '1 小时 1 分')
  assert.equal(sanitizeFileName('..\\..\\CON.txt'), '_CON.txt')
  assert.equal(sanitizeFileName('bad:name?.zip'), 'bad_name_.zip')
  assert.equal(fileNameFromUrl('https://example.test/a/%E6%8A%A5%E5%91%8A%20final.pdf?x=1'), '报告 final.pdf')
  assert.equal(fileNameFromDisposition("attachment; filename*=UTF-8''hello%20world.zip"), 'hello world.zip')
  assert.equal(fileNameFromDisposition('attachment; filename="a b.txt"'), 'a b.txt')
  assert.equal(fileNameFromDisposition('attachment; filename="..\\..\\evil.exe"'), 'evil.exe')
})

test('managed speed is a 60/40 blend of the 3-second average and a >=500ms instant sample and zeroes after a stall', () => {
  const manager = new DownloadManager({ jobs: createFakeJobs() })
  const task = {
    status: 'running',
    _samples: [
      { t: 0, bytes: 0 },
      { t: 1000, bytes: 1000 },
      { t: 2000, bytes: 2500 },
      { t: 3000, bytes: 4000 },
    ],
    speedBps: 0,
    etaSeconds: null,
    totalBytes: 10000,
    bytes: 4000,
  }
  manager._computeSpeed(task, 3000)
  // average = 4000 / 3s = 1333.33 B/s; instant = (4000 - 2500) / 1s = 1500 B/s
  assert.equal(task.speedBps, 1400)
  assert.ok(Math.abs(task.etaSeconds - 6000 / 1400) < 1e-9)

  manager._computeSpeed(task, 5000)
  assert.equal(task.speedBps, 0)
  assert.equal(task.etaSeconds, null)
})

test('manager finished history can be pruned by age or cleared immediately without touching active tasks or disk files', async () => {
  await withDownloadWorkspace(async directory => {
    const completedPath = path.join(directory, 'done.bin')
    const partPath = path.join(directory, 'partial.bin.part')
    await writeFile(completedPath, Buffer.from('complete-bytes'))
    await writeFile(partPath, Buffer.from('partial-bytes'))

    const manager = new DownloadManager({ jobs: createFakeJobs() })
    const session = 'history-session'
    manager.tasks.set('old', {
      sessionId: session,
      status: 'completed',
      finishedAt: Date.now() - 16 * 60 * 1000,
      finalPath: completedPath,
      partPath,
    })
    manager.tasks.set('new', {
      sessionId: session,
      status: 'cancelled',
      finishedAt: Date.now(),
      finalPath: completedPath,
      partPath,
    })
    manager.tasks.set('live', { sessionId: session, status: 'running', finishedAt: undefined })
    manager.tasks.set('foreign', { sessionId: 'other', status: 'completed', finishedAt: Date.now() - 20 * 60 * 1000 })
    assert.equal(manager.pruneFinished(session), 1)
    assert.equal(manager.tasks.has('old'), false)
    assert.equal(manager.tasks.has('new'), true)
    assert.equal(manager.tasks.has('live'), true)
    assert.equal(manager.tasks.has('foreign'), true)
    assert.equal(manager.clearFinished(session), 1)
    assert.equal(manager.tasks.has('new'), false)
    assert.equal(manager.tasks.has('live'), true)
    assert.equal(manager.tasks.has('foreign'), true)
    assert.equal((await stat(completedPath)).size, Buffer.byteLength('complete-bytes'))
    assert.equal((await stat(partPath)).size, Buffer.byteLength('partial-bytes'))
  })
})

test('a throttled download reports progress and speed, pauses, resumes with Range, and completes', async () => {
  const body = Buffer.alloc(1536 * 1024)
  for (let i = 0; i < body.length; i += 1) body[i] = (i * 31 + 7) & 255
  const server = await fixtureServer(body)
  const jobs = createFakeJobs()
  const manager = new DownloadManager({ jobs })
  try {
    await withDownloadWorkspace(async directory => {
      const started = await manager.start({
        sessionId: SESSION,
        url: `${server.baseUrl}/fixture.bin`,
        directory,
      })
      assert.equal(started.status, 'connecting')
      assert.equal(started.host, '127.0.0.1')
      assert.equal(started.id, started.jobId)
      assert.match(started.id, /^download-[0-9a-f]{16}$/)
      assert.deepEqual(JSON.parse(JSON.stringify(started)), started, 'tool-facing snapshot is lossless JSON')

      const sawRunning = await waitFor(() => {
        const task = manager.status(SESSION, started.id)
        return task.status === 'running' && task.speedBps > 0 ? task : undefined
      })
      assert.ok(sawRunning.bytes > 0)
      assert.ok(sawRunning.totalBytes === body.length)
      assert.ok(sawRunning.percent > 0 && sawRunning.percent < 100)
      assert.ok(sawRunning.etaSeconds > 0)
      assert.match(jobs.records.get(started.id).progress, /下载中/)
      assert.match(jobs.records.get(started.id).progress, /\/s/)

      const beforePause = manager.pause(SESSION, started.id)
      assert.equal(beforePause.id, started.id)
      const paused = await waitFor(() => manager.status(SESSION, started.id).status === 'paused' ? manager.status(SESSION, started.id) : undefined)
      const pausedBytes = paused.bytes
      assert.ok(pausedBytes > 0 && pausedBytes < body.length)
      assert.equal(paused.speedBps, 0)
      assert.equal(await fileExists(path.join(directory, 'fixture.bin')), false)
      assert.equal((await stat(path.join(directory, 'fixture.bin.part'))).size, pausedBytes)
      await sleep(140)
      assert.equal(manager.status(SESSION, started.id).bytes, pausedBytes, 'no bytes arrive while paused')

      manager.resume(SESSION, started.id)
      const finished = await waitFor(() => manager.status(SESSION, started.id).status === 'completed' ? manager.status(SESSION, started.id) : undefined)
      assert.equal(finished.bytes, body.length)
      assert.equal(finished.totalBytes, body.length)
      assert.equal(finished.percent, 100)
      assert.equal(finished.speedBps, 0)
      assert.equal(finished.path, path.join(directory, 'fixture.bin'))
      assert.deepEqual(await readFile(finished.path), body)
      assert.equal(await fileExists(`${finished.path}.part`), false)
      assert.ok(server.stats.ranges.some(range => range === `bytes=${pausedBytes}-`), 'resume requested Range at retained bytes')
      assert.ok(server.stats.ranges.some(range => range === null), 'initial request was not ranged')
      assert.ok(jobs.records.get(started.id).output.join('').includes('已暂停'))
      assert.equal(jobs.records.get(started.id).outcome.status, 'completed')
    })
  } finally {
    await server.close()
  }
})

test('cancel while paused settles the DSH job as killed and keeps the temporary file only', async () => {
  const body = Buffer.alloc(900 * 1024, 0x5a)
  const server = await fixtureServer(body)
  const jobs = createFakeJobs()
  const manager = new DownloadManager({ jobs })
  try {
    await withDownloadWorkspace(async directory => {
      const started = await manager.start({ sessionId: SESSION, url: `${server.baseUrl}/cancel.bin`, directory })
      await waitFor(() => { const t = manager.status(SESSION, started.id); return t.status === 'running' && t.bytes > 50 * 1024 })
      manager.pause(SESSION, started.id)
      await waitFor(() => manager.status(SESSION, started.id).status === 'paused')
      const cancelled = manager.cancel(SESSION, started.id, 'test cancelled')
      assert.equal(cancelled.outcome, 'requested')
      const task = await waitFor(() => manager.status(SESSION, started.id).status === 'cancelled' ? manager.status(SESSION, started.id) : undefined)
      assert.equal(jobs.records.get(started.id).killReason, 'test cancelled')
      assert.equal(jobs.records.get(started.id).outcome.status, 'killed')
      assert.equal(jobs.records.get(started.id).status, 'killed')
      assert.equal(await fileExists(path.join(directory, 'cancel.bin')), false)
      assert.equal(await fileExists(`${task.path}`), false)
      assert.equal(manager.cancel(SESSION, started.id).outcome, 'already-finished')
      assert.throws(() => manager.pause('another-session', started.id), /不属于当前会话|找不到/)
    })
  } finally {
    await server.close()
  }
})

test('a server that ignores Range restarts cleanly instead of appending a second full response', async () => {
  const body = Buffer.alloc(640 * 1024)
  for (let i = 0; i < body.length; i += 1) body[i] = (i * 13) & 255
  const server = await fixtureServer(body, { supportsRange: false, chunkSize: 32 * 1024, delayMs: 20 })
  const jobs = createFakeJobs()
  const manager = new DownloadManager({ jobs })
  try {
    await withDownloadWorkspace(async directory => {
      const started = await manager.start({ sessionId: SESSION, url: `${server.baseUrl}/no-range.bin`, directory })
      await waitFor(() => { const t = manager.status(SESSION, started.id); return t.status === 'running' && t.bytes > 30 * 1024 })
      manager.pause(SESSION, started.id)
      await waitFor(() => manager.status(SESSION, started.id).status === 'paused')
      manager.resume(SESSION, started.id)
      const complete = await waitFor(() => manager.status(SESSION, started.id).status === 'completed' ? manager.status(SESSION, started.id) : undefined)
      assert.ok(server.stats.ranges.some(range => typeof range === 'string' && range.startsWith('bytes=')))
      assert.equal(complete.bytes, body.length)
      assert.deepEqual(await readFile(complete.path), body)
      assert.match(jobs.records.get(started.id).output.join(''), /不支持断点续传/)
    })
  } finally {
    await server.close()
  }
})

test('Range continuation refuses a remote file that grew while paused instead of reporting a mixed file as complete', async () => {
  const firstVersion = Buffer.alloc(512 * 1024, 0x11)
  let current = firstVersion
  const observed = { ranges: [], ifRanges: [] }
  const server = http.createServer((req, res) => {
    observed.ranges.push(req.headers.range ?? null)
    observed.ifRanges.push(req.headers['if-range'] ?? null)
    const range = /^bytes=(\d+)-$/.exec(req.headers.range ?? '')
    let start = 0
    let status = 200
    if (range !== null) {
      start = Number(range[1])
      status = 206
      res.setHeader('content-range', `bytes ${start}-${current.length - 1}/${current.length}`)
    }
    res.writeHead(status, {
      'content-length': String(current.length - start),
      'content-type': 'application/octet-stream',
      'accept-ranges': 'bytes',
      'etag': current === firstVersion ? '"fixture-v1"' : '"fixture-v2"',
    })
    let offset = start
    let stopped = false
    let timer = null
    res.on('close', () => { stopped = true; if (timer !== null) clearTimeout(timer) })
    const push = () => {
      if (stopped || res.destroyed) return
      if (offset >= current.length) { res.end(); return }
      const end = Math.min(offset + 32 * 1024, current.length)
      res.write(current.subarray(offset, end))
      offset = end
      timer = setTimeout(push, 20)
    }
    timer = setTimeout(push, 20)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const baseUrl = `http://127.0.0.1:${server.address().port}/changing.bin`
  const jobs = createFakeJobs()
  const manager = new DownloadManager({ jobs })
  try {
    await withDownloadWorkspace(async directory => {
      const started = await manager.start({ sessionId: SESSION, url: baseUrl, directory })
      await waitFor(() => { const task = manager.status(SESSION, started.id); return task.status === 'running' && task.bytes > 0 && task.totalBytes === firstVersion.length })
      manager.pause(SESSION, started.id)
      await waitFor(() => manager.status(SESSION, started.id).status === 'paused')
      current = Buffer.concat([firstVersion, Buffer.alloc(128 * 1024, 0x22)])
      manager.resume(SESSION, started.id)
      const failed = await waitFor(() => manager.status(SESSION, started.id).status === 'failed' ? manager.status(SESSION, started.id) : undefined)
      assert.match(failed.error, /大小在暂停期间已变化/)
      assert.equal(failed.bytes < current.length, true)
      assert.equal(failed.path, path.join(directory, 'changing.bin'))
      assert.equal(await fileExists(failed.path), false, 'a mismatched Range file must not be renamed to the final name')
      assert.equal(await fileExists(`${failed.path}.part`), true)
      assert.ok(observed.ranges.some(range => typeof range === 'string' && range.startsWith('bytes=')))
      assert.ok(observed.ifRanges.includes('"fixture-v1"'), 'Range resume carries the prior strong ETag as If-Range')
      assert.equal(jobs.records.get(started.id).outcome.status, 'failed')
    })
  } finally {
    await server.close()
  }
})

test('HTTP failures and unsafe inputs surface clear errors without hanging the job', async () => {
  const server = await fixtureServer(Buffer.alloc(1024))
  const jobs = createFakeJobs()
  const manager = new DownloadManager({ jobs })
  try {
    await withDownloadWorkspace(async directory => {
      await assert.rejects(() => manager.start({ sessionId: SESSION, url: 'file:///etc/passwd', directory }), /不支持的协议/)
      await assert.rejects(() => manager.start({ sessionId: SESSION, url: 'not a url', directory }), /不是合法地址/)
      await assert.rejects(() => manager.start({ sessionId: SESSION, url: `${server.baseUrl}/ok`, directory: '', }), /directory/)
      const started = await manager.start({ sessionId: SESSION, url: `${server.baseUrl}/missing`, directory })
      const failed = await waitFor(() => manager.status(SESSION, started.id).status === 'failed' ? manager.status(SESSION, started.id) : undefined)
      assert.match(failed.error, /HTTP 404/)
      assert.equal(failed.finishedAt > 0, true)
      assert.equal(jobs.records.get(started.id).outcome.status, 'failed')
    })
  } finally {
    await server.close()
  }
})

test('a later download uses the next free name and Content-Disposition is honored', async () => {
  const body = Buffer.from('report bytes')
  const server = await fixtureServer(body, { delayMs: 1, disposition: 'attachment; filename="report final.txt"' })
  const jobs = createFakeJobs()
  const manager = new DownloadManager({ jobs })
  try {
    await withDownloadWorkspace(async directory => {
      const first = await manager.start({ sessionId: SESSION, url: `${server.baseUrl}/download`, directory })
      const firstDone = await waitFor(() => manager.status(SESSION, first.id).status === 'completed' ? manager.status(SESSION, first.id) : undefined)
      assert.equal(path.basename(firstDone.path), 'report final.txt')
      const second = await manager.start({ sessionId: SESSION, url: `${server.baseUrl}/download`, directory })
      const secondDone = await waitFor(() => manager.status(SESSION, second.id).status === 'completed' ? manager.status(SESSION, second.id) : undefined)
      assert.equal(path.basename(secondDone.path), 'report final (1).txt')
      assert.equal((await readFile(firstDone.path, 'utf8')), 'report bytes')
      assert.equal((await readFile(secondDone.path, 'utf8')), 'report bytes')
      const list = manager.list(SESSION)
      assert.equal(list.length, 2)
      assert.equal(manager.list('another-session').length, 0)
    })
  } finally {
    await server.close()
  }
})

async function fileExists(file) {
  try { await stat(file); return true } catch { return false }
}
