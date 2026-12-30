import type { Note, SmartGroup } from '../types/note.ts'
import { groupKey, isSensitive, validGroupName, validLabel } from './smartOrganize.ts'

export interface GroupProfile {
  id: string
  name: string
  aliases: string[]
  description?: string
  keywords: string[]
  examples: string[]
}

export interface LocalGroupMatch {
  group: SmartGroup
  source: 'rule'
  reason: string
  via: 'prefix' | 'suggestion' | 'learned-prefix' | 'token'
}

const GENERIC_PREFIXES = new Set([
  'ai', '提示词', '通用', '问题', '记录', '测试', '笔记', '备忘', '其他', '杂项',
  '前端', '后端', '后台', '系统', '功能', '优化', '修复', '需求', '总结',
])

/**
 * 自动从各分组已有笔记中学习“独占前缀”：
 * 仅当某个显式分隔符前缀（如「Linux｜」「Nginx｜」「VMware｜」）只出现在唯一分组且不是泛词时生效；
 * 一旦跨组或被移走，立即自动失效交回 AI，避免学歪。
 */
export function buildLearnedPrefixes(groups: SmartGroup[], notes: Note[]): Map<string, SmartGroup> {
  const byId = new Map(groups.map(g => [g.id, g]))
  const prefixOwners = new Map<string, Set<string>>()
  for (const note of notes) {
    if (note.trashedAt || note.loadError || !note.groupId) continue
    if (!byId.has(note.groupId)) continue
    const sep = note.title?.trim().match(/^([^｜|:：]{1,24})\s*[｜|:：]/)
    if (!sep) continue
    const key = groupKey(sep[1])
    if (key.length < 2 || GENERIC_PREFIXES.has(key)) continue
    const owners = prefixOwners.get(key) ?? new Set<string>()
    owners.add(note.groupId)
    prefixOwners.set(key, owners)
  }
  const learned = new Map<string, SmartGroup>()
  for (const [key, owners] of prefixOwners) {
    if (owners.size !== 1) continue
    const [gid] = owners
    const group = byId.get(gid)
    if (group) learned.set(key, group)
  }
  return learned
}

/** 规范化用户输入的别名/关键词列表：去空白、去重、过滤非法/敏感文本 */
export function normalizeAliases(values: unknown, excludeName?: string): string[] {
  if (!Array.isArray(values)) return []
  const excluded = excludeName ? groupKey(excludeName) : ''
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of values) {
    if (typeof raw !== 'string') continue
    const label = raw.trim()
    if (!label || !validGroupName(label)) continue
    const key = groupKey(label)
    if (!key || key === excluded || seen.has(key)) continue
    seen.add(key)
    out.push(label)
    if (out.length >= 8) break
  }
  return out
}

export function normalizeDescription(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  if (!text || text.length > 80 || !validLabel(text.slice(0, 50))) return undefined
  return text
}

/** 获取笔记已拒绝的分组 key 集合（同时兼容旧版单值 ignoredGroup） */
export function rejectedGroupKeys(note: Pick<Note, 'rejectedGroups' | 'ignoredGroup'>): Set<string> {
  const keys = new Set<string>()
  if (Array.isArray(note.rejectedGroups)) {
    for (const name of note.rejectedGroups) {
      if (typeof name === 'string' && name.trim()) keys.add(groupKey(name))
    }
  }
  if (note.ignoredGroup?.trim()) keys.add(groupKey(note.ignoredGroup))
  return keys
}

export function isGroupRejected(note: Pick<Note, 'rejectedGroups' | 'ignoredGroup'>, name: string): boolean {
  const key = groupKey(name)
  return !!key && rejectedGroupKeys(note).has(key)
}

/** 按名称或别名精确查找已有分组 */
export function findGroupByNameOrAlias(groups: SmartGroup[], raw: string): SmartGroup | undefined {
  const key = groupKey(raw)
  if (!key) return undefined
  const exact = groups.find(g => groupKey(g.name) === key)
  if (exact) return exact
  return groups.find(g => g.aliases?.some(alias => groupKey(alias) === key))
}

/**
 * 为 AI 构建完整、低噪、免维护的分组语义画像：
 * - examples：最多 5 条典型笔记标题，优先取手动固定笔记，不足则用该组已归类笔记补齐；
 * - keywords：从组内笔记 tags 统计 Top 6 高频安全词，帮助 AI 理解抽象分组名（如 RHG、同步）。
 */
export function buildGroupProfiles(groups: SmartGroup[], notes: Note[]): GroupProfile[] {
  const byGroupId = new Map<string, Note[]>()
  for (const note of notes) {
    if (note.trashedAt || note.loadError) continue
    const gid = note.groupId
    if (!gid) continue
    const list = byGroupId.get(gid) ?? []
    list.push(note)
    byGroupId.set(gid, list)
  }

  return groups
    .filter(g => validGroupName(g.name))
    .map(group => {
      const members = byGroupId.get(group.id) ?? []
      const byRecent = (a: Note, b: Note) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)
      const manual = members.filter(n => n.groupLock === 'manual' || n.groupManual).sort(byRecent)
      const auto = members.filter(n => !(n.groupLock === 'manual' || n.groupManual)).sort(byRecent)
      const examples: string[] = []
      const seenTitles = new Set<string>()
      for (const note of [...manual, ...auto]) {
        const title = note.title?.trim()
        if (!title || !validLabel(title) || seenTitles.has(title)) continue
        seenTitles.add(title)
        examples.push(title)
        if (examples.length >= 5) break
      }

      const tagCounts = new Map<string, { label: string; count: number }>()
      const nameKey = groupKey(group.name)
      for (const note of members) {
        for (const rawTag of note.tags ?? []) {
          if (!validLabel(rawTag)) continue
          const label = rawTag.trim()
          const key = groupKey(label)
          if (!key || key === nameKey) continue
          const item = tagCounts.get(key)
          if (item) item.count++
          else tagCounts.set(key, { label, count: 1 })
        }
      }
      const keywords = [...tagCounts.values()]
        .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label, 'zh-CN'))
        .slice(0, 6)
        .map(item => item.label)

      const aliases = normalizeAliases(group.aliases, group.name)
      const description = normalizeDescription(group.description)
      return {
        id: group.id,
        name: group.name.trim(),
        aliases,
        ...(description ? { description } : {}),
        keywords,
        examples,
      }
    })
}

/** 从标题中提取显式主题前缀（如 "Git｜合并冲突"、"RHG前台部署"、"git rebase -i" -> "Git"/"RHG"/"git"） */
export function extractTitlePrefix(title: string): string {
  const trimmed = title.trim()
  if (!trimmed) return ''
  const sep = trimmed.match(/^([^｜|:：]{1,24})\s*[｜|:：]/)
  if (sep) return sep[1].trim()
  // 英文/数字缩写紧跟中文的常见写法，如 "RHG前台部署规划" -> "RHG"
  const leadingAscii = trimmed.match(/^([A-Za-z][A-Za-z0-9_-]{1,15})(?=[\u4e00-\u9fa5])/)
  if (leadingAscii) return leadingAscii[1].trim()
  // 原始命令草稿首词，如 "git rebase -i HEAD~3" / "docker compose up" -> "git" / "docker"
  const leadingCmd = trimmed.match(/^([A-Za-z][A-Za-z0-9_-]{1,15})\s+\S/)
  if (leadingCmd) return leadingCmd[1].trim()
  return ''
}

/**
 * 为既无标签又无要点的待整理纯新草稿提取脱敏摘要（最多 120 字）：
 * 逐行跳过含密钥、凭据、IP、网址、本机绝对路径或超长令牌的行，确保零敏感泄露。
 */
export function buildSafeExcerpt(content: string, maxLength = 120): string | undefined {
  if (!content) return undefined
  const safeLines: string[] = []
  for (const rawLine of content.split('\n')) {
    const line = rawLine
      .replace(/^\s*(?:```|~~~).*$/, '')
      .replace(/[\u200b-\u200d\ufeff]/g, '')
      .trim()
    if (!line) continue
    if (isSensitive(line)) continue
    if (/https?:\/\/|\b(?:\d{1,3}\.){3}\d{1,3}\b|(?:^|\s)\/(?:Users|home|etc|var|opt|root|tmp|private)\b|[A-Za-z]:\\|[\w+=-]{30,}/i.test(line)) {
      continue
    }
    const clean = line
      .replace(/^\s*#{1,6}\s+/, '')
      .replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '')
      .replace(/[*_`~]/g, '')
      .trim()
    if (!clean) continue
    safeLines.push(clean)
    if (safeLines.join(' ').length >= maxLength) break
  }
  const merged = safeLines.join(' ').replace(/\s+/g, ' ').trim()
  if (!merged) return undefined
  const clipped = Array.from(merged).slice(0, maxLength).join('').trim()
  if (!clipped || isSensitive(clipped)) return undefined
  return clipped
}

/** 收集近期活跃的安全笔记标题，供单篇 AI 命名时对齐同系列前缀 */
export function collectRecentTitles(notes: Note[], excludeId?: string, limit = 12): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const ordered = notes
    .filter(n => !n.trashedAt && !n.loadError && n.id !== excludeId)
    .slice()
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
  for (const note of ordered) {
    const title = note.title?.trim()
    if (!title || ['私密笔记', 'New Note', 'Untitled'].includes(title) || !validLabel(title)) continue
    const key = groupKey(title)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(title)
    if (out.length >= limit) break
  }
  return out
}

/** 提取用于精确词元匹配的原子信号（不做宽泛正文子串匹配，防止 "排除git" 误匹配） */
function extractAtomicTokens(note: Pick<Note, 'title' | 'tags'>): string[] {
  const tokens: string[] = []
  const seen = new Set<string>()
  const push = (raw?: string) => {
    if (!raw) return
    const k = groupKey(raw)
    if (!k || seen.has(k)) return
    seen.add(k)
    tokens.push(k)
  }
  const title = note.title?.trim() ?? ''
  if (title) {
    push(title)
    // 仅拆分明显的标点与空白，不拆中文单字
    for (const part of title.split(/[\s｜|:：/／,，、()（）【】\[\]]+/)) {
      if (part.trim().length >= 2) push(part)
    }
  }
  // 仅取首个核心标签（tags[0]）参与精确词元匹配，避免靠后的泛化标签（如"同步"、"部署"）造成误伤
  const primaryTag = note.tags?.[0]
  if (typeof primaryTag === 'string' && primaryTag.trim()) push(primaryTag)
  return tokens
}

/**
 * 本地确定性分组匹配器（0ms、零 Token、零漂移，宁缺毋滥）：
 * 1. 标题明确前缀（如 "Git｜..."、"RHG前台..."）唯一精确匹配已有分组名/别名；
 * 2. 笔记已有未过期建议，且建议目标此刻已存在（解决建组后旧建议无法转正的问题）；
 * 3. 核心标签/独立词元精确匹配，且严格仅命中唯一一个分组（多组冲突一律交由 AI 裁决）。
 */
export function matchGroupLocally(
  note: Pick<Note, 'title' | 'content' | 'tags' | 'groupId' | 'smartGroup' | 'groupLock' | 'groupManual' | 'groupSuggestion' | 'suggestedGroup' | 'rejectedGroups' | 'ignoredGroup' | 'isLocked' | 'loadError'>,
  groups: SmartGroup[],
  options: { ignoreLock?: boolean; ignoreCurrentGroup?: boolean; learnedPrefixes?: Map<string, SmartGroup> } = {},
): LocalGroupMatch | null {
  if (!groups.length || note.isLocked || note.loadError) return null
  if (!note.content?.replace(/\u200b/g, '').trim()) return null
  const title = note.title?.trim() ?? ''
  if (!title || ['私密笔记', 'New Note', 'Untitled'].includes(title) || !validLabel(title)) return null
  if (!options.ignoreLock && (note.groupLock || note.groupManual)) return null

  const rejected = rejectedGroupKeys(note)
  const usable = (group: SmartGroup | undefined): group is SmartGroup => {
    if (!group || !validGroupName(group.name)) return false
    if (!options.ignoreCurrentGroup && note.groupId && group.id === note.groupId) return false
    if (rejected.has(groupKey(group.name))) return false
    return true
  }

  // 规则 1：标题明确前缀精确匹配
  const prefix = extractTitlePrefix(title)
  if (prefix) {
    const matched = findGroupByNameOrAlias(groups, prefix)
    if (usable(matched)) {
      return {
        group: matched,
        source: 'rule',
        via: 'prefix',
        reason: `标题前缀「${prefix}」匹配已有分组`,
      }
    }
  }

  // 规则 2：已有待确认建议转正（当建议的分组已经存在时直接命中）
  const pendingName = note.groupSuggestion?.name ?? note.suggestedGroup
  if (pendingName) {
    const matched = findGroupByNameOrAlias(groups, pendingName)
    if (usable(matched)) {
      return {
        group: matched,
        source: 'rule',
        via: 'suggestion',
        reason: note.groupSuggestion?.reason || `已有建议匹配当前分组「${matched.name}」`,
      }
    }
  }

  // 规则 2.5：自动学习到的分组独占前缀（如某组已有 Linux｜、Nginx｜ 且未跨组出现）
  if (prefix && options.learnedPrefixes?.size) {
    const learned = options.learnedPrefixes.get(groupKey(prefix))
    if (usable(learned)) {
      return {
        group: learned,
        source: 'rule',
        via: 'learned-prefix',
        reason: `前缀「${prefix}」与「${learned.name}」已有笔记一致`,
      }
    }
  }

  // 规则 3：窄触发（标题词元 + 首个核心标签）+ 宽冲突否决（其余标签若同时命中其他分组则交 AI 裁决）
  const tokens = extractAtomicTokens(note)
  if (!tokens.length) return null
  const keyToGroup = new Map<string, SmartGroup>()
  for (const group of groups) {
    if (!validGroupName(group.name)) continue
    const gk = groupKey(group.name)
    if (gk.length >= 2) keyToGroup.set(gk, group)
    for (const alias of group.aliases ?? []) {
      const ak = groupKey(alias)
      if (ak.length >= 2 && !keyToGroup.has(ak)) keyToGroup.set(ak, group)
    }
  }
  const candidates = new Map<string, SmartGroup>()
  for (const token of tokens) {
    const hit = keyToGroup.get(token)
    if (hit) candidates.set(hit.id, hit)
  }
  if (candidates.size === 1) {
    const [only] = candidates.values()
    // 宽冲突否决：若其余标签也精确命中了其他已有分组，视为跨主题歧义，交由 AI 裁决
    for (const rawTag of (note.tags ?? []).slice(1)) {
      if (typeof rawTag !== 'string') continue
      const conflict = keyToGroup.get(groupKey(rawTag))
      if (conflict && conflict.id !== only.id) return null
    }
    if (usable(only)) {
      return {
        group: only,
        source: 'rule',
        via: 'token',
        reason: `关键词唯一匹配已有分组「${only.name}」`,
      }
    }
  }
  return null
}

/** 预演新建分组（按名称与可选别名）会立刻命中哪些待整理笔记 */
export function previewMatchesForNewGroup(
  name: string,
  aliases: string[] | undefined,
  existingGroups: SmartGroup[],
  inboxNotes: Note[],
): Note[] {
  if (!validGroupName(name)) return []
  const draft: SmartGroup = {
    id: '__preview_new_group__',
    name: name.trim(),
    aliases: normalizeAliases(aliases, name),
    createdAt: 0,
    updatedAt: 0,
  }
  const allGroups = [...existingGroups, draft]
  const matched: Note[] = []
  for (const note of inboxNotes) {
    if (note.groupId || note.groupLock || note.groupManual) continue
    // 建组是用户明确意图：预演时临时忽略对该新组名的历史拒绝记录
    const hit = matchGroupLocally(
      { ...note, rejectedGroups: (note.rejectedGroups ?? []).filter(g => groupKey(g) !== groupKey(draft.name)), ignoredGroup: note.ignoredGroup && groupKey(note.ignoredGroup) === groupKey(draft.name) ? undefined : note.ignoredGroup },
      allGroups,
    )
    if (hit?.group.id === draft.id) matched.push(note)
  }
  return matched
}
