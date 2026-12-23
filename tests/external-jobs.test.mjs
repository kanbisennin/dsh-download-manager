import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { ExternalJobObserver, parseProgressLine, parseProgressText, scanPartialFileBytes } from '../lib/external-jobs.js'
import { detectDownload } from '../lib/detect.js'

const GiB = 1024 ** 3
const MiB = 1024 ** 2

function close(actual, expected) {
  assert.ok(Math.abs(actual - expected) <= 1, `${actual} is not close to ${expected}`)
}

test('progress parsers understand the script-style lines already used by the Basalt model download, with or without ETA', () => {
  const sample = '  muse-stq-3.00: 8.40 / 13.86 GiB (5.75 MiB/s, ETA 16 min)'
  const parsed = parseProgressLine(sample)
  assert.equal(parsed.label, 'muse-stq-3.00')
  close(parsed.bytes, 8.40 * GiB)
  close(parsed.totalBytes, 13.86 * GiB)
  close(parsed.speedBps, 5.75 * MiB)
  assert.equal(parsed.etaSeconds, 16 * 60)
  assert.ok(parsed.percent > 60 && parsed.percent < 61)

  const noEta = parseProgressLine('  model.basalt: 0.50 / 2.00 GiB (12.5 MiB/s)')
  assert.equal(noEta.label, 'model.basalt')
  close(noEta.speedBps, 12.5 * MiB)
  assert.equal(noEta.etaSeconds, null)
  assert.equal(noEta.percent, 25)

  assert.match(parseProgressLine('\u001b[32m  engine-v0.10.0: 0.09 / 0.09 GiB (0.01 MiB/s, ETA 0 min)\u001b[0m').label, /engine/)
  assert.equal(parseProgressLine('  [muse-stq-3.00] part foo retry 1: TimeoutError'), null)
  assert.equal(parseProgressLine('[status: running]'), null)
})

test('progress parsers also understand tqdm/Hugging Face bars and ANSI/CR output', () => {
  const line = 'Downloading model.safetensors:  45%|████▌     | 2.30G/5.00G [01:20<03:40, 17.2MB/s]'
  const parsed = parseProgressLine(line)
  assert.equal(parsed.label, 'model.safetensors')
  close(parsed.bytes, 2.30 * GiB)
  close(parsed.totalBytes, 5 * GiB)
  close(parsed.speedBps, 17.2 * MiB)
  assert.equal(parsed.etaSeconds, 220)
  assert.ok(parsed.percent > 45 && parsed.percent < 47)

  const transcript = 'header\r  file.bin: 1.0 / 4.0 GiB (2.0 MiB/s, ETA 1 min)\r  file.bin: 3.0 / 4.0 GiB (6.0 MiB/s, ETA 0 min)\r[status: running]\n'
  const latest = parseProgressText(transcript)
  assert.equal(latest.percent, 75)
  assert.equal(latest.etaSeconds, 0)
  assert.equal(parseProgressText('plain build output\nDONE\n'), null)
})

test('progress parser covers transfer-dock formats: aria2, git, docker, pip, yt-dlp, wget and curl hashes', () => {
  const aria = parseProgressText('[#1a2b3c 12MiB/45MiB(26%) CN:1 DL:1.2MiB ETA:30s]')
  assert.equal(aria.percent, 26)
  assert.equal(Math.round(aria.totalBytes / (1024 * 1024)), 45)
  assert.ok(aria.speedBps > 0)
  assert.equal(aria.etaSeconds, 30)

  const git = parseProgressText('Receiving objects:  45% (1234/2740), 1.20 MiB | 2.30 MiB/s\nResolving deltas: 100% (300/300), done.')
  assert.equal(git.percent, 45, 'git local Resolving phase must not replace download progress')
  assert.ok(git.speedBps > 2 * 1024 * 1024)

  const docker = parseProgressText('45%|████   | 12.3MB/27MB')
  assert.equal(docker.percent, 45)
  assert.equal(docker.totalBytes, 27_000_000)

  const pip = parseProgressText('Downloading https://files.example/pkg.whl (9.7 MB)\n12.9/12.9 MB 491.0 kB/s eta 0:00:00\n')
  assert.equal(pip.totalBytes, 12_900_000, 'a progress line carrying its own total wins over the older start-line hint')
  assert.ok(pip.speedBps > 490_000 && pip.speedBps < 492_000)
  assert.equal(pip.etaSeconds, 0)

  const yt = parseProgressText('[download]  45.0% of  12.34MiB at  1.20MiB/s ETA 00:10')
  assert.equal(yt.percent, 45)
  assert.equal(Math.round(yt.totalBytes / (1024 * 1024)), 12)
  assert.equal(yt.etaSeconds, 10)

  const wget = parseProgressText(' 0K .......... .......... 45% 1.2M 3s')
  assert.equal(wget.percent, 45)
  assert.equal(wget.etaSeconds, 3)

  const curl = parseProgressText('### 45.0%')
  assert.equal(curl.percent, 45)
  assert.equal(curl.weak, true, 'bare percentage lines are weak evidence used only after a download command was detected')

  assert.equal(parseProgressText('Counting objects: 100% (12/12), done.'), null)
})

test('progress parser still finds totals after later log lines push the progress line out of a short tail', () => {
  const buried = `  muse-stq-3.00: 8.40 / 13.86 GiB (5.75 MiB/s, ETA 16 min)\n${'noise line without sizes\n'.repeat(900)}`
  const parsed = parseProgressText(buried)
  assert.equal(parsed.label, 'muse-stq-3.00')
  close(parsed.totalBytes, 13.86 * GiB)
  close(parsed.bytes, 8.40 * GiB)
})

test('download command detection identifies common tools while rejecting unrelated servers', () => {
  const curl = detectDownload('curl.exe -L -# -o out.bin https://example.com/file.bin', 'E:\\work')
  assert.equal(curl.tool, 'curl')
  assert.equal(curl.fileName, 'file.bin')
  assert.ok(curl.targets.includes(path.resolve('E:\\work', 'out.bin')))

  assert.equal(detectDownload('python -m pip download numpy -d wheels', 'E:\\work').tool, 'pip')
  assert.equal(detectDownload('git clone --progress https://example.com/repo.git', 'E:\\work').tool, 'git')
  assert.equal(detectDownload('winget install --id foo', 'E:\\work').tool, 'winget')
  assert.equal(detectDownload('basalt.exe serve --config basalt_config.json', 'E:\\work'), null)
  assert.equal(detectDownload('curl --version', 'E:\\work'), null)
  assert.equal(detectDownload('Invoke-WebRequest https://example.com/api', 'E:\\work'), null)
})

function makeRegistry() {
  const records = new Map()
  const calls = { reads: [], kills: [] }

  function row(record) {
    return {
      id: record.id, kind: record.kind, label: record.label, owner: record.owner,
      status: record.status, startedAt: record.startedAt, finishedAt: record.finishedAt,
      detail: record.detail, progress: record.progress,
      output: { total: record.total, earliest: 0 },
    }
  }

  const registry = {
    records, calls,
    add(record) {
      records.set(record.id, {
        owner: 'session-a', kind: 'pwsh', label: 'python .tmp-pdl.py', status: 'running',
        startedAt: 1000, finishedAt: undefined, detail: undefined, progress: undefined,
        total: 0, text: '', modelCursor: 0, ...record,
      })
    },
    append(id, text) {
      const record = records.get(id)
      record.text += text
      record.total = Buffer.byteLength(record.text)
    },
    list(caller) {
      return [...records.values()].filter(record => record.owner === undefined || record.owner === caller).map(row)
    },
    readAt(id, from, caller) {
      const record = records.get(id)
      assert.ok(record, `unknown job ${id}`)
      assert.ok(record.owner === undefined || ownerMatch(record.owner, caller), 'owner fence')
      calls.reads.push({ id, from, caller })
      if (!Number.isSafeInteger(from) || from < 0) throw new Error('bad offset')
      const start = Math.min(from, record.total)
      const text = record.text.slice(start)
      return { chunks: text === '' ? [] : [{ at: start, text }], next: record.total, lossy: false }
    },
    kill(id, caller, reason) {
      const record = records.get(id)
      assert.ok(record, `unknown job ${id}`)
      assert.ok(record.owner === undefined || ownerMatch(record.owner, caller), 'owner fence')
      calls.kills.push({ id, caller, reason })
      if (record.status === 'completed' || record.status === 'killed' || record.status === 'failed') return 'already-finished'
      record.status = 'stopping'
      record.detail = reason
      return 'requested'
    },
  }
  return registry
}

function ownerMatch(owner, caller) {
  return owner === caller
}

test('observer lists live generic jobs without consuming the model cursor, then parses new output incrementally', async () => {
  const registry = makeRegistry()
  const manager = { tasks: new Map() }
  const observer = new ExternalJobObserver({ jobs: registry, manager })
  registry.add({ id: 'pwsh-download', label: 'python .tmp-pdl.py' })
  registry.add({ id: 'pwsh-managed-lookalike', kind: 'download', label: 'download x' })
  manager.tasks.set('pwsh-managed-lookalike', { id: 'pwsh-managed-lookalike' })
  registry.append('pwsh-download', 'START muse-stq-3.00 size=13.86 GiB conns=32 resumed=0.00 GiB\n')

  let rows = await observer.list('session-a')
  assert.equal(rows.length, 1, 'managed download-kind task is excluded, active generic job is included')
  let external = rows[0]
  assert.equal(external.id, 'pwsh-download')
  assert.equal(external.external, true)
  assert.equal(external.externalKind, 'pwsh')
  assert.equal(external.status, 'running')
  assert.equal(external.fileName, null)
  assert.equal(external.percent, null)
  assert.equal(external.speedBps, null)
  assert.equal(external.path, null)
  assert.equal(registry.calls.reads.at(-1).from, 0)
  assert.equal(registry.records.get('pwsh-download').modelCursor, 0, 'readAt is non-consuming')

  const first = '  muse-stq-3.00: 8.40 / 13.86 GiB (5.75 MiB/s, ETA 16 min)\n'
  registry.append('pwsh-download', first)
  const cursor = registry.records.get('pwsh-download').total
  rows = await observer.list('session-a')
  external = rows[0]
  assert.equal(external.fileName, 'muse-stq-3.00')
  assert.ok(external.percent > 60 && external.percent < 61)
  close(external.bytes, 8.4 * GiB)
  close(external.totalBytes, 13.86 * GiB)
  close(external.speedBps, 5.75 * MiB)
  assert.equal(external.etaSeconds, 16 * 60)
  assert.equal(registry.calls.reads.at(-1).from, cursor - Buffer.byteLength(first))
  assert.equal(registry.records.get('pwsh-download').modelCursor, 0)

  const second = '  muse-stq-3.00: 9.00 / 13.86 GiB (7.00 MiB/s, ETA 10 min)\n'
  registry.append('pwsh-download', second)
  const before = registry.calls.reads.length
  external = (await observer.list('session-a'))[0]
  assert.equal(registry.calls.reads.length, before + 1)
  assert.equal(registry.calls.reads.at(-1).from, cursor, 'next poll resumes at the saved absolute offset')
  assert.ok(external.percent > 64 && external.percent < 66)
  close(external.speedBps, 7 * MiB)
  assert.equal(external.etaSeconds, 600)
  assert.equal(registry.records.get('pwsh-download').modelCursor, 0)

  const status = await observer.snapshot('session-a', 'pwsh-download')
  assert.equal(status.percent, external.percent)
  assert.equal(await observer.snapshot('other-session', 'pwsh-download'), null)
})

test('observer maps job statuses, keeps progress-bearing recent finished jobs, and excludes non-progress settled jobs and old history', async () => {
  const registry = makeRegistry()
  const now = Date.now()
  registry.add({ id: 'pwsh-done', status: 'completed', startedAt: now - 60_000, finishedAt: now - 5000 })
  registry.append('pwsh-done', '  file.basalt: 2.00 / 2.00 GiB (5.0 MiB/s, ETA 0 min)\nCOMPLETE\n')
  registry.add({ id: 'pwsh-probe', status: 'completed', startedAt: now - 60_000, finishedAt: now - 4000 })
  registry.append('pwsh-probe', 'The read operation timed out\n')
  registry.add({ id: 'pwsh-old', status: 'completed', startedAt: now - 2_000_000, finishedAt: now - 16 * 60 * 1000 })
  registry.append('pwsh-old', '  old.bin: 1.00 / 2.00 GiB (1.0 MiB/s, ETA 1 h)\n')
  registry.add({ id: 'pwsh-failed', status: 'failed', startedAt: now - 10_000, finishedAt: now - 1000, detail: 'exit code: 1' })
  registry.append('pwsh-failed', '  broken.bin: 0.50 / 1.00 GiB (1.0 MiB/s, ETA 1 min)\n')
  registry.add({ id: 'pwsh-running', status: 'running', startedAt: now - 5000 })
  registry.append('pwsh-running', 'still working\n')
  registry.add({ id: 'pwsh-service', status: 'running', startedAt: now - 8000, label: 'basalt.exe serve --config basalt_config.json' })
  registry.append('pwsh-service', 'server listening on 127.0.0.1:10004\n')
  registry.add({ id: 'pwsh-service-loading', status: 'running', startedAt: now - 7000, label: 'basalt.exe serve --config basalt_config.json' })
  registry.append('pwsh-service-loading', 'Loading model: 44.00%\n')
  registry.add({ id: 'pwsh-custom-progress', status: 'running', startedAt: now - 3000, label: 'python jobs.py my-list.json' })
  registry.append('pwsh-custom-progress', '  custom-model: 1.00 / 2.00 GiB (2.00 MiB/s, ETA 8 min)\n')

  const observer = new ExternalJobObserver({ jobs: registry, manager: { tasks: new Map() } })
  const rows = await observer.list('session-a')
  const byId = new Map(rows.map(task => [task.id, task]))
  assert.ok(byId.has('pwsh-done'))
  assert.ok(byId.has('pwsh-failed'))
  assert.ok(byId.has('pwsh-running'))
  assert.ok(byId.has('pwsh-custom-progress'), 'unrecognized script names are kept once their output yields real progress')
  assert.equal(byId.has('pwsh-probe'), false)
  assert.equal(byId.has('pwsh-old'), false)
  assert.equal(byId.has('pwsh-service'), false, 'unrelated long-running processes without download hints or progress are hidden')
  assert.equal(byId.has('pwsh-service-loading'), false, 'a bare percentage in a server/model-loading log is not enough to call it a download')
  assert.equal(byId.get('pwsh-done').status, 'completed')
  assert.equal(byId.get('pwsh-done').percent, 100)
  assert.equal(byId.get('pwsh-done').bytes, byId.get('pwsh-done').totalBytes)
  assert.equal(byId.get('pwsh-done').speedBps, 0)
  assert.equal(byId.get('pwsh-failed').status, 'failed')
  assert.equal(byId.get('pwsh-failed').error, 'exit code: 1')
  assert.equal(byId.get('pwsh-failed').speedBps, 0)
  assert.equal(byId.get('pwsh-running').percent, null)
  assert.equal(rows[0].id, 'pwsh-custom-progress', 'live rows sort first by most recent start')
  assert.equal(rows[0].status, 'running')
  observer.dismissFinished('session-a')
  const afterClear = await observer.list('session-a')
  assert.equal(afterClear.every(task => task.status === 'running'), true, 'clearing finished history keeps only live tasks')
})

test('observer cancel asks DSH to kill the generic job and returns the stopping projection', async () => {
  const registry = makeRegistry()
  const observer = new ExternalJobObserver({ jobs: registry, manager: { tasks: new Map() } })
  registry.add({ id: 'pwsh-cancel', startedAt: 2000 })
  registry.append('pwsh-cancel', '  file.bin: 1.00 / 2.00 GiB (2.00 MiB/s, ETA 8 min)\n')
  assert.ok((await observer.list('session-a')).length === 1)
  const result = await observer.cancel('session-a', 'pwsh-cancel')
  assert.equal(result.outcome, 'requested')
  assert.equal(result.task.status, 'cancelling')
  assert.equal(result.task.external, true)
  assert.equal(registry.calls.kills.length, 1)
  assert.equal(registry.calls.kills[0].id, 'pwsh-cancel')
  assert.equal(registry.calls.kills[0].caller, 'session-a')
  assert.match(registry.calls.kills[0].reason, /Downloads panel/)
  assert.equal(await observer.cancel('other-session', 'pwsh-cancel'), null)
})

test('partial-file scanning skips dependency trees and unassociated artefacts', async () => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'dsh-download-partial-scan-'))
  try {
    await mkdir(path.join(workspace, '_models'), { recursive: true })
    await mkdir(path.join(workspace, 'node_modules', 'ignored'), { recursive: true })
    await writeFile(path.join(workspace, '_models', 'a.basalt.part00'), Buffer.alloc(1000, 1))
    await writeFile(path.join(workspace, '_models', 'a.basalt.part01'), Buffer.alloc(500, 2))
    await writeFile(path.join(workspace, '_models', 'a.crdownload'), Buffer.alloc(250, 3))
    await writeFile(path.join(workspace, '_models', 'completed.basalt'), Buffer.alloc(9000, 4))
    await writeFile(path.join(workspace, 'node_modules', 'ignored', 'hidden.part'), Buffer.alloc(5000, 5))
    assert.equal(await scanPartialFileBytes(workspace), 1750)
    assert.equal(await scanPartialFileBytes(''), null)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('one sparse-log external download gets per-second file-growth speed while keeping log-based bytes and total', async () => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'dsh-download-external-rate-'))
  const models = path.join(workspace, '_models')
  await mkdir(models, { recursive: true })
  const partPath = path.join(models, 'Muse.part00')
  await writeFile(partPath, Buffer.alloc(64 * 1024, 1))
  const registry = makeRegistry()
  registry.add({ id: 'pwsh-sparse', label: 'python .tmp-pdl.py', startedAt: Date.now() - 10_000 })
  registry.append('pwsh-sparse', '  muse-stq-3.00: 8.40 / 13.86 GiB (5.75 MiB/s, ETA 16 min)\n')
  const observer = new ExternalJobObserver({
    jobs: registry, manager: { tasks: new Map() }, getWorkspace: async () => workspace,
  })
  try {
    let task = (await observer.list('session-a'))[0]
    assert.equal(task.fileName, 'muse-stq-3.00')
    assert.equal(task.speedBps, 5.75 * MiB, 'first sample has no growth window; the last parsed log speed is kept')
    assert.ok(task.percent > 60 && task.percent < 61)

    await appendFile(partPath, Buffer.alloc(1024 * 1024, 2))
    await new Promise(resolve => setTimeout(resolve, 430))
    task = (await observer.list('session-a'))[0]
    assert.ok(task.speedBps > 1.5 * MiB && task.speedBps < 3 * MiB, `file-growth estimate should be per-second (${task.speedBps})`)
    assert.ok(task.percent > 60 && task.percent < 61, 'progress bytes/total remain those of the script output')
    assert.ok(task.etaSeconds > 0)

    await new Promise(resolve => setTimeout(resolve, 1350))
    task = (await observer.list('session-a'))[0]
    assert.ok(task.speedBps < 1.5 * MiB, 'instant fall is reflected in the blend once files stop growing')

    await new Promise(resolve => setTimeout(resolve, 1700))
    task = (await observer.list('session-a'))[0]
    await new Promise(resolve => setTimeout(resolve, 1500))
    task = (await observer.list('session-a'))[0]
    assert.equal(task.speedBps, 0, 'a stalled partial file settles to a real zero speed, not a stale log speed')
    assert.equal(task.etaSeconds, null)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('detected curl downloads get tool/name labels and disk-sampled bytes and speed even with silent output', async () => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'dsh-download-detected-'))
  const registry = makeRegistry()
  registry.add({
    id: 'pwsh-curl', label: 'curl.exe -L -s -o out.bin http://127.0.0.1:9/nonexistent.bin',
    startedAt: Date.now() - 1000,
  })
  const observer = new ExternalJobObserver({
    jobs: registry, manager: { tasks: new Map() }, getWorkspace: async () => workspace,
  })
  try {
    let task = (await observer.list('session-a'))[0]
    assert.equal(task.tool, 'curl')
    assert.equal(task.fileName, 'nonexistent.bin')
    assert.equal(task.bytes, 0)
    await writeFile(path.join(workspace, 'out.bin'), Buffer.alloc(256 * 1024, 1))
    await new Promise(resolve => setTimeout(resolve, 430))
    task = (await observer.list('session-a'))[0]
    assert.ok(task.bytes >= 256 * 1024, 'target file growth is merged into downloaded bytes')
    assert.ok(task.speedBps > 0, 'target file growth produces a per-second speed')
    assert.equal(task.external, true)
    const record = registry.records.get('pwsh-curl')
    record.status = 'completed'
    record.finishedAt = Date.now()
    task = (await observer.list('session-a'))[0]
    assert.equal(task.status, 'completed')
    assert.ok(task.bytes >= 256 * 1024, 'settlement keeps the last disk-sampled byte count for a silent download')
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

async function serveSized(size) {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-length': String(size), 'content-type': 'application/octet-stream' })
    res.end()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    url: `http://127.0.0.1:${port}/late.bin`,
    close: () => new Promise(resolve => server.close(resolve)),
  }
}

test('reopening the observer recovers totals from earlier progress lines and silent curl HEAD probes', async () => {
  const registry = makeRegistry()
  registry.add({ id: 'pwsh-reopen', label: 'python .tmp-pdl.py', startedAt: Date.now() - 31_000 })
  registry.append('pwsh-reopen', '  muse-stq-3.00: 8.40 / 13.86 GiB (5.75 MiB/s, ETA 16 min)\n')
  const watching = new ExternalJobObserver({ jobs: registry, manager: { tasks: new Map() } })
  const first = (await watching.list('session-a'))[0]
  close(first.totalBytes, 13.86 * GiB)
  registry.append('pwsh-reopen', 'noise line without sizes\n'.repeat(900))
  const stillWatching = (await watching.list('session-a'))[0]
  close(stillWatching.totalBytes, 13.86 * GiB)

  const reopened = new ExternalJobObserver({ jobs: registry, manager: { tasks: new Map() } })
  const restored = (await reopened.list('session-a'))[0]
  assert.equal(restored.fileName, 'muse-stq-3.00')
  close(restored.bytes, 8.40 * GiB)
  close(restored.totalBytes, 13.86 * GiB)

  const server = await serveSized(12_345_678)
  const workspace = await mkdtemp(path.join(tmpdir(), 'dsh-download-reopen-curl-'))
  try {
    const curlRegistry = makeRegistry()
    curlRegistry.add({
      id: 'pwsh-curl-reopen',
      label: `curl.exe -L -s -o out.bin ${server.url}`,
      startedAt: Date.now() - 5_000,
    })
    await writeFile(path.join(workspace, 'out.bin'), Buffer.alloc(64 * 1024, 1))
    const late = new ExternalJobObserver({
      jobs: curlRegistry, manager: { tasks: new Map() }, getWorkspace: async () => workspace,
    })
    let task = (await late.list('session-a'))[0]
    await new Promise(resolve => setTimeout(resolve, 250))
    task = (await late.list('session-a'))[0]
    assert.equal(task.totalBytes, 12_345_678, 'late attach still recovers Content-Length for a silent curl job')
    assert.ok(task.bytes >= 64 * 1024, 'late attach counts the already written target file instead of restarting from 0')
  } finally {
    await server.close()
    await rm(workspace, { recursive: true, force: true })
  }
})
