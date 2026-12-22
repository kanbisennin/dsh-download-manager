import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const clientFile = path.join(here, '..', 'client.js')

test('the browser module registers a tab type, a body, a header entry, and complete zh/en dictionaries', async () => {
  let definition
  globalThis.window = {
    __ModuleLoader__: {
      load(value) { definition = value },
    },
  }
  try {
    await import(`${pathToFileURL(clientFile).href}?test=${Date.now()}`)
  } finally {
    // The factory no longer needs window after the loader captured the module definition.
    delete globalThis.window
  }
  assert.equal(definition.id, 'dsh-download-manager')
  assert.equal(typeof definition.factory, 'function')

  const fakeReact = {
    createElement(type, props, ...children) { return { type, props: props ?? {}, children } },
    Fragment: Symbol.for('react.fragment'),
    useState() { throw new Error('hooks must not run during registration') },
    useEffect() { throw new Error('hooks must not run during registration') },
    useMemo() { throw new Error('hooks must not run during registration') },
    useCallback() { throw new Error('hooks must not run during registration') },
    useRef() { throw new Error('hooks must not run during registration') },
  }
  const plugin = definition.factory((specifier) => {
    assert.equal(specifier, 'react')
    return fakeReact
  })
  assert.deepEqual(plugin.inject, ['slots', 'locale', 'sidebarRight', 'sidebarRightTabs'])

  const tabTypes = []
  const slotRegistrations = new Map()
  const injections = new Set()
  const dictionaries = new Map()
  const opened = []
  const effects = []

  const ctx = {
    effect(factory, label) { const cleanup = factory(); effects.push({ label, cleanup }); return cleanup },
    locale: {
      register(namespace, dicts) { dictionaries.set(namespace, dicts); return () => {} },
      bind(namespace) {
        assert.equal(namespace, 'downloadManager')
        return (key, params = {}) => Object.keys(params).length === 0 ? key : `${key}:${JSON.stringify(params)}`
      },
    },
    sidebarRight: {
      openTab(kind, ...rest) { opened.push({ kind, rest }); return { id: 'opened' } },
    },
    sidebarRightTabs: {
      register(options) { tabTypes.push(options); return () => {} },
    },
    slots: {
      inject(slot, callback) { injections.add(slot); const cleanup = callback(); return () => cleanup?.() },
      register(options, component) {
        const list = slotRegistrations.get(options.name) ?? []
        list.push({ options, component })
        slotRegistrations.set(options.name, list)
        return () => {}
      },
    },
  }

  plugin.apply(ctx)

  const dicts = dictionaries.get('downloadManager')
  assert.ok(dicts, 'locale namespace registered')
  assert.deepEqual(Object.keys(dicts.zh).sort(), Object.keys(dicts.en).sort(), 'zh and en key sets match')
  for (const key of ['header.label', 'header.aria', 'tab.title', 'guide.title', 'panel.title', 'empty.title', 'status.running', 'status.paused', 'status.completed', 'action.pause', 'action.resume', 'action.stop', 'action.confirmStop', 'progress.aria', 'history.clear', 'section.finished']) {
    assert.ok(Object.hasOwn(dicts.zh, key), `zh has ${key}`)
    assert.ok(Object.hasOwn(dicts.en, key), `en has ${key}`)
  }

  // Verify every static t('literal') key used by components exists in both dictionaries.
  const source = await readFile(clientFile, 'utf8')
  const usedKeys = new Set([...source.matchAll(/\bt\('([^']+)'/g)].map(match => match[1]))
  for (const key of usedKeys) {
    assert.ok(Object.hasOwn(dicts.zh, key), `zh has used key ${key}`)
    assert.ok(Object.hasOwn(dicts.en, key), `en has used key ${key}`)
  }

  assert.deepEqual(injections, new Set(['sidebar.right.pane.tab', 'conversation.session.header.actions']))
  assert.equal(tabTypes.length, 1)
  assert.equal(tabTypes[0].id, 'dsh-download-manager/tab')
  assert.equal(tabTypes[0].kind, 'downloads')
  assert.equal(tabTypes[0].priority, 'extension')
  assert.equal(tabTypes[0].title(), 'tab.title')
  assert.equal(tabTypes[0].guide.length, 1)
  assert.equal(tabTypes[0].guide[0].title(), 'guide.title')
  assert.equal(typeof tabTypes[0].guide[0].icon, 'function')

  const body = slotRegistrations.get('sidebar.right.pane.tab')
  assert.equal(body.length, 1)
  assert.equal(body[0].options.key, 'dsh-download-manager/tab')
  assert.equal(body[0].options.locale, 'downloadManager')
  assert.equal(typeof body[0].component, 'function')

  const header = slotRegistrations.get('conversation.session.header.actions')
  assert.equal(header.length, 1)
  assert.equal(header[0].options.id, 'download-manager')
  assert.equal(header[0].options.locale, 'downloadManager')
  assert.equal(typeof header[0].component, 'function')

  // The header wrapper wires the open action without needing React rendering.
  const renderedHeaderElement = header[0].component({ sessionId: 'session-test', t: key => key })
  assert.equal(renderedHeaderElement.type.name, 'DownloadHeaderAction')
  renderedHeaderElement.props.openDownloads()
  assert.deepEqual(opened, [{ kind: 'downloads', rest: [] }])

  assert.ok(effects.some(entry => entry.label === 'download-manager: tab type'))
  assert.ok(effects.some(entry => entry.label === 'download-manager: copy'))
})
