import assert from 'node:assert/strict'
import { highlightPattern, indexNote, searchNotes } from '../src/utils/noteSearch.ts'

const multi = { id: 'multi', title: '运维记录', content: '命令片段', aiAnalysis: { topics: ['Linux 默认路由', 'Redis 数据清理'] } }
assert.equal(searchNotes([indexNote(multi, '')], 'Redis 清理', () => 0).length, 1)
assert.equal(searchNotes([indexNote(multi, '', false)], 'Redis 清理', () => 0).length, 0)
const command = 'git reset --soft HEAD~1'
const entries = [
  indexNote({ id: 'code', title: 'Git｜回退', updatedAt: 1, tags: ['恢复修改'], aliases: ['原有标题'], smartGroup: '版本控制', noteType: '技术命令',
    content: '介绍'.repeat(100) + '\n```bash\n' + command + '\n```\n[文档](https://docs.example.org/a_b)' }, '开发/仓库'),
  indexNote({ id: 'title', title: 'Git reset', content: '' }, ''),
  indexNote({ id: 'tag', title: '教程', tags: ['git reset'], content: '最小**改动**' }, ''),
  indexNote({ id: 'other', title: '备忘', content: command, updatedAt: 99 }, ''),
  indexNote({ id: 'private', title: 'mysql -pFAKE_SECRET', content: 'mysql -pFAKE_SECRET' }, ''),
]
const find = query => searchNotes(entries, query, id => id === 'code' ? 10 : 0)
const regular = [indexNote(entries[0].note, '开发/仓库', false)]
assert.equal(searchNotes(regular, '版本控制', () => 0).length, 0)
assert.equal(searchNotes(regular, '恢复修改', () => 0).length, 0)
assert.equal(searchNotes(regular, 'git reset', () => 0).length, 1)
assert.deepEqual(find('git reset').map(r => r.note.id), ['title', 'tag', 'code', 'other'])
assert.equal(find('git reset')[2].snippet, command)
assert.equal(find('git reset')[2].jump, 'git reset')
assert.equal(find('HEAD~1')[0].note.id, 'code')
assert.equal(searchNotes(entries, 'HEAD~1', () => 0)[0].note.id, 'other')
for (const q of ['HEAD~1 开发', '原有标题', '技术命令 恢复修改', '版本控制 恢复修改', 'Docs.Example.org/a_b', '仓库  git']) {
  assert.deepEqual(find(q).map(r => r.note.id), ['code'])
}
assert.equal(find('最小改动')[0].note.id, 'tag')
assert.equal(find('git 找不到').length, 0)
assert.equal(find('  ').length, 0)
const masked = find('mysql')[0]
assert.doesNotMatch(masked.title + masked.snippet, /FAKE_SECRET/)
assert.equal(masked.jump, '')
const html = '<img onerror="alert(1)"> [.*]'
const parts = html.split(highlightPattern('img [.*] alert(1)'))
assert.deepEqual(parts.filter((_, i) => i % 2), ['img', 'alert(1)', '[.*]'])
assert.equal(parts.join(''), html)
console.log('本地搜索、组合匹配、排序、定位、脱敏与高亮测试通过')
