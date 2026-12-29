/**
 * Host half of the DSH Download manager.
 *
 * It owns one DownloadManager over the shared `ctx.jobs` registry, registers
 * the model-facing `download_manager` tool, and exposes a small authenticated
 * same-origin JSON API for the right-sidebar panel. Starting a download is
 * therefore a normal DSH background job: job_list/job_output/job_kill and the
 * Background jobs section see it, settlement still notifies the owning Agent,
 * and the Session id fences every read and control operation.
 */
import path from 'node:path'
import {
  DownloadManager,
  fileNameFromUrl,
  formatBytes,
  isActiveStatus,
  progressLine,
} from './lib/download-manager.js'
import { ExternalJobObserver, describeExternalTask } from './lib/external-jobs.js'

export const inject = ['tools', 'jobs', 'webServer']

const STATE_ROUTE = '/api/download-manager/state'
const ACTION_ROUTE = '/api/download-manager/action'
const MAX_ACTION_BODY_BYTES = 16 * 1024

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

function sendJson(response, status, value) {
  const body = JSON.stringify(value)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  response.end(body)
}

async function readJsonRequestBody(request) {
  const chunks = []
  let bytes = 0
  for await (const chunk of request) {
    bytes += chunk.length
    if (bytes > MAX_ACTION_BODY_BYTES) {
      const error = new Error('Request body is too large.')
      error.code = 'BODY_TOO_LARGE'
      throw error
    }
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

function comparePath(value) {
  return process.platform === 'win32' ? value.toLowerCase() : value
}

function directoryInsideWorkspace(root, requested) {
  const base = path.resolve(root)
  const raw = typeof requested === 'string' ? requested.trim() : ''
  const target = raw === ''
    ? path.join(base, 'downloads')
    : path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(base, raw)
  const relative = path.relative(comparePath(base), comparePath(target))
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error('directory 必须留在当前会话的工作区内。省略时保存到工作区的 downloads 子目录。')
  }
  return target
}

function stateText(task) {
  const name = task.fileName ?? '正在获取文件名'
  return `${task.id} [${task.status}] ${name} — ${progressLine(task)}${task.error ? ` · ${task.error}` : ''}`
}

function externalResult(action, task, extra = {}) {
  const heading = action === 'cancel'
    ? '已请求取消自动识别的后台任务'
    : '后台任务进度（自动识别）'
  const note = action === 'status'
    ? '\n这是从普通 DSH 后台任务的输出中解析出的进度，只能查看或取消；暂停、继续需要任务本身提供控制能力。'
    : ''
  return { text: `${heading}\n${describeExternalTask(task)}${note}`, task, external: true, ...extra }
}

function sortTaskRows(rows) {
  return [...rows].sort((a, b) => {
    const unfinished = Number(isActiveStatus(b.status)) - Number(isActiveStatus(a.status))
    return unfinished !== 0 ? unfinished : b.startedAt - a.startedAt
  })
}

function buildResult(action, task, extra = {}, startDirectory) {
  const heading = {
    start: `已开始后台下载：${task.fileName ?? task.host}`,
    status: '下载状态',
    pause: '暂停请求已提交',
    resume: '已请求继续下载',
    cancel: '已请求取消下载',
  }[action]
  const lines = [heading, stateText(task)]
  if (action === 'start') {
    lines.push(`任务 ID：${task.id}`)
    lines.push(task.path === null ? `保存目录：${startDirectory ?? '当前会话工作区的 downloads 目录'}` : `保存路径：${task.path}`)
    lines.push('右侧栏的「下载」面板会自动打开并实时更新；也可以用 job_output 等待完成，或 download_manager 的 status/pause/resume/cancel 操作。')
  } else if (action === 'resume') {
    lines.push('继续下载会尽量使用 HTTP Range 从本地已有字节处接续。')
  }
  return { text: lines.join('\n'), task, ...extra }
}

function listText(tasks) {
  if (tasks.length === 0) return '当前会话没有正在跟踪的下载任务。'
  return tasks.map(task => task.external ? describeExternalTask(task) : stateText(task)).join('\n')
}

/**
 * Host plugin entry.
 * @param {import('@deepseek-ai/cordis').Context} ctx
 */
export function apply(ctx) {
  // 0.4 refuses jobs.start until a controller serves the owner. dsh-tool-jobs
  // attaches one for the model tools, but a custom preset can omit that row;
  // attaching here keeps download_manager start usable either way. A second
  // controller is independent and only widens admission.
  ctx.effect(() => ctx.jobs.attachController('download-manager'), 'download-manager: job controller')

  const manager = new DownloadManager({ jobs: ctx.jobs })

  const workspaceOf = (sessionId, agent) => {
    const workingDirectory = ctx.get('workingDirectory')
    const liveAgent = agent ?? ctx.get('agents')?.get(sessionId)
    if (!workingDirectory || !liveAgent?.session) {
      throw new Error('无法确定当前会话的工作区，因而不能安全地选择下载目录。')
    }
    return workingDirectory.get(liveAgent.session)
  }

  const observer = new ExternalJobObserver({
    jobs: ctx.jobs,
    manager,
    getWorkspace: (sessionId) => {
      try {
        const agent = ctx.get('agents')?.get(sessionId)
        return agent?.session ? workspaceOf(sessionId, agent) : undefined
      } catch {
        return undefined
      }
    },
  })

  const resolveDownloadFolder = (sessionId, agent, requested) => {
    const root = workspaceOf(sessionId, agent)
    if (typeof root !== 'string' || root === '') throw new Error('当前会话没有可用的工作区目录。')
    return directoryInsideWorkspace(root, requested)
  }

  const handleTool = async (args, exec) => {
    const sessionId = exec.agent?.id
    if (typeof sessionId !== 'string' || sessionId === '') {
      throw new Error('download_manager 只能由拥有 Session 的 Agent 调用。')
    }
    const action = args?.action
    const allowedActions = new Set(['start', 'list', 'status', 'pause', 'resume', 'cancel'])
    if (!allowedActions.has(action)) {
      throw new Error('action 必须是 start、list、status、pause、resume、cancel 之一。')
    }

    if (action === 'start') {
      if (typeof args.url !== 'string' || args.url.trim() === '') throw new Error('start 需要 url（完整的 http:// 或 https:// 地址）。')
      if (args.file_name !== undefined && typeof args.file_name !== 'string') throw new Error('file_name 必须是字符串。')
      if (args.directory !== undefined && typeof args.directory !== 'string') throw new Error('directory 必须是字符串。')
      if (args.overwrite !== undefined && typeof args.overwrite !== 'boolean') throw new Error('overwrite 必须是布尔值。')
      const directory = resolveDownloadFolder(sessionId, exec.agent, args.directory)
      const task = await manager.start({
        sessionId,
        url: args.url,
        directory,
        fileName: args.file_name,
        overwrite: args.overwrite === true,
        toolCall: { callId: exec.callId, rootCallId: exec.rootCallId ?? exec.callId },
      })
      return buildResult('start', task, {}, directory)
    }

    if (action === 'list') {
      const tasks = sortTaskRows([...manager.list(sessionId), ...(await observer.list(sessionId))])
      return { text: listText(tasks), tasks }
    }

    const id = typeof args.job_id === 'string' && args.job_id.trim() !== '' ? args.job_id.trim() : undefined
    if (id === undefined) throw new Error(`${action} 需要 job_id（download_manager start 返回的任务 ID）。`)

    const managed = manager.tasks.get(id)
    const isManaged = managed?.sessionId === sessionId

    if (action === 'status') {
      if (isManaged) return buildResult(action, manager.status(sessionId, id))
      const external = await observer.snapshot(sessionId, id)
      return external === null
        ? buildResult(action, manager.status(sessionId, id))
        : externalResult('status', external)
    }
    if (action === 'pause' || action === 'resume') {
      if (!isManaged) {
        const external = await observer.snapshot(sessionId, id)
        if (external !== null) {
          throw new Error('这是从普通 DSH 后台任务输出自动识别的任务，只能查看或取消，不能由 download_manager 暂停或继续。')
        }
      }
      return buildResult(action, action === 'pause' ? manager.pause(sessionId, id) : manager.resume(sessionId, id))
    }
    if (!isManaged) {
      const external = await observer.cancel(sessionId, id)
      if (external !== null) return externalResult('cancel', external.task, { outcome: external.outcome })
    }
    const cancelled = manager.cancel(sessionId, id, 'cancelled by the Agent through download_manager')
    return buildResult('cancel', cancelled.task, { outcome: cancelled.outcome })
  }

  ctx.effect(() => ctx.tools.register({
    name: 'download_manager',
    host: 'independent',
    description: 'Start and manage background HTTP(S) downloads launched through DSH. start registers a real DSH background job and returns its job_id immediately; list/status read progress and speed; pause/resume preserve a .part file and try HTTP Range continuation; cancel stops the task. list/status also observe any DSH background job kind (not only pwsh) whose command/output looks like a download or yields recognizable progress lines; those auto-detected jobs are view/cancel only, and sparse-log jobs use partial-file growth for per-second speed. Prefer this tool instead of curl/wget pipelines for the user\'s Downloads panel. Files are saved inside the current Session workspace (default: its downloads folder). Progress size comes from Content-Length or Content-Range when available; displayed speed is a 60/40 blend of the 3-second average and a recent short-window instant rate.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['start', 'list', 'status', 'pause', 'resume', 'cancel'],
          description: 'start a URL download, list this Session\'s managed downloads, read one status, or control a task.',
        },
        url: {
          type: 'string',
          description: 'For start: the full http:// or https:// URL to download. Other schemes are rejected.',
        },
        directory: {
          type: 'string',
          description: 'For start: destination directory. Relative paths resolve inside the current Session workspace; absolute paths must also stay inside it. Defaults to <workspace>/downloads.',
        },
        file_name: {
          type: 'string',
          description: 'For start: optional safe output filename. If omitted, the Content-Disposition filename or URL basename is used.',
        },
        overwrite: {
          type: 'boolean',
          description: 'For start: replace an existing file at the chosen name. Defaults to false, which picks the next available "name (n)" instead.',
        },
        job_id: {
          type: 'string',
          description: 'For status, pause, resume, and cancel: the job_id returned by start (also visible as a DSH background job id).',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: typeof value?.text === 'string' ? value.text : JSON.stringify(value) }],
    },
    isConcurrencySafe: args => args?.action === 'list' || args?.action === 'status',
    presentCall: (args) => {
      if (args?.action === 'start') {
        let host = ''
        try { host = new URL(args.url).hostname } catch { /* input validation explains a malformed URL */ }
        const fileName = typeof args.file_name === 'string' && args.file_name !== '' ? args.file_name : fileNameFromUrl(args.url)
        return { card: 'generic', title: `开始后台下载${host ? ` · ${host}` : ''}${fileName ? ` · ${fileName}` : ''}`, kind: 'fetch', rawInput: args }
      }
      const titles = {
        list: '查看下载任务',
        status: '查看下载进度',
        pause: '暂停下载',
        resume: '继续下载',
        cancel: '取消下载',
      }
      return { card: 'generic', title: titles[args?.action] ?? '下载管理', kind: args?.action === 'status' || args?.action === 'list' ? 'read' : 'execute', rawInput: args }
    },
    async execute(args, exec) {
      try {
        return await handleTool(args, exec)
      } catch (error) {
        // A plain Error is already rendered by the tool pipeline; keep the
        // original explanatory message instead of wrapping it in diagnostics.
        throw error instanceof Error ? error : new Error(errorText(error))
      }
    },
  }), 'download-manager: download_manager tool')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: STATE_ROUTE,
    auth: 'required',
    resource: async (request) => {
      if (request.method !== 'GET') {
        return jsonResponse({ ok: false, error: 'Use GET for download state.' }, 405)
      }
      const sessionId = new URL(request.url).searchParams.get('sessionId') ?? ''
      if (sessionId === '' || sessionId.length > 512) return jsonResponse({ ok: false, error: 'A valid sessionId query is required.' }, 400)
      try {
      const tasks = sortTaskRows([...manager.list(sessionId), ...(await observer.list(sessionId))])
        return jsonResponse({ ok: true, tasks, now: Date.now() })
      } catch (error) {
        return jsonResponse({ ok: false, error: errorText(error) }, 500)
      }
    },
  }), 'download-manager: state route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ACTION_ROUTE,
    auth: 'required',
    handler: async (request, response) => {
      // WebResourceRoute serves GET/HEAD only (DSH returns 405 for a POST to a
      // resource), so a state-changing UI action uses the regular WebRoute seat.
      if (request.method !== 'POST') {
        sendJson(response, 405, { ok: false, error: 'Use POST for download actions.' })
        return
      }
      const contentType = typeof request.headers['content-type'] === 'string' ? request.headers['content-type'] : ''
      if (!contentType.toLowerCase().startsWith('application/json')) {
        sendJson(response, 415, { ok: false, error: 'Content-Type must be application/json.' })
        return
      }
      let body
      try {
        body = await readJsonRequestBody(request)
      } catch (error) {
        const tooLarge = error?.code === 'BODY_TOO_LARGE'
        if (tooLarge) request.resume()
        sendJson(response, tooLarge ? 413 : 400, {
          ok: false,
          error: tooLarge ? 'Request body is too large.' : 'Invalid JSON body.',
        })
        return
      }
      const sessionId = typeof body?.sessionId === 'string' ? body.sessionId : ''
      const action = body?.action
      if (sessionId === '' || sessionId.length > 512) {
        sendJson(response, 400, { ok: false, error: 'sessionId and action are required.' })
        return
      }
      if (action === 'clear-finished') {
        try {
          manager.clearFinished(sessionId)
          observer.dismissFinished(sessionId)
          sendJson(response, 200, { ok: true })
        } catch (error) {
          sendJson(response, 500, { ok: false, error: errorText(error) })
        }
        return
      }
      const jobId = typeof body?.jobId === 'string' ? body.jobId : ''
      if (jobId === '' || jobId.length > 512) {
        sendJson(response, 400, { ok: false, error: 'jobId is required for this action.' })
        return
      }
      if (!['pause', 'resume', 'cancel'].includes(action)) {
        sendJson(response, 400, { ok: false, error: 'UI actions are pause, resume, cancel, and clear-finished.' })
        return
      }
      try {
        const managed = manager.tasks.get(jobId)
        const isManaged = managed?.sessionId === sessionId
        if (action === 'pause' || action === 'resume') {
          if (!isManaged && await observer.snapshot(sessionId, jobId) !== null) {
            sendJson(response, 409, {
              ok: false,
              error: '这个任务是从 DSH 后台任务输出自动识别的，只能查看或取消，不能在下载管理器里暂停或继续。',
            })
            return
          }
          const task = action === 'pause'
            ? manager.pause(sessionId, jobId)
            : manager.resume(sessionId, jobId)
          sendJson(response, 200, { ok: true, task })
          return
        }
        if (!isManaged) {
          const external = await observer.cancel(sessionId, jobId)
          if (external !== null) {
            sendJson(response, 200, { ok: true, outcome: external.outcome, task: external.task })
            return
          }
        }
        const result = manager.cancel(sessionId, jobId, 'cancelled by the user in the Downloads panel')
        sendJson(response, 200, { ok: true, task: result.task, outcome: result.outcome })
      } catch (error) {
        const message = errorText(error)
        const status = message.startsWith('找不到下载任务') ? 404 : 409
        sendJson(response, status, { ok: false, error: message })
      }
    },
  }), 'download-manager: action route')

  ctx.effect(() => () => {
    manager.dispose()
    observer.caches.clear()
    observer.workspaceCaches.clear()
    observer.transferCaches.clear()
    observer.dismissedFinished.clear()
  }, 'download-manager: cancel downloads on unload')
}
