/**
 * Read-only observation for ordinary DSH background jobs (usually pwsh/bash)
 * that predate the Download manager. The plugin's own tasks have exact byte
 * counters; these external jobs only expose their retained output, so progress
 * is recovered from common progress lines without ever consuming the model's
 * job_output cursor.
 */
import { open, readdir, stat } from 'node:fs/promises'
import path from 'node:path'
import { DiskSampler } from './disk-sampler.js'
import { detectDownload } from './detect.js'
import { probeContentLength } from './probe.js'

const RECENT_SETTLED_MS = 15 * 60 * 1000
const TAIL_CHARS = 256 * 1024
const URL_IN_TEXT_RE = /\bhttps?:\/\/[^\s"'`)<>\]]+/gi
const SPEED_AVERAGE_WINDOW_MS = 3_000
const SPEED_AVERAGE_WEIGHT = 0.6
const SPEED_INSTANT_WEIGHT = 0.4
const WORKSPACE_SCAN_INTERVAL_MS = 350
const WORKSPACE_SCAN_MAX_ENTRIES = 20_000
const WORKSPACE_SCAN_MAX_DEPTH = 10
const PARTIAL_FILE_PATTERN = /(?:\.part\d*|\.partial|\.download|\.crdownload|\.tmpdownload|\.aria2|\.!qB)$/i
const SKIPPED_DIRECTORIES = new Set(['node_modules', '.git', '.venv', 'venv', '__pycache__'])

const JOB_STATUS = {
  running: 'running',
  stopping: 'cancelling',
  completed: 'completed',
  killed: 'cancelled',
  failed: 'failed',
}

const ACTIVE_STATUS = new Set(['running', 'cancelling'])
const DOWNLOAD_HINT = /(?:download|下载|\.part\d*(?:\b|$)|aria2|wget|curl|huggingface|hf_hub|Invoke-WebRequest|Start-BitsTransfer|urllib|requests[./]get|\.tmp-pdl\.py|\.safetensors|\.gguf|\.basalt\b)/i
const SPEED_LINE_RE = /([\d.]+)\s*([KMGT]?i?B)\s*\/\s*s/i
const LOCAL_PHASE_RE = /^(?:remote:\s*)?(?:Resolving|Counting|Compressing|Writing|Updating|Enumerating)\b/i

function stripAnsi(text) {
  return String(text)
    .replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, '')
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
}

function unitFactor(unit) {
  if (unit === undefined || unit === null || unit === '') return 1
  const letter = unit[0].toUpperCase()
  const powers = { '': 0, K: 1, M: 2, G: 3, T: 4, P: 5 }
  const power = powers[letter]
  return power === undefined ? 1 : 1024 ** power
}

function etaFactor(unit) {
  const normalized = String(unit ?? '').toLowerCase()
  if (normalized === 'h' || normalized === 'hour' || normalized === '小时') return 3600
  if (normalized === 'min' || normalized === 'm' || normalized === '分钟') return 60
  return 1
}

function finishProgress(label, bytes, totalBytes, speedBps, etaSeconds) {
  if (!Number.isFinite(bytes) || !Number.isFinite(totalBytes) || totalBytes <= 0) return null
  const total = Math.max(0, totalBytes)
  const done = Math.max(0, bytes)
  const percent = total > 0 ? Math.min(100, (done / total) * 100) : null
  return {
    label: typeof label === 'string' ? label.trim() : '',
    bytes: done,
    totalBytes: total,
    percent,
    speedBps: Number.isFinite(speedBps) && speedBps >= 0 ? speedBps : null,
    etaSeconds: Number.isFinite(etaSeconds) && etaSeconds >= 0 ? etaSeconds : null,
  }
}

function bytesAmount(value, unit) {
  const amount = Number.parseFloat(String(value).replaceAll(',', ''))
  if (!Number.isFinite(amount)) return undefined
  const normalized = String(unit ?? '').toLowerCase()
  const base = normalized.includes('i') ? 1024 : 1000
  if (normalized.startsWith('k')) return amount * base
  if (normalized.startsWith('m')) return amount * base ** 2
  if (normalized.startsWith('g')) return amount * base ** 3
  if (normalized.startsWith('t')) return amount * base ** 4
  return amount
}

function parseEtaValue(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value !== 'string' || value.trim() === '') return null
  const text = value.trim().toLowerCase().replace(/[)\]]+$/g, '')
  const clock = /^(\d+):(\d{2}):(\d{2})$/.exec(text)
  if (clock !== null) return Number(clock[1]) * 3600 + Number(clock[2]) * 60 + Number(clock[3])
  const short = /^(\d+):(\d{2})$/.exec(text)
  if (short !== null) return Number(short[1]) * 60 + Number(short[2])
  const simple = /^([\d.]+)\s*(s|sec|m|min|h|hour)?$/.exec(text)
  if (simple === null) return null
  const amount = Number(simple[1])
  const unit = simple[2] ?? 's'
  return amount * (unit.startsWith('h') ? 3600 : unit.startsWith('m') ? 60 : 1)
}

function normalizedProgress(picked, label = '') {
  let downloaded = Number.isFinite(picked.downloaded) ? picked.downloaded : null
  let total = Number.isFinite(picked.total) && picked.total > 0 ? picked.total : null
  let percent = Number.isFinite(picked.percent) && picked.percent >= 0 && picked.percent <= 100 ? picked.percent : null
  if (total === null && downloaded !== null && percent !== null && percent > 0) total = (downloaded * 100) / percent
  if (percent === null && total !== null && downloaded !== null) percent = Math.min(100, (downloaded / total) * 100)
  return {
    label: String(label ?? '').trim(),
    bytes: downloaded,
    totalBytes: total,
    percent,
    speedBps: Number.isFinite(picked.speed) ? picked.speed : null,
    etaSeconds: Number.isFinite(picked.eta) ? picked.eta : parseEtaValue(picked.eta),
  }
}

// Output shapes adapted from dsh-transfer-dock (MIT, see THIRD_PARTY_NOTICES.md).
const EXTRA_MATCHERS = [
  {
    // aria2c: [#1a2b3c 12MiB/45MiB(26%) CN:1 DL:1.2MiB ETA:30s]
    re: /\[#\w+\s+([\d.]+)\s*([KMGT]i?B)\/([\d.]+)\s*([KMGT]i?B)\((\d+)%\)(?:[^\]]*?DL:\s*([\d.]+)\s*([KMGT]i?B))?(?:[^\]]*?ETA:\s*(\S+))?/i,
    pick: m => ({
      downloaded: bytesAmount(m[1], m[2]), total: bytesAmount(m[3], m[4]), percent: Number(m[5]),
      speed: m[6] === undefined ? undefined : bytesAmount(m[6], m[7]), eta: m[8],
    }),
  },
  {
    // git: Receiving objects: 45% (1234/2740), 1.20 MiB | 2.30 MiB/s
    re: /Receiving objects:\s+(\d+)%\s*\((\d+)\/(\d+)\)(?:,\s*([\d.]+)\s*([KMGT]i?B))?(?:\s*\|\s*([\d.]+)\s*([KMGT]i?B)\/s)?/i,
    pick: m => ({
      percent: Number(m[1]), downloaded: m[4] === undefined ? undefined : bytesAmount(m[4], m[5]),
      speed: m[6] === undefined ? undefined : bytesAmount(m[6], m[7]),
    }),
  },
  {
    // docker pull: 45%|████   | 12.3MB/27MB
    re: /(\d+)%\|[^|]*\|\s*([\d.]+)\s*([KMGT]i?B)\/([\d.]+)\s*([KMGT]i?B)/i,
    pick: m => ({ percent: Number(m[1]), downloaded: bytesAmount(m[2], m[3]), total: bytesAmount(m[4], m[5]) }),
  },
  {
    // pip: 12.9/12.9 MB 491.0 kB/s eta 0:00:00
    re: /([\d.]+)\s*\/\s*([\d.]+)\s*([KMGT]?i?B)\s+([\d.]+)\s*([KMGT]?i?B)\/s(?:\s+eta\s+(\S+))?/i,
    pick: m => ({
      downloaded: bytesAmount(m[1], m[3]), total: bytesAmount(m[2], m[3]),
      speed: bytesAmount(m[4], m[5]), eta: m[6],
    }),
  },
  {
    // yt-dlp: [download]  45.0% of  12.34MiB at  1.20MiB/s ETA 00:10
    re: /\[download\]\s+([\d.]+)%\s+of\s+([\d.]+)\s*([KMGT]i?B)(?:\s+at\s+([\d.]+)\s*([KMGT]i?B)\/s)?(?:\s+ETA\s+(\S+))?/i,
    pick: m => {
      const percent = Number(m[1])
      const total = bytesAmount(m[2], m[3])
      return {
        percent, total, downloaded: total === undefined ? undefined : total * percent / 100,
        speed: m[4] === undefined ? undefined : bytesAmount(m[4], m[5]), eta: m[6],
      }
    },
  },
  {
    // wget: 0K .......... .......... 45% 1.2M 3s
    re: /(\d+)%\s+([\d.]+)\s*([KMGT])\s+([\d.]+s)$/i,
    pick: m => ({ percent: Number(m[1]), speed: bytesAmount(m[2], `${m[3]}B`), eta: m[4] }),
  },
  { re: /#+\s*([\d.]+)\s*%/, pick: m => ({ percent: Number(m[1]) }), generic: true },
  { re: /(\d{1,3}(?:\.\d)?)\s*%/, pick: m => ({ percent: Number(m[1]) }), generic: true },
]

function matchExtraProgress(line) {
  for (const matcher of EXTRA_MATCHERS) {
    const match = line.match(matcher.re)
    if (match === null) continue
    const picked = matcher.pick(match)
    const normalized = normalizedProgress(picked)
    if (normalized.percent !== null || normalized.bytes !== null || normalized.totalBytes !== null) {
      normalized.weak = matcher.generic === true
      return normalized
    }
  }
  return null
}

/**
 * Parse one human-readable progress line. Supported forms:
 *  - `name: 8.40 / 13.86 GiB (14.5 MiB/s, ETA 15 min)` (and the variant without ETA)
 *  - tqdm/Hugging Face: `model.safetensors: 45%|███ | 2.30G/5.00G [01:20<03:40, 17.2MB/s]`
 * Other output simply returns null; this is intentionally optimistic, never
 * a guess about an unrelated line.
 */
export function parseProgressLine(rawLine) {
  if (typeof rawLine !== 'string') return null
  const line = stripAnsi(rawLine).replace(/\u0000/g, '').trim()
  if (line === '') return null

  const named = /^(.+?):\s+(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)\s*([KMGTP]?i?B)\s*\(\s*(\d+(?:\.\d+)?)\s*([KMGTP]?i?B)\/s(?:\s*,\s*ETA\s+(\d+(?:\.\d+)?)\s*(s|sec|min|m|h|hour|小时|分钟|秒))?/i.exec(line)
  if (named !== null) {
    const factor = unitFactor(named[4])
    const rateFactor = unitFactor(named[6])
    return finishProgress(
      named[1],
      Number(named[2]) * factor,
      Number(named[3]) * factor,
      Number(named[5]) * rateFactor,
      named[7] === undefined ? null : Number(named[7]) * etaFactor(named[8]),
    )
  }

  const bar = /^(.*?)(\d+(?:\.\d+)?)%\|[^|]*\|\s*(\d+(?:\.\d+)?)\s*([KMGTP]?i?B?)\s*\/\s*(\d+(?:\.\d+)?)\s*([KMGTP]?i?B?)\s*\[([^\]]+)\]/i.exec(line)
  if (bar !== null) {
    const bytes = Number(bar[3]) * unitFactor(bar[4])
    const total = Number(bar[5]) * unitFactor(bar[6])
    const bracket = bar[7]
    const rate = /,\s*(\d+(?:\.\d+)?)\s*([KMGTP]?i?B?)\/s/i.exec(bracket)
    const eta = /<\s*(\d+):(\d{2})(?::(\d{2}))?/.exec(bracket)
    let label = bar[1].replace(/[:.\s]+$/g, '').trim()
    label = label.replace(/^Downloading\s+/i, '').trim()
    const speed = rate === null ? null : Number(rate[1]) * unitFactor(rate[2])
    const seconds = eta === null
      ? null
      : eta[3] === undefined
        ? Number(eta[1]) * 60 + Number(eta[2])
        : Number(eta[1]) * 3600 + Number(eta[2]) * 60 + Number(eta[3])
    return finishProgress(label, bytes, total, speed, seconds)
  }

  return null
}

function lastHintedTotal(text) {
  const re = /(?:Downloading|Download)[^\r\n]*?\(([\d.]+)\s*([KMGT]i?B)\)/gi
  let hinted
  for (const match of text.matchAll(re)) {
    const value = bytesAmount(match[1], match[2])
    if (Number.isFinite(value) && value > 0) hinted = value
  }
  return hinted
}

function mergeProgress(previous, next) {
  if (next === null) return previous
  if (previous === null) return next
  const merged = { ...next }
  if ((merged.totalBytes === null || merged.totalBytes === undefined) && Number.isFinite(previous.totalBytes) && previous.totalBytes > 0) {
    merged.totalBytes = previous.totalBytes
  }
  if ((merged.bytes === null || merged.bytes === undefined) && Number.isFinite(previous.bytes)) {
    merged.bytes = previous.bytes
  }
  if ((merged.label === null || merged.label === undefined || merged.label === '') && typeof previous.label === 'string' && previous.label !== '') {
    merged.label = previous.label
  }
  if (merged.percent === null && merged.totalBytes !== null && merged.bytes !== null && merged.totalBytes > 0) {
    merged.percent = Math.min(100, (merged.bytes / merged.totalBytes) * 100)
  }
  return merged
}

function urlsInText(text) {
  if (typeof text !== 'string' || text === '') return []
  const urls = []
  for (const match of text.matchAll(URL_IN_TEXT_RE)) {
    const url = match[0].replace(/[.,;:!?'"`)\]}>\\]+$/u, '')
    if (url !== '' && !urls.includes(url)) urls.push(url)
  }
  return urls
}

async function readFileTail(filePath, maxBytes) {
  if (typeof filePath !== 'string' || filePath === '') return ''
  let handle
  try {
    handle = await open(filePath, 'r')
    const details = await handle.stat()
    if (!details.isFile() || details.size <= 0) return ''
    const length = Math.min(maxBytes, details.size)
    const buffer = Buffer.alloc(length)
    await handle.read(buffer, 0, length, details.size - length)
    return buffer.toString('utf8')
  } catch {
    return ''
  } finally {
    await handle?.close().catch(() => {})
  }
}

/** Return the last parseable progress line from a job's retained output tail. */
export function parseProgressText(text) {
  if (typeof text !== 'string' || text === '') return null
  const clean = stripAnsi(text)
  const tail = clean.length > TAIL_CHARS ? clean.slice(-TAIL_CHARS) : clean
  const hintedTotal = lastHintedTotal(tail)
  const lines = tail.split(/\r\n|\r|\n/).filter(line => line.trim() !== '')
  let weakFallback = null
  let strongResult = null
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]
    if (LOCAL_PHASE_RE.test(line.trim())) continue
    const strong = parseProgressLine(line)
    const parsed = strong ?? matchExtraProgress(line)
    if (parsed === null) continue
    const result = { ...parsed, weak: strong === null && parsed.weak === true }
    if ((result.totalBytes === null || result.totalBytes === undefined) && Number.isFinite(hintedTotal) && hintedTotal > 0) {
      result.totalBytes = hintedTotal
    }
    if (result.speedBps === null || result.speedBps === undefined) {
      const speed = line.match(SPEED_LINE_RE)
      if (speed !== null) result.speedBps = bytesAmount(speed[1], speed[2]) ?? null
    }
    if (result.percent === null && result.totalBytes !== null && result.bytes !== null) {
      result.percent = Math.min(100, (result.bytes / result.totalBytes) * 100)
    }
    if (result.weak) {
      if (weakFallback === null) weakFallback = result
      continue
    }
    strongResult = result
    break
  }
  // A later progress line may omit the total that an earlier line already
  // printed. Keep walking backward until a total is recovered.
  if (strongResult !== null && (strongResult.totalBytes === null || strongResult.totalBytes === undefined)) {
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const line = lines[index]
      if (LOCAL_PHASE_RE.test(line.trim())) continue
      const strong = parseProgressLine(line)
      const parsed = strong ?? matchExtraProgress(line)
      if (parsed === null || parsed.weak === true) continue
      if (Number.isFinite(parsed.totalBytes) && parsed.totalBytes > 0) {
        strongResult = mergeProgress(parsed, strongResult)
        break
      }
    }
  }
  if (strongResult !== null) return strongResult
  if (weakFallback !== null) return weakFallback
  if (Number.isFinite(hintedTotal) && hintedTotal > 0) {
    return { label: '', bytes: null, totalBytes: hintedTotal, percent: null, speedBps: null, etaSeconds: null, weak: true }
  }
  return null
}

function mapJobStatus(status) {
  return JOB_STATUS[status] ?? 'running'
}

function isLiveStatus(status) {
  return ACTIVE_STATUS.has(status)
}

function fileNameOf(task) {
  return task.fileName ?? `后台任务 ${String(task.id).slice(-7)}`
}

function externalText(task) {
  const percent = task.percent === null || task.percent === undefined ? '' : ` · ${Number(task.percent).toFixed(2)}%`
  const size = task.totalBytes === null
    ? `${formatDisplayBytes(task.bytes)}`
    : `${formatDisplayBytes(task.bytes)} / ${formatDisplayBytes(task.totalBytes)}`
  const speed = task.status === 'running' && Number(task.speedBps) > 0
    ? ` · ${formatDisplayBytes(task.speedBps)}/s`
    : ''
  return `${task.id} [${task.status}] ${fileNameOf(task)} — 自动识别的 ${task.tool || task.externalKind} 后台任务${percent} · ${size}${speed}`
}

function formatDisplayBytes(bytes) {
  if (bytes === null || bytes === undefined || !Number.isFinite(Number(bytes))) return '—'
  const value = Number(bytes)
  if (value < 1024) return `${Math.round(value)} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let scaled = value / 1024
  let unit = 0
  while (scaled >= 1024 && unit < units.length - 1) { scaled /= 1024; unit += 1 }
  return `${scaled.toFixed(2)} ${units[unit]}`
}

/**
 * Sum bytes in in-progress download files below a workspace. This is a
 * sampling fallback for external jobs whose console progress is sparse (for
 * example a Python script that prints once every 30 seconds). Only known
 * partial-file naming conventions are counted; dependency/VCS trees are
 * skipped and traversal is bounded. The result is used for a per-second
 * throughput estimate, never as the authoritative completion byte count.
 */
export async function scanPartialFileBytes(workspace) {
  if (typeof workspace !== 'string' || workspace === '') return null
  const stack = [{ directory: workspace, depth: 0 }]
  let entries = 0
  let total = 0
  while (stack.length > 0 && entries < WORKSPACE_SCAN_MAX_ENTRIES) {
    const current = stack.pop()
    let children
    try {
      children = await readdir(current.directory, { withFileTypes: true })
    } catch {
      continue
    }
    for (const child of children) {
      entries += 1
      if (entries > WORKSPACE_SCAN_MAX_ENTRIES) break
      const fullPath = path.join(current.directory, child.name)
      if (child.isDirectory()) {
        if (current.depth < WORKSPACE_SCAN_MAX_DEPTH && !SKIPPED_DIRECTORIES.has(child.name)) {
          stack.push({ directory: fullPath, depth: current.depth + 1 })
        }
        continue
      }
      if (!child.isFile() || !PARTIAL_FILE_PATTERN.test(child.name)) continue
      try {
        const details = await stat(fullPath)
        if (details.isFile()) total += details.size
      } catch {
        // A part can be renamed/deleted between readdir and stat; the next
        // sample naturally reconciles it.
      }
    }
  }
  return total
}

/**
 * Observes non-plugin background jobs of one Session. Its readAt calls never
 * advance the model's job cursor. Every returned task is marked external and
 * carries only fields supported by the Downloads UI.
 */
export class ExternalJobObserver {
  constructor({ jobs, manager, getWorkspace }) {
    if (!jobs || typeof jobs.list !== 'function' || typeof jobs.readAt !== 'function' || typeof jobs.kill !== 'function') {
      throw new Error('ExternalJobObserver needs the DSH jobs registry')
    }
    this.jobs = jobs
    this.manager = manager
    this.getWorkspace = typeof getWorkspace === 'function' ? getWorkspace : undefined
    this.caches = new Map()
    this.workspaceCaches = new Map()
    this.transferCaches = new Map()
    this.probeCaches = new Map()
    this.dismissedFinished = new Map()
    this.sampler = new DiskSampler({ budgetMs: 220, depth: 3, maxEntries: 4000 })
  }

  _cacheFor(sessionId) {
    let cache = this.caches.get(sessionId)
    if (cache === undefined) {
      cache = new Map()
      this.caches.set(sessionId, cache)
    }
    return cache
  }

  _canObserve(job) {
    return job.kind !== 'download' && !this.manager.tasks.has(job.id)
  }

  _looksLikeDownload(job) {
    return DOWNLOAD_HINT.test(typeof job.label === 'string' ? job.label : '')
  }

  _detect(job, workspace) {
    try {
      return detectDownload(typeof job.label === 'string' ? job.label : '', workspace)
    } catch {
      return null
    }
  }

  _refresh(sessionId, job, cache) {
    let state = cache.get(job.id)
    if (state === undefined) {
      state = { next: 0, tail: '', parsed: null, hadProgress: false }
      cache.set(job.id, state)
    }
    try {
      const read = this.jobs.readAt(job.id, state.next, sessionId)
      if (read.lossy) state.tail = ''
      let fresh = ''
      for (const chunk of read.chunks) fresh += chunk.text
      if (fresh !== '') state.tail = (state.tail + fresh).slice(-TAIL_CHARS)
      state.next = typeof read.next === 'number' ? read.next : state.next
    } catch {
      // The job can vanish between list() and readAt() (owner disposal); the
      // cached tail remains the best projection for this poll.
    }
    const parsed = parseProgressText(state.tail)
    if (parsed !== null) {
      if (parsed.weak === true) {
        // A bare "44%" can be a server/model-loading message, not a download.
        // Keep it only as a display fallback for a job that is already known
        // to be a download from its command or a specific progress format.
        if (state.parsed === null) state.parsed = parsed
        else state.parsed = mergeProgress(parsed, state.parsed)
      } else {
        state.parsed = mergeProgress(state.parsed, parsed)
        state.hadProgress = true
      }
    }
    return state
  }

  async _recoverSpill(job, state) {
    if (state.parsed !== null && Number.isFinite(state.parsed.totalBytes) && state.parsed.totalBytes > 0) return state
    const paths = Array.isArray(job.output?.spillPaths) ? job.output.spillPaths : []
    if (paths.length === 0) return state
    let text = ''
    for (const spillPath of paths) text += await readFileTail(spillPath, TAIL_CHARS)
    const parsed = parseProgressText(text)
    if (parsed === null) return state
    if (parsed.weak === true) {
      if (state.parsed === null) state.parsed = parsed
      else state.parsed = mergeProgress(parsed, state.parsed)
    } else {
      state.parsed = mergeProgress(parsed, state.parsed)
      state.hadProgress = true
    }
    return state
  }

  _probeTotal(job) {
    const id = String(job.id)
    let cache = this.probeCaches.get(id)
    const urls = urlsInText(typeof job.label === 'string' ? job.label : '')
    if (urls.length !== 1) return cache?.total ?? null
    if (cache === undefined || cache.url !== urls[0]) {
      cache = { url: urls[0], total: null }
      this.probeCaches.set(id, cache)
      void probeContentLength(urls[0]).then((total) => {
        if (total !== undefined && this.probeCaches.get(id) === cache) cache.total = total
      }).catch(() => {})
    }
    return cache.total
  }

  async _fileTargetBytes(targets, startedAt) {
    if (!Array.isArray(targets) || targets.length === 0) return 0
    let total = 0
    for (const target of targets) {
      try {
        const details = await stat(target)
        if (!details.isFile()) continue
        if (Number.isFinite(startedAt) && details.mtimeMs + 1500 < startedAt) continue
        total += details.size
      } catch {
        // The download target may not exist yet, or may be renamed at completion.
      }
    }
    return total
  }

  _snapshot(sessionId, job, state, now, detected = null) {
    const status = mapJobStatus(job.status)
    const parsed = state.parsed
    const live = isLiveStatus(status)
    let bytes = Number.isFinite(parsed?.bytes) ? parsed.bytes : 0
    let totalBytes = Number.isFinite(parsed?.totalBytes) ? parsed.totalBytes : null
    let percent = Number.isFinite(parsed?.percent) ? parsed.percent : null
    if (status === 'completed' && parsed !== null) {
      if (totalBytes !== null) bytes = totalBytes
      percent = 100
    }
    const speedBps = live ? (Number.isFinite(parsed?.speedBps) ? parsed.speedBps : null) : 0
    const etaSeconds = live ? (Number.isFinite(parsed?.etaSeconds) ? parsed.etaSeconds : null) : null
    return {
      id: String(job.id),
      jobId: String(job.id),
      sessionId,
      fileName: parsed?.label || detected?.fileName || null,
      tool: detected?.tool ?? job.kind,
      path: null,
      partPath: null,
      host: null,
      external: true,
      externalKind: job.kind,
      status,
      bytes,
      totalBytes,
      percent,
      speedBps,
      etaSeconds,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt ?? null,
      updatedAt: now,
      error: status === 'failed' ? (job.detail ?? null) : null,
    }
  }

  async _pollWorkspace(sessionId, candidateId, now) {
    if (this.getWorkspace === undefined) return null
    let cache = this.workspaceCaches.get(sessionId)
    if (cache === undefined || cache.candidateId !== candidateId) {
      cache = { candidateId, scanAt: 0, samples: [], speedBps: null, everChanged: false, total: 0 }
      this.workspaceCaches.set(sessionId, cache)
    }
    if (cache.scanAt !== 0 && now - cache.scanAt < WORKSPACE_SCAN_INTERVAL_MS) return cache
    let workspace
    try { workspace = await this.getWorkspace(sessionId) } catch { return null }
    if (typeof workspace !== 'string' || workspace === '') return null
    let total
    try { total = await scanPartialFileBytes(workspace) } catch { return null }
    if (total === null) return null
    cache.scanAt = now
    const samples = cache.samples
    if (samples.length === 0) {
      samples.push({ t: now, bytes: total })
      cache.total = total
      return cache
    }
    const last = samples[samples.length - 1]
    if (total < last.bytes) {
      cache.samples = [{ t: now, bytes: total }]
      cache.speedBps = null
      cache.total = total
      return cache
    }
    if (total > last.bytes) cache.everChanged = true
    if (now - last.t >= 250) samples.push({ t: now, bytes: total })
    else last.bytes = total
    cache.total = total
    while (samples.length > 2 && samples[1].t <= now - SPEED_AVERAGE_WINDOW_MS) samples.shift()
    if (samples.length >= 2) {
      const first = samples[0]
      const newest = samples[samples.length - 1]
      const previous = samples[samples.length - 2]
      const average = Math.max(0, (newest.bytes - first.bytes) / ((newest.t - first.t) / 1000))
      const instant = Math.max(0, (newest.bytes - previous.bytes) / ((newest.t - previous.t) / 1000))
      cache.speedBps = Math.round(average * SPEED_AVERAGE_WEIGHT + instant * SPEED_INSTANT_WEIGHT)
    }
    return cache
  }

  async _pollDetectedWorkspace(sessionId, candidateId, now, detected, startedAt) {
    let cache = this.transferCaches.get(sessionId)
    if (cache === undefined || cache.candidateId !== candidateId) {
      cache = {
        candidateId,
        tool: detected.tool,
        targets: detected.targets,
        urls: detected.urls,
        startedAt,
        primed: false,
        targetBaseline: 0,
        tempBaseline: 0,
        samples: [],
        speedBps: null,
        bytes: 0,
        totalHint: null,
        everChanged: false,
        scanAt: 0,
      }
      this.transferCaches.set(sessionId, cache)
      if (detected.urls.length === 1) {
        const url = detected.urls[0]
        void probeContentLength(url).then((total) => {
          if (total !== undefined && this.transferCaches.get(sessionId) === cache) cache.totalHint = total
        }).catch(() => {})
      }
    }
    if (cache.scanAt !== 0 && now - cache.scanAt < WORKSPACE_SCAN_INTERVAL_MS) return cache
    let measurement
    try {
      measurement = await this.sampler.measure({
        tool: cache.tool,
        targets: cache.targets,
        startedAt: now,
      })
    } catch {
      return cache
    }
    cache.scanAt = now
    const fileBytes = await this._fileTargetBytes(cache.targets, cache.startedAt)
    if (!cache.primed) {
      cache.primed = true
      cache.targetBaseline = measurement.targetBytes
      cache.tempBaseline = measurement.tempBytes
      cache.bytes = fileBytes
      cache.everChanged = fileBytes > 0
      cache.samples = [{ t: now, bytes: fileBytes }]
      return cache
    }
    const targetDelta = Math.max(0, measurement.targetBytes - cache.targetBaseline)
    const tempDelta = Math.max(0, measurement.tempBytes - cache.tempBaseline)
    const bytes = Math.max(targetDelta, tempDelta, fileBytes)
    if (bytes > cache.bytes) {
      cache.bytes = bytes
      cache.everChanged = true
    }
    const samples = cache.samples
    samples.push({ t: now, bytes: cache.bytes })
    while (samples.length > 2 && samples[1].t <= now - SPEED_AVERAGE_WINDOW_MS) samples.shift()
    if (samples.length >= 2) {
      const first = samples[0]
      const newest = samples[samples.length - 1]
      const previous = samples[samples.length - 2]
      const average = Math.max(0, (newest.bytes - first.bytes) / Math.max(0.001, (newest.t - first.t) / 1000))
      const instant = Math.max(0, (newest.bytes - previous.bytes) / Math.max(0.001, (newest.t - previous.t) / 1000))
      cache.speedBps = Math.round(average * SPEED_AVERAGE_WEIGHT + instant * SPEED_INSTANT_WEIGHT)
    }
    return cache
  }

  /** Active generic jobs plus recently finished ones whose output yielded progress. */
  async list(sessionId) {
    const now = Date.now()
    const cache = this._cacheFor(sessionId)
    const seen = new Set()
    const rows = []
    const activeCandidates = []
    const previousTransfer = this.transferCaches.get(sessionId)
    for (const job of this.jobs.list(sessionId)) {
      if (!this._canObserve(job)) continue
      seen.add(job.id)
      const active = job.status === 'running' || job.status === 'stopping'
      const recent = job.finishedAt !== undefined && now - job.finishedAt <= RECENT_SETTLED_MS
      if (!active && !recent) continue
      const state = this._refresh(sessionId, job, cache)
      await this._recoverSpill(job, state)
      const recentlyTracked = previousTransfer !== undefined
        && previousTransfer.candidateId === String(job.id)
        && previousTransfer.everChanged
      if (!active && !state.hadProgress && !recentlyTracked) continue
      // A long-running unrelated process (for example a local model server)
      // has no progress output and a command line that does not mention a
      // download tool. Only show active generic jobs when one of those two
      // signals exists; printing a recognizable progress line is enough even
      // when a custom script filename has no download keyword.
      const detected = this._detect(job)
      if (active && !state.hadProgress && detected === null && !this._looksLikeDownload(job)) continue
      const task = this._snapshot(sessionId, job, state, now, detected)
      if (task.totalBytes === null) {
        const probed = this._probeTotal(job)
        if (probed !== null) task.totalBytes = probed
      }
      rows.push(task)
      if (isLiveStatus(task.status)) activeCandidates.push({ task, job, detected })
    }
    for (const id of [...cache.keys()]) if (!seen.has(id)) cache.delete(id)
    for (const id of [...this.probeCaches.keys()]) if (!seen.has(id)) this.probeCaches.delete(id)
    if (activeCandidates.length === 1) {
      const candidate = activeCandidates[0]
      let workspace
      if (this.getWorkspace !== undefined) {
        try { workspace = await this.getWorkspace(sessionId) } catch { workspace = undefined }
      }
      const detected = workspace !== undefined ? this._detect(candidate.job, workspace) : candidate.detected
      if (detected !== null && workspace !== undefined) {
        const sample = await this._pollDetectedWorkspace(sessionId, candidate.task.id, now, detected, candidate.job.startedAt)
        if (sample !== null) {
          const task = candidate.task
          if (sample.bytes > task.bytes) task.bytes = sample.bytes
          if (task.totalBytes === null && sample.totalHint !== null) task.totalBytes = sample.totalHint
          if (task.totalBytes === null) {
            const probed = this._probeTotal(candidate.job)
            if (probed !== null) task.totalBytes = probed
          }
          if (task.percent === null && task.totalBytes !== null && task.totalBytes > 0) {
            task.percent = Math.min(100, (task.bytes / task.totalBytes) * 100)
          }
          if (task.status === 'running' && sample.everChanged && sample.speedBps !== null) {
            task.speedBps = sample.speedBps
          }
          if (task.status === 'running' && task.speedBps !== null && task.totalBytes !== null && task.speedBps > 0) {
            task.etaSeconds = Math.max(0, (task.totalBytes - task.bytes) / task.speedBps)
          }
          task.updatedAt = now
        }
        this.workspaceCaches.delete(sessionId)
      } else {
        this.transferCaches.delete(sessionId)
        const fileSample = await this._pollWorkspace(sessionId, candidate.task.id, now)
        if (fileSample !== null) {
          if (fileSample.total > candidate.task.bytes) candidate.task.bytes = fileSample.total
          if (candidate.task.totalBytes === null) {
            const probed = this._probeTotal(candidate.job)
            if (probed !== null) candidate.task.totalBytes = probed
          }
          if (candidate.task.percent === null && candidate.task.totalBytes !== null && candidate.task.totalBytes > 0) {
            candidate.task.percent = Math.min(100, (candidate.task.bytes / candidate.task.totalBytes) * 100)
          }
          if (fileSample.everChanged && fileSample.speedBps !== null) {
            candidate.task.speedBps = fileSample.speedBps
            candidate.task.etaSeconds = candidate.task.totalBytes !== null && candidate.task.speedBps > 0
              ? Math.max(0, (candidate.task.totalBytes - candidate.task.bytes) / candidate.task.speedBps)
              : null
          }
          candidate.task.updatedAt = now
        }
      }
    } else if (activeCandidates.length === 0 && previousTransfer !== undefined && previousTransfer.everChanged) {
      // Keep the last disk-sampled bytes for a just-settled detected task.
      // Its output may never have contained byte counts (silent curl/pip).
      this.workspaceCaches.delete(sessionId)
      const finishedTask = rows.find(row => row.id === previousTransfer.candidateId)
      if (finishedTask !== undefined) {
        finishedTask.bytes = Math.max(finishedTask.bytes, previousTransfer.bytes)
        if (finishedTask.totalBytes === null && previousTransfer.totalHint !== null) finishedTask.totalBytes = previousTransfer.totalHint
        if (finishedTask.totalBytes !== null && finishedTask.totalBytes > 0) {
          if (finishedTask.status === 'completed') {
            finishedTask.bytes = Math.max(finishedTask.bytes, finishedTask.totalBytes)
            finishedTask.percent = 100
          } else if (finishedTask.percent === null) {
            finishedTask.percent = Math.min(100, (finishedTask.bytes / finishedTask.totalBytes) * 100)
          }
        }
        finishedTask.speedBps = 0
        finishedTask.etaSeconds = null
      } else {
        this.transferCaches.delete(sessionId)
      }
    } else {
      this.workspaceCaches.delete(sessionId)
      this.transferCaches.delete(sessionId)
    }
    const dismissed = this.dismissedFinished.get(sessionId)
    const visibleRows = rows.filter(row => {
      if (isLiveStatus(row.status)) return true
      if (dismissed?.has(row.id)) return false
      return row.bytes > 0 || row.totalBytes !== null
    })
    visibleRows.sort((a, b) => {
      const rank = Number(isLiveStatus(b.status)) - Number(isLiveStatus(a.status))
      return rank !== 0 ? rank : b.startedAt - a.startedAt
    })
    return visibleRows
  }

  /** Snapshot one generic job that the panel can see, or null for a plugin task / unavailable job. */
  async snapshot(sessionId, jobId) {
    const rows = await this.list(sessionId)
    return rows.find(row => row.id === String(jobId)) ?? null
  }

  /** Hide already-settled observed jobs from the panel. The DSH job registry is not modified. */
  dismissFinished(sessionId) {
    let dismissed = this.dismissedFinished.get(sessionId)
    if (dismissed === undefined) {
      dismissed = new Set()
      this.dismissedFinished.set(sessionId, dismissed)
    }
    let removed = 0
    for (const job of this.jobs.list(sessionId)) {
      if (this._canObserve(job) && !(job.status === 'running' || job.status === 'stopping')) {
        dismissed.add(String(job.id))
        this._cacheFor(sessionId).delete(job.id)
        removed += 1
      }
    }
    this.workspaceCaches.delete(sessionId)
    this.transferCaches.delete(sessionId)
    return removed
  }

  /** Ask DSH to cancel one generic job, just like the built-in Background jobs stop control. */
  async cancel(sessionId, jobId) {
    const job = this.jobs.list(sessionId).find(candidate => String(candidate.id) === String(jobId))
    if (job === undefined || !this._canObserve(job)) return null
    const outcome = this.jobs.kill(job.id, sessionId, 'cancelled by the user in the Downloads panel')
    const after = this.jobs.list(sessionId).find(candidate => String(candidate.id) === String(jobId)) ?? job
    const state = this._refresh(sessionId, after, this._cacheFor(sessionId))
    return { outcome, task: this._snapshot(sessionId, after, state, Date.now()) }
  }
}

/** One-line summary used by the tool for an observed generic job. */
export function describeExternalTask(task) {
  return externalText(task)
}

export { isLiveStatus as isLiveExternalStatus }
