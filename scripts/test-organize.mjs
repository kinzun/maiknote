import assert from 'node:assert/strict'
import { mockIPC, clearMocks } from '@tauri-apps/api/mocks'
import { DEFAULT_GROUP_PROMPT, DEFAULT_ORGANIZE_PROMPT, discoverTopics, suggestGroup, groupKey, isSensitive, organizeNote, validGroupName } from '../src/utils/smartOrganize.ts'
import { buildGroupProfiles, buildLearnedPrefixes, buildSafeExcerpt, collectRecentTitles, findGroupByNameOrAlias, matchGroupLocally, normalizeDescription, previewMatchesForNewGroup } from '../src/utils/groupMatcher.ts'

globalThis.window = { crypto }
const settings = { aiUrl: 'http://127.0.0.1:3800/v1/chat/completions', aiModel: 'test', aiKey: '', organizePrompt: '保留英文' }
const content = 'echo "set mouse=" >> ~/.vimrc'
const target = { title: 'Vim｜关闭鼠标', tags: ['Vim', 'set mouse'], smartGroup: '编辑器', noteType: '技术命令' }
const run = (text = content, config = settings, signal = new AbortController().signal) => organizeNote(text, config, signal)

let answer = target
const calls = []
let messages, stream
let padded = false
mockIPC((command, args) => {
  calls.push(command)
  if (command === 'ai_chat_cancel' || !answer) return
  const request = JSON.parse(args.body)
  messages = request.messages
  stream = request.stream
  const frame = piece => 'data: ' + JSON.stringify({ choices: [{ delta: { content: piece } }] }) + '\r\n'
  const output = JSON.stringify(answer)
  const reasoning = JSON.stringify({ choices: [{ delta: { reasoning_content: '不参与输出' } }] })
  const data = stream
    ? (padded ? ('data: ' + reasoning + '\n').repeat(10000) : '') + frame(output.slice(0, 7)) + frame(output.slice(7)) + 'data: [DONE]'
    : JSON.stringify({ choices: [{ message: { reasoning_content: 'x'.repeat(520000), content: output } }] })
  for (const chunk of [data.slice(0, 2), data.slice(2, 11), data.slice(11)]) {
    args.onEvent.onmessage({ type: 'chunk', data: chunk })
  }
  args.onEvent.onmessage({ type: 'done' })
})

assert.equal(isSensitive(DEFAULT_ORGANIZE_PROMPT), false)
assert.equal(isSensitive(DEFAULT_GROUP_PROMPT), false)
for (const invalid of [' ', '系统/配置', '..', 'git\n', '待整理', '待 整理', 'i'.repeat(25), 'password=demo', 'https://example.test', '10.0.0.1', 'Git\u202e']) {
  assert.equal(validGroupName(invalid), false)
}
assert(validGroupName('Git 与版本管理'))
assert.equal(groupKey('Ｇit 工具 '), groupKey('git工具'))
await assert.rejects(run('  \n'), /没有内容/)
for (const aiUrl of ['https://example.org', 'http://example.org', 'bad url']) {
  await assert.rejects(run(content, { ...settings, aiUrl }), /检查模型/)
}
assert.equal(calls.length, 0)
assert.deepEqual(await run(), target)
assert.match(messages[0].content, /保留英文/)
assert.deepEqual(messages[1], { role: 'user', content })
assert.deepEqual(calls, ['ai_chat_stream'])
assert.equal(stream, true)
for (const text of ['mysql -u test -pDEMO', 'API_KEY="demo"', '密码：示例', 'Bearer example', 'https://test:demo@example.org', 'token=demo']) {
  assert.deepEqual(await run(text), target)
  assert.deepEqual(messages[1], { role: 'user', content: text })
}
answer = { ...target, topics: ['关闭鼠标', '关闭鼠标', '密码=示例', 42, '编辑器配置'] }
assert.deepEqual((await run()).topics, ['关闭鼠标', '编辑器配置'])
answer = target
const customPrompt = '遇到示例 token=demo 时保留英文术语'
assert.deepEqual(await run(content, { ...settings, organizePrompt: customPrompt }), target)
assert(messages[0].content.includes(customPrompt))
padded = true
assert.deepEqual(await run(), target)
padded = false
for (const bad of [{ title: '../name' }, { title: 'demo.md' }, { title: 'password=demo' }, { tags: ['password=demo'] }, { smartGroup: '路径/名称' }, { noteType: '未知类型' }]) {
  answer = { ...target, ...bad }
  await assert.rejects(run(), /未返回有效/)
}
answer = { ...target, smartGroup: 'git' }
const config = { ...settings, groupPrompt: '合并相同工具' }
const examples = { Git: ['key=secret', '版本回退', '提交信息', '/Private/path', '撤销修改', '第四个例子'], 多余组: ['不应发送'] }
const one = await organizeNote(content, config, new AbortController().signal, ['Git', 'git', 'key=secret'], examples)
assert.equal(one.smartGroup, 'Git')
assert.match(messages[0].content, /合并相同工具/)
assert.match(messages[0].content, /版本回退.*提交信息.*撤销修改/)
assert.doesNotMatch(messages[0].content, /key=secret|Private|第四个例子|不应发送/)
const existingOnly = { ...config, autoDiscoverGroups: false }
assert.equal((await organizeNote(content, existingOnly, new AbortController().signal, ['Git'])).smartGroup, 'Git')
answer = target
const noSuggestion = await organizeNote(content, existingOnly, new AbortController().signal, ['Git'])
assert.deepEqual(noSuggestion, { ...target, smartGroup: '' })
assert.match(messages[0].content, /禁止推荐新组/)
for (const smartGroup of ['', null, '待整理']) {
  answer = { ...target, smartGroup }
  assert.equal((await run()).smartGroup, '')
}
answer = { smartGroup: 'git', reason: '使用了 Git 命令' }
const suggest = () => suggestGroup(content, config, new AbortController().signal, ['Git'], examples, '版本控制')
assert.deepEqual(await suggest(), { smartGroup: 'Git', reason: '使用了 Git 命令' })
assert.match(messages[0].content, /版本控制/)
assert.doesNotMatch(messages[0].content, /key=secret|private/i)
answer = { smartGroup: '待整理', reason: '信息不够' }
assert.deepEqual(await suggest(), { smartGroup: '', reason:'信息不够' })
answer = { smartGroup: 'Git', reason: 'password=demo' }
assert.deepEqual(await suggest(), { smartGroup:'Git' })
answer = { smartGroup: '../非法' }
await assert.rejects(suggest(), /有效的分组/)
const items = ['git log', 'vim', 'vim 鼠标', 'vim 粘贴', '复制', '其它', '冲突', 'key=demo'].map((title, i) => ({
  id: 'real-id-' + i, title, tags: ['命令', 'key=demo', '/private/path'], noteType: '技术命令', content: '不应上传的正文',
}))
items[0].currentGroup = 'git'
items[1].currentGroup = '不应发送'
items[2].currentGroup = 'key=demo'
const discover = (options = config) => discoverTopics(items, ['Git'], options, new AbortController().signal, examples)
answer = { groups: [
  { group: 'git', ids: [1, 1, 7, 90, -1] },
  { group: 'Vim', ids: [2, 3, 3] },
  { group: 'VIM', ids: [4, 7] },
  { group: '剪贴板', ids: [5, 5, 8, '3'] },
  { group: '其他', ids: [6] },
  { group: 'key=demo', ids: [1, 2, 3] },
] }
assert.deepEqual(await discover(), [
  { group: 'Git', ids: ['real-id-0'] },
  { group: 'Vim', ids: ['real-id-1', 'real-id-2', 'real-id-3'] },
  { group: '剪贴板', ids: ['real-id-4'] },
])
assert.equal(stream, false)
assert.match(messages[0].content, /版本回退.*提交信息.*撤销修改/)
assert.doesNotMatch(JSON.stringify(messages), /real-id-|key=demo|key=secret|private|不应上传|不应发送|第四个例子/i)
assert.deepEqual(JSON.parse(messages[1].content)[0], { id: 1, title: 'git log', tags: ['命令'], noteType: '技术命令', currentGroup: 'Git' })
assert.deepEqual(await discover(existingOnly), [{ group: 'Git', ids: ['real-id-0', 'real-id-6'] }])
const previousCalls = calls.length
assert.deepEqual(await discoverTopics(items, [], existingOnly, new AbortController().signal), [])
assert.equal(calls.length, previousCalls)
answer = { groups: [{ group: '相同主题', ids: [1, 2, 3] }] }
assert.deepEqual(await discoverTopics([items[0], items[0], items[2]], [], config, new AbortController().signal),
  [{ group: '相同主题', ids: ['real-id-0', 'real-id-2'] }])
answer = { missing: [] }
await assert.rejects(discover(), /有效的主题列表/)
const callCount = calls.length
assert.deepEqual(await discoverTopics([items[7]], [], config, new AbortController().signal), [])
assert.equal(calls.length, callCount)
answer = { ...target, tags: ['x'.repeat(513000)] }
await assert.rejects(run(), /响应过长/)
answer = null
const controller = new AbortController()
const pending = run(content, settings, controller.signal)
controller.abort()
await assert.rejects(pending, { name: 'AbortError' })
assert.equal(calls.at(-1), 'ai_chat_cancel')

// ---- 本地确定性规则与分组画像单元测试 ----
const sampleGroups = [
  { id: 'g-git', name: 'Git', aliases: ['版本控制'], createdAt: 1, updatedAt: 1 },
  { id: 'g-vim', name: 'Vim', createdAt: 1, updatedAt: 1 },
  { id: 'g-ops', name: '服务器运维与排障', createdAt: 1, updatedAt: 1 },
]
const lockedNote = { id: 'locked', title: '保密主题｜内部事项', tags: ['保密标签'], isLocked: true, groupId: 'g-ops', groupSource: 'manual', updatedAt: 999 }
// 1. 标题前缀明确优先（哪怕同时提到 Vim，标题前缀是 Git 也直接归 Git）
const hitPrefix = matchGroupLocally(
  { title: 'Git｜配置默认编辑器为Vim', content: 'git config core.editor vim', tags: ['Git', 'Vim'] },
  sampleGroups,
)
assert.equal(hitPrefix?.group.name, 'Git')
assert.equal(hitPrefix?.via, 'prefix')
// 2. 防止子串误伤与次要泛化标签误伤（标签「排除git」绝不等于「git」；靠后的泛词「同步」绝不误分项目笔记）
const noFalsePositive = matchGroupLocally(
  { title: 'rsync｜目录同步命令集合', content: 'rsync -av', tags: ['rsync', '排除git', '目录同步'] },
  sampleGroups,
)
assert.equal(noFalsePositive, null)
const noSecondaryTagHit = matchGroupLocally(
  { title: '靶场大屏对接', content: '对接需求', tags: ['靶场', '大屏', '对接', '同步', '部署'] },
  [...sampleGroups, { id: 'g-sync', name: '同步', createdAt: 1, updatedAt: 1 }],
)
assert.equal(noSecondaryTagHit, null)
// 3. 多组标签冲突且无前缀：放弃本地直通，留给 AI 裁决
const ambiguous = matchGroupLocally(
  { title: '编辑器与提交联动技巧', content: 'some content', tags: ['Git', 'Vim'] },
  sampleGroups,
)
assert.equal(ambiguous, null)
// 4. 已有旧 suggestedGroup 在目标组存在后直接转正
const promoted = matchGroupLocally(
  { title: '撤销｜保留本地修改', content: '只撤销你改的行', tags: ['撤销'], suggestedGroup: 'Git' },
  sampleGroups,
)
assert.equal(promoted?.group.name, 'Git')
assert.equal(promoted?.via, 'suggestion')
// 5. 已被用户拒绝的分组不会强行命中；但预览新建分组时自动解除历史拒绝
const rejectedHit = matchGroupLocally(
  { title: 'Git｜合并冲突处理', content: 'git status', tags: ['Git'], rejectedGroups: ['git'] },
  sampleGroups,
)
assert.equal(rejectedHit, null)
const newGroupHits = previewMatchesForNewGroup('Docker', ['容器'], sampleGroups, [
  { id: 'n1', title: 'Docker｜查看容器日志', content: 'docker logs', tags: ['Docker'], isPinned: false, isLocked: false, createdAt: 1, updatedAt: 1 },
  { id: 'n2', title: 'Git｜合并冲突', content: 'git status', tags: ['Git'], isPinned: false, isLocked: false, createdAt: 1, updatedAt: 1 },
])
assert.deepEqual(newGroupHits.map(n => n.id), ['n1'])
// 6. 分组画像自动汇聚非手动成员示例与高频安全词，过滤敏感内容
const profiles = buildGroupProfiles(sampleGroups, [
  lockedNote,
  { id: 'a', title: 'Nginx｜日志查看', content: 'ok', groupId: 'g-ops', smartGroup: '服务器运维与排障', tags: ['Nginx', '日志', 'password=secret'], isPinned: false, isLocked: false, createdAt: 1, updatedAt: 1 },
  { id: 'b', title: 'Linux｜删除默认路由', content: 'ok', groupId: 'g-ops', smartGroup: '服务器运维与排障', tags: ['Linux', '日志'], isPinned: false, isLocked: false, createdAt: 1, updatedAt: 1 },
])
const opsProfile = profiles.find(p => p.id === 'g-ops')
assert.deepEqual(opsProfile?.examples, ['Nginx｜日志查看', 'Linux｜删除默认路由'])
assert.equal(opsProfile?.keywords[0], '日志')
assert(!opsProfile?.keywords.some(k => k.includes('secret') || k === '保密标签'))

// 7. 原始命令草稿首词匹配（尚未 AI 改名的笔记也能 0ms 直通已有分组）
const rawCmdHit = matchGroupLocally(
  { title: 'git rebase -i HEAD~3', content: 'git rebase -i HEAD~3' },
  sampleGroups,
)
assert.equal(rawCmdHit?.group.name, 'Git')
assert.equal(rawCmdHit?.via, 'prefix')
// 8. 脱敏摘要提取跳过密码/IP/URL/路径，保留安全说明文本
const excerpt = buildSafeExcerpt([
  'password=secret123',
  'https://internal.example.com/api',
  '10.0.0.12',
  '/Users/test/private.key',
  '密码：',
  '不应摘录的下一行',
  '```sh',
  '不应摘录的代码块',
  '```',
  'Demo42!',
  '排查 Redis 断连与缓存过期问题',
].join('\n'))
assert.equal(excerpt, '排查 Redis 断连与缓存过期问题')
// 9. 收集近期活跃安全标题用于对齐同系列前缀（排除自身、敏感标题、占位标题并按更新时间倒序）
const recent = collectRecentTitles([
  lockedNote,
  { id: 'self', title: '决策分析｜当前篇', content: 'x', isPinned: false, isLocked: false, createdAt: 1, updatedAt: 999 },
  { id: 'old', title: '代码风格｜遵循仓库既有规范', content: 'x', isPinned: false, isLocked: false, createdAt: 1, updatedAt: 10 },
  { id: 'new', title: '决策分析｜事前验尸精简版', content: 'x', isPinned: false, isLocked: false, createdAt: 1, updatedAt: 500 },
  { id: 'secret', title: 'password=123', content: 'x', isPinned: false, isLocked: false, createdAt: 1, updatedAt: 800 },
  { id: 'empty', title: 'New Note', content: '', isPinned: false, isLocked: false, createdAt: 1, updatedAt: 700 },
], 'self')
assert.deepEqual(recent, ['决策分析｜事前验尸精简版', '代码风格｜遵循仓库既有规范'])
// 10. 自动归类需要两个不同标题，显式手动归类一个即可，跨组或泛词自动失效。
const learned = buildLearnedPrefixes(sampleGroups, [
  lockedNote,
  { id: 'l1', title: 'Nginx｜日志查看', groupId: 'g-ops', groupSource: 'ai' },
  { id: 'l2', title: '跨组词｜条目A', groupId: 'g-ops', groupSource: 'manual' },
  { id: 'l3', title: '跨组词｜条目B', content: 'ok', groupId: 'g-git', isPinned: false, isLocked: false, createdAt: 1, updatedAt: 1 },
  { id: 'l4', title: '前端｜首页样式', groupId: 'g-ops', groupSource: 'manual' },
  { id: 'l5', title: 'Nginx｜负载均衡', groupId: 'g-ops', groupSource: 'ai' },
  { id: 'l6', title: 'Linux｜挂载硬盘', groupId: 'g-ops', groupSource: 'manual' },
  { id: 'l7', title: 'Docker｜部署', groupId: 'g-git', groupSource: 'ai' },
  { id: 'l8', title: 'docker | 部署', groupId: 'g-git', groupSource: 'ai' },
  { id: 'l9', title: 'Redis｜连接', groupId: 'g-ops', groupSource: 'folder', groupLock: 'manual', groupManual: true },
])
assert.equal(learned.get('nginx')?.id, 'g-ops')
assert.equal(learned.get('linux')?.id, 'g-ops')
assert.equal(learned.has('保密主题'), false)
assert.equal(learned.has('docker'), false)
assert.equal(learned.has('redis'), false)
assert.equal(learned.has('跨组词'), false)
assert.equal(learned.has('前端'), false)
const learnedHit = matchGroupLocally(
  { title: 'Nginx｜反向代理配置', content: 'proxy_pass http://127.0.0.1:8000' },
  sampleGroups,
  { learnedPrefixes: learned },
)
assert.equal(learnedHit?.group.id, 'g-ops')
assert.equal(learnedHit?.via, 'learned-prefix')
for (const tags of [['Git'], ['反向代理', '版本控制']]) {
  assert.equal(matchGroupLocally({ title: 'Nginx｜日志分析', content, tags }, sampleGroups, { learnedPrefixes: learned }), null)
}

// 11. 同名别名的归属不能由数组顺序决定，正式组名始终优先。
const shared = [
  { ...sampleGroups[0], aliases: ['版本控制', '共同别名'] },
  { ...sampleGroups[1], aliases: ['共 同 别 名', 'Git'] },
]
for (const groups of [shared, [...shared].reverse()]) {
  assert.equal(findGroupByNameOrAlias(groups, '共同别名'), undefined)
  assert.equal(findGroupByNameOrAlias(groups, 'Git')?.id, 'g-git')
  assert.equal(matchGroupLocally({ title: '版本控制｜提交', content }, groups)?.group.id, 'g-git')
  for (const note of [{ title: '共同别名｜提交' }, { title: '配置 共同别名' }, { title: '配置', suggestedGroup: '共同别名' }]) {
    assert.equal(matchGroupLocally({ ...note, content }, groups), null)
  }
  answer = { smartGroup: '共同别名' }
  assert.equal((await suggestGroup(content, config, new AbortController().signal, groups)).smartGroup, '')
  assert.doesNotMatch(messages[0].content, /共同别名|共 同 别 名/)
  answer = { smartGroup: '版本控制' }
  assert.equal((await suggestGroup(content, config, new AbortController().signal, groups)).smartGroup, 'Git')
}

// 12. 模拟 IPC，检查最终发送的完整分组说明、近期标题、标签与可选摘录。
const unsafeDescription = '说明'.repeat(27) + ' password=demo'
const longDescription = '安全'.repeat(40)
assert.equal(normalizeDescription(unsafeDescription), undefined)
assert.equal(normalizeDescription(longDescription), longDescription)
assert.equal(normalizeDescription(longDescription + '长'), undefined)
const references = profiles.map(g => ({ ...g, description: g.id === 'g-git' ? unsafeDescription : longDescription }))
answer = target
await organizeNote(content, config, new AbortController().signal, references, {}, recent)
assert.doesNotMatch(JSON.stringify(messages), /保密主题|保密标签|password=demo/)
assert(messages[0].content.includes(longDescription))
answer = { groups: [] }
const draft = { id: 'draft', title: '草稿', tags: [], excerpt: '排查'.repeat(70) }
await discoverTopics([
  lockedNote,
  draft,
  { ...draft, id: 'tagged', tags: ['标签'] },
  { ...draft, id: 'analyzed', topics: ['要点'] },
  { ...draft, id: 'grouped', currentGroup: 'Git' },
  { ...draft, id: 'unsafe', excerpt: '10.0.0.12\nhttps://example.invalid\n/Users/test/private.key\npassword=demo' },
], references, config, new AbortController().signal)
assert.doesNotMatch(JSON.stringify(messages), /保密主题|保密标签|password=demo|10\.0\.0\.12|example\.invalid|private\.key/)
assert.deepEqual(JSON.parse(messages[1].content).map(item => item.excerpt), ['排查'.repeat(60), undefined, undefined, undefined, undefined])
clearMocks()

console.log('智能整理测试通过，覆盖本地确定性规则、自动学习独占前缀、防误伤、分组画像、近期前缀对齐、模型配置、分段响应、已有分组、新组建议、冲突去重、安全校验和取消')
