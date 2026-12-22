import { createWriteStream, existsSync } from 'node:fs'
import { mkdir, rename, rm, stat } from 'node:fs/promises'
import { once } from 'node:events'
import path from 'node:path'

/** Sizes used by the panel and by the progress line written to DSH's job registry. */
const SPEED_AVERAGE_WINDOW_MS = 3_000
const SPEED_INSTANT_WINDOW_MS = 500
const SPEED_STALE_MS = 1_500
const SPEED_AVERAGE_WEIGHT = 0.6
const SPEED_INSTANT_WEIGHT = 0.4
const FINISHED_RETENTION_MS = 15 * 60 * 1000

const TERMINAL_STATUSES = new Set(['completed', 'cancelled', 'failed'])
const PAUSABLE_STATUSES = new Set(['connecting', 'running'])

/** True while a manager task still expects to make progress or accept a resume. */
export function isActiveStatus(status) {
  return status === 'connecting' || status === 'running' || status === 'paused' || status === 'cancelling'
}

/** Format a byte count using the binary units a download panel conventionally shows. */
export function formatBytes(bytes) {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return '—'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value.toFixed(2)} ${units[unit]}`
}

/** Human-readable remaining time. */
export function formatEta(seconds) {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return '—'
  const s = Math.max(0, Math.ceil(seconds))
  if (s < 1) return '< 1 秒'
  if (s < 60) return `${s} 秒`
  if (s < 3600) return `${Math.floor(s / 60)} 分 ${String(s % 60).padStart(2, '0')} 秒`
  return `${Math.floor(s / 3600)} 小时 ${Math.floor((s % 3600) / 60)} 分`
}

/** Human-readable elapsed time for settled rows. */
export function formatDuration(ms) {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return '—'
  const seconds = ms / 1000
  if (seconds < 1) return `${Math.round(ms)} 毫秒`
  if (seconds < 60) return `${seconds < 10 ? seconds.toFixed(1) : Math.round(seconds)} 秒`
  return formatEta(seconds)
}

/** Strip path syntax, control characters, Windows-invalid characters, and reserved device names. */
export function sanitizeFileName(raw) {
  if (typeof raw !== 'string') return ''
  const base = raw.trim().replaceAll('\\', '/').split('/').pop() ?? ''
  let name = base
    .replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_')
    .replace(/[. ]+$/g, '')
    .trim()
  if (name === '' || name === '.' || name === '..') return ''
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(name)) name = `_${name}`
  if (name.length > 140) {
    const ext = path.extname(name).slice(0, 24)
    const stem = name.slice(0, Math.max(1, 140 - ext.length))
    name = `${stem}${ext}`
  }
  return name
}

/** Filename suggested by a URL path, without requiring a valid Content-Disposition. */
export function fileNameFromUrl(rawUrl) {
  try {
    const url = new URL(rawUrl)
    const part = decodeURIComponent(url.pathname.split('/').filter(Boolean).pop() ?? '')
    return sanitizeFileName(part)
  } catch {
    return ''
  }
}

/** Parse both RFC 5987 and quoted Content-Disposition filename forms without trusting either. */
export function fileNameFromDisposition(header) {
  if (typeof header !== 'string' || header.length === 0) return ''
  const extended = /filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/.exec(header)
  if (extended !== null) {
    try {
      const decoded = decodeURIComponent(extended[1].trim().replace(/^"|"$/g, ''))
      const safe = sanitizeFileName(decoded)
      if (safe !== '') return safe
    } catch {
      // Fall through to the quoted form for malformed RFC 5987 text.
    }
  }
  const quoted = /filename\s*=\s*"((?:\\.|[^"\\])*)"/i.exec(header)
  if (quoted !== null) {
    // Preserve backslashes here: a quoted Windows path must still reach
    // sanitizeFileName as path syntax, not as a series of removed escapes.
    // Only an escaped quote needs decoding (to a value sanitizeFileName replaces).
    return sanitizeFileName(quoted[1].replace(/\\"/g, '\u0000'))
  }
  const bare = /filename\s*=\s*([^;]+)/i.exec(header)
  return bare === null ? '' : sanitizeFileName(bare[1].trim().replace(/^"|"$/g, ''))
}

function validateHttpUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.trim() === '') throw new Error('url 不能为空，必须是 http:// 或 https:// 地址。')
  let url
  try {
    url = new URL(rawUrl.trim())
  } catch {
    throw new Error('url 不是合法地址。请提供完整的 http:// 或 https:// URL。')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`不支持的协议 ${url.protocol}；只能下载 http:// 或 https:// 地址。`)
  }
  return url
}

function parseContentRange(value) {
  if (typeof value !== 'string') return null
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(value.trim())
  if (match === null) return null
  return {
    start: Number(match[1]),
    end: Number(match[2]),
    total: match[3] === '*' ? null : Number(match[3]),
  }
}

function numericLength(value) {
  return typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value.trim()) : null
}

function displayPercent(task) {
  if (task.totalBytes !== null && task.totalBytes > 0) {
    return Math.min(100, Math.max(0, (task.bytes / task.totalBytes) * 100))
  }
  if (task.totalBytes === 0 && task.bytes === 0) return 100
  return null
}

/** The one-line progress projection shared with the built-in Background jobs section. */
export function progressLine(task) {
  const percent = displayPercent(task)
  const fraction = `${formatBytes(task.bytes)} / ${task.totalBytes === null ? '未知大小' : formatBytes(task.totalBytes)}`
  if (task.status === 'connecting') return `准备中 · ${fraction}${percent === null ? '' : ` · ${percent.toFixed(2)}%`}`
  if (task.status === 'cancelling') return `正在取消 · ${fraction}`
  if (task.status === 'paused') return `已暂停 · ${fraction}${percent === null ? '' : ` · ${percent.toFixed(2)}%`}`
  if (task.status === 'running') {
    const eta = task.etaSeconds === null ? '' : ` · 剩余 ${formatEta(task.etaSeconds)}`
    return `下载中 ${percent === null ? '' : `${percent.toFixed(2)}% · `}${formatBytes(task.speedBps)}/s · ${fraction}${eta}`
  }
  if (task.status === 'completed') return `已完成 · ${formatBytes(task.bytes)}`
  if (task.status === 'cancelled') return `已取消 · ${formatBytes(task.bytes)}`
  return `下载失败${task.error === undefined ? '' : ` · ${task.error}`}`
}

function addCopySuffix(name, copy) {
  const ext = path.extname(name)
  const stem = ext === '' ? name : name.slice(0, -ext.length)
  return `${stem} (${copy})${ext}`
}

function errorMessage(error) {
  if (error instanceof Error) {
    const cause = error.cause
    if (cause && typeof cause === 'object' && 'code' in cause && cause.code) return `${error.message}（${cause.code}）`
    return error.message
  }
  return String(error)
}

/**
 * In-process download coordinator. It intentionally has no transport concerns:
 * tools call start/pause/resume/cancel/list directly; the Web routes call the
 * very same methods. DSH's ctx.jobs remains the lifecycle authority, so the
 * ordinary job list, job_output, completion notices, and owner fencing all see
 * exactly the same tasks as the download panel.
 */
export class DownloadManager {
  /**
   * @param {object} options
   * @param {{ start(spec: object): string, kill(id: string, caller?: string, reason?: string): string }} options.jobs
   * @param {typeof globalThis.fetch} [options.fetchImpl]
   */
  constructor({ jobs, fetchImpl = (input, init) => globalThis.fetch(input, init) }) {
    if (!jobs || typeof jobs.start !== 'function' || typeof jobs.kill !== 'function') {
      throw new Error('DownloadManager needs a DSH jobs registry')
    }
    this.jobs = jobs
    this.fetchImpl = fetchImpl
    this.tasks = new Map()
    this.claimedPaths = new Map()
  }

  /**
   * Register a background HTTP(S) download. Returns as soon as the job exists;
   * the response and its size are discovered in the background.
   */
  async start({ sessionId, url: rawUrl, directory, fileName: requestedName, overwrite = false, toolCall }) {
    if (typeof sessionId !== 'string' || sessionId === '') throw new Error('start 需要当前 Agent 的 Session 标识。')
    const url = validateHttpUrl(rawUrl)
    if (typeof directory !== 'string' || directory === '') throw new Error('directory 必须是当前工作区内的目录。')
    const absoluteDirectory = path.resolve(directory)
    await mkdir(absoluteDirectory, { recursive: true })

    let requestedFile = ''
    if (requestedName !== undefined && requestedName !== null && requestedName !== '') {
      requestedFile = sanitizeFileName(requestedName)
      if (requestedFile === '') throw new Error('file_name 不是合法文件名。')
    }
    const hint = requestedFile || fileNameFromUrl(url.href)
    const label = `下载 ${hint || url.hostname}`
    let task

    const id = this.jobs.start({
      kind: 'download',
      label,
      owner: sessionId,
      outputLimitBytes: 32 * 1024,
      ...(toolCall === undefined ? {} : { toolCall }),
      run: (job) => {
        task = this._createTask(job, {
          sessionId,
          url: url.href,
          host: url.hostname,
          directory: absoluteDirectory,
          requestedFile,
          overwrite: overwrite === true,
        })
        this.tasks.set(task.id, task)
        return this._launch(task)
      },
    })
    if (task === undefined) throw new Error('下载任务未能完成注册。')
    return this.snapshot(task)
  }

  _createTask(job, options) {
    return {
      id: job.id,
      jobId: String(job.id),
      sessionId: options.sessionId,
      url: options.url,
      host: options.host,
      directory: options.directory,
      requestedFile: options.requestedFile,
      overwrite: options.overwrite,
      fileName: options.requestedFile || fileNameFromUrl(options.url) || null,
      finalPath: null,
      partPath: null,
      job,
      status: 'connecting',
      bytes: 0,
      totalBytes: null,
      speedBps: 0,
      etaSeconds: null,
      startedAt: Date.now(),
      finishedAt: null,
      updatedAt: Date.now(),
      error: undefined,
      _samples: [],
      _controller: null,
      _resumeResolve: null,
      _pauseRequested: false,
      _cancelRequested: false,
      _cancelReason: '已取消',
      _timer: null,
      _claimKey: null,
      _lastProgress: '',
      _lastProgressAt: 0,
      validator: null,
      validatorKind: null,
    }
  }

  /** A wire-safe projection; internal timers, streams, and controller stay private. */
  snapshot(task) {
    const percent = displayPercent(task)
    return {
      id: String(task.id),
      jobId: String(task.jobId ?? task.id),
      sessionId: task.sessionId,
      fileName: task.fileName,
      path: task.finalPath ?? task.partPath,
      partPath: task.partPath,
      host: task.host,
      status: task.status,
      bytes: task.bytes,
      totalBytes: task.totalBytes,
      percent,
      speedBps: task.speedBps,
      etaSeconds: task.etaSeconds,
      startedAt: task.startedAt,
      finishedAt: task.finishedAt,
      updatedAt: task.updatedAt,
      error: task.error ?? null,
    }
  }

  list(sessionId, { includeFinished = true } = {}) {
    this.pruneFinished(sessionId)
    const rows = [...this.tasks.values()].filter(task => task.sessionId === sessionId)
      .filter(task => includeFinished || isActiveStatus(task.status))
      .map(task => this.snapshot(task))
    rows.sort((a, b) => {
      const active = Number(isActiveStatus(b.status)) - Number(isActiveStatus(a.status))
      return active !== 0 ? active : b.startedAt - a.startedAt
    })
    return rows
  }

  /**
   * Keep the panel focused on recent activity. Removing an ended task only
   * forgets its in-memory record; it never deletes the downloaded file.
   */
  pruneFinished(sessionId, retentionMs = FINISHED_RETENTION_MS) {
    const cutoff = Date.now() - Math.max(0, retentionMs)
    let removed = 0
    for (const [id, task] of this.tasks) {
      if (task.sessionId === sessionId && TERMINAL_STATUSES.has(task.status) && (task.finishedAt ?? 0) <= cutoff) {
        this.tasks.delete(id)
        removed += 1
      }
    }
    return removed
  }

  /** Forget every ended record for this Session; files stay untouched. */
  clearFinished(sessionId) {
    let removed = 0
    for (const [id, task] of this.tasks) {
      if (task.sessionId === sessionId && TERMINAL_STATUSES.has(task.status)) {
        this.tasks.delete(id)
        removed += 1
      }
    }
    return removed
  }

  _ownedTask(sessionId, id) {
    const task = this.tasks.get(String(id))
    if (task === undefined || task.sessionId !== sessionId) {
      throw new Error(`找不到下载任务 ${String(id)}，或它不属于当前会话。`)
    }
    return task
  }

  status(sessionId, id) {
    return this.snapshot(this._ownedTask(sessionId, id))
  }

  pause(sessionId, id) {
    const task = this._ownedTask(sessionId, id)
    if (!PAUSABLE_STATUSES.has(task.status)) {
      if (task.status === 'paused') return this.snapshot(task)
      throw new Error('只有正在下载或正在准备的任务可以暂停。')
    }
    task._pauseRequested = true
    task._samples = []
    task.speedBps = 0
    task.etaSeconds = null
    task.updatedAt = Date.now()
    task._controller?.abort(new Error('download paused'))
    return this.snapshot(task)
  }

  resume(sessionId, id) {
    const task = this._ownedTask(sessionId, id)
    if (task.status !== 'paused') {
      if (task.status === 'running' || task.status === 'connecting') return this.snapshot(task)
      throw new Error('只有已暂停的任务可以继续下载。')
    }
    task.status = 'connecting'
    task._pauseRequested = false
    task._samples = []
    task.speedBps = 0
    task.etaSeconds = null
    task.updatedAt = Date.now()
    task.error = undefined
    this._sample(task)
    task.job.append('继续下载。\n')
    this._pushProgress(task, true)
    const wake = task._resumeResolve
    task._resumeResolve = null
    wake?.()
    return this.snapshot(task)
  }

  cancel(sessionId, id, reason = 'cancelled by the user in the Downloads panel') {
    const task = this._ownedTask(sessionId, id)
    const outcome = this.jobs.kill(task.id, sessionId, reason)
    if (outcome === 'requested') task.status = 'cancelling'
    return { outcome, task: this.snapshot(task) }
  }

  _allocatePath(task, name) {
    const keyOf = value => process.platform === 'win32' ? value.toLowerCase() : value
    for (let copy = 0; copy < 500; copy += 1) {
      const candidate = path.join(task.directory, copy === 0 ? name : addCopySuffix(name, copy))
      const part = `${candidate}.part`
      const key = keyOf(candidate)
      if (this.claimedPaths.has(key)) continue
      if (!task.overwrite && (existsSync(candidate) || existsSync(part))) continue
      this.claimedPaths.set(key, task.id)
      task._claimKey = key
      return { finalPath: candidate, partPath: part }
    }
    throw new Error('目录中同名文件过多，无法为下载分配文件名。')
  }

  _releaseClaim(task) {
    if (task._claimKey !== null && this.claimedPaths.get(task._claimKey) === task.id) {
      this.claimedPaths.delete(task._claimKey)
    }
    task._claimKey = null
  }

  _sample(task) {
    if (task.status !== 'running' && task.status !== 'connecting') return
    const now = Date.now()
    const samples = task._samples
    const last = samples[samples.length - 1]
    if (last !== undefined && now - last.t < 200) last.bytes = task.bytes
    else samples.push({ t: now, bytes: task.bytes })
    this._computeSpeed(task, now)
  }

  _computeSpeed(task, now) {
    const samples = task._samples
    while (samples.length > 2 && now - samples[0].t > SPEED_AVERAGE_WINDOW_MS) samples.shift()
    const first = samples[0]
    const last = samples[samples.length - 1]
    if (task.status !== 'running' || first === undefined || last === undefined || last.t === first.t || now - last.t > SPEED_STALE_MS) {
      task.speedBps = 0
      task.etaSeconds = null
      return
    }
    const elapsed = (last.t - first.t) / 1000
    if (elapsed < 0.2) {
      task.etaSeconds = null
      return
    }
    const average = Math.max(0, (last.bytes - first.bytes) / elapsed)
    // Blend a 3-second average with a recent instantaneous sample so the
    // displayed number stays calm but reacts within about a second. The
    // instant reference is the latest sample at least 500ms older than the
    // newest sample; early in a transfer (or for very short samples) the
    // short window falls back to the average, avoiding a noisy extrapolation.
    let instantReference = first
    for (let index = samples.length - 2; index >= 0; index -= 1) {
      if (last.t - samples[index].t >= SPEED_INSTANT_WINDOW_MS) {
        instantReference = samples[index]
        break
      }
    }
    const instantElapsed = (last.t - instantReference.t) / 1000
    const instant = instantElapsed >= 0.2
      ? Math.max(0, (last.bytes - instantReference.bytes) / instantElapsed)
      : average
    task.speedBps = Math.max(0, Math.round(average * SPEED_AVERAGE_WEIGHT + instant * SPEED_INSTANT_WEIGHT))
    task.etaSeconds = task.totalBytes !== null && task.totalBytes >= task.bytes && task.speedBps > 0
      ? Math.max(0, (task.totalBytes - task.bytes) / task.speedBps)
      : null
  }

  _pushProgress(task, force = false) {
    const line = progressLine(task)
    const now = Date.now()
    if (!force && line === task._lastProgress) return
    if (!force && now - task._lastProgressAt < 200) return
    task._lastProgress = line
    task._lastProgressAt = now
    try {
      task.job.updateProgress(line)
    } catch {
      // A settlement or teardown can close the producer between the timer tick
      // and this harmless progress update; job state still settles correctly.
    }
  }

  _tick(task) {
    if (task.status !== 'running') return
    const now = Date.now()
    this._computeSpeed(task, now)
    task.updatedAt = now
    this._pushProgress(task, true)
  }

  _startTimer(task) {
    if (task._timer !== null) return
    task._timer = setInterval(() => this._tick(task), 500)
    task._timer.unref?.()
  }

  _stopTimer(task) {
    if (task._timer !== null) {
      clearInterval(task._timer)
      task._timer = null
    }
  }

  _finish(task, outcome, settle) {
    this._stopTimer(task)
    task._controller = null
    task._resumeResolve = null
    task._samples = []
    task.speedBps = 0
    task.etaSeconds = null
    task.updatedAt = Date.now()
    task.finishedAt = Date.now()
    this._releaseClaim(task)
    if (outcome.status === 'completed') task.status = 'completed'
    else if (outcome.status === 'killed') task.status = 'cancelled'
    else task.status = 'failed'
    settle(outcome)
  }

  _launch(task) {
    const manager = this
    const job = task.job
    let settle
    const done = new Promise(resolve => { settle = resolve })
    let finished = false
    let reader = null
    let writer = null
    let writeFailure = null

    const finish = (outcome) => {
      if (finished) return
      finished = true
      manager._finish(task, outcome, settle)
      // dsh-jobs-local appends the kill reason recorded by job.kill itself.
      // A killed outcome carries no detail here, otherwise the notice shows
      // "reason; reason".
      if (outcome.detail !== undefined) {
        try { job.append(`\n${outcome.detail}\n`) } catch { /* settlement still wins */ }
      }
    }

    const closeReader = async () => {
      if (reader === null) return
      const current = reader
      reader = null
      try { await current.cancel() } catch { /* an aborted stream is already closed */ }
    }

    const closeWriter = async () => {
      if (writer === null) return
      const current = writer
      writer = null
      if (writeFailure !== null) throw writeFailure
      await new Promise((resolve, reject) => current.end(error => error ? reject(error) : resolve()))
    }

    const dropWriter = () => {
      if (writer === null) return
      const current = writer
      writer = null
      try { current.destroy() } catch { /* best effort */ }
    }

    const fail = (error) => {
      const message = errorMessage(error)
      task.error = message
      task.status = 'failed'
      try { job.append(`下载失败：${message}\n`) } catch { /* settlement still wins */ }
      finish({ status: 'failed', detail: message })
    }

    const requestCancel = (reason) => {
      if (finished || task._cancelRequested) return
      task._cancelRequested = true
      const text = typeof reason === 'string' && reason.trim() !== '' ? reason.trim() : '已取消'
      task._cancelReason = text
      task.status = 'cancelling'
      manager._stopTimer(task)
      task.updatedAt = Date.now()
      task.speedBps = 0
      task.etaSeconds = null
      task._samples = []
      manager._pushProgress(task, true)
      const wake = task._resumeResolve
      task._resumeResolve = null
      wake?.()
      task._controller?.abort(new Error('download cancelled'))
    }

    task._cancel = requestCancel

    const run = async () => {
      while (true) {
        if (task._cancelRequested) {
          finish({ status: 'killed' })
          return
        }
        if (task.status === 'paused') {
          await new Promise(resolve => {
            task._resumeResolve = resolve
            if (task.status !== 'paused') resolve()
          })
          task._resumeResolve = null
          continue
        }

        const startAt = task.bytes
        const controller = new AbortController()
        task._controller = controller
        task.status = 'connecting'
        task.error = undefined
        task.updatedAt = Date.now()
        manager._pushProgress(task, true)

        try {
          const headers = { 'accept-encoding': 'identity' }
          if (startAt > 0) {
            headers.range = `bytes=${startAt}-`
            if (task.validator !== null) headers['if-range'] = task.validator
          }
          const response = await manager.fetchImpl(task.url, {
            method: 'GET',
            headers,
            redirect: 'follow',
            signal: controller.signal,
          })

          if (response.status === 416 && startAt > 0) {
            const range = /^bytes \*\/(\d+)$/i.exec((response.headers.get('content-range') ?? '').trim())
            if (range !== null && Number(range[1]) === startAt) {
              // The server agrees that the retained partial already is the whole object.
              const retained = await stat(task.partPath).catch(() => null)
              if (retained === null || retained.size !== startAt) {
                throw new Error('本地临时文件与服务器确认的完整大小不一致，无法完成续传。')
              }
              task.totalBytes = startAt
              const finalPath = task.finalPath
              if (finalPath === null) throw new Error('续传完成但尚未确定保存路径。')
              if (task.overwrite) await rm(finalPath, { force: true })
              await rename(task.partPath, finalPath)
              try { job.append(`续传校验完成：${finalPath}\n`) } catch { /* best effort */ }
              finish({ status: 'completed', detail: `已保存 · ${formatBytes(task.bytes)}`, result: finalPath })
              return
            }
            throw new Error('服务器拒绝了续传请求（HTTP 416）。可停止后重新开始下载。')
          }
          if (!response.ok) {
            throw new Error(`下载请求失败：HTTP ${response.status}${response.statusText === '' ? '' : ` ${response.statusText}`}`)
          }
          if (response.body === null) throw new Error('服务器返回了空响应体，没有可下载的内容。')

          const contentEncoding = (response.headers.get('content-encoding') ?? '').toLowerCase()
          // Undici transparently decodes content encodings. Only identity bodies
          // have a Content-Length that matches the bytes written to disk.
          const identityEncoded = contentEncoding === '' || contentEncoding === 'identity'
          const responseLength = identityEncoded ? numericLength(response.headers.get('content-length')) : null
          const etag = (response.headers.get('etag') ?? '').trim()
          const lastModified = (response.headers.get('last-modified') ?? '').trim()
          const responseValidator = etag !== '' && !etag.startsWith('W/') ? etag : lastModified !== '' ? lastModified : null
          const responseValidatorKind = responseValidator === null ? null : responseValidator === etag ? 'etag' : 'date'
          let append = startAt > 0

          if (startAt > 0) {
            if (response.status === 206) {
              const range = parseContentRange(response.headers.get('content-range'))
              if (range === null) throw new Error('服务器返回的续传范围无法识别（Content-Range 无效）。')
              if (range.start !== startAt) throw new Error(`服务器返回的续传起点不匹配（期望 ${startAt}，收到 ${range.start}）。`)
              if (task.totalBytes !== null && range.total !== null && task.totalBytes !== range.total) {
                throw new Error(`远端文件大小在暂停期间已变化（${formatBytes(task.totalBytes)} → ${formatBytes(range.total)}），无法安全续传。请取消后重新下载。`)
              }
              if (task.validator !== null && responseValidator !== null
                && task.validatorKind === responseValidatorKind && task.validator !== responseValidator) {
                throw new Error('远端文件在暂停期间已变化（校验标记不同），无法安全续传。请取消后重新下载。')
              }
              task.totalBytes = range.total ?? task.totalBytes
              if (identityEncoded && responseLength !== null && task.totalBytes === null) task.totalBytes = startAt + responseLength
              if (task.validator === null && responseValidator !== null) {
                task.validator = responseValidator
                task.validatorKind = responseValidatorKind
              }
            } else if (response.status === 200) {
              // Range was ignored. Replace the partial file instead of appending
              // an entire fresh response to old bytes.
              append = false
              task.bytes = 0
              task.totalBytes = responseLength
              task._samples = []
              task.validator = responseValidator
              task.validatorKind = responseValidatorKind
              try { job.append('服务器不支持断点续传，已从头重新下载。\n') } catch { /* best effort */ }
            } else {
              throw new Error(`续传返回了意外的 HTTP ${response.status}。`)
            }
          } else if (response.status === 206) {
            const range = parseContentRange(response.headers.get('content-range'))
            if (range === null || range.start !== 0) throw new Error('服务器返回了非起始分片，无法作为完整文件下载。')
            task.totalBytes = range.total ?? responseLength
            task.validator = responseValidator
            task.validatorKind = responseValidatorKind
          } else {
            task.totalBytes = responseLength
            task.validator = responseValidator
            task.validatorKind = responseValidatorKind
          }

          if (task.finalPath === null) {
            let name = task.requestedFile
            if (name === '') name = fileNameFromDisposition(response.headers.get('content-disposition'))
            if (name === '') name = fileNameFromUrl(response.url || task.url) || `download-${Date.now()}.bin`
            const safe = sanitizeFileName(name) || `download-${Date.now()}.bin`
            const allocated = manager._allocatePath(task, safe)
            task.finalPath = allocated.finalPath
            task.partPath = allocated.partPath
            task.fileName = path.basename(task.finalPath)
            task.updatedAt = Date.now()
            try {
              job.append(`保存到：${task.finalPath}\n`)
              job.append(`大小：${task.totalBytes === null ? '未知（将由完成后的字节数确定）' : formatBytes(task.totalBytes)}${task.totalBytes === null ? '\n' : `（${task.totalBytes} 字节）\n`}`)
            } catch { /* best effort */ }
          }
          if (task.partPath === null || task.finalPath === null) throw new Error('下载文件路径初始化失败。')

          if (append) {
            const existing = await stat(task.partPath).catch(() => null)
            if (existing === null || existing.size !== startAt) {
              throw new Error('本地临时文件与已记录的下载字节数不一致，无法断点续传。可停止后重新开始。')
            }
          }

          writer = createWriteStream(task.partPath, { flags: append ? 'a' : 'w' })
          writeFailure = null
          writer.on('error', error => { writeFailure = error })
          await once(writer, 'open')
          if (task._cancelRequested) throw new Error('download cancelled')
          if (task._pauseRequested) throw new Error('download paused')

          reader = response.body.getReader()
          task.status = 'running'
          task.updatedAt = Date.now()
          task._samples = [{ t: task.updatedAt, bytes: task.bytes }]
          manager._startTimer(task)
          manager._pushProgress(task, true)
          if (append) {
            try { job.append(`从 ${formatBytes(task.bytes)} 处续传。\n`) } catch { /* best effort */ }
          }

          while (true) {
            if (writeFailure !== null) throw writeFailure
            const { value, done: streamDone } = await reader.read()
            if (streamDone) break
            if (!value || value.byteLength === 0) continue
            const accepted = writer.write(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
            if (!accepted) await once(writer, 'drain')
            if (writeFailure !== null) throw writeFailure
            task.bytes += value.byteLength
            task.updatedAt = Date.now()
            manager._sample(task)
            manager._pushProgress(task)
          }
          await closeReader()
          await closeWriter()
          if (writeFailure !== null) throw writeFailure
          if (task._cancelRequested) {
            finish({ status: 'killed' })
            return
          }
          // A pause that arrives after the final byte is a successful download,
          // not a reason to discard it.
          task._pauseRequested = false

          if (task.totalBytes !== null && task.bytes !== task.totalBytes) {
            throw new Error(`下载不完整：期望 ${formatBytes(task.totalBytes)}，实际收到 ${formatBytes(task.bytes)}。`)
          }
          if (task.totalBytes === null) task.totalBytes = task.bytes

          if (task.overwrite) await rm(task.finalPath, { force: true })
          await rename(task.partPath, task.finalPath)

          manager._pushProgress(task, true)
          finish({
            status: 'completed',
            detail: `已完成 · ${formatBytes(task.bytes)}`,
            result: task.finalPath,
          })
          return
        } catch (error) {
          let pauseCloseError = null
          if (task._pauseRequested && !task._cancelRequested) {
            // Flush bytes accepted by the writable before retaining the partial
            // for a later Range request. Destroying it here could leave the
            // recorded byte count ahead of the bytes actually on disk.
            try { await closeWriter() } catch (closeError) { pauseCloseError = closeError }
          } else {
            dropWriter()
          }
          await closeReader()
          if (task._cancelRequested) {
            finish({ status: 'killed' })
            return
          }
          if (task._pauseRequested) {
            if (pauseCloseError !== null) {
              fail(pauseCloseError)
              return
            }
            task._pauseRequested = false
            task.status = 'paused'
            task.updatedAt = Date.now()
            task._samples = []
            task.speedBps = 0
            task.etaSeconds = null
            manager._stopTimer(task)
            manager._pushProgress(task, true)
            try { job.append(`已暂停，已下载 ${formatBytes(task.bytes)}。\n`) } catch { /* best effort */ }
            continue
          }
          fail(error)
          return
        } finally {
          if (task._controller === controller) task._controller = null
        }
      }
    }

    run().catch((error) => {
      if (!finished) fail(error)
    })

    return {
      done,
      cancel: requestCancel,
    }
  }

  /** Cancel every live task when the plugin is unloaded; files already downloaded stay. */
  dispose() {
    for (const task of this.tasks.values()) {
      if (isActiveStatus(task.status)) {
        try {
          this.jobs.kill(task.id, task.sessionId, 'download manager unloaded')
        } catch { /* the owner or the whole registry may already be gone */ }
      }
    }
  }
}
