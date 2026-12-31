// Node 24。所有 IPC、目录和笔记均使用内存替身，不访问真实工作空间。
import assert from 'node:assert/strict'
import { createServer } from 'vite'
import { createPinia, setActivePinia } from 'pinia'
import { createSSRApp } from 'vue'
import { renderToString } from 'vue/server-renderer'
import { mockIPC, mockWindows, clearMocks } from '@tauri-apps/api/mocks'

const local = new Map()
globalThis.localStorage = { getItem: key => local.get(key) ?? null, setItem: (key, value) => local.set(key, value) }
globalThis.window = { crypto, setTimeout, clearTimeout }
const server = await createServer({ optimizeDeps: { noDiscovery: true, include: [] }, server: { middlewareMode: true, hmr: false, watch: null } })
const files = new Map()
const writes = []
const missing = '{"version":1,"notes":[]}' // Rust read_metadata 仅在文件不存在时返回
let index = missing
let targetIndex = missing
let directories = '{"version":1,"directories":[]}'
let diskEntries = []
let failedWrite
const originalError = console.error
const errors = []
console.error = (...args) => errors.push(args)
mockWindows('main')
mockIPC(async (cmd, args) => {
  switch (cmd) {
    case 'get_icloud_path': return '/memory'
    case 'workspace_meta_root': return '/meta'
    case 'read_workspaces': return JSON.stringify({ workspaces: [{ id: 'b', kind: 'custom', name: '目标', path: '/target' }] })
    case 'read_metadata':
      if (args.basePath === '/meta/b') return targetIndex
      if (index instanceof Error) throw index
      return index
    case 'read_directories': return directories
    case 'list_note_files':
      if (diskEntries instanceof Error) throw diskEntries
      return diskEntries
    case 'read_note': return files.get(args.fileName)
    case 'plugin:window|is_visible': return false
    case 'secret_get': return ''
  }
  writes.push([cmd, args.basePath, args.fileName])
  if (cmd === failedWrite) throw new Error('模拟磁盘写满')
  switch (cmd) {
    case 'write_metadata': index = args.content; return
    case 'migrate_note_layout': return 0
    case 'write_note':
      if (args.createOnly) assert(!files.has(args.fileName))
      files.set(args.fileName, args.content)
      return args.fileName
    case 'move_note_file':
      assert(files.has(args.fileName))
      assert(!files.has(args.newFileName))
      files.set(args.newFileName, files.get(args.fileName))
      files.delete(args.fileName)
      return args.newFileName
    default: throw new Error(cmd)
  }
})

try {
  const pinia = createPinia()
  setActivePinia(pinia)
  const { useNoteStore } = await server.ssrLoadModule('/src/stores/noteStore.ts')
  const { useWorkspaceStore } = await server.ssrLoadModule('/src/stores/workspaceStore.ts')
  const { useWorkspaceSwitch } = await server.ssrLoadModule('/src/composables/useWorkspaceSwitch.ts')
  const { useWorkspaceTransfer } = await server.ssrLoadModule('/src/composables/useWorkspaceTransfer.ts')
  const { findNoteByTitle, buildBacklinkIndex } = await server.ssrLoadModule('/src/composables/useNoteLinks.ts')
  const { default: i18n } = await server.ssrLoadModule('/src/i18n/index.ts')
  const store = useNoteStore()
  const ws = useWorkspaceStore()
  const transfer = useWorkspaceTransfer()
  let switches
  const app = createSSRApp({ setup() { switches = useWorkspaceSwitch(); return () => null } })
  await renderToString(app.use(pinia).use(i18n))

  await assert.rejects(store.saveMetadataToCloud())
  await assert.rejects(store.createNote())
  assert.deepEqual(writes, [])
  for (index of [new Error('读取失败'), ' ', '{', 'null', '{}', '{"notes":[null]}',
    '{"notes":[],"groups":[null]}', '{"notes":[{"id":"a","title":"A"},{"id":"a","title":"B"}]}', '{"version":3,"notes":[]}']) {
    await store.initialize()
    assert(store.loadError)
    store.setFilterDirectory(null)
    await assert.rejects(store.createNote())
    await assert.rejects(store.saveMetadataToCloud())
    await store.scanOrphanFiles()
    await store.flushPendingSave()
    assert.equal(store.notes.length, 0)
    assert.deepEqual(writes, [])
  }
  index = missing
  directories = '{}'
  await switches.reloadWorkspaceData()
  assert(store.loadError)
  assert.deepEqual(writes, [])
  directories = '{"version":1,"directories":[]}'
  diskEntries = new Error('模拟磁盘扫描失败')
  await switches.reloadWorkspaceData()
  assert(store.loadError)
  assert(!writes.some(([cmd]) => cmd === 'write_metadata' || cmd === 'write_note'))
  diskEntries = [{ path: '记录.md', fileName: '记录.md', size: 9, modified: 10 }]
  files.set('记录.md', '保留原文')
  await switches.reloadWorkspaceData()
  assert.equal(store.loadError, null)
  assert.deepEqual(JSON.parse(index).notes.map(n => n.fileName), ['记录.md'])
  assert.equal(store.currentNote.content, '保留原文')
  assert(!writes.some(([cmd]) => cmd === 'write_note'))
  diskEntries = []
  index = missing
  files.clear()
  await switches.reloadWorkspaceData()
  assert.equal(store.loadError, null)
  assert.equal(JSON.parse(index).notes.length, 1)
  const id = store.currentNote.id
  store.updateNote(id, { content: 'Git 命令' })
  await store.flushPendingSave()
  const link = await store.createNoteWithContent('引用', '[[git  命令|快捷链接]]')
  store.updateNote(id, { content: 'G' })
  store.updateNote(id, { content: '新名称' })
  await store.flushPendingSave()
  await store.reload()
  assert.deepEqual(store.notes.find(n => n.id === id).aliases, ['Git 命令'])
  assert.equal(findNoteByTitle(store.notes, 'Git 命令')?.id, id)
  assert.equal(buildBacklinkIndex(store.notes).get(id)[0].sourceId, link.id)
  assert.equal(files.get(link.fileName), '[[git  命令|快捷链接]]')
  store.updateNote(id, { content: '未引用的题名' })
  await store.flushPendingSave()
  assert.deepEqual(store.notes.find(n => n.id === id).aliases, ['Git 命令'])

  writes.length = 0
  targetIndex = '{'
  transfer.requestNoteTransfer(id, '题名')
  await assert.rejects(transfer.commitTransfer('b', '', 'move'))
  assert.deepEqual(writes, [])
  assert.deepEqual(await Promise.all([store.renameNoteFile(id, '第一篇'), store.renameNoteFile(link.id, '第二篇')]), [true, true])
  failedWrite = 'write_metadata'
  const originalId = ws.currentId
  assert.equal(await store.renameNoteFile(id, '落盘失败'), false)
  assert(files.has('落盘失败.md'))
  await assert.rejects(store.reload(), /模拟磁盘写满/)
  await switches.switchWorkspace('b')
  assert.equal(ws.currentId, originalId)
  assert(store.saveRetryPending)
  assert.equal(store.notes.find(n => n.id === id).fileName, '落盘失败.md')
  failedWrite = undefined
  await store.retryPendingSave()
  assert.equal(store.saveError, null)
  assert(!store.saveRetryPending)
  assert.equal(JSON.parse(index).notes.find(n => n.id === id).fileName, '落盘失败.md')
  failedWrite = 'write_note'
  store.updateNote(id, { content: '保留这次编辑' })
  await switches.switchWorkspace('b')
  assert.equal(ws.currentId, originalId)
  assert.equal(store.notes.find(n => n.id === id).content, '保留这次编辑')
  failedWrite = undefined
  await store.flushPendingSave()
  assert.equal(files.get('落盘失败.md'), '保留这次编辑')
  targetIndex = index
  await switches.switchWorkspace('b')
  assert.equal(ws.currentId, 'b')
  assert.equal(store.loadError, null)
  console.log('索引损坏停写、新库初始化、首行旧链接、跨空间传输、并发改名、失败重试与切换保护通过')
} catch (e) {
  for (const args of errors.slice(-2)) originalError(...args)
  throw e
} finally {
  console.error = originalError
  clearMocks()
  await server.close()
}
