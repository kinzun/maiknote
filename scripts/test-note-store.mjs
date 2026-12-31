// Node 24. 所有磁盘、钥匙串和模型请求都由内存替身接管。
import assert from 'node:assert/strict'
import { createServer } from 'vite'
import { createPinia, setActivePinia } from 'pinia'
import { nextTick } from 'vue'
import { mockIPC, clearMocks } from '@tauri-apps/api/mocks'
import { setTimeout as delay } from 'node:timers/promises'

const local = new Map()
globalThis.localStorage = { getItem: key => local.get(key) ?? null, setItem: (key, value) => local.set(key, value) }
globalThis.window = { crypto, setTimeout: (f, ms) => setTimeout(f, ms === 700 ? 10 : ms), clearTimeout }
const server = await createServer({ optimizeDeps: { noDiscovery: true, include: [] }, server: { middlewareMode: true, hmr: false, watch: null } })
const files = new Map([['旧名.md', '原始命令'], ['AI 标题.md', '外部文件']])
let metadata = { version: 2, notes: [{ id: 'old', fileName: '旧名.md', title: '旧名', createdAt: 1, updatedAt: 1, isPinned: false, isLocked: false }] }
let calls = 0
let slow = false
let offline = false
let paused = null
let groupReply = null
let sentTopics = null
let sentText
const result = { title: 'AI 标题', smartGroup: '开发工具', noteType: '技术命令', tags: ['指令'] }
mockIPC(async (cmd, args) => {
  switch (cmd) {
    case 'secret_get': case 'read_workspaces': return ''
    case 'get_icloud_path': case 'workspace_meta_root': return '/memory'
    case 'read_metadata': return JSON.stringify(metadata)
    case 'write_metadata': metadata = JSON.parse(args.content); return
    case 'list_note_files': return []
    case 'read_note': return files.get(args.fileName)
    case 'write_note':
      if (args.createOnly) assert(!files.has(args.fileName))
      files.set(args.fileName, args.content)
      return args.fileName
    case 'move_note_file': {
      const target = files.has(args.newFileName) ? args.newFileName.replace(/\.md$/, ' 2.md') : args.newFileName
      assert(!files.has(target))
      assert(files.has(args.fileName))
      files.set(target, files.get(args.fileName))
      files.delete(args.fileName)
      return target
    }
    case 'ai_chat_stream': {
      calls++
      if (offline) return args.onEvent.onmessage({ type: 'error' })
      if (paused) await new Promise(resolve => paused.push(resolve))
      if (slow) await delay(80)
      const body = JSON.parse(args.body)
      if (body.stream) sentText = body.messages[1].content
      else sentTopics = JSON.parse(body.messages[1].content)
      const data = JSON.stringify({ choices: [{ message: { content: JSON.stringify(body.stream ? result : groupReply) } }] })
      args.onEvent.onmessage({ type: 'chunk', data })
      args.onEvent.onmessage({ type: 'done' })
      return
    }
    case 'ai_chat_cancel': return
    default: throw Error(cmd)
  }
})

try {
  const { useSettingStore } = await server.ssrLoadModule('/src/stores/settingStore.ts')
  const defaults = useSettingStore(createPinia()).settings
  assert.equal(defaults.shortcuts.showMain, 'Option+Cmd+A')
  assert.equal(defaults.shortcuts.centerWindow, 'Shift+Option+Cmd+A')
  assert.equal(defaults.shortcuts.pin, 'Shift+Cmd+P')
  assert.equal(defaults.pinShortcutScope, 'global')
  const shortcuts = { ...defaults.shortcuts, showMain: 'Option+Cmd+M', centerWindow: '', pin: 'Ctrl+Cmd+P' }
  local.set('maiknote-settings', JSON.stringify({ shortcuts, pinShortcutScope: 'app' }))
  const restored = useSettingStore(createPinia()).settings
  assert.deepEqual(restored.shortcuts, shortcuts)
  assert.equal(restored.pinShortcutScope, 'app')
  local.delete('maiknote-settings')
  console.log('快捷键测试通过，覆盖默认值、旧键位、自定义组合、禁用项和置顶范围')

  setActivePinia(createPinia())
  const { useNoteStore } = await server.ssrLoadModule('/src/stores/noteStore.ts')
  const { findNoteByTitle, buildBacklinkIndex } = await server.ssrLoadModule('/src/composables/useNoteLinks.ts')
  const store = useNoteStore()
  const { settings } = useSettingStore()
  settings.aiUrl = 'http://localhost:1234'
  await store.initialize()
  assert.equal(settings.autoOrganize, false)
  assert.equal(settings.smartOrganizeEnabled, false)
  assert.equal(store.smartView, false)
  await store.requestOrganize('old')
  store.requestTopicReview()
  assert.equal(store.organizationPreview, null)
  assert.equal(store.topicReview, null)
  assert.equal(calls, 0)
  settings.smartOrganizeEnabled = true
  assert.equal(store.smartView, true)
  await store.requestOrganize('old')
  assert.deepEqual(store.organizationPreview.result, result)
  assert.equal(files.get('旧名.md'), '原始命令')
  await store.applyOrganization(result.title, result.smartGroup)
  assert.equal(files.get('AI 标题.md'), '外部文件')
  assert.equal(files.get('AI 标题 2.md'), '原始命令')
  await store.reload()
  assert.equal(store.currentNote.title, 'AI 标题 2')
  assert.equal(store.currentNote.smartGroup, undefined)
  assert.equal(store.currentNote.suggestedGroup, '开发工具')
  assert(!store.smartGroups.includes('开发工具'))
  assert(store.resolveGroupSuggestion('开发工具', '开发工具'))
  assert.equal(store.currentNote.smartGroup, '开发工具')
  assert.equal(store.currentNote.noteType, '技术命令')
  assert.equal(findNoteByTitle(store.activeNotes, '旧名').id, 'old')
  assert.equal(buildBacklinkIndex([...store.activeNotes, { id: 'ref', content: '[[旧名]]' }]).get('old')[0].sourceId, 'ref')
  await store.renameNoteFile('old', '我的标题')
  settings.autoOrganize = true
  store.updateNote('old', { content: '新的正文' })
  await store.flushPendingSave()
  assert.equal(files.get('我的标题.md'), '新的正文')
  const { id } = await store.createNote()
  assert(!store.recentNotes.some(n => n.id === id))
  store.updateNote(id, { content: '一段命令' })
  assert.equal(store.recentNotes[0].id, id)
  await nextTick()
  store.recordCopy()
  assert.equal(store.frequentNotes[0].id, id)
  store.selectNote('old')
  await nextTick()
  const scoreBeforeRename = store.usageScore(id)
  assert.equal(store.recentNotes[0].id, 'old')
  await delay(100)
  assert.equal(calls, 2)
  // 自动改名晚于切换，排到首位的是后台改名的笔记，当前选择和使用次数不受影响。
  assert.equal(store.currentNoteId, 'old')
  assert.equal(store.recentNotes[0].id, id)
  assert.equal(store.recentNotes[0].title, 'AI 标题 2')
  assert.equal(store.recentNotes[0].aliases.at(-1), '一段命令')
  assert.equal(store.recentNotes.filter(n => n.id === id).length, 1)
  assert(store.usageScore(id) <= scoreBeforeRename)
  await store.reload()
  await nextTick()
  assert.equal(store.recentNotes[0].id, id)
  assert.equal(files.get('AI 标题 2.md'), '一段命令')
  store.updateNote(id, { content: '修改后的正文' })
  await store.flushPendingSave()
  assert.equal(files.get('AI 标题 2.md'), '修改后的正文')
  // 本机其他编辑器在模型响应后改过文件，旧建议也不能应用。
  await store.requestOrganize('old')
  files.set('我的标题.md', '外部修改')
  await store.applyOrganization(result.title, result.smartGroup)
  assert(store.organizationPreview.error)
  assert.equal(files.get('我的标题.md'), '外部修改')
  store.closeOrganization()
  await store.reload()
  store.activeNotes.find(n => n.id === 'old').isLocked = true
  assert.equal(await store.renameNoteFile('old', '不可改名'), false)
  await store.requestOrganize('old')
  assert.equal(calls, 3)
  store.activeNotes.find(n => n.id === 'old').isLocked = false
  slow = true
  const stale = store.requestOrganize('old')
  await delay(15)
  store.updateNote('old', { content: '请求后更改' })
  await stale
  assert(store.organizationPreview.error)
  assert(!store.organizationPreview.result)
  store.closeOrganization()
  settings.autoOrganize = false
  const draft = await store.createNote()
  store.updateNote(draft.id, { content: 'mysql -pEXAMPLE' })
  store.finishDraft()
  await store.flushPendingSave()
  await delay(100)
  assert.equal(calls, 4)
  assert.equal(store.currentNote.title, '私密笔记')
  assert.equal(store.currentNote.fileName, '私密笔记.md')
  assert.equal(store.saveError, null)
  slow = false
  const lookup = id => store.activeNotes.find(n => n.id === id)
  const edit = async (id, content) => {
    store.updateNote(id, { content })
    store.finishDraft(id)
    await delay(80)
    await store.flushPendingSave()
  }
  assert.equal(settings.autoGroup, false)
  assert.equal(settings.autoTags, false)
  assert.equal(lookup(id).smartGroup, undefined)
  assert.equal(lookup(id).tags, undefined)
  settings.autoGroup = true
  assert.equal(store.setSmartGroup('old', '流程'), true)
  assert.equal(store.renameSmartGroup('流程', 'Git'), true)
  assert.equal(store.setSmartGroup('old', '../bad'), false)
  const manualName = lookup('old').fileName
  await edit('old', '手动固定不应发送')
  assert.equal(calls, 4)
  assert(store.releaseSmartGroup('old'))
  result.smartGroup = 'git'
  await edit('old', '手动标题也应归类')
  assert.equal(calls, 5)
  assert.equal(lookup('old').smartGroup, 'Git')
  assert.equal(lookup('old').fileName, manualName)
  assert.equal(lookup('old').titleSource, 'manual')
  assert(store.setSmartGroup('old', ''))
  // 即使三篇建议相同，也要确认后才建组。
  result.smartGroup = '发布流程'
  const drafts = []
  for (let i = 0; i < 3; i++) {
    const d = await store.createNoteWithContent('手写 ' + i, '')
    drafts.push(d.id)
    await edit(d.id, '测试版发版 ' + i)
    assert.equal(lookup(d.id).title, '手写 ' + i)
    assert(!store.smartGroups.includes('发布流程'))
  }
  await store.reload()
  assert(drafts.every(k => !lookup(k).smartGroup && lookup(k).suggestedGroup === '发布流程'))
  assert.equal(store.groupSuggestions[0].ids.length, 3)
  assert(store.resolveGroupSuggestion('发布流程', '发布流程'))
  assert(!store.groupSuggestions.length)
  assert(drafts.every(k => lookup(k).smartGroup === '发布流程' && lookup(k).groupManual))
  for (const k of drafts) assert(store.releaseSmartGroup(k))
  assert(lookup('old').groupManual && !lookup('old').smartGroup)
  settings.autoDiscoverGroups = false
  result.smartGroup = '尚未存在'
  const another = await store.createNote()
  await edit(another.id, '新主题关闭')
  assert(!lookup(another.id).smartGroup && !lookup(another.id).suggestedGroup)
  settings.autoGroup = false
  settings.autoTags = true
  await edit('old', '只更新关键词')
  assert.deepEqual(lookup('old').tags, result.tags)
  assert.equal(lookup('old').fileName, manualName)
  assert(!lookup('old').smartGroup)
  settings.autoTags = false
  const before = new Map(files)
  assert(store.createSmartGroup('人工分组'))
  await store.requestOrganize(id)
  await store.applyOrganization('不要改名', '人工分组', { name: false, group: true, tags: false, groupPicked: true })
  assert(lookup(id).groupManual && lookup(id).smartGroup === '人工分组')
  assert.equal(lookup(id).tags, undefined)
  assert.deepEqual(files, before)

  settings.autoDiscoverGroups = true
  // 整库默认只整理待整理；显式开启 includeGrouped 时对非锁定且非人工指定的已分组笔记发送脱敏标签和标题，取消预览不修改。
  lookup(another.id).isLocked = true
  store.requestTopicReview({ includeGrouped: true })
  assert.equal(store.reviewNotes.length, 3)
  groupReply = { groups: [{ group: '发布管理', ids: [1, 2, 3] }] }
  await store.generateTopics()
  assert.equal(sentTopics.length, 3)
  assert(!JSON.stringify(sentTopics).includes('测试版发版'))
  assert(store.topicReview.groups.length)
  store.closeTopicReview()
  assert(drafts.every(k => lookup(k).smartGroup === '发布流程'))
  store.requestTopicReview({ includeGrouped: true })
  await store.generateTopics()
  store.setSmartGroup(drafts[0], '固定')
  await store.applyTopics()
  assert(store.topicReview.error)
  assert.equal(lookup(drafts[0]).smartGroup, '固定')
  assert(store.releaseSmartGroup(drafts[0]))
  await store.generateTopics()
  await store.applyTopics()
  await store.reload()
  assert(!store.smartGroups.includes('发布管理'))
  assert(drafts.every(k => lookup(k).suggestedGroup === '发布管理'))
  assert(store.resolveGroupSuggestion('发布管理', 'Git'))
  assert(drafts.every(k => lookup(k).smartGroup === 'Git' && lookup(k).groupManual))
  assert(!store.smartGroups.includes('发布管理'))
  assert.deepEqual(files, before)
  assert.equal(lookup(id).smartGroup, '人工分组')
  assert.equal(lookup(another.id).smartGroup, undefined)
  console.log('独立开关、手动固定、新组确认、整库预览和跨重载持久化通过')
  result.title = 'MySQL｜连接示例'
  await store.requestOrganize(draft.id)
  assert.equal(sentText, 'mysql -pEXAMPLE')
  assert.deepEqual(store.organizationPreview.result, result)
  store.closeOrganization()
  settings.autoOrganize = true
  await edit(draft.id, 'mysql -pEXAMPLE\n密码：示例')
  assert.equal(sentText, 'mysql -pEXAMPLE\n密码：示例')
  assert.equal(lookup(draft.id).titleSource, 'ai')
  assert.equal(lookup(draft.id).fileName, result.title + '.md')
  assert.equal(files.get(lookup(draft.id).fileName), sentText)
  // 保留子开关、视图偏好和已有整理结果，终止已排队及飞行中的任务。
  settings.autoGroup = true
  settings.autoTags = true
  settings.groupPrompt = '保留此提示词'
  const queued = await store.createNote()
  const callsBefore = calls
  store.updateNote(queued.id, { content: '本地保存' })
  store.finishDraft()
  settings.smartOrganizeEnabled = false
  assert.equal(store.smartView, false)
  assert.equal(store.setSmartGroup(queued.id, '测试'), false)
  const usageBefore = local.get('note-usage:icloud')
  store.recordCopy()
  await edit(queued.id, '关掉后继续编辑')
  assert.equal(files.get('关掉后继续编辑.md'), '关掉后继续编辑')
  assert.equal(local.get('note-usage:icloud'), usageBefore)
  assert.equal(calls, callsBefore)
  assert.equal(lookup(id).smartGroup, '人工分组')
  settings.smartOrganizeEnabled = true
  assert(store.smartView && settings.autoGroup && settings.autoTags && settings.autoOrganize)
  assert.equal(settings.groupPrompt, '保留此提示词')
  assert.equal(calls, callsBefore)
  slow = true
  const inFlight = store.requestOrganize(queued.id)
  store.requestTopicReview({ includeGrouped: true })
  const reviewing = store.generateTopics()
  await delay(15)
  assert.equal(calls, callsBefore + 2)
  settings.smartOrganizeEnabled = false
  await Promise.all([inFlight, reviewing])
  await delay(100)
  assert.equal(store.organizationPreview, null)
  assert.equal(store.topicReview, null)
  assert.equal(lookup(queued.id).title, '关掉后继续编辑')
  settings.smartOrganizeEnabled = true
  store.smartView = false
  settings.smartOrganizeEnabled = false
  settings.smartOrganizeEnabled = true
  assert.equal(store.smartView, false)
  await store.flushPendingSave()
  // 从旧索引导入目录和空文件夹，手动归属优先。之后不再因重载重新导入。
  const { useDirectoryStore } = await server.ssrLoadModule('/src/stores/directoryStore.ts')
  const folder = { id: 'dir', name: '笔记目录' }
  useDirectoryStore().directories = [folder, {id: 'empty',name:'空目录'}]
  delete metadata.groups
  delete metadata.smartGroups
  for (const n of metadata.notes) if (n.id === id || n.id === queued.id) n.directoryId = folder.id
  await store.reload()
  assert(lookup(queued.id).groupManual && lookup(queued.id).smartGroup === '笔记目录')
  assert.equal(lookup(id).smartGroup, '人工分组')
  assert(store.smartGroups.includes('空目录'))
  assert(store.createSmartGroup('新分组'))
  assert(!store.createSmartGroup(' 新 分 组 '))
  assert(store.renameSmartGroup('空目录', '资料'))
  assert(store.deleteSmartGroup('笔记目录'))
  await store.flushPendingSave()
  await store.reload()
  assert(!store.smartGroups.includes('空目录') && !store.smartGroups.includes('笔记目录'))
  assert(store.smartGroups.includes('新分组') && store.smartGroups.includes('资料'))
  assert.equal(lookup(queued.id).directoryId, 'dir')
  assert(!lookup(queued.id).smartGroup && !lookup(queued.id).groupManual)
  assert(store.reviewBreakdown.inbox.some(n => n.id === queued.id))
  assert(store.reviewBreakdown.manual.some(n => n.id === 'old'))
  assert(store.reviewBreakdown.locked.some(n => n.id === another.id))
  store.requestTopicReview({ includeGrouped: true })
  groupReply = { groups: [] }
  await store.generateTopics()
  assert.deepEqual(store.topicReview.groups, [])
  assert.equal(store.topicReview.analyzed, store.reviewBreakdown.eligible.length)
  store.closeTopicReview()
  slow = false
  settings.autoGroup = true
  result.smartGroup = '建议忽略'
  await edit(queued.id, '相同内容')
  assert(store.resolveGroupSuggestion('建议忽略', null))
  await store.flushPendingSave()
  await store.reload()
  assert(!lookup(queued.id).suggestedGroup)
  await store.requestOrganize(queued.id)
  await store.applyOrganization('', result.smartGroup, { name:false, group:true, tags:false })
  assert(!lookup(queued.id).suggestedGroup)
  result.smartGroup = '新分组'
  await edit(queued.id, '选择已有分组')
  assert.equal(lookup(queued.id).smartGroup, '新分组')
  result.smartGroup = '资料'
  await edit(queued.id, '已有归属仅推荐')
  assert.equal(lookup(queued.id).smartGroup, '新分组')
  assert.equal(lookup(queued.id).suggestedGroup, '资料')
  assert(store.setSmartGroup(queued.id, 'Git'))
  assert(!store.resolveGroupSuggestion('资料', '资料'))
  assert.equal(lookup(queued.id).smartGroup, 'Git')
  await store.flushPendingSave()
  const unchangedFiles = new Map(files)
  result.smartGroup = '资料'
  result.reason = '资料记录'
  await store.requestGroupSuggestion(queued.id)
  assert(store.organizationPreview.groupOnly)
  assert.equal(store.organizationPreview.groupReason, '资料记录')
  const originalPreview = store.organizationPreview.result
  result.smartGroup = '系统工具'
  result.reason = '主要是工具命令'
  await store.regenerateGroup()
  assert.equal(store.organizationPreview.result, originalPreview)
  assert.equal(originalPreview.smartGroup, '系统工具')
  assert.equal(store.organizationPreview.groupReason, '主要是工具命令')
  assert(!store.smartGroups.includes('系统工具'))
  store.closeOrganization()
  assert.equal(lookup(queued.id).smartGroup, 'Git')
  await store.requestGroupSuggestion(queued.id)
  await store.applyOrganization('不应改名', '系统工具', { name:true, group:true, tags:true, groupPicked:true, createGroup:true })
  assert.equal(lookup(queued.id).smartGroup, '系统工具')
  assert(lookup(queued.id).groupManual && store.smartGroups.includes('系统工具'))
  assert.deepEqual(files, unchangedFiles)
  assert(store.deleteSmartGroup('系统工具'))
  assert(!lookup(queued.id).groupManual)
  store.requestTopicReview()
  groupReply = {groups:[{group:'资料',ids:[1],reason:'内容属于资料'}]}
  await store.generateTopics()
  assert.equal(store.topicReview.reasons[store.reviewNotes[0].id], '内容属于资料')
  store.closeTopicReview()
  const newNote = lookup(queued.id)
  assert.equal(newNote.smartGroup, undefined)
  assert.equal(newNote.ignoredGroup, undefined)
  await store.flushPendingSave()
  // 使用真实序列化路径模拟应用重启，缓存只复用经过确认的完整结果。
  settings.autoOrganize = settings.autoGroup = settings.autoTags = false
  const multi = await store.createNote()
  await edit(multi.id, '第一段命令记录\\n第二段命令记录')
  Object.assign(result, {
    title: '系统运维备忘', smartGroup: '资料', tags: ['网络', '数据库'],
    topics: ['Linux 调整默认路由', 'Redis 清理数据'], reason: '含两类运维操作',
  })
  await store.requestOrganize(multi.id)
  assert.equal(lookup(multi.id).aiAnalysis, undefined)
  await store.applyOrganization(result.title, result.smartGroup)
  await store.reload()
  const record = lookup(multi.id).aiAnalysis
  assert.equal(record.version, 2)
  assert.equal(record.reason, result.reason)
  assert.deepEqual(record.topics, result.topics)
  assert(!JSON.stringify(record).includes('第一段命令记录'))
  // 旧版本可能把仅分组的分析误标为完整结果，必须重新请求一次。
  record.version = 1
  const legacyCalls = calls
  await store.requestOrganize(multi.id)
  assert.equal(calls, legacyCalls + 1)
  assert(!store.organizationPreview.cached)
  await store.applyOrganization(result.title, result.smartGroup)
  assert.equal(lookup(multi.id).aiAnalysis.version, 2)
  const beforeCache = calls
  await store.requestOrganize(multi.id)
  assert.equal(calls, beforeCache)
  assert(store.organizationPreview.cached)
  assert.deepEqual(store.organizationPreview.result.topics, result.topics)
  await store.requestOrganize(multi.id, true)
  assert.equal(calls, beforeCache + 1)
  assert(!store.organizationPreview.cached)
  store.closeOrganization()
  store.requestTopicReview({ includeGrouped: true })
  groupReply = { groups: [] }
  await store.generateTopics()
  assert.deepEqual(sentTopics.find(n => n.title === result.title).topics, result.topics)
  store.closeTopicReview()
  settings.organizePrompt = '更换整理规则'
  await store.requestOrganize(multi.id)
  assert(!store.organizationPreview.cached)
  store.closeOrganization()
  const file = lookup(multi.id).fileName
  const oldText = files.get(file)
  files.set(file, '外部编辑后的内容')
  await store.reload()
  assert(!lookup(multi.id).aiAnalysis)
  files.set(file, oldText)
  await store.reload()
  assert(lookup(multi.id).aiAnalysis)
  await edit(multi.id, '编辑器内修改')
  assert(!lookup(multi.id).aiAnalysis)

  // ---- 新架构核心回归：本地确定性规则、旧建议转正、建组即时收编、防误伤、分组画像与一站式应用 ----
  const gitA = await store.createNoteWithContent('Git｜处理合并冲突', 'git status')
  const gitB = await store.createNoteWithContent('Git｜生成提交信息', 'git diff --cached')
  const rsyncNote = await store.createNoteWithContent('rsync｜目录同步命令', 'rsync -av --exclude=.git a b')
  lookup(rsyncNote.id).tags = ['rsync', '排除git', '目录同步']
  // 模拟历史残留状态：已存在 Git 分组，但两篇待整理笔记残留了 suggestedGroup: 'Git'
  lookup(gitA.id).suggestedGroup = 'Git'
  lookup(gitA.id).groupSuggestion = { name: 'Git', source: 'ai' }
  lookup(gitB.id).suggestedGroup = 'Git'
  lookup(gitB.id).groupSuggestion = { name: 'Git', source: 'ai' }
  await store.flushPendingSave()

  // 1) 点击「整理全部」（默认待整理）：两篇 Git 笔记 0ms 本地直通，绝不被旧 suggestedGroup 锁死；rsync 不被「排除git」误伤
  const callsBeforeRule = calls
  store.requestTopicReview()
  groupReply = { groups: [{ group: '同步工具', ids: [1], reason: 'rsync 同步命令' }] }
  await store.generateTopics()
  assert.equal(store.topicReview.localMatched, 2)
  assert.equal(store.topicReview.aiAnalyzed, store.reviewBreakdown.inbox.length - 2)
  assert(store.topicReview.items.some(i => i.noteId === gitA.id && i.group === 'Git' && i.source === 'rule'))
  assert(store.topicReview.items.some(i => i.noteId === gitB.id && i.group === 'Git' && i.source === 'rule'))
  assert(!store.topicReview.items.some(i => i.noteId === rsyncNote.id && i.group === 'Git'))
  assert.equal(calls, callsBeforeRule + 1)

  // 2) 一站式弹窗内同时完成：归入已有组 + 创建新组并归入 + 忽略建议
  await store.applyTopicSelection({
    assignments: [
      { noteId: gitA.id, group: 'Git', source: 'rule' },
      { noteId: gitB.id, group: 'Git', source: 'rule' },
      { noteId: rsyncNote.id, group: '同步工具', createIfMissing: true, source: 'ai' },
    ],
  })
  assert.equal(lookup(gitA.id).smartGroup, 'Git')
  assert(lookup(gitA.id).groupId)
  assert.equal(lookup(gitA.id).suggestedGroup, undefined)
  assert.equal(lookup(gitB.id).smartGroup, 'Git')
  assert.equal(lookup(rsyncNote.id).smartGroup, '同步工具')
  assert(store.smartGroups.includes('同步工具'))
  // 3) 分组画像覆盖非手动归类笔记（不再要求 groupManual 才有示例和关键词）
  const syncProfile = store.groupProfiles.find(p => p.name === '同步工具')
  assert(syncProfile && syncProfile.examples.includes('rsync｜目录同步命令'))
  assert(syncProfile.keywords.includes('rsync'))
  // 4) 重命名分组不再把自动归类笔记强行锁死为 groupManual
  assert(!lookup(gitA.id).groupManual)
  assert(store.renameSmartGroup('Git', 'Git工具'))
  assert.equal(lookup(gitA.id).smartGroup, 'Git工具')
  assert(!lookup(gitA.id).groupManual)
  assert(!lookup(gitA.id).groupLock)
  // 5) 新建分组即时预演 + 一步收编待整理笔记 + 解除历史拒绝拦截
  const dockerNote = await store.createNoteWithContent('Docker｜容器日志查看', 'docker logs -f app')
  lookup(dockerNote.id).rejectedGroups = ['docker']
  lookup(dockerNote.id).ignoredGroup = 'Docker'
  const matches = store.previewNewGroupMatches('Docker')
  assert.deepEqual(matches.map(n => n.id), [dockerNote.id])
  assert(store.createSmartGroup('Docker', { aliases: ['容器'], adoptIds: matches.map(n => n.id) }))
  assert.equal(lookup(dockerNote.id).smartGroup, 'Docker')
  assert.equal(lookup(dockerNote.id).rejectedGroups, undefined)
  assert.equal(lookup(dockerNote.id).ignoredGroup, undefined)
  await store.flushPendingSave()
  await store.reload()
  assert.equal(lookup(dockerNote.id).smartGroup, 'Docker')
  assert.deepEqual(store.existingGroupRecord('容器')?.name, 'Docker')
  // 同一条明确前缀在只开分组、叠加关键词、模型失败时应有相同归属。
  settings.autoGroup = true
  const localBefore = calls
  const prefixOnly = await store.createNoteWithContent('Docker｜查看镜像', '')
  await edit(prefixOnly.id, '列出本地镜像')
  assert.equal(lookup(prefixOnly.id).smartGroup, 'Docker')
  assert.equal(calls, localBefore)
  settings.autoTags = true
  Object.assign(result, { smartGroup: '资料', tags: ['镜像'] })
  const prefixMixed = await store.createNoteWithContent('容器｜删除镜像', '')
  await edit(prefixMixed.id, '回收镜像')
  assert.equal(calls, localBefore + 1)
  assert.equal(lookup(prefixMixed.id).smartGroup, 'Docker')
  assert.equal(lookup(prefixMixed.id).groupSource, 'rule')
  assert.deepEqual(lookup(prefixMixed.id).tags, ['镜像'])
  await edit(prefixMixed.id, '更新回收步骤')
  assert.equal(lookup(prefixMixed.id).suggestedGroup, undefined)
  offline = true
  const failed = await store.createNoteWithContent('Docker｜重启服务', '')
  await edit(failed.id, '重启命令')
  assert.equal(lookup(failed.id).smartGroup, 'Docker')
  assert.equal(lookup(failed.id).aiAnalysis, undefined)
  assert.equal(lookup(failed.id).tags, undefined)
  const manualFallback = await store.createNoteWithContent('Docker｜更新服务', '更新命令')
  await store.requestOrganize(manualFallback.id)
  assert(store.organizationPreview.localOnly)
  assert.equal(store.organizationPreview.result.smartGroup, 'Docker')
  assert.equal(lookup(manualFallback.id).smartGroup, undefined)
  await store.applyOrganization('不应改名', 'Docker')
  assert.equal(lookup(manualFallback.id).title, 'Docker｜更新服务')
  assert.equal(lookup(manualFallback.id).smartGroup, 'Docker')
  assert.equal(lookup(manualFallback.id).tags, undefined)
  offline = false

  // 请求交错期间新建空白笔记、另一篇完成归组，都不应令剩余请求失效。
  const concurrent = [await store.createNoteWithContent('备忘甲', ''), await store.createNoteWithContent('备忘乙', '')]
  paused = []
  for (const draft of concurrent) {
    store.updateNote(draft.id, { content: '会议内容' + draft.id })
    store.finishDraft(draft.id)
  }
  for (let i = 0; paused.length < 2 && i < 100; i++) await delay(10)
  assert.equal(paused.length, 2)
  await store.createNote()
  for (const resume of paused) {
    resume()
    await delay(40)
  }
  paused = null
  await store.flushPendingSave()
  await store.reload()
  for (const draft of concurrent) {
    assert.equal(lookup(draft.id).smartGroup, '资料')
    assert.deepEqual(lookup(draft.id).tags, ['镜像'])
  }

  // 如果请求期间新建分组，需要按新名称重新匹配，不能写回过期建议。
  settings.autoTags = false
  const updatedGroup = await store.createNoteWithContent('新系列｜第一篇', '')
  paused = []
  store.updateNote(updatedGroup.id, { content: '新的主题' })
  store.finishDraft(updatedGroup.id)
  for (let i = 0; !paused.length && i < 100; i++) await delay(10)
  assert.equal(paused.length, 1)
  assert(store.createSmartGroup('新系列'))
  paused[0]()
  paused = null
  for (let i = 0; !lookup(updatedGroup.id).smartGroup && i < 100; i++) await delay(10)
  assert.equal(lookup(updatedGroup.id).smartGroup, '新系列')
  assert.equal(lookup(updatedGroup.id).groupSource, 'rule')

  // 换正文后只做分组，不得把原有标题与标签认作对新正文的分析。
  settings.autoTags = settings.autoGroup = false
  const changed = await store.createNote()
  await edit(changed.id, '查询日志')
  Object.assign(result, { title: '查看旧日志', tags: ['旧日志'], topics: ['查看旧日志'] })
  await store.requestOrganize(changed.id)
  await store.applyOrganization(result.title, result.smartGroup)
  assert(lookup(changed.id).aiAnalysis.contentRulesHash)
  settings.autoGroup = true
  Object.assign(result, { title: '备份数据库', tags: ['数据库'], topics: ['导出数据'] })
  await edit(changed.id, '导出数据备份')
  assert.deepEqual(lookup(changed.id).aiAnalysis.topics, ['导出数据'])
  assert(!lookup(changed.id).aiAnalysis.contentRulesHash)
  const beforeReopen = calls
  await store.requestOrganize(changed.id)
  assert.equal(calls, beforeReopen + 1)
  assert.equal(store.organizationPreview.result.title, '备份数据库')
  assert.deepEqual(store.organizationPreview.result.tags, ['数据库'])
  store.closeOrganization()
  settings.autoGroup = false
  const imported = await store.createNoteWithContent('导入的旧名', '导入正文')
  store.selectNote(changed.id)
  await nextTick()
  assert(await store.renameNoteFile(imported.id, '手动改名'))
  assert.equal(store.recentNotes[0].id, imported.id)
  assert.equal(store.recentNotes[0].aliases.at(-1), '导入的旧名')
  assert(!store.frequentNotes.some(n => n.id === imported.id))
  await store.requestOrganize(changed.id)
  await store.applyOrganization('', '', { name: false, group: false, tags: true })
  assert.equal(store.recentNotes[0].id, imported.id)
  const namedBlank = await store.createNote()
  assert(!store.recentNotes.some(n => n.id === namedBlank.id))
  assert(await store.renameNoteFile(namedBlank.id, '已命名的草稿'))
  assert.equal(store.recentNotes[0].id, namedBlank.id)
  settings.smartOrganizeEnabled = false
  const untracked = await store.createNote()
  await nextTick()
  const beforeManual = local.get('note-usage:icloud')
  await store.renameNoteFile(imported.id, '关闭时改名')
  assert.equal(local.get('note-usage:icloud'), beforeManual)
  settings.smartOrganizeEnabled = true
  store.updateNote(untracked.id, { content: '开启后才写入' })
  assert.equal(store.recentNotes[0].id, untracked.id)
  await store.flushPendingSave()
  console.log('最近使用通过，覆盖新建、导入、切走后 AI 改名、手动改名、旧名、频率、总开关和重载')
  console.log('本地分组优先、模型失败、交错响应与部分缓存失效通过')
  console.log('新架构回归通过：本地确定性直通、旧建议转正、防误伤、分组画像、无副作用改名、建组即时收编与持久化')
  console.log('JSON 要点、缓存命中、强制重算、规则与内外部修改失效通过')
  console.log('目录继承、空组管理、确认与忽略、手动保护通过')
  console.log('总开关测试通过，覆盖手动入口、自动任务、关闭时取消请求、使用记录及重新开启')
  console.log('笔记保存测试通过，覆盖手动与自动整理原样发送、重名、正文、旧名链接、重新加载、使用记录、过期响应、文件名保护')
} finally {
  clearMocks()
  await server.close()
}
