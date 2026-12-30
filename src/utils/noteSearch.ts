import type { Note } from '@/types/note'
import { isSensitive } from './smartOrganize.ts'

/** 索引按笔记内容构建，输入搜索词时只做匹配。完整 Markdown 保留代码、URL 和命令符号。 */
export function indexNote(note: Note, directory: string, smart = true, groupAliases?: string[]) {
  const labels = [note.aliases, directory, ...(smart ? [note.tags, note.smartGroup, groupAliases, note.noteType, note.aiAnalysis?.topics] : [])].flat()
    .filter((label): label is string => typeof label === 'string' && !!label)
  const body = note.content.toLowerCase()
  return {
    note,
    directory,
    labels,
    title: note.title.trim().toLowerCase(),
    metadata: labels.join('\n').toLowerCase(),
    body,
    // 同时保留跨 Markdown 强调、内联代码等格式的可见文本搜索。
    plain: body.replace(/<\/?[a-z][^<>\n]*>|[\u200b*`_~]/g, ''),
  }
}

type Entry = ReturnType<typeof indexNote>

function rank(entry: Entry, phrase: string, words: string[]): number {
  if (entry.title === phrase) return 0
  if (entry.title.includes(phrase)) return 1
  // 命中正文的优先级低于所有词均在标题或标签中命中的情况。
  let level = 2
  for (const word of words) {
    if (entry.title.includes(word)) continue
    if (entry.metadata.includes(word)) level += 1
    else if (entry.body.includes(word) || entry.plain.includes(word)) level += words.length + 1
    else return -1
  }
  return level
}

function preview(entry: Entry, phrase: string, words: string[]) {
  const { note, body, title, labels } = entry
  const rest = words.filter(w => !title.includes(w))
  const match = rest.length && body.includes(phrase) ? phrase : rest.find(w => body.includes(w))
  let line = ''
  let jump = ''
  if (match) {
    const pos = body.indexOf(match)
    const end = body.indexOf('\n', pos)
    line = note.content.slice(body.lastIndexOf('\n', pos) + 1, end < 0 ? undefined : end).trim()
    jump = match
  } else {
    line = labels.filter(label => rest.some(w => label.toLowerCase().includes(w))).join(' · ')
    if (!line) {
      const word = rest.find(w => entry.plain.includes(w))
      line = word
        ? entry.plain.split('\n').find(l => l.includes(word)) ?? ''
        : note.content.replace(/\u200b/g, '').split('\n', 8).find(l => l.trim() && !/^\s*(?:```|~~~)/.test(l)) ?? ''
    }
  }

  // 截断前检查整行，避免把凭据前缀裁掉后暴露末尾。
  if (isSensitive(line)) return { snippet: '••••••', jump: '' }
  const start = Math.max(0, line.toLowerCase().indexOf(match ?? rest[0] ?? '') - 24)
  const snippet = (start ? '…' : '') + line.slice(start, start + 120) + (line.length > start + 120 ? '…' : '')
  return { snippet: snippet.trim() === note.title.trim() ? '' : snippet, jump }
}

export function searchNotes(entries: Entry[], query: string, usageScore: (id: string) => number) {
  const phrase = query.trim().toLowerCase()
  if (!phrase) return []
  const words = [...new Set(phrase.split(/\s+/))].sort((a, b) => b.length - a.length)
  return entries
    .map(entry => ({ entry, rank: rank(entry, phrase, words) }))
    .filter(result => result.rank >= 0)
    .map(result => ({ ...result, usage: usageScore(result.entry.note.id) }))
    .sort((a, b) => a.rank - b.rank || b.usage - a.usage || b.entry.note.updatedAt - a.entry.note.updatedAt)
    .slice(0, 100)
    .map(({ entry }) => ({
      note: entry.note,
      title: isSensitive(entry.note.title) ? '••••••' : entry.note.title,
      directory: isSensitive(entry.directory) ? '••••••' : entry.directory,
      ...preview(entry, phrase, words),
    }))
}

/** 捕获组将命中项拆到奇数位置，模板按普通文本渲染，避免将笔记内容当作 HTML。 */
export function highlightPattern(query: string) {
  const terms = [...new Set(query.trim().split(/\s+/))].sort((a, b) => b.length - a.length)
  return new RegExp('(' + terms.map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')', 'i')
}
