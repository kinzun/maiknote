// Node 24。仅用合成笔记和内存 IPC，覆盖同一轮本地与模型结果的合并、确认和失败路径。
import assert from 'node:assert/strict'
import { createServer } from 'vite'
import { createPinia, setActivePinia } from 'pinia'
import { ref } from 'vue'
import { mockIPC, clearMocks } from '@tauri-apps/api/mocks'

globalThis.localStorage = { getItem: () => null, setItem() {} }
globalThis.window = { crypto, setTimeout, clearTimeout }
const server = await createServer({ optimizeDeps: { noDiscovery: true, include: [] }, server: { middlewareMode: true, hmr: false, watch: null } })
let sent
let calls = 0
let reply
mockIPC(async (cmd, args) => {
  if (cmd === 'secret_get') return ''
  if (cmd === 'ai_chat_cancel') return
  if (cmd !== 'ai_chat_stream') throw Error(cmd)
  calls++
  sent = JSON.parse(JSON.parse(args.body).messages[1].content)
  const result = await reply()
  if (!result) return args.onEvent.onmessage({ type: 'error' })
  const data = JSON.stringify({ choices: [{ message: { content: JSON.stringify(result) } }] })
  args.onEvent.onmessage({ type: 'chunk', data })
  args.onEvent.onmessage({ type: 'done' })
})

try {
  setActivePinia(createPinia())
  const { useNoteTopics } = await server.ssrLoadModule('/src/composables/useNoteTopics.ts')
  const { useSettingStore } = await server.ssrLoadModule('/src/stores/settingStore.ts')
  const { settings } = useSettingStore()
  Object.assign(settings, { aiModel: 'mock', aiUrl: 'http://localhost:1234', autoDiscoverGroups: true })
  const notes = ref([
    { id: 'direct', title: 'Git｜合并分支', rejectedGroups: ['其他工具'] },
    { id: 'first', title: '校对草稿' },
    { id: 'second', title: '修订草稿' },
    { id: 'move', title: '移交记录', smartGroup: '备忘' },
    { id: 'invalid', title: '地址 10.0.0.1', rejectedGroups: ['校对'] },
    { id: 'fixed', title: '固定笔记', smartGroup: '备忘', groupManual: true },
  ].map(note => ({ ...note, content: '合成正文', updatedAt: 1 })))
  const [direct, first, second, move, invalid, fixed] = notes.value
  const topics = useNoteTopics(notes, () => {}, async () => {})
  const review = topics.topicReview
  topics.loadSmartGroups(undefined, ['Git', '备忘'], [])
  topics.requestTopicReview()
  await topics.generateTopics()
  assert.equal(review.value, null)
  assert.equal(calls, 0)

  settings.smartOrganizeEnabled = true
  assert(topics.updateSmartGroup('Git', { aliases: ['版本控制'] }))
  assert(!topics.createSmartGroup('工具', { aliases: ['ＧＩＴ'] }))
  assert(!topics.createSmartGroup('工具', { aliases: ['版本 控制'] }))
  assert(!topics.updateSmartGroup('备忘', { name: '版本控制' }))
  assert(!topics.updateSmartGroup('备忘', { aliases: ['Git'] }))
  assert(topics.existingGroupRecord('版本控制')?.name === 'Git')

  topics.requestTopicReview({ includeGrouped: true })
  reply = () => null
  await topics.generateTopics()
  assert.match(review.value.aiError, /模型请求失败/)
  assert.equal(review.value.error, undefined)
  assert.equal(review.value.localMatched, 1)
  assert.deepEqual(sent.map(item => item.title), [first.title, second.title, move.title])
  assert.equal(sent[0].excerpt, first.content)
  assert.equal(sent[2].excerpt, undefined)
  assert.equal(review.value.aiAnalyzed, 0)

  reply = () => ({ groups: [
    { group: '校对', ids: [1, 2], reason: '措辞修订' },
    { group: 'Git', ids: [3] },
  ] })
  await topics.generateTopics()
  assert.equal(review.value.aiError, undefined)
  assert.equal(review.value.aiAnalyzed, sent.length)
  assert.equal(review.value.items.length, 4)
  await topics.applyTopicSelection({
    assignments: [review.value.items[0], { noteId: first.id, group: '校对', createIfMissing: true }],
    ignored: [{ noteId: move.id, group: 'Git' }],
    deferred: [{ noteId: second.id, group: '校对', reason: '措辞修订' }],
  })
  assert.equal(direct.smartGroup, 'Git')
  assert.deepEqual(direct.rejectedGroups, ['其他工具'])
  assert.equal(move.smartGroup, '备忘')
  assert.deepEqual(move.rejectedGroups, ['git'])
  assert.equal(first.smartGroup, '校对')
  assert.equal(second.groupId, undefined)
  assert.equal(second.smartGroup, undefined)
  assert.deepEqual(second.groupSuggestion, { name: '校对', groupId: first.groupId, reason: '措辞修订', source: 'ai' })
  assert.deepEqual(invalid.rejectedGroups, ['校对'])
  assert(fixed.groupManual)

  // 模型报错前若内容发生变化，旧的本地结果也必须作废。
  topics.requestTopicReview({ includeGrouped: true })
  reply = () => { first.content = '已修改'; return null }
  await topics.generateTopics()
  assert.match(review.value.error, /已变更/)
  assert.equal(review.value.aiError, undefined)
  await topics.applyTopicSelection({ assignments: review.value.items })
  assert.equal(second.smartGroup, undefined)

  reply = () => null
  await topics.generateTopics()
  assert.match(review.value.aiError, /模型请求失败/)
  await topics.applyTopicSelection({ assignments: review.value.items })
  assert.equal(second.smartGroup, '校对')
  assert.equal(review.value, null)

  // 旧数据存在同名别名时，不可因分组顺序将原笔记误归入第一个组，或悄悄新建组。
  const legacy = ref([{ ...direct, groupId: undefined, smartGroup: '仓库', groupManual: true }])
  const migrated = useNoteTopics(legacy, () => {}, async () => {})
  migrated.loadSmartGroups([
    { id: 'a', name: 'Git', aliases: ['仓库'] },
    { id: 'b', name: 'SVN', aliases: ['仓库'] },
  ], undefined, [])
  assert.equal(legacy.value[0].groupId, undefined)
  assert.equal(legacy.value[0].smartGroup, '仓库')
  assert(legacy.value[0].groupManual)
  assert.equal(migrated.groupList.value.length, 2)
  assert(!migrated.createSmartGroup('仓库'))
  console.log('批量整理回归通过，覆盖开关、别名冲突、实际请求范围、失败重试、本地应用、过期保护、部分建组和拒绝记录')
} finally {
  clearMocks()
  await server.close()
}
