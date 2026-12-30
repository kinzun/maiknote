import { computed, ref, watch, type Ref } from 'vue'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import { useSettingStore } from '@/stores/settingStore'
import type { Directory, GroupLock, GroupSource, Note, SmartGroup } from '@/types/note'
import { discoverTopics, groupKey, indexGroups, validGroupName, validLabel } from '@/utils/smartOrganize'
import {
  buildGroupProfiles,
  buildLearnedPrefixes,
  buildSafeExcerpt,
  isGroupRejected,
  matchGroupLocally,
  normalizeAliases,
  normalizeDescription,
  previewMatchesForNewGroup,
  rejectedGroupKeys,
} from '@/utils/groupMatcher'

export interface TopicReviewItem {
  noteId: string
  group: string
  existing: boolean
  isReassign: boolean
  source: 'rule' | 'ai'
  reason?: string
}

export interface TopicReview {
  includeGrouped: boolean
  analyzed?: number
  localMatched?: number
  aiAnalyzed?: number
  reasons?: Record<string, string>
  loading?: boolean
  aiPending?: boolean
  aiError?: string
  applying?: boolean
  error?: string
  items?: TopicReviewItem[]
  groups?: { group: string; ids: string[] }[]
}

export interface TopicApplyDecision {
  assignments: {
    noteId: string
    group: string
    createIfMissing?: boolean
    manual?: boolean
    source?: 'rule' | 'ai'
    reason?: string
  }[]
  ignored?: { noteId: string; group: string }[]
  deferred?: { noteId: string; group: string; reason?: string }[]
}

export interface CreateGroupOptions {
  aliases?: string[]
  description?: string
  source?: 'folder' | 'user' | 'ai'
  adoptIds?: string[]
}

export function useNoteTopics(active: Ref<Note[]>, save: () => void, flush: () => Promise<void>) {
  const workspace = useWorkspaceStore()
  const settings = useSettingStore()
  const catalog = ref<SmartGroup[]>([])
  const groupIndex = computed(() => indexGroups(catalog.value))
  const groupList = computed(() => catalog.value.slice().sort((a, b) => a.name.localeCompare(b.name, 'zh-CN')))
  const smartGroups = computed(() => groupList.value.map(g => g.name))
  const review = ref<TopicReview | null>(null)
  let request: AbortController | undefined
  let stillCurrent = () => false

  function editable(n: Note) {
    return settings.settings.smartOrganizeEnabled && !n.isLocked && !n.loadError && !workspace.switching
  }

  function isLockedGroup(n: Note) {
    return Boolean(n.groupLock || n.groupManual)
  }

  function setLock(note: Note, lock: GroupLock | undefined) {
    note.groupLock = lock
    note.groupManual = lock ? true : undefined
  }

  function clearSuggestion(note: Note) {
    note.groupSuggestion = undefined
    note.suggestedGroup = undefined
  }

  function clearRejected(note: Note, targetKey: string) {
    if (!note.rejectedGroups?.length && !note.ignoredGroup) return
    const remaining = [...rejectedGroupKeys(note)].filter(k => k !== targetKey)
    note.rejectedGroups = remaining.length ? remaining : undefined
    if (note.ignoredGroup && groupKey(note.ignoredGroup) === targetKey) note.ignoredGroup = undefined
  }

  function addRejected(note: Note, name: string) {
    const key = groupKey(name)
    if (!key) return
    const next = new Set(rejectedGroupKeys(note))
    next.add(key)
    note.rejectedGroups = [...next]
    note.ignoredGroup = name.trim()
  }

  function findGroupById(id?: string): SmartGroup | undefined {
    return id ? catalog.value.find(g => g.id === id) : undefined
  }

  function existingGroupRecord(name: string): SmartGroup | undefined {
    return groupIndex.value.get(groupKey(name)) ?? undefined
  }

  function existingGroup(name: string): string | undefined {
    return existingGroupRecord(name)?.name
  }

  function hasGroupConflict(name: string, aliases: string[], exceptId?: string) {
    const index = exceptId ? indexGroups(catalog.value.filter(g => g.id !== exceptId)) : groupIndex.value
    return [name, ...aliases].some(label => index.has(groupKey(label)))
  }

  function assignGroup(
    note: Note,
    group: SmartGroup | undefined,
    options: { lock?: GroupLock; source?: GroupSource; reason?: string } = {},
  ) {
    note.groupId = group?.id
    note.smartGroup = group?.name
    note.groupSource = group ? (options.source ?? (options.lock === 'manual' ? 'manual' : 'ai')) : undefined
    note.groupReason = group ? options.reason : undefined
    clearSuggestion(note)
    if (group) clearRejected(note, groupKey(group.name))
    setLock(note, options.lock)
  }

  // 兼容加载：优先读取结构化 groups，次之读取旧版 smartGroups，都没有时才执行一次性目录继承。
  function loadSmartGroups(
    savedGroups: SmartGroup[] | undefined,
    savedSmartGroups: string[] | undefined,
    directories: Directory[],
  ) {
    const now = Date.now()
    const byKey = new Map<string, SmartGroup>()
    const byId = new Map<string, SmartGroup>()
    const ensure = (
      rawName?: string,
      extra?: Partial<Omit<SmartGroup, 'name'>>,
    ): SmartGroup | undefined => {
      if (!rawName || !validGroupName(rawName)) return undefined
      const key = groupKey(rawName)
      const hit = byKey.get(key)
      if (hit) return hit
      const name = rawName.trim()
      const id = extra?.id && !byId.has(extra.id) ? extra.id : crypto.randomUUID()
      const aliases = normalizeAliases(extra?.aliases, name)
      const description = normalizeDescription(extra?.description)
      const record: SmartGroup = {
        id,
        name,
        ...(aliases.length ? { aliases } : {}),
        ...(description ? { description } : {}),
        source: extra?.source ?? 'user',
        createdAt: extra?.createdAt ?? now,
        updatedAt: extra?.updatedAt ?? now,
      }
      byKey.set(key, record)
      byId.set(id, record)
      return record
    }

    const inherited = new Map<string, SmartGroup | undefined>()
    if (Array.isArray(savedGroups)) {
      for (const item of savedGroups) {
        if (item && typeof item.name === 'string') ensure(item.name, item)
      }
    } else if (Array.isArray(savedSmartGroups)) {
      for (const name of savedSmartGroups) ensure(name, { source: 'user' })
    } else {
      for (const n of active.value) {
        if (isLockedGroup(n)) ensure(n.smartGroup, { source: 'user' })
      }
      for (const d of directories) inherited.set(d.id, ensure(d.name, { source: 'folder' }))
      for (const n of active.value) ensure(n.smartGroup, { source: 'ai' })
    }

    const loadedGroups = indexGroups([...byId.values()])
    for (const note of active.value) {
      // 同步旧版拒绝记录到 rejectedGroups
      const rejected = [...rejectedGroupKeys(note)]
      note.rejectedGroups = rejected.length ? rejected : undefined
      // 同步旧版 suggestedGroup 到 groupSuggestion
      if (!note.groupSuggestion && note.suggestedGroup && validGroupName(note.suggestedGroup)) {
        note.groupSuggestion = { name: note.suggestedGroup.trim(), source: 'ai' }
      } else if (note.groupSuggestion && !note.suggestedGroup) {
        note.suggestedGroup = note.groupSuggestion.name
      }

      const folder = note.directoryId && inherited.get(note.directoryId)
      if (folder && !isLockedGroup(note) && !note.isLocked && !note.loadError) {
        assignGroup(note, folder, { lock: 'manual', source: 'folder' })
        continue
      }

      let resolved = note.groupId ? byId.get(note.groupId) : undefined
      if (!resolved && note.smartGroup) {
        const match = loadedGroups.get(groupKey(note.smartGroup))
        // 历史别名指向多个组时保留原记录，不能擅自选组或以别名建组。
        if (match === null) continue
        resolved = match ?? ensure(note.smartGroup, { source: 'ai' })
      }
      if (resolved) {
        note.groupId = resolved.id
        note.smartGroup = resolved.name
        if (note.groupManual && !note.groupLock) note.groupLock = 'manual'
        if (note.groupLock) note.groupManual = true
      } else {
        note.groupId = undefined
        note.smartGroup = undefined
        if (note.groupManual && !note.groupLock) note.groupLock = 'inbox'
        if (note.groupLock === 'manual') setLock(note, undefined)
        else if (note.groupLock === 'inbox') note.groupManual = true
      }
    }
    catalog.value = [...byId.values()]
  }

  function purgeRejectedForGroup(name: string, aliases?: string[]) {
    const keys = new Set<string>([groupKey(name), ...(aliases ?? []).map(groupKey)].filter(Boolean))
    for (const note of active.value) {
      for (const k of keys) clearRejected(note, k)
    }
  }

  function createSmartGroup(raw: string, options: CreateGroupOptions = {}): boolean {
    if (!settings.settings.smartOrganizeEnabled || workspace.switching || !validGroupName(raw)) {
      return false
    }
    const name = raw.trim()
    const now = Date.now()
    const aliases = normalizeAliases(options.aliases, name)
    if (hasGroupConflict(name, aliases)) return false
    const description = normalizeDescription(options.description)
    const record: SmartGroup = {
      id: crypto.randomUUID(),
      name,
      ...(aliases.length ? { aliases } : {}),
      ...(description ? { description } : {}),
      source: options.source ?? 'user',
      createdAt: now,
      updatedAt: now,
    }
    catalog.value.push(record)
    // 用户主动创建了该分组：自动解除历史同名拒绝拦截，允许相关笔记归入
    if (record.source === 'user') purgeRejectedForGroup(name, aliases)

    if (options.adoptIds?.length) {
      const idSet = new Set(options.adoptIds)
      for (const note of active.value) {
        if (!idSet.has(note.id) || !editable(note) || isLockedGroup(note) || note.groupId) continue
        assignGroup(note, record, { source: 'rule', reason: `新建分组「${name}」时自动归入` })
      }
    }
    save()
    return true
  }

  function previewNewGroupMatches(name: string, aliases?: string[]): Note[] {
    return previewMatchesForNewGroup(name, aliases, catalog.value, active.value)
  }

  function setSmartGroup(id: string, raw: string): boolean {
    const note = active.value.find(n => n.id === id)
    if (!note || !editable(note)) return false
    const trimmed = raw.trim()
    if (!trimmed) {
      assignGroup(note, undefined, { lock: 'inbox' })
      save()
      return true
    }
    let group = existingGroupRecord(trimmed)
    if (!group) {
      if (!createSmartGroup(trimmed)) return false
      group = existingGroupRecord(trimmed)
    }
    if (!group) return false
    assignGroup(note, group, { lock: 'manual', source: 'manual' })
    save()
    return true
  }

  function releaseSmartGroup(id: string): boolean {
    const note = active.value.find(n => n.id === id)
    if (!note || !editable(note)) return false
    setLock(note, undefined)
    save()
    return true
  }

  function updateSmartGroup(
    from: string,
    patch: { name?: string; aliases?: string[]; description?: string },
  ): boolean {
    if (!settings.settings.smartOrganizeEnabled || workspace.switching) return false
    const target = catalog.value.find(g => g.name === from || g.id === from)
    if (!target) return false
    const members = active.value.filter(n => n.groupId === target.id || n.smartGroup === target.name)
    if (!members.every(editable)) return false

    const nextName = patch.name !== undefined ? patch.name.trim() : target.name
    if (!validGroupName(nextName)) return false
    const aliases = normalizeAliases(patch.aliases ?? target.aliases, nextName)
    if (hasGroupConflict(nextName, aliases, target.id)) return false

    const oldName = target.name
    const oldKey = groupKey(oldName)
    target.name = nextName
    target.aliases = aliases.length ? aliases : undefined
    if (patch.description !== undefined) {
      target.description = normalizeDescription(patch.description)
    }
    target.updatedAt = Date.now()

    // 仅同步展示名称与相关引用，绝不改变成员笔记原有的 groupLock 锁定属性！
    for (const n of members) {
      n.groupId = target.id
      n.smartGroup = nextName
      if (n.aiAnalysis?.group && groupKey(n.aiAnalysis.group) === oldKey) {
        n.aiAnalysis.group = nextName
        n.aiAnalysis.groupId = target.id
      }
    }
    for (const n of active.value) {
      if (n.groupSuggestion && (n.groupSuggestion.groupId === target.id || groupKey(n.groupSuggestion.name) === oldKey)) {
        n.groupSuggestion = { ...n.groupSuggestion, name: nextName, groupId: target.id }
        n.suggestedGroup = nextName
      } else if (n.suggestedGroup && groupKey(n.suggestedGroup) === oldKey) {
        n.suggestedGroup = nextName
      }
      if (n.rejectedGroups?.includes(oldKey)) {
        const nextRejected = new Set(n.rejectedGroups.map(k => (k === oldKey ? groupKey(nextName) : k)))
        n.rejectedGroups = [...nextRejected]
      }
      if (n.ignoredGroup && groupKey(n.ignoredGroup) === oldKey) {
        n.ignoredGroup = nextName
      }
    }
    save()
    return true
  }

  function deleteSmartGroup(name: string): boolean {
    if (!settings.settings.smartOrganizeEnabled || workspace.switching) return false
    const index = catalog.value.findIndex(g => g.name === name || g.id === name)
    if (index < 0) return false
    const target = catalog.value[index]
    const members = active.value.filter(n => n.groupId === target.id || n.smartGroup === target.name)
    if (!members.every(editable)) return false

    catalog.value.splice(index, 1)
    const oldKey = groupKey(target.name)
    // 删组是解除归属，成员回到待整理且不锁死在待整理，后续允许重新分类
    for (const n of members) assignGroup(n, undefined)
    for (const n of active.value) {
      if (n.groupSuggestion && (n.groupSuggestion.groupId === target.id || groupKey(n.groupSuggestion.name) === oldKey)) {
        clearSuggestion(n)
      } else if (n.suggestedGroup && groupKey(n.suggestedGroup) === oldKey) {
        clearSuggestion(n)
      }
      clearRejected(n, oldKey)
    }
    save()
    return true
  }

  const groupProfiles = computed(() => buildGroupProfiles(groupList.value, active.value))
  const learnedPrefixes = computed(() => buildLearnedPrefixes(groupList.value, active.value))

  const groupExamples = computed(() => {
    const examples: Record<string, string[]> = Object.create(null)
    for (const profile of groupProfiles.value) {
      if (profile.examples.length) examples[profile.name] = profile.examples
    }
    return examples
  })

  /**
   * 统一状态迁移规则（根治旧 suggestedGroup 死锁）：
   * - 待整理笔记命中已有分组时，无论之前是否残留同名 suggestedGroup，直接归入已有分组；
   * - 命中新组或已有归属的改组建议，才进入待确认 groupSuggestion。
   */
  function suggestedChange(
    note: Note,
    name: string,
    meta: { source?: 'rule' | 'ai'; reason?: string; defer?: boolean } = {},
  ): Partial<Note> {
    if (!editable(note) || isLockedGroup(note) || !validGroupName(name)) return {}
    const key = groupKey(name)
    const existing = existingGroupRecord(name)
    if ((note.groupId && existing && note.groupId === existing.id)
      || (note.smartGroup && groupKey(note.smartGroup) === key)
      || isGroupRejected(note, name)) return {}
    if (!existing && !settings.settings.autoDiscoverGroups) return {}
    // 同一批中其他笔记可能刚创建了此组，未勾选的建议仍须等待确认。
    if (!meta.defer && !note.groupId && !note.smartGroup && existing) {
      return {
        groupId: existing.id,
        smartGroup: existing.name,
        groupSource: meta.source ?? 'ai',
        groupReason: meta.reason,
        groupSuggestion: undefined,
        suggestedGroup: undefined,
      }
    }
    const targetName = existing?.name ?? name.trim()
    if (!existing && note.suggestedGroup && groupKey(note.suggestedGroup) === groupKey(targetName)) {
      return {}
    }
    return {
      groupSuggestion: {
        name: targetName,
        ...(existing ? { groupId: existing.id } : {}),
        ...(meta.reason ? { reason: meta.reason } : {}),
        source: meta.source ?? 'ai',
      },
      suggestedGroup: targetName,
    }
  }

  const groupSuggestions = computed(() => {
    const suggestions = new Map<string, { group: string; ids: string[] }>()
    for (const note of active.value) {
      const name = note.groupSuggestion?.name ?? note.suggestedGroup
      if (!name || !editable(note) || isLockedGroup(note) || !validGroupName(name)) continue
      const existing = existingGroupRecord(name)
      if (existing && note.groupId === existing.id) continue
      const key = groupKey(existing?.name ?? name)
      const suggestion = suggestions.get(key) ?? { group: existing?.name ?? name, ids: [] }
      suggestion.ids.push(note.id)
      suggestions.set(key, suggestion)
    }
    return [...suggestions.values()]
  })

  function resolveGroupSuggestion(name: string, to: string | null): boolean {
    const suggestion = groupSuggestions.value.find(s => groupKey(s.group) === groupKey(name))
    if (!suggestion) return false
    let targetGroup = to !== null ? existingGroupRecord(to) : undefined
    if (to !== null && !targetGroup) {
      if (groupKey(to) !== groupKey(name) || !createSmartGroup(to, { source: 'ai' })) return false
      targetGroup = existingGroupRecord(to)
    }
    const ids = new Set(suggestion.ids)
    for (const note of active.value) {
      if (!ids.has(note.id)) continue
      if (to !== null && targetGroup) {
        assignGroup(note, targetGroup, { lock: 'manual', source: 'manual' })
      } else {
        addRejected(note, suggestion.group)
        clearSuggestion(note)
      }
    }
    save()
    return true
  }

  const reviewBreakdown = computed(() => {
    const manual: Note[] = [], locked: Note[] = [], unavailable: Note[] = [], eligible: Note[] = []
    for (const n of active.value) {
      if (n.isLocked) locked.push(n)
      else if (isLockedGroup(n)) manual.push(n)
      else if (!editable(n) || !n.content.replace(/\u200b/g, '').trim() || !validLabel(n.title)
        || ['私密笔记', 'New Note', 'Untitled'].includes(n.title)) unavailable.push(n)
      else eligible.push(n)
    }
    return {
      manual, locked, unavailable, eligible,
      inbox: eligible.filter(n => !n.groupId && !n.smartGroup),
      grouped: eligible.filter(n => Boolean(n.groupId || n.smartGroup)),
      pending: eligible.filter(n => Boolean(n.groupSuggestion?.name || n.suggestedGroup)),
    }
  })

  const reviewNotes = computed(() => reviewBreakdown.value.eligible)

  function buildGroupsFromItems(items: TopicReviewItem[]): { group: string; ids: string[] }[] {
    const map = new Map<string, { group: string; ids: string[] }>()
    for (const item of items) {
      const key = groupKey(item.group)
      const entry = map.get(key) ?? { group: item.group, ids: [] }
      if (!entry.ids.includes(item.noteId)) entry.ids.push(item.noteId)
      map.set(key, entry)
    }
    return [...map.values()]
  }

  function closeTopicReview() {
    request?.abort()
    request = undefined
    stillCurrent = () => false
    review.value = null
  }

  function requestTopicReview(options: { includeGrouped?: boolean } = {}) {
    if (!settings.settings.smartOrganizeEnabled) return
    closeTopicReview()
    review.value = { includeGrouped: Boolean(options.includeGrouped) }
  }

  watch(() => [workspace.currentId, settings.settings.smartOrganizeEnabled, settings.settings.aiUrl, settings.settings.aiKey,
    settings.settings.aiModel, settings.settings.groupPrompt, settings.settings.autoDiscoverGroups], closeTopicReview, { flush: 'sync' })

  async function generateTopics(includeGroupedOverride?: boolean) {
    if (!review.value || review.value.applying || review.value.loading) return
    const includeGrouped = includeGroupedOverride ?? review.value.includeGrouped
    request?.abort()
    const controller = request = new AbortController()
    review.value = {
      includeGrouped,
      loading: true,
      aiPending: false,
      localMatched: 0,
      aiAnalyzed: 0,
      items: [],
      groups: [],
      reasons: Object.create(null),
    }
    const state = review.value
    const profiles = groupProfiles.value
    const pool = includeGrouped ? reviewBreakdown.value.eligible : reviewBreakdown.value.inbox
    const initial = pool.map(n => ({
      note: n, title: n.title, content: n.content, groupId: n.groupId, group: n.smartGroup, updatedAt: n.updatedAt,
    }))
    const valid = () => groupProfiles.value === profiles && !controller.signal.aborted && !workspace.switching && review.value === state
      && initial.length === (includeGrouped ? reviewBreakdown.value.eligible : reviewBreakdown.value.inbox).length
      && initial.every(({ note, title, content, groupId, group, updatedAt }, i) => {
        const list = includeGrouped ? reviewBreakdown.value.eligible : reviewBreakdown.value.inbox
        return list[i] === note && title === note.title && content === note.content
          && groupId === note.groupId && group === note.smartGroup && updatedAt === note.updatedAt
      })

    try {
      await flush()
      if (!valid()) throw new Error('笔记已变更，请重新分析。')

      // 第一层：0ms 本地确定性规则先处理明确归属（仅对待整理笔记直通，不主动打乱已有分组）
      const localItems: TopicReviewItem[] = []
      const remaining: Note[] = []
      const reasons: Record<string, string> = Object.create(null)

      for (const { note } of initial) {
        if (!note.groupId && !note.smartGroup) {
          const hit = matchGroupLocally(note, groupList.value, {
            learnedPrefixes: learnedPrefixes.value, groupIndex: groupIndex.value,
          })
          if (hit) {
            localItems.push({
              noteId: note.id,
              group: hit.group.name,
              existing: true,
              isReassign: false,
              source: 'rule',
              reason: hit.reason,
            })
            reasons[note.id] = hit.reason
            continue
          }
        }
        remaining.push(note)
      }

      state.localMatched = localItems.length
      state.items = localItems.slice()
      state.groups = buildGroupsFromItems(localItems)
      state.reasons = { ...reasons }
      stillCurrent = valid

      // 本地规则已全部处理完，或剩余笔记无法调用 AI（无组且关闭新组推荐）：无需发请求
      const canCallAi = remaining.length > 0 && (profiles.length > 0 || settings.settings.autoDiscoverGroups)
      if (!canCallAi) {
        state.aiAnalyzed = 0
        state.analyzed = localItems.length
        return
      }

      // 第二层：仅将剩余模糊笔记发给 AI（此时本地命中结果已经在界面可见）
      state.aiPending = true
      const itemsForAi = remaining.map(note => {
        const needsExcerpt = !note.groupId && !note.smartGroup && !note.tags?.length && !note.aiAnalysis?.topics?.length
        return {
          id: note.id,
          title: note.title,
          tags: note.tags ?? [],
          topics: note.aiAnalysis?.topics,
          ...(needsExcerpt ? { excerpt: buildSafeExcerpt(note.content) } : {}),
          noteType: note.noteType,
          currentGroup: note.smartGroup,
        }
      })
      let aiGroups
      try {
        aiGroups = await discoverTopics(itemsForAi, profiles, settings.settings, controller.signal)
      } catch (error) {
        if (controller.signal.aborted) return
        if (!valid()) throw new Error('笔记已变更，请重新分析。')
        state.aiError = error instanceof Error ? error.message : '模型请求失败，请重试。'
        state.analyzed = localItems.length
        return
      }
      if (!valid()) throw new Error('笔记已变更，请重新分析。')

      const byId = new Map(remaining.map(n => [n.id, n]))
      const aiItems: TopicReviewItem[] = []
      for (const { group, ids, reason } of aiGroups) {
        const existing = Boolean(existingGroupRecord(group))
        for (const id of ids) {
          const note = byId.get(id)
          if (!note) continue
          const change = suggestedChange(note, group, { source: 'ai', reason })
          if (!change.groupId && !change.smartGroup && !change.groupSuggestion && !change.suggestedGroup) continue
          const canonical = existingGroupRecord(group)?.name ?? group
          aiItems.push({
            noteId: id,
            group: canonical,
            existing,
            isReassign: Boolean(note.groupId || note.smartGroup),
            source: 'ai',
            reason,
          })
          if (reason) reasons[id] = reason
        }
      }

      const merged = [...localItems, ...aiItems]
      state.aiAnalyzed = itemsForAi.length
      state.analyzed = localItems.length + itemsForAi.length
      state.reasons = reasons
      state.items = merged
      state.groups = buildGroupsFromItems(merged)
      stillCurrent = valid
    } catch (error) {
      if (!controller.signal.aborted) {
        state.error = error instanceof Error ? error.message : '分析失败，请重试。'
      }
    } finally {
      state.loading = false
      state.aiPending = false
    }
  }

  /** 一站式应用弹窗内的用户决策（直接归入 + 确认创建新组 + 忽略建议） */
  async function applyTopicSelection(decision: TopicApplyDecision) {
    const state = review.value
    if (!state || state.applying) return
    if (!stillCurrent()) {
      state.error = '笔记已变更，请重新分析。'
      return
    }
    if (state.aiPending) request?.abort()
    const byId = new Map(active.value.map(n => [n.id, n]))
    state.applying = true
    try {
      for (const item of decision.assignments) {
        const note = byId.get(item.noteId)
        if (!note || !editable(note) || isLockedGroup(note)) continue
        const targetName = item.group.trim()
        if (!targetName || !validGroupName(targetName)) continue
        let target = existingGroupRecord(targetName)
        if (!target) {
          if (!item.createIfMissing) {
            Object.assign(note, suggestedChange(note, targetName, { source: item.source ?? 'ai', reason: item.reason }))
            continue
          }
          if (!createSmartGroup(targetName, { source: 'ai' })) continue
          target = existingGroupRecord(targetName)
        }
        if (!target) continue
        assignGroup(note, target, {
          lock: item.manual ? 'manual' : undefined,
          source: item.manual ? 'manual' : (item.source ?? 'ai'),
          reason: item.reason,
        })
      }
      for (const ign of decision.ignored ?? []) {
        const note = byId.get(ign.noteId)
        if (!note || !editable(note) || isLockedGroup(note)) continue
        addRejected(note, ign.group)
        if ((note.groupSuggestion?.name && groupKey(note.groupSuggestion.name) === groupKey(ign.group))
          || (note.suggestedGroup && groupKey(note.suggestedGroup) === groupKey(ign.group))) {
          clearSuggestion(note)
        }
      }
      for (const def of decision.deferred ?? []) {
        const note = byId.get(def.noteId)
        if (!note || !editable(note) || isLockedGroup(note)) continue
        Object.assign(note, suggestedChange(note, def.group, { source: 'ai', reason: def.reason, defer: true }))
      }
      save()
      await flush()
      closeTopicReview()
    } catch {
      state.error = '分组索引保存失败，正在重试。'
    } finally {
      state.applying = false
    }
  }

  async function applyTopics() {
    const state = review.value
    if (!state?.groups?.length || state.applying) return
    if (!stillCurrent()) {
      state.error = '笔记已变更，请重新分析。'
      return
    }
    const byId = new Map(active.value.map(n => [n.id, n]))
    state.applying = true
    const items = state.items ?? state.groups.flatMap(g => g.ids.map(noteId => ({
      noteId, group: g.group, existing: Boolean(existingGroupRecord(g.group)),
      isReassign: false, source: 'ai' as const, reason: state.reasons?.[noteId],
    })))
    for (const item of items) {
      const note = byId.get(item.noteId)
      if (note) Object.assign(note, suggestedChange(note, item.group, { source: item.source, reason: item.reason }))
    }
    save()
    try {
      await flush()
      closeTopicReview()
    } catch {
      state.error = '分组索引保存失败，正在重试。'
    } finally {
      state.applying = false
    }
  }

  return {
    groupList,
    smartGroups,
    groupProfiles,
    learnedPrefixes,
    findGroupById,
    existingGroupRecord,
    existingGroup,
    hasGroupConflict,
    loadSmartGroups,
    createSmartGroup,
    previewNewGroupMatches,
    setSmartGroup,
    releaseSmartGroup,
    updateSmartGroup,
    renameSmartGroup: (from: string, to: string) => updateSmartGroup(from, { name: to }),
    deleteSmartGroup,
    groupExamples,
    suggestedChange,
    groupSuggestions,
    resolveGroupSuggestion,
    topicReview: review,
    reviewNotes,
    reviewBreakdown,
    requestTopicReview,
    closeTopicReview,
    generateTopics,
    applyTopics,
    applyTopicSelection,
  }
}
