window.__ModuleLoader__.load({
  id: 'dsh-download-manager',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useRef, useState } = React

    const NS = 'downloadManager'
    const TAB_ID = 'dsh-download-manager/tab'
    const TAB_KIND = 'downloads'
    const STATE_URL = '/api/download-manager/state'
    const ACTION_URL = '/api/download-manager/action'

    const zh = {
      'panel.title': '下载',
      'panel.subtitle': '由 DSH 后台任务托管',
      'summary.active': '未完成任务',
      'summary.activeValue': '{count} 个',
      'summary.speed': '总下载速度',
      'summary.finished': '已完成 {count} 个 · 共 {bytes}',
      'section.active': '进行中',
      'section.finished': '已结束',
      'history.clear': '清除已结束',
      'history.clearing': '清理中…',
      'history.truncated': '仅显示最近 12 条记录（共 {count} 条）',
      'empty.title': '还没有下载任务',
      'empty.body': '在对话里让 DeepSeek 帮你开始一个 HTTP(S) 下载。任务开始后，这里会自动打开，并实时显示进度和速度。',
      'empty.hint': '例如：帮我下载 https://example.com/file.zip 到 downloads',
      'loading': '正在读取下载任务…',
      'refresh.error': '无法读取下载任务：{error}',
      'common.retry': '重试',
      'common.dismiss': '关闭',
      'task.unnamed': '正在获取文件名…',
      'task.unknownSize': '未知大小',
      'task.size': '{bytes} / {total}',
      'task.percent': '{percent}%',
      'task.source': '{host}',
      'task.eta': '剩余 {eta}',
      'task.elapsed': '已用 {duration}',
      'task.completedMeta': '{size} · 用时 {duration}',
      'task.cancelledMeta': '已下载 {bytes}',
      'task.jobId': '任务 {id}',
      'task.pathLabel': '保存路径',
      'task.partPathLabel': '临时文件',
      'task.external.untitled': '后台任务 {id}',
      'task.external.byline': '自动识别 · {kind}',
      'task.external.waiting': '等待任务输出进度…',
      'task.external.speedUnknown': '速度未提供',
      'time.ltSecond': '< 1 秒',
      'time.seconds': '{s} 秒',
      'time.minutes': '{m} 分 {s} 秒',
      'time.hours': '{h} 小时 {m} 分',
      'time.ms': '{n} 毫秒',
      'announce.change': '{name}：{status}',
      'announce.sep': '；',
      'progress.aria': '{name} 的下载进度',
      'status.connecting': '准备中',
      'status.running': '下载中',
      'status.paused': '已暂停',
      'status.cancelling': '正在取消',
      'status.completed': '已完成',
      'status.cancelled': '已取消',
      'status.failed': '下载失败',
      'action.pause': '暂停',
      'action.resume': '继续',
      'action.stop': '取消',
      'action.confirmStop': '确认取消',
      'action.cancelling': '正在取消…',
      'action.busy': '处理中…',
      'action.error': '操作失败：{error}',
      'footer.note': '速度是近 3 秒平均（权重 60%）与最近短窗口瞬时速度（权重 40%）的加权值；自动识别任务在日志更新较慢时，会用临时下载文件的增长估算每秒速度。总大小未知时显示不确定进度。任务和实时状态只在当前 DSH 进程内有效，完全退出 DSH 会中断进行中的任务。暂停、取消或失败后都会保留 .part 临时文件，继续下载会尝试使用 HTTP Range 续传。已结束记录默认 15 分钟后自动从面板清理，也可以点「清除已结束」立即清理；清理只删除面板记录，不会删除磁盘上的完整文件或 .part 文件。',
      'header.label': '下载',
      'header.tip': '打开下载管理器',
      'header.aria': '打开下载管理器，{count} 个未完成任务',
      'tab.title': '下载',
      'guide.title': '下载管理',
      'guide.description': '实时查看后台下载的进度、速度，并暂停或继续',
    }
    const en = {
      'panel.title': 'Downloads',
      'panel.subtitle': 'Managed by DSH background jobs',
      'summary.active': 'Unfinished tasks',
      'summary.activeValue': '{count}',
      'summary.speed': 'Total download speed',
      'summary.finished': '{count} finished · {bytes} saved',
      'section.active': 'In progress',
      'section.finished': 'Finished',
      'history.clear': 'Clear finished',
      'history.clearing': 'Clearing…',
      'history.truncated': 'Showing the latest 12 of {count} records',
      'empty.title': 'No downloads yet',
      'empty.body': 'Ask DeepSeek to start an HTTP(S) download in the conversation. Once a task starts, this panel opens automatically with live progress and speed.',
      'empty.hint': 'Example: download https://example.com/file.zip into downloads',
      'loading': 'Reading download tasks…',
      'refresh.error': 'Could not read download tasks: {error}',
      'common.retry': 'Retry',
      'common.dismiss': 'Dismiss',
      'task.unnamed': 'Discovering filename…',
      'task.unknownSize': 'unknown size',
      'task.size': '{bytes} / {total}',
      'task.percent': '{percent}%',
      'task.source': '{host}',
      'task.eta': '{eta} left',
      'task.elapsed': 'elapsed {duration}',
      'task.completedMeta': '{size} · {duration}',
      'task.cancelledMeta': '{bytes} downloaded',
      'task.jobId': 'Task {id}',
      'task.pathLabel': 'Saved path',
      'task.partPathLabel': 'Temporary file',
      'task.external.untitled': 'Background task {id}',
      'task.external.byline': 'Auto-detected · {kind}',
      'task.external.waiting': 'Waiting for task output…',
      'task.external.speedUnknown': 'Speed not reported',
      'time.ltSecond': '< 1 s',
      'time.seconds': '{s} s',
      'time.minutes': '{m} min {s} s',
      'time.hours': '{h} h {m} min',
      'time.ms': '{n} ms',
      'announce.change': '{name}: {status}',
      'announce.sep': '; ',
      'progress.aria': 'Download progress for {name}',
      'status.connecting': 'Connecting',
      'status.running': 'Downloading',
      'status.paused': 'Paused',
      'status.cancelling': 'Cancelling',
      'status.completed': 'Completed',
      'status.cancelled': 'Cancelled',
      'status.failed': 'Failed',
      'action.pause': 'Pause',
      'action.resume': 'Resume',
      'action.stop': 'Cancel',
      'action.confirmStop': 'Confirm cancel',
      'action.cancelling': 'Cancelling…',
      'action.busy': 'Working…',
      'action.error': 'Action failed: {error}',
      'footer.note': 'Speed blends a 3-second average (60%) with a recent short-window instantaneous rate (40%); auto-detected jobs with sparse logs also estimate per-second throughput from growing partial files. An unknown total shows indeterminate progress. Tasks and live updates exist only in this DSH process: fully quitting DSH interrupts downloads. Paused, cancelled, or failed downloads keep a .part file; Resume attempts HTTP Range continuation. Finished records leave the panel after 15 minutes by default, or immediately with Clear finished; cleanup only removes panel records and never deletes completed files or .part files on disk.',
      'header.label': 'Downloads',
      'header.tip': 'Open the download manager',
      'header.aria': 'Open the download manager, {count} unfinished tasks',
      'tab.title': 'Downloads',
      'guide.title': 'Download manager',
      'guide.description': 'Live background-download progress, speed, pause and resume',
    }

    const CSS = `
.dldm-root {
  box-sizing: border-box;
  min-height: 100%;
  padding: 14px 14px 18px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-bg-base);
  font-family: inherit;
  font-size: 12px;
  line-height: 1.5;
}
.dldm-heading { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.dldm-title { margin: 0; font-size: 16px; line-height: 1.35; font-weight: 650; letter-spacing: -0.01em; }
.dldm-subtitle { margin: 0; color: var(--dsw-alias-label-secondary); font-size: 11px; overflow-wrap: anywhere; }
.dldm-summary { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
.dldm-stat {
  min-width: 0;
  padding: 9px 11px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-1);
}
.dldm-stat-label { color: var(--dsw-alias-label-secondary); font-size: 11px; white-space: nowrap; }
.dldm-stat-value { margin-top: 1px; font-size: 15px; line-height: 1.35; font-weight: 650; font-variant-numeric: tabular-nums; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.dldm-section { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.dldm-section-title { margin: 0; padding: 0 1px; color: var(--dsw-alias-label-secondary); font-size: 11px; line-height: 1.4; font-weight: 550; letter-spacing: 0.02em; }
.dldm-section-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-width: 0; }
.dldm-section-head .dldm-btn { min-height: 22px; padding: 1px 8px; font-size: 10px; }
.dldm-list { display: flex; flex-direction: column; gap: 9px; min-width: 0; }
.dldm-card {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 11px 12px 10px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 12px;
  background: var(--dsw-alias-bg-layer-1);
}
.dldm-card-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; min-width: 0; }
.dldm-glyph {
  flex: 0 0 auto;
  width: 28px;
  height: 28px;
  display: grid;
  place-items: center;
  border-radius: 8px;
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 14%, var(--dsw-alias-bg-layer-1));
  color: var(--dsw-alias-brand-primary);
  font-size: 12px;
  line-height: 1;
  font-weight: 700;
}
.dldm-file-wrap { min-width: 0; flex: 1 1 auto; display: flex; flex-direction: column; gap: 1px; }
.dldm-filename { margin: 0; font-size: 13px; line-height: 1.45; font-weight: 600; overflow-wrap: anywhere; word-break: break-word; }
.dldm-byline { display: flex; flex-wrap: wrap; align-items: baseline; gap: 3px 7px; min-width: 0; color: var(--dsw-alias-label-secondary); font-size: 11px; }
.dldm-host { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 100%; }
.dldm-auto-tag { color: var(--dsw-alias-brand-primary); }
.dldm-badge {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 999px;
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-secondary);
  font-size: 11px;
  line-height: 1.45;
  white-space: nowrap;
}
.dldm-dot { width: 6px; height: 6px; flex: 0 0 auto; border-radius: 50%; background: currentColor; }
.dldm-card[data-status="running"] .dldm-badge,
.dldm-card[data-status="connecting"] .dldm-badge { color: var(--dsw-alias-brand-primary); border-color: var(--dsw-alias-brand-primary); }
.dldm-card[data-status="paused"] .dldm-badge { color: var(--dsw-alias-state-warn-primary); border-color: var(--dsw-alias-state-warn-primary); }
.dldm-card[data-status="completed"] .dldm-badge { color: var(--dsw-alias-state-success-primary); border-color: var(--dsw-alias-state-success-primary); }
.dldm-card[data-status="failed"] .dldm-badge { color: var(--dsw-alias-state-error-primary); border-color: var(--dsw-alias-state-error-primary); }
.dldm-card[data-status="cancelled"] .dldm-badge,
.dldm-card[data-status="cancelling"] .dldm-badge { color: var(--dsw-alias-state-idle-primary); }
.dldm-progress {
  position: relative;
  width: 100%;
  height: 6px;
  overflow: hidden;
  border-radius: 999px;
  background: var(--dsw-alias-bg-layer-2);
}
.dldm-progress-fill { height: 100%; border-radius: inherit; background: var(--dsw-alias-brand-primary); transition: width 180ms linear; }
.dldm-progress-indeterminate {
  position: absolute;
  inset: 0;
  width: 100%;
  border-radius: inherit;
  background-image: repeating-linear-gradient(115deg,
    color-mix(in srgb, var(--dsw-alias-brand-primary) 78%, transparent) 0 12px,
    color-mix(in srgb, var(--dsw-alias-brand-primary) 30%, transparent) 12px 24px);
  background-size: 24px 100%;
  animation: dldm-stripes 900ms linear infinite;
}
.dldm-card[data-status="paused"] .dldm-progress-fill { background: var(--dsw-alias-state-warn-primary); }
.dldm-card[data-status="completed"] .dldm-progress-fill { background: var(--dsw-alias-state-success-primary); }
.dldm-card[data-status="failed"] .dldm-progress-fill { background: var(--dsw-alias-state-error-primary); }
.dldm-card[data-status="cancelled"] .dldm-progress-fill,
.dldm-card[data-status="cancelling"] .dldm-progress-fill { background: var(--dsw-alias-state-idle-primary); }
.dldm-card[data-status="cancelled"] .dldm-progress-indeterminate,
.dldm-card[data-status="failed"] .dldm-progress-indeterminate,
.dldm-card[data-status="completed"] .dldm-progress-indeterminate { display: none; }
@keyframes dldm-stripes {
  from { background-position: 0 0; }
  to { background-position: 24px 0; }
}
.dldm-metrics { display: flex; flex-wrap: wrap; align-items: baseline; column-gap: 9px; row-gap: 2px; min-width: 0; }
.dldm-speed { font-weight: 650; font-size: 13px; font-variant-numeric: tabular-nums; white-space: nowrap; }
.dldm-metrics-dim { color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.dldm-path {
  display: flex;
  align-items: baseline;
  gap: 5px;
  min-width: 0;
  color: var(--dsw-alias-label-secondary);
  font-size: 11px;
}
.dldm-path-label { flex: 0 0 auto; }
.dldm-path code {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  padding: 1px 4px;
  border-radius: 4px;
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-secondary);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 10px;
}
.dldm-error {
  margin: 0;
  padding: 5px 8px;
  border-left: 2px solid var(--dsw-alias-state-error-primary);
  border-radius: 4px;
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-state-error-primary);
  font-size: 11px;
  overflow-wrap: anywhere;
}
.dldm-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.dldm-btn {
  appearance: none;
  -webkit-appearance: none;
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 26px;
  padding: 3px 10px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 7px;
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 11px;
  line-height: 1.35;
  white-space: nowrap;
  cursor: pointer;
}
.dldm-btn:hover:not(:disabled) { background: var(--dsw-alias-bg-layer-2); }
.dldm-btn:active:not(:disabled) { background: var(--dsw-alias-bg-layer-1); }
.dldm-btn:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
.dldm-btn:disabled { opacity: 0.55; cursor: default; }
.dldm-btn--primary { border-color: var(--dsw-alias-brand-primary); color: var(--dsw-alias-brand-primary); }
.dldm-btn--danger { border-color: var(--dsw-alias-state-error-primary); color: var(--dsw-alias-state-error-primary); }
.dldm-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 7px;
  padding: 25px 14px 23px;
  border: 1px dashed var(--dsw-alias-border-l2);
  border-radius: 12px;
  text-align: center;
  color: var(--dsw-alias-label-secondary);
  background: var(--dsw-alias-bg-layer-1);
}
.dldm-empty-icon { color: var(--dsw-alias-label-secondary); opacity: 0.8; }
.dldm-empty-title { margin: 0; color: var(--dsw-alias-label-primary); font-size: 13px; font-weight: 600; }
.dldm-empty-body { margin: 0; max-width: 33em; font-size: 12px; line-height: 1.65; overflow-wrap: anywhere; }
.dldm-empty-hint { display: inline-block; max-width: 100%; padding: 4px 7px; border-radius: 6px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary); font-size: 11px; overflow-wrap: anywhere; }
.dldm-banner {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 10px;
  border: 1px solid var(--dsw-alias-state-error-primary);
  border-radius: 9px;
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-state-error-primary);
  font-size: 11px;
  overflow-wrap: anywhere;
}
.dldm-banner-actions { flex: 0 0 auto; display: flex; gap: 5px; }
.dldm-loading { display: flex; align-items: center; gap: 8px; padding: 15px 2px; color: var(--dsw-alias-label-secondary); font-size: 12px; }
.dldm-sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}
.dldm-spinner {
  width: 13px; height: 13px; flex: 0 0 auto;
  border: 2px solid var(--dsw-alias-border-l2);
  border-top-color: var(--dsw-alias-brand-primary);
  border-radius: 50%;
  animation: dldm-spin 0.85s linear infinite;
}
@keyframes dldm-spin { to { transform: rotate(360deg); } }
.dldm-footer { margin-top: auto; padding-top: 2px; color: var(--dsw-alias-label-secondary); font-size: 10.5px; line-height: 1.65; overflow-wrap: anywhere; }
.dldm-hbtn {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  box-sizing: border-box;
  height: 28px;
  padding: 0 7px;
  border: 1px solid transparent;
  border-radius: 8px;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 12px;
  line-height: 1;
  white-space: nowrap;
  cursor: pointer;
}
.dldm-hbtn:hover { background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); }
.dldm-hbtn:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
.dldm-hbtn-label { display: inline-block; }
.dldm-hcount { display: inline-block; min-width: 15px; padding: 0 3px; border-radius: 999px; color: var(--dsw-alias-brand-primary); font-size: 10px; line-height: 15px; text-align: center; font-variant-numeric: tabular-nums; }
@media (prefers-reduced-motion: reduce) {
  .dldm-progress-indeterminate { animation: none; opacity: 0.6; }
  .dldm-spinner { animation: none; }
  .dldm-progress-fill { transition: none; }
}
`

    function DownloadIcon({ size = 16 }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 20 20', fill: 'none',
        'aria-hidden': true, focusable: 'false', style: { display: 'block', flex: '0 0 auto' },
      }, [
        h('path', { key: 'stem', d: 'M10 3.1v9.2', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round' }),
        h('path', { key: 'head', d: 'm6.4 9 3.6 3.6L13.6 9', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round' }),
        h('path', { key: 'tray', d: 'M4.3 13.4v1.7c0 .9.7 1.6 1.6 1.6h8.2c.9 0 1.6-.7 1.6-1.6v-1.7', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round' }),
      ])
    }

    function formatBytes(bytes) {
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

    function formatSpeed(bytesPerSecond) {
      return `${formatBytes(bytesPerSecond)}/s`
    }

    function formatEta(seconds, t) {
      if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return '—'
      const s = Math.max(0, Math.ceil(seconds))
      if (s < 1) return t('time.ltSecond')
      if (s < 60) return t('time.seconds', { s })
      if (s < 3600) return t('time.minutes', { m: Math.floor(s / 60), s: s % 60 })
      return t('time.hours', { h: Math.floor(s / 3600), m: Math.floor((s % 3600) / 60) })
    }

    function formatDuration(ms, t) {
      if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return '—'
      const seconds = ms / 1000
      if (seconds < 1) return t('time.ms', { n: Math.round(ms) })
      if (seconds < 60) return t('time.seconds', { s: seconds < 10 ? Math.round(seconds * 10) / 10 : Math.round(seconds) })
      return formatEta(seconds, t)
    }

    function fileGlyph(name) {
      const text = typeof name === 'string' ? name.trim() : ''
      if (text === '') return '↓'
      try {
        const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
        const first = segmenter.segment(text)[Symbol.iterator]().next().value
        return first?.segment ?? '↓'
      } catch {
        return Array.from(text)[0] ?? '↓'
      }
    }

    function isTerminal(status) {
      return status === 'completed' || status === 'cancelled' || status === 'failed'
    }

    function isAutoCandidate(task) {
      return task.status === 'connecting' || task.status === 'running' || task.status === 'paused' || task.status === 'cancelling'
    }

    function isAutoOpenTask(task) {
      if (!isAutoCandidate(task)) return false
      if (!task.external) return true
      // Do not pop open the panel for every unrelated background process.
      // A generic job becomes interesting once its output yields measured
      // download progress (or at least a non-zero byte count).
      return task.status === 'running' && (task.percent !== null || task.bytes > 0)
    }

    function statusLabel(t, status) {
      return t(`status.${status}`)
    }

    async function readJson(response) {
      let data
      try {
        data = await response.json()
      } catch {
        throw new Error(`HTTP ${response.status}`)
      }
      if (!response.ok || data === null || data.ok === false) {
        throw new Error(typeof data?.error === 'string' ? data.error : `HTTP ${response.status}`)
      }
      return data
    }

    async function fetchState(sessionId, signal) {
      const url = `${STATE_URL}?sessionId=${encodeURIComponent(String(sessionId))}`
      const response = await fetch(url, { method: 'GET', cache: 'no-store', credentials: 'same-origin', signal })
      const data = await readJson(response)
      return { tasks: Array.isArray(data.tasks) ? data.tasks : [], now: typeof data.now === 'number' ? data.now : Date.now() }
    }

    async function sendAction(sessionId, jobId, action) {
      const payload = { sessionId: String(sessionId), action }
      if (jobId !== null && jobId !== undefined) payload.jobId = String(jobId)
      const response = await fetch(ACTION_URL, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
      return readJson(response)
    }

    function useDownloadState(sessionId, intervalMs) {
      const [snapshot, setSnapshot] = useState(null)
      const [error, setError] = useState(null)
      const [loading, setLoading] = useState(true)
      const [epoch, setEpoch] = useState(0)
      useEffect(() => {
        let stopped = false
        let timer = null
        const controller = new AbortController()
        const poll = async () => {
          try {
            const next = await fetchState(sessionId, controller.signal)
            if (stopped) return
            setSnapshot(next)
            setError(null)
            setLoading(false)
          } catch (failure) {
            if (stopped || failure?.name === 'AbortError') return
            setError(failure instanceof Error ? failure.message : String(failure))
            setLoading(false)
          }
          if (!stopped) timer = setTimeout(poll, intervalMs)
        }
        setLoading(true)
        void poll()
        return () => {
          stopped = true
          controller.abort()
          if (timer !== null) clearTimeout(timer)
        }
      }, [sessionId, intervalMs, epoch])
      const reload = useCallback(() => setEpoch(value => value + 1), [])
      const patchTask = useCallback((task) => {
        setSnapshot(previous => previous === null ? previous : {
          ...previous,
          tasks: previous.tasks.map(row => row.id === task.id ? task : row),
        })
      }, [])
      return { snapshot, error, loading, reload, patchTask }
    }

    function DownloadHeaderAction({ sessionId, t, openDownloads }) {
      const { snapshot } = useDownloadState(sessionId, 1000)
      const tasks = snapshot?.tasks ?? []
      const activeCount = useMemo(() => tasks.filter(isAutoCandidate).length, [tasks])
      useEffect(() => {
        const fresh = tasks.filter(isAutoOpenTask).filter(task => !autoOpened.has(task.id))
        if (fresh.length === 0) return
        for (const task of fresh) autoOpened.add(task.id)
        // One open per newly observed batch. The set above also prevents
        // reopening after the user deliberately closes the tab for an already
        // announced download.
        openDownloads()
      }, [tasks, openDownloads])
      return h(React.Fragment, null,
        h('style', { key: 'dldm-style' }, CSS),
        h('button', {
          type: 'button',
          className: 'dldm-hbtn',
          title: t('header.tip'),
          'aria-label': t('header.aria', { count: activeCount }),
          onClick: openDownloads,
        }, [
          h(DownloadIcon, { key: 'icon', size: 15 }),
          h('span', { key: 'label', className: 'dldm-hbtn-label' }, t('header.label')),
          activeCount > 0 ? h('span', { key: 'count', className: 'dldm-hcount', 'aria-hidden': 'true' }, String(activeCount)) : null,
        ]),
      )
    }

    function DownloadProgress({ task, t }) {
      const external = task.external === true
      const name = task.fileName || (external ? t('task.external.untitled', { id: task.id.slice(-7) }) : t('task.unnamed'))
      const percent = task.percent === null || task.percent === undefined ? null : Math.max(0, Math.min(100, Number(task.percent)))
      const moving = task.status === 'connecting' || task.status === 'running'
      const rounded = percent === null ? null : Math.round(percent * 10) / 10
      return h('div', {
        className: 'dldm-progress',
        role: 'progressbar',
        'aria-label': t('progress.aria', { name }),
        'aria-valuemin': 0,
        'aria-valuemax': 100,
        ...(rounded !== null ? { 'aria-valuenow': rounded } : {}),
      }, percent !== null
        ? h('div', { className: 'dldm-progress-fill', style: { width: `${percent}%` } })
        : (moving ? h('div', { className: 'dldm-progress-indeterminate' }) : null))
    }

    function TaskCard({ task, t, busy, onAction }) {
      const [confirmStop, setConfirmStop] = useState(false)
      const confirmTimer = useRef(null)
      useEffect(() => {
        if (!confirmStop) return undefined
        confirmTimer.current = setTimeout(() => setConfirmStop(false), 4000)
        return () => {
          if (confirmTimer.current !== null) clearTimeout(confirmTimer.current)
          confirmTimer.current = null
        }
      }, [confirmStop])
      useEffect(() => {
        if (task.status !== 'running' && task.status !== 'connecting' && task.status !== 'paused') setConfirmStop(false)
      }, [task.status])

      const external = task.external === true
      const name = task.fileName || (external ? t('task.external.untitled', { id: task.id.slice(-7) }) : t('task.unnamed'))
      const percent = task.percent === null || task.percent === undefined ? null : Math.max(0, Math.min(100, Number(task.percent)))
      const percentLabel = percent === null ? null : `${percent >= 99.995 ? '100.00' : percent.toFixed(2)}%`
      const size = task.totalBytes === null
        ? t('task.size', { bytes: formatBytes(task.bytes), total: t('task.unknownSize') })
        : t('task.size', { bytes: formatBytes(task.bytes), total: formatBytes(task.totalBytes) })
      const sizeWithPercent = percentLabel === null ? size : `${size} · ${percentLabel}`
      const running = task.status === 'running' || task.status === 'connecting'
      const paused = task.status === 'paused'
      const canCancel = running || paused
      const displayError = task.status === 'failed' && typeof task.error === 'string' && task.error !== ''
      const shownPath = task.status === 'completed' ? task.path : (task.partPath || task.path)
      const shownPathLabel = task.status === 'completed' ? t('task.pathLabel') : t('task.partPathLabel')
      const elapsedMs = Math.max(0, (task.finishedAt ?? Date.now()) - task.startedAt)

      const act = (action) => {
        if (busy) return
        if (action === 'cancel' && !confirmStop) {
          setConfirmStop(true)
          return
        }
        setConfirmStop(false)
        onAction(action, task.id)
      }

      const metrics = []
      if (task.status === 'running') {
        const knownSpeed = typeof task.speedBps === 'number' && Number.isFinite(task.speedBps)
        if (knownSpeed) {
          metrics.push(h('span', { key: 'speed', className: 'dldm-speed' }, formatSpeed(task.speedBps)))
          if (!external || task.etaSeconds !== null) {
            metrics.push(h('span', { key: 'eta', className: 'dldm-metrics-dim' },
              task.etaSeconds === null ? t('task.eta', { eta: '—' }) : t('task.eta', { eta: formatEta(task.etaSeconds, t) })))
          }
        } else if (external) {
          const waiting = task.percent === null && task.bytes === 0
          metrics.push(h('span', { key: 'speed', className: 'dldm-speed' }, t(waiting ? 'task.external.waiting' : 'task.external.speedUnknown')))
        } else {
          metrics.push(h('span', { key: 'speed', className: 'dldm-speed' }, formatSpeed(0)))
          metrics.push(h('span', { key: 'eta', className: 'dldm-metrics-dim' }, t('task.eta', { eta: '—' })))
        }
        metrics.push(h('span', { key: 'size', className: 'dldm-metrics-dim' }, sizeWithPercent))
        metrics.push(h('span', { key: 'elapsed', className: 'dldm-metrics-dim' }, t('task.elapsed', { duration: formatDuration(elapsedMs, t) })))
      } else if (task.status === 'connecting') {
        metrics.push(h('span', { key: 'size', className: 'dldm-metrics-dim' }, sizeWithPercent))
        metrics.push(h('span', { key: 'elapsed', className: 'dldm-metrics-dim' }, t('task.elapsed', { duration: formatDuration(elapsedMs, t) })))
      } else if (task.status === 'paused' || task.status === 'cancelling') {
        metrics.push(h('span', { key: 'size', className: 'dldm-metrics-dim' }, sizeWithPercent))
        metrics.push(h('span', { key: 'elapsed', className: 'dldm-metrics-dim' }, t('task.elapsed', { duration: formatDuration(elapsedMs, t) })))
      } else if (task.status === 'completed') {
        metrics.push(h('span', { key: 'size', className: 'dldm-metrics-dim' }, t('task.completedMeta', {
          size: formatBytes(task.bytes),
          duration: formatDuration(Math.max(0, (task.finishedAt ?? task.startedAt) - task.startedAt), t),
        })))
      } else if (task.status === 'cancelled') {
        metrics.push(h('span', { key: 'size', className: 'dldm-metrics-dim' }, t('task.cancelledMeta', { bytes: formatBytes(task.bytes) })))
        metrics.push(h('span', { key: 'elapsed', className: 'dldm-metrics-dim' }, t('task.elapsed', { duration: formatDuration(elapsedMs, t) })))
      } else if (task.status === 'failed') {
        metrics.push(h('span', { key: 'size', className: 'dldm-metrics-dim' }, sizeWithPercent))
        metrics.push(h('span', { key: 'elapsed', className: 'dldm-metrics-dim' }, t('task.elapsed', { duration: formatDuration(elapsedMs, t) })))
      }

      const buttons = []
      if (running && !external) {
        buttons.push(h('button', {
          key: 'pause', type: 'button', className: 'dldm-btn',
          disabled: busy || task.status === 'cancelling',
          onClick: () => act('pause'),
        }, busy ? t('action.busy') : t('action.pause')))
      }
      if (paused && !external) {
        buttons.push(h('button', {
          key: 'resume', type: 'button', className: 'dldm-btn dldm-btn--primary',
          disabled: busy, onClick: () => act('resume'),
        }, busy ? t('action.busy') : t('action.resume')))
      }
      if (canCancel) {
        buttons.push(h('button', {
          key: 'cancel', type: 'button', className: 'dldm-btn dldm-btn--danger',
          disabled: busy,
          onClick: () => act('cancel'),
          onBlur: () => setConfirmStop(false),
        }, confirmStop ? t('action.confirmStop') : t('action.stop')))
      }
      if (task.status === 'cancelling') {
        buttons.push(h('span', { key: 'stopping', className: 'dldm-metrics-dim' }, t('action.cancelling')))
      }

      return h('article', { className: 'dldm-card', 'data-status': task.status, 'data-job-id': task.id }, [
        h('div', { key: 'head', className: 'dldm-card-head' }, [
          h('div', { key: 'glyph', className: 'dldm-glyph', 'aria-hidden': 'true' }, fileGlyph(name)),
          h('div', { key: 'file', className: 'dldm-file-wrap' }, [
            h('div', { key: 'name', className: 'dldm-filename', title: name }, name),
            h('div', { key: 'byline', className: 'dldm-byline' }, [
              ...(external
                ? [h('span', { key: 'external', className: 'dldm-host dldm-auto-tag' }, t('task.external.byline', { kind: task.tool || task.externalKind || 'job' }))]
                : task.host ? [h('span', { key: 'host', className: 'dldm-host' }, t('task.source', { host: task.host }))] : []),
              h('span', { key: 'job', className: 'dldm-host' }, t('task.jobId', { id: task.id })),
            ]),
          ]),
          h('span', { key: 'badge', className: 'dldm-badge' }, [
            h('span', { key: 'dot', className: 'dldm-dot', 'aria-hidden': 'true' }),
            statusLabel(t, task.status),
          ]),
        ]),
        h(DownloadProgress, { key: 'progress', task, t }),
        metrics.length > 0 ? h('div', { key: 'metrics', className: 'dldm-metrics' }, metrics) : null,
        shownPath ? h('div', { key: 'path', className: 'dldm-path', title: shownPath }, [
          h('span', { key: 'label', className: 'dldm-path-label' }, shownPathLabel),
          h('code', { key: 'code' }, shownPath),
        ]) : null,
        displayError ? h('p', { key: 'error', className: 'dldm-error', role: 'alert' }, task.error) : null,
        buttons.length > 0 ? h('div', { key: 'actions', className: 'dldm-actions' }, buttons) : null,
      ])
    }

    function DownloadsTab({ sessionId, t }) {
      const { snapshot, error, loading, reload, patchTask } = useDownloadState(sessionId, 1000)
      const [busyId, setBusyId] = useState(null)
      const [actionError, setActionError] = useState(null)
      const [clearing, setClearing] = useState(false)
      const [announcement, setAnnouncement] = useState('')
      const previousStatuses = useRef(null)
      const tasks = snapshot?.tasks ?? []

      useEffect(() => {
        if (snapshot === null) return
        const before = previousStatuses.current
        const next = new Map(tasks.map(task => [task.id, task.status]))
        if (before !== null) {
          const changes = []
          for (const task of tasks) {
            const oldStatus = before.get(task.id)
            if (oldStatus !== undefined && oldStatus !== task.status) {
              changes.push(t('announce.change', {
                name: task.fileName || t('task.unnamed'),
                status: statusLabel(t, task.status),
              }))
            }
          }
          if (changes.length > 0) setAnnouncement(changes.join(t('announce.sep')))
        }
        previousStatuses.current = next
      }, [snapshot, tasks, t])

      const act = useCallback(async (action, id) => {
        setBusyId(id)
        setActionError(null)
        try {
          const data = await sendAction(sessionId, id, action)
          if (data.task) patchTask(data.task)
          reload()
        } catch (failure) {
          setActionError(failure instanceof Error ? failure.message : String(failure))
        } finally {
          setBusyId(null)
        }
      }, [sessionId, reload, patchTask])

      const clearFinished = useCallback(async () => {
        setClearing(true)
        setActionError(null)
        try {
          await sendAction(sessionId, null, 'clear-finished')
          reload()
        } catch (failure) {
          setActionError(failure instanceof Error ? failure.message : String(failure))
        } finally {
          setClearing(false)
        }
      }, [sessionId, reload])

      const activeTasks = useMemo(() => tasks.filter(task => isAutoCandidate(task)), [tasks])
      const finishedTasks = useMemo(() => tasks.filter(task => isTerminal(task.status)), [tasks])
      const completed = tasks.filter(task => task.status === 'completed')
      const completedBytes = completed.reduce((sum, task) => sum + (Number(task.bytes) || 0), 0)
      const totalSpeed = activeTasks.reduce((sum, task) => sum + (task.status === 'running' ? Number(task.speedBps) || 0 : 0), 0)
      const recentFinished = finishedTasks.slice(0, 12)

      const header = h('div', { key: 'heading', className: 'dldm-heading' }, [
        h('h2', { key: 'title', className: 'dldm-title' }, t('panel.title')),
        h('p', { key: 'subtitle', className: 'dldm-subtitle' }, `${t('panel.subtitle')} · ${t('summary.finished', { count: completed.length, bytes: formatBytes(completedBytes) })}`),
      ])

      const summary = h('div', { key: 'summary', className: 'dldm-summary' }, [
        h('div', { key: 'active', className: 'dldm-stat' }, [
          h('div', { key: 'label', className: 'dldm-stat-label' }, t('summary.active')),
          h('div', { key: 'value', className: 'dldm-stat-value' }, t('summary.activeValue', { count: activeTasks.length })),
        ]),
        h('div', { key: 'speed', className: 'dldm-stat' }, [
          h('div', { key: 'label', className: 'dldm-stat-label' }, t('summary.speed')),
          h('div', { key: 'value', className: 'dldm-stat-value' }, formatSpeed(totalSpeed)),
        ]),
      ])

      const children = [header, summary, h('div', {
        key: 'announcement',
        className: 'dldm-sr-only',
        'aria-live': 'polite',
        'aria-atomic': 'true',
        role: 'status',
      }, announcement)]

      if (actionError) {
        children.push(h('div', { key: 'action-error', className: 'dldm-banner', role: 'alert' }, [
          h('span', { key: 'text' }, t('action.error', { error: actionError })),
          h('div', { key: 'actions', className: 'dldm-banner-actions' }, [
            h('button', { key: 'dismiss', type: 'button', className: 'dldm-btn', onClick: () => setActionError(null) }, t('common.dismiss')),
          ]),
        ]))
      }
      if (error) {
        children.push(h('div', { key: 'refresh-error', className: 'dldm-banner', role: 'alert' }, [
          h('span', { key: 'text' }, t('refresh.error', { error })),
          h('div', { key: 'actions', className: 'dldm-banner-actions' }, [
            h('button', { key: 'retry', type: 'button', className: 'dldm-btn', onClick: reload }, t('common.retry')),
          ]),
        ]))
      }
      if (loading && snapshot === null) {
        children.push(h('div', { key: 'loading', className: 'dldm-loading', role: 'status' }, [
          h('span', { key: 'spinner', className: 'dldm-spinner', 'aria-hidden': 'true' }),
          h('span', { key: 'text' }, t('loading')),
        ]))
      } else if (snapshot !== null && tasks.length === 0) {
        children.push(h('div', { key: 'empty', className: 'dldm-empty' }, [
          h('div', { key: 'icon', className: 'dldm-empty-icon' }, h(DownloadIcon, { size: 26 })),
          h('p', { key: 'title', className: 'dldm-empty-title' }, t('empty.title')),
          h('p', { key: 'body', className: 'dldm-empty-body' }, t('empty.body')),
          h('code', { key: 'hint', className: 'dldm-empty-hint' }, t('empty.hint')),
        ]))
      } else {
        if (activeTasks.length > 0) {
          children.push(h('section', { key: 'active-section', className: 'dldm-section', 'aria-label': t('section.active') }, [
            h('h3', { key: 'title', className: 'dldm-section-title' }, t('section.active')),
            h('div', { key: 'list', className: 'dldm-list' }, activeTasks.map(task =>
              h(TaskCard, { key: task.id, task, t, busy: busyId === task.id, onAction: act }))),
          ]))
        }
        if (recentFinished.length > 0) {
          const sectionChildren = [
            h('div', { key: 'head', className: 'dldm-section-head' }, [
              h('h3', { key: 'title', className: 'dldm-section-title' }, t('section.finished')),
              h('button', {
                key: 'clear',
                type: 'button',
                className: 'dldm-btn',
                disabled: clearing || busyId !== null,
                onClick: clearFinished,
              }, clearing ? t('history.clearing') : t('history.clear')),
            ]),
            h('div', { key: 'list', className: 'dldm-list' }, recentFinished.map(task =>
              h(TaskCard, { key: task.id, task, t, busy: busyId === task.id, onAction: act }))),
          ]
          if (finishedTasks.length > recentFinished.length) {
            sectionChildren.push(h('div', { key: 'truncated', className: 'dldm-metrics-dim' }, t('history.truncated', { count: finishedTasks.length })))
          }
          children.push(h('section', { key: 'finished-section', className: 'dldm-section', 'aria-label': t('section.finished') }, sectionChildren))
        }
      }
      children.push(h('p', { key: 'footer', className: 'dldm-footer' }, t('footer.note')))

      return h(React.Fragment, null,
        h('style', { key: 'dldm-style' }, CSS),
        h('div', { key: 'root', className: 'dldm-root', 'data-download-manager': '' }, children))
    }

    // IDs already announced by this page/plugin instance. A user closing the
    // Downloads tab during the same download must not cause it to pop open again.
    var autoOpened = new Set()

    return {
      inject: ['slots', 'locale', 'sidebarRight', 'sidebarRightTabs'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'download-manager: copy')
        const t = ctx.locale.bind(NS)

        const openDownloads = () => {
          try {
            ctx.sidebarRight.openTab(TAB_KIND)
          } catch (failure) {
            console.error('download-manager: could not open the Downloads tab', failure)
          }
        }

        ctx.effect(() => ctx.sidebarRightTabs.register({
          id: TAB_ID,
          kind: TAB_KIND,
          priority: 'extension',
          title: () => t('tab.title'),
          guide: [{
            id: 'download-manager',
            order: 60,
            title: () => t('guide.title'),
            description: () => t('guide.description'),
            icon: DownloadIcon,
          }],
        }), 'download-manager: tab type')

        ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab',
          key: TAB_ID,
          locale: NS,
        }, DownloadsTab))

        const HeaderAction = (props) => h(DownloadHeaderAction, { ...props, openDownloads })
        ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
          name: 'conversation.session.header.actions',
          id: 'download-manager',
          order: 20,
          locale: NS,
          label: () => t('header.label'),
        }, HeaderAction))
      },
    }
  },
})
