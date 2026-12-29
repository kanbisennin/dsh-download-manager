import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { Readable } from 'node:stream'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { apply as applyHost, inject as hostInject } from '../index.js'

async function serveOnce(body) {
  const server = http.createServer((req, res) => {
    if (req.url === '/missing') { res.writeHead(404); res.end('missing'); return }
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-length': String(body.length),
      'content-disposition': 'attachment; filename="host-route-test.bin"',
    })
    res.end(body)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    url: `http://127.0.0.1:${port}/file`,
    close: () => new Promise(resolve => server.close(resolve)),
  }
}

function makeJobs() {
  const records = new Map()
  const externalRecords = new Map()
  let sequence = 0
  const jobs = {
    records,
    externalRecords,
    start(spec) {
      const id = `download-${String(++sequence).padStart(16, '0')}`
      const record = { id, spec, owner: spec.owner, status: 'running', progress: undefined, output: [], done: false, startedAt: Date.now() }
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
        record.status = outcome.status
        record.outcome = outcome
        record.finishedAt = Date.now()
      })
      return id
    },
    kill(id, caller, reason) {
      const record = records.get(id)
      if (record !== undefined) {
        assert.equal(caller, record.owner)
        if (record.done) return 'already-finished'
        record.killReason = reason
        record.status = 'stopping'
        record.hooks.cancel(reason)
        return 'requested'
      }
      const external = externalRecords.get(id)
      assert.ok(external, `unknown job ${id}`)
      assert.equal(caller, external.owner)
      if (external.status !== 'running' && external.status !== 'stopping') return 'already-finished'
      external.status = 'stopping'
      external.detail = reason
      return 'requested'
    },
    list(caller) {
      const result = []
      for (const record of records.values()) {
        if (record.owner !== caller) continue
        result.push({
          id: record.id, kind: record.spec.kind, label: record.spec.label, owner: record.owner,
          status: record.status, progress: record.progress, detail: record.outcome?.detail,
          startedAt: record.startedAt, finishedAt: record.finishedAt,
          output: { total: 0, earliest: 0 },
        })
      }
      for (const record of externalRecords.values()) {
        if (record.owner === caller || record.owner === undefined) result.push(record)
      }
      return result
    },
    readAt(id, from, caller) {
      const record = externalRecords.get(id)
      assert.ok(record, `no retained output for ${id}`)
      assert.equal(caller, record.owner)
      const start = Math.min(from, record.total)
      const text = record.text.slice(start)
      return { chunks: text === '' ? [] : [{ at: start, text }], next: record.total, lossy: false }
    },
    addExternal({ id, owner, text, ...rest }) {
      const record = {
        id, owner, kind: 'pwsh', label: 'python .tmp-pdl.py', status: 'running',
        startedAt: Date.now() - 5000, text, total: Buffer.byteLength(text), output: { total: Buffer.byteLength(text), earliest: 0 },
        ...rest,
      }
      record.output = { total: record.total, earliest: 0 }
      externalRecords.set(id, record)
      return record
    },
  }
  return jobs
}

async function callActionHandler(route, { method = 'POST', contentType = 'application/json', body = '' } = {}) {
  const request = Readable.from(body === '' ? [] : [Buffer.from(body)])
  request.method = method
  request.headers = { ...(contentType === null ? {} : { 'content-type': contentType }) }
  let status = 0
  let contentTypeOut
  let cacheControl
  let text = ''
  const response = {
    writeHead(value, headers) {
      status = value
      contentTypeOut = headers['content-type']
      cacheControl = headers['cache-control']
    },
    end(value) { text += value === undefined ? '' : String(value) },
  }
  await route.handler(request, response)
  return { status, contentType: contentTypeOut, cacheControl, text }
}

async function waitFor(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await predicate()
    if (value) return value
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error('timed out')
}

test('Host apply registers the tool and authenticated routes, fences the workspace, and returns lossless JSON', async () => {
  assert.deepEqual(hostInject, ['tools', 'jobs', 'webServer'])
  const workspace = await mkdtemp(path.join(tmpdir(), 'dsh-download-host-test-'))
  const server = await serveOnce(Buffer.from('host route browser flow payload'))
  const jobs = makeJobs()
  const toolRegistrations = []
  const routes = new Map()
  const effects = []
  const session = { id: 'agent-session-object' }
  const agent = { id: 'host-session', session }
  const ctx = {
    jobs,
    jobsAttachCalls: 0,
    tools: { register(tool) { toolRegistrations.push(tool); return () => {} } },
    webServer: { register(route) { routes.set(route.path, route); return () => {} } },
    effect(factory, label) { const cleanup = factory(); effects.push({ cleanup, label }); return cleanup },
    get(name) {
      if (name === 'workingDirectory') return { get(value) { assert.equal(value, session); return workspace } }
      if (name === 'agents') return { get(id) { return id === agent.id ? agent : undefined } }
      return undefined
    },
  }
  jobs.attachController = (name) => {
    assert.equal(name, 'download-manager')
    ctx.jobsAttachCalls += 1
    return () => {}
  }
  try {
    applyHost(ctx)
    assert.equal(ctx.jobsAttachCalls, 1)
    assert.ok(effects.some(entry => entry.label === 'download-manager: job controller'))
    assert.equal(toolRegistrations.length, 1)
    const tool = toolRegistrations[0]
    assert.equal(tool.name, 'download_manager')
    assert.equal(tool.host, 'independent')
    assert.equal(tool.parameters.properties.action.enum.includes('start'), true)
    assert.ok(routes.has('/api/download-manager/state'))
    assert.ok(routes.has('/api/download-manager/action'))
    assert.equal(routes.get('/api/download-manager/state').auth, 'required')
    assert.equal(routes.get('/api/download-manager/action').auth, 'required')

    const exec = { agent, callId: 'call-123', rootCallId: 'call-123' }
    await assert.rejects(
      () => tool.execute({ action: 'start', url: server.url, directory: '../escape' }, exec),
      /工作区内/,
    )
    assert.equal(jobs.records.size, 0)

    await assert.rejects(() => tool.execute({ action: 'start', url: 'ftp://example.test/a', directory: 'downloads' }, exec), /不支持的协议/)
    const started = await tool.execute({ action: 'start', url: server.url, file_name: 'named.bin' }, exec)
    assert.equal(started.task.status, 'connecting')
    assert.match(started.text, /已开始后台下载/)
    assert.equal(started.task.path, null, 'final path is discovered with the response headers')
    assert.ok(started.text.includes(path.join(workspace, 'downloads')), 'start reports the real resolved directory, not a hard-coded default label')
    // The original tool bug was an undefined `error` field. ToolOutput requires lossless JSON.
    const walk = (value, where) => {
      assert.notEqual(value, undefined, `${where} must not be undefined`)
      if (value !== null && typeof value === 'object') for (const [key, child] of Object.entries(value)) walk(child, `${where}.${key}`)
    }
    walk(started, 'tool result')

    const stateResponse = await routes.get('/api/download-manager/state').resource(
      new Request(`http://127.0.0.1:11203/api/download-manager/state?sessionId=${encodeURIComponent(agent.id)}`),
    )
    assert.equal(stateResponse.status, 200)
    assert.equal(stateResponse.headers.get('cache-control'), 'no-store')
    const initial = await stateResponse.json()
    assert.equal(initial.ok, true)
    assert.equal(initial.tasks.length, 1)

    const completed = await waitFor(async () => {
      const response = await routes.get('/api/download-manager/state').resource(
        new Request(`http://127.0.0.1:11203/api/download-manager/state?sessionId=${encodeURIComponent(agent.id)}`),
      )
      const data = await response.json()
      return data.tasks[0].status === 'completed' ? data.tasks[0] : undefined
    })
    assert.equal(completed.path, path.join(workspace, 'downloads', 'named.bin'))
    assert.equal(completed.totalBytes, 31)
    assert.equal(await readFile(completed.path, 'utf8'), 'host route browser flow payload')
    assert.equal((await stat(path.join(workspace, 'downloads'))).isDirectory(), true)

    const list = await tool.execute({ action: 'list' }, exec)
    assert.equal(list.tasks.length, 1)
    assert.match(list.text, /completed/)
    const customDirectory = await tool.execute({ action: 'start', url: server.url, directory: 'reports', file_name: 'custom.bin' }, exec)
    assert.ok(customDirectory.text.includes(path.join(workspace, 'reports')))
    assert.equal(customDirectory.text.includes('当前会话工作区的 downloads 目录'), false)

    // POST action routing and request-shape validation.
    const actionRoute = routes.get('/api/download-manager/action')
    assert.equal(actionRoute.kind, 'exact')
    assert.equal(typeof actionRoute.handler, 'function', 'POST actions use a WebRoute handler, not a GET/HEAD-only resource')
    const badContent = await callActionHandler(actionRoute, { contentType: 'text/plain', body: '{}' })
    assert.equal(badContent.status, 415)
    const badJson = await callActionHandler(actionRoute, { body: '{' })
    assert.equal(badJson.status, 400)
    const unknownAction = await callActionHandler(actionRoute, {
      body: JSON.stringify({ sessionId: agent.id, jobId: started.task.id, action: 'start' }),
    })
    assert.equal(unknownAction.status, 400)
    const foreignSession = await routes.get('/api/download-manager/state').resource(
      new Request('http://127.0.0.1:11203/api/download-manager/state?sessionId=other-session'),
    )
    assert.deepEqual((await foreignSession.json()).tasks, [])
    const notFound = await callActionHandler(actionRoute, {
      body: JSON.stringify({ sessionId: 'other-session', jobId: started.task.id, action: 'pause' }),
    })
    assert.equal(notFound.status, 404)
    assert.equal(JSON.parse(notFound.text).ok, false)
    const wrongMethod = await callActionHandler(actionRoute, { method: 'GET', body: '' })
    assert.equal(wrongMethod.status, 405)
    const tooLarge = await callActionHandler(actionRoute, { body: JSON.stringify({ padding: 'x'.repeat(20 * 1024) }) })
    assert.equal(tooLarge.status, 413)
    await assert.rejects(() => tool.execute({ action: 'status', job_id: started.task.id }, { ...exec, agent: { ...agent, id: 'other-session' } }), /不属于当前会话|找不到/)

    // Ordinary pwsh jobs are observed through retained output without consuming
    // the model's cursor. They are viewable/cancellable but not pausable.
    const externalId = 'pwsh-external-progress'
    jobs.addExternal({
      id: externalId,
      owner: agent.id,
      text: 'START muse-stq-3.00 size=13.86 GiB conns=32\n  muse-stq-3.00: 8.40 / 13.86 GiB (5.75 MiB/s, ETA 16 min)\n',
    })
    const withExternalResponse = await routes.get('/api/download-manager/state').resource(
      new Request(`http://127.0.0.1:11203/api/download-manager/state?sessionId=${encodeURIComponent(agent.id)}`),
    )
    const withExternal = await withExternalResponse.json()
    const observed = withExternal.tasks.find(task => task.id === externalId)
    assert.ok(observed, 'state route includes active ordinary background jobs')
    assert.equal(observed.external, true)
    assert.equal(observed.fileName, 'muse-stq-3.00')
    assert.ok(observed.percent > 60 && observed.percent < 61)
    assert.ok(observed.speedBps > 0)
    const externalStatus = await tool.execute({ action: 'status', job_id: externalId }, exec)
    assert.equal(externalStatus.task.external, true)
    assert.match(externalStatus.text, /自动识别/)
    const externalList = await tool.execute({ action: 'list' }, exec)
    assert.ok(externalList.tasks.some(task => task.id === externalId && task.external === true))
    assert.equal(externalList.tasks.length, 3)
    const pauseExternal = await callActionHandler(actionRoute, {
      body: JSON.stringify({ sessionId: agent.id, jobId: externalId, action: 'pause' }),
    })
    assert.equal(pauseExternal.status, 409)
    assert.match(JSON.parse(pauseExternal.text).error, /自动识别|只能查看或取消/)
    const cancelExternal = await callActionHandler(actionRoute, {
      body: JSON.stringify({ sessionId: agent.id, jobId: externalId, action: 'cancel' }),
    })
    assert.equal(cancelExternal.status, 200)
    const cancelBody = JSON.parse(cancelExternal.text)
    assert.equal(cancelBody.ok, true)
    assert.equal(cancelBody.outcome, 'requested')
    assert.equal(cancelBody.task.status, 'cancelling')
    assert.equal(jobs.externalRecords.get(externalId).status, 'stopping')

    const missingUrl = await tool.execute({ action: 'list' }, exec)
    assert.equal(missingUrl.tasks.length, 3)
    const cleared = await callActionHandler(actionRoute, {
      body: JSON.stringify({ sessionId: agent.id, action: 'clear-finished' }),
    })
    assert.equal(cleared.status, 200)
    assert.equal(JSON.parse(cleared.text).ok, true)
    const afterClearResponse = await routes.get('/api/download-manager/state').resource(
      new Request(`http://127.0.0.1:11203/api/download-manager/state?sessionId=${encodeURIComponent(agent.id)}`),
    )
    const afterClear = await afterClearResponse.json()
    assert.equal(
      afterClear.tasks.filter(task => String(task.id).startsWith('download-'))
        .every(task => ['connecting', 'running', 'paused', 'cancelling'].includes(task.status)),
      true,
      'clear-finished removes every ended manager task and leaves active ones untouched',
    )
    assert.equal(
      afterClear.tasks.every(task => task.external === true || ['connecting', 'running', 'paused', 'cancelling'].includes(task.status)),
      true,
    )
    assert.equal(await readFile(path.join(workspace, 'downloads', 'named.bin'), 'utf8'), 'host route browser flow payload')
    assert.equal(routes.get('/api/download-manager/state').kind, 'exact')
    assert.equal(typeof routes.get('/api/download-manager/state').resource, 'function')
  } finally {
    for (const effect of effects) effect.cleanup?.()
    await server.close()
    await rm(workspace, { recursive: true, force: true })
  }
})
