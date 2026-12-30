import { computed, ref, watch, type Ref } from 'vue'
import { useSettingStore } from '@/stores/settingStore'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import type { Note } from '@/types/note'
import { useNoteTopics } from './useNoteTopics'
import {
  analysisHash,
  contentRulesHash,
  groupRulesHash,
  organizeNote,
  suggestGroup,
  isSensitive,
  validGroupName,
  type Organization,
} from '@/utils/smartOrganize'
import { collectRecentTitles, matchGroupLocally } from '@/utils/groupMatcher'

export type OrganizationPatch = Partial<Pick<Note,
  'aiAnalysis' | 'titleSource' | 'tags' | 'groupId' | 'smartGroup' | 'groupSource' | 'groupReason'
  | 'noteType' | 'groupLock' | 'groupManual' | 'groupSuggestion' | 'suggestedGroup' | 'rejectedGroups' | 'ignoredGroup'>>

interface Options { name: boolean; group: boolean; tags: boolean; groupPicked?: boolean; createGroup?: boolean }

interface Preview {
  id: string
  original: string
  groupOnly?: boolean
  localOnly?: boolean
  cached?: boolean
  groupLoading?: boolean
  groupError?: string
  groupReason?: string
  groupSource?: 'rule' | 'ai'
  result?: Organization
  error?: string
  applying?: boolean
}

export function useNoteOrganization(
  active: Ref<Note[]>,
  current: Ref<string | null>,
  flush: () => Promise<void>,
  rename: (id: string, title: string | null, patch: OrganizationPatch, valid: () => boolean) => Promise<boolean>,
  hint: (message: string) => void,
  save: () => void,
) {
  const workspace = useWorkspaceStore()
  const settings = useSettingStore()
  const { existingGroupRecord, groupProfiles, suggestedChange, ...topics } = useNoteTopics(active, save, flush)
  const preview = ref<Preview | null>(null)
  const pending = new Map<string, number>()
  const requests = new Map<string, AbortController>()
  let previewValid = () => false

  function cancel(id: string) {
    window.clearTimeout(pending.get(id))
    pending.delete(id)
    requests.get(id)?.abort()
    requests.delete(id)
  }

  function closeOrganization() {
    if (preview.value) cancel(preview.value.id)
    preview.value = null
    previewValid = () => false
  }

  function isLockedGroup(note: Note) {
    return Boolean(note.groupLock || note.groupManual)
  }

  function automatic(note: Note): Options {
    const { autoOrganize, autoGroup, autoTags } = settings.settings
    return {
      name: autoOrganize && note.titleSource === 'firstLine' && !note.isPinned &&
        !/^[\s\u200b]*#{1,6}\s+\S/.test(note.content),
      group: autoGroup && !isLockedGroup(note),
      tags: autoTags,
    }
  }

  function canAuto(note: Note) {
    return settings.settings.smartOrganizeEnabled && Object.values(automatic(note)).some(Boolean)
  }

  function draftChanged(note: Note) {
    cancel(note.id)
    if (preview.value?.id === note.id) {
      preview.value.error = '笔记已变更，请重新生成。'
      return
    }
    if (canAuto(note) && note.content.replace(/\u200b/g, '').trim()) schedule(note.id, 30000)
  }

  function schedule(id: string, delay: number) {
    window.clearTimeout(pending.get(id))
    pending.set(id, window.setTimeout(() => {
      pending.delete(id)
      void generate(id, false)
    }, delay))
  }

  function finishDraft(id = current.value) {
    if (id && pending.has(id)) schedule(id, 700)
  }

  watch(current, (_, previous) => finishDraft(previous))
  watch(() => [workspace.currentId, settings.settings.smartOrganizeEnabled, settings.settings.aiUrl, settings.settings.aiModel,
    settings.settings.aiKey, settings.settings.organizePrompt, settings.settings.groupPrompt], () => {
    closeOrganization()
    for (const id of [...pending.keys(), ...requests.keys()]) cancel(id)
  }, { flush: 'sync' })
  watch(() => [settings.settings.autoOrganize, settings.settings.autoGroup,
    settings.settings.autoTags, settings.settings.autoDiscoverGroups], () => {
    for (const id of [...pending.keys(), ...requests.keys()]) {
      if (id !== preview.value?.id) cancel(id)
    }
  }, { flush: 'sync' })

  // 其他笔记进入分组会更新画像，但不改变当前任务依赖的分组定义。
  const groupSchema = computed(() => topics.groupList.value.map(g => ({
    id: g.id,
    name: g.name,
    aliases: g.aliases?.slice() ?? [],
    description: g.description ?? '',
  })))

  async function apply(id: string, result: Organization, options: Options, valid: () => boolean,
    manual?: { title: string; group: string }, groupSource: 'rule' | 'ai' = 'ai') {
    if (!valid() || !(options.name || options.group || options.tags)) return false
    const note = active.value.find(n => n.id === id)
    if (!note) return false
    const patch: OrganizationPatch = {}
    const title = manual?.title ?? result.title
    if (options.name) patch.titleSource = title.trim() === result.title ? 'ai' : 'manual'
    if (options.tags) patch.tags = result.tags
    if (options.group) {
      const name = (manual?.group ?? result.smartGroup).trim()
      if (name && !validGroupName(name)) return false
      const match = name ? existingGroupRecord(name) : undefined
      const confirmed = manual && options.createGroup && settings.settings.autoDiscoverGroups && name === result.smartGroup
      if (manual && options.groupPicked && (!name || match || confirmed)) {
        patch.groupId = match?.id
        patch.smartGroup = match?.name ?? (name || undefined)
        patch.groupLock = name ? 'manual' : 'inbox'
        patch.groupManual = true
        patch.groupSource = name ? 'manual' : undefined
        patch.groupReason = undefined
        patch.groupSuggestion = undefined
        patch.suggestedGroup = undefined
        patch.rejectedGroups = undefined
        patch.ignoredGroup = undefined
      } else if (!isLockedGroup(note)) {
        Object.assign(patch, suggestedChange(note, name, {
          source: groupSource,
          reason: result.reason,
        }))
      }
      if (result.noteType && (!isLockedGroup(note) || options.groupPicked)) patch.noteType = result.noteType
    }

    // 两层缓存解耦：内容提取摘要与分组摘要独立持久化，避免建组/改名造成正文缓存全失效。
    // 仅应用本地归类不应把旧标题、标签或推理结果登记为刚生成的内容。
    if (options.name || options.tags || (options.group && groupSource === 'ai')) {
      const contentHash = note.aiAnalysis?.contentHash ?? await analysisHash(note.content)
      if (contentHash) {
        const prior = note.aiAnalysis?.version === 2 ? note.aiAnalysis : undefined
        const contentComplete = options.name && patch.titleSource === 'ai' && options.tags
          && (patch.noteType ?? note.noteType) === result.noteType
        const groupComplete = options.group && !options.groupPicked && !isLockedGroup(note)
        const cHash = contentComplete ? await contentRulesHash(settings.settings)
          : options.name || options.tags ? undefined : prior?.contentRulesHash
        const gHash = groupComplete ? await groupRulesHash(settings.settings, groupSchema.value)
          : options.group ? undefined : prior?.groupRulesHash
        patch.aiAnalysis = {
          version: 2,
          contentHash,
          model: settings.settings.aiModel,
          analyzedAt: manual && preview.value?.cached && note.aiAnalysis ? note.aiAnalysis.analyzedAt : Date.now(),
          contentRulesHash: cHash,
          groupRulesHash: gHash,
          topics: result.topics ?? note.aiAnalysis?.topics ?? [],
          group: options.group ? result.smartGroup : note.aiAnalysis?.group,
          groupId: options.group ? existingGroupRecord(result.smartGroup)?.id : note.aiAnalysis?.groupId,
          reason: options.group ? result.reason : note.aiAnalysis?.reason,
        }
      }
    }
    if (!valid()) return false
    return rename(id, options.name ? title : null, patch, valid)
  }

  async function generate(id: string, manual: boolean, groupOnly = false, force = false) {
    if (!settings.settings.smartOrganizeEnabled) return
    const note = active.value.find(n => n.id === id)
    if (!note || note.isLocked || note.loadError || workspace.switching || (!manual && !canAuto(note))) return
    const previous = groupOnly && preview.value?.id === id && !preview.value.error ? preview.value.result : undefined
    if (previous && preview.value) {
      if (preview.value.groupLoading || preview.value.applying) return
      if (!previewValid()) {
        preview.value.error = '笔记或分组已变更，请重新生成。'
        return
      }
      preview.value.groupLoading = true
      preview.value.groupError = undefined
    } else if (manual) {
      closeOrganization()
      preview.value = { id, original: isSensitive(note.title) ? '••••••' : note.title, groupOnly }
    }
    cancel(id)
    const controller = new AbortController()
    requests.set(id, controller)
    const { content, updatedAt, title, directoryId, groupLock, groupManual, groupId, smartGroup, titleSource } = note
    const space = workspace.currentId
    const autoOpts = automatic(note)
    const wantGroup = manual || autoOpts.group
    const schema = wantGroup ? groupSchema.value : undefined
    const validNote = () => settings.settings.smartOrganizeEnabled && !controller.signal.aborted && !workspace.switching && space === workspace.currentId
      && active.value.includes(note) && !note.isLocked && !note.loadError && note.directoryId === directoryId
      && note.groupLock === groupLock && note.groupManual === groupManual && note.groupId === groupId
      && note.smartGroup === smartGroup && note.titleSource === titleSource
      && note.updatedAt === updatedAt && note.content === content && note.title === title && (manual || canAuto(note))

    const valid = () => validNote() && (!schema || groupSchema.value === schema)

    try {
      await flush()
      if (!valid()) throw new Error('笔记已变更，请重新生成。')
      const profiles = wantGroup ? groupProfiles.value : []
      const localHit = wantGroup && !(force && groupOnly)
        ? matchGroupLocally(note, topics.groupList.value, {
          ignoreLock: manual && groupOnly,
          ignoreCurrentGroup: !manual,
          learnedPrefixes: topics.learnedPrefixes.value,
        })
        : null

      const localResult = localHit && {
        title, tags: note.tags ?? [], noteType: note.noteType ?? '', topics: note.aiAnalysis?.topics,
        smartGroup: localHit.group.name, reason: localHit.reason,
      }
      if (!manual && !autoOpts.name && !autoOpts.tags && localResult) {
        if (localHit.group.id === note.groupId) return
        if (!await apply(id, localResult, autoOpts, valid, undefined, 'rule') && valid()) {
          hint('未应用本地分组，请检查笔记保存状态。')
        }
        return
      }

      const analysis = note.aiAnalysis
      const contentCached = Boolean(
        manual && !groupOnly && !force && analysis?.version === 2
        && analysis.contentRulesHash && analysis.contentRulesHash === await contentRulesHash(settings.settings)
        && note.titleSource === 'ai' && note.noteType && note.tags?.length,
      )
      const groupCached = Boolean(
        contentCached && !isLockedGroup(note) && !note.rejectedGroups?.length && !note.ignoredGroup
        && analysis?.groupRulesHash && analysis.groupRulesHash === await groupRulesHash(settings.settings, groupSchema.value)
        && ((note.groupSuggestion?.name ?? note.suggestedGroup ?? note.smartGroup ?? '') === (analysis.group ?? '')),
      )
      if (!valid()) throw new Error('笔记已变更，请重新生成。')

      let result: Organization
      let resultSource: 'rule' | 'ai' = 'ai'
      let reusedCache = false

      if (groupOnly) {
        const topicsList = previous?.topics ?? analysis?.topics
        if (localResult && !previous) {
          resultSource = 'rule'
          result = localResult
        } else {
          const recommendation = await suggestGroup(
            content,
            settings.settings,
            controller.signal,
            profiles,
            {},
            previous?.smartGroup,
            topicsList,
          )
          result = {
            title,
            tags: note.tags ?? [],
            noteType: note.noteType ?? '',
            topics: topicsList,
            ...recommendation,
          }
        }
      } else if (contentCached && localResult) {
        reusedCache = true
        resultSource = 'rule'
        result = localResult
      } else if (groupCached) {
        reusedCache = true
        result = {
          title,
          tags: note.tags!,
          noteType: note.noteType!,
          topics: analysis!.topics,
          smartGroup: analysis!.group ?? '',
          reason: analysis!.reason,
        }
      } else if (contentCached) {
        // 正文内容分析仍有效，仅分组清单变化：只发轻量分组判断，不重算标题和关键词！
        reusedCache = true
        const recommendation = await suggestGroup(
          content,
          settings.settings,
          controller.signal,
          profiles,
          {},
          note.smartGroup ?? analysis?.group,
          analysis?.topics,
        )
        result = {
          title,
          tags: note.tags!,
          noteType: note.noteType!,
          topics: analysis!.topics,
          ...recommendation,
        }
      } else {
        try {
          result = await organizeNote(content, settings.settings, controller.signal, profiles, {},
            manual || autoOpts.name ? collectRecentTitles(active.value, note.id) : [])
        } catch (error) {
          if (!localResult || !valid()) throw error
          if (manual) {
            if (preview.value?.id !== id) return
            previewValid = valid
            Object.assign(preview.value, {
              localOnly: true, groupSource: 'rule', groupReason: localResult.reason, result: localResult,
            })
          } else {
            const ok = await apply(id, localResult, { name: false, group: true, tags: false }, valid, undefined, 'rule')
            if (!controller.signal.aborted) hint(ok ? '已保留本地分组结果，AI 命名或关键词未更新。' : '本地分组未保存，请检查笔记状态。')
          }
          return
        }
        // 原笔记的规则命中与批量整理一致。新生成的标题仅用于补全缺失的归属。
        if (wantGroup) {
          const postHit = localHit ?? matchGroupLocally(
            { ...note, title: result.title, tags: result.tags },
            topics.groupList.value,
            { ignoreLock: manual, learnedPrefixes: topics.learnedPrefixes.value },
          )
          if (postHit && (localHit || !result.smartGroup || !existingGroupRecord(result.smartGroup))) {
            result.smartGroup = postHit.group.name
            result.reason = postHit.reason
            resultSource = 'rule'
          }
        }
      }

      if (!valid()) throw new Error('笔记已变更，请重新生成。')
      if (manual && preview.value?.id === id) {
        previewValid = valid
        preview.value.groupReason = result.reason
        preview.value.groupSource = resultSource
        preview.value.cached = reusedCache
        if (previous) {
          previous.smartGroup = result.smartGroup
          previous.reason = result.reason
        } else preview.value.result = result
      } else if (!manual && !await apply(id, result, autoOpts, valid, undefined, resultSource)) {
        if (valid()) hint('未应用智能命名，请检查笔记保存状态。')
      }
    } catch (error) {
      if (controller.signal.aborted) return
      const message = error instanceof Error ? error.message : '智能整理失败，请稍后重试。'
      if (previous && preview.value?.id === id && valid()) preview.value.groupError = message
      else if (manual && preview.value?.id === id) preview.value.error = message
      else if (valid()) hint(message)
    } finally {
      if (requests.get(id) === controller) {
        requests.delete(id)
        if (!manual && schema && validNote() && groupSchema.value !== schema) schedule(id, 700)
        if (preview.value?.id === id) preview.value.groupLoading = false
      }
    }
  }

  async function applyOrganization(title: string, group: string, options: Options = { name: true, group: true, tags: true }) {
    const draft = preview.value
    if (!draft?.result || draft.applying || draft.groupLoading) return
    draft.applying = true
    try {
      const selected = draft.groupOnly || draft.localOnly ? { ...options, name: false, tags: false } : options
      const ok = await apply(draft.id, draft.result, selected, previewValid, { title, group }, draft.groupSource ?? 'ai')
      if (ok) closeOrganization()
      else draft.error = '笔记已变化或名称不可用，请检查后重新生成。'
    } catch {
      draft.error = '无法保存，请检查文件状态。'
    } finally {
      draft.applying = false
    }
  }

  return {
    ...topics,
    groupProfiles,
    existingGroupRecord,
    draftChanged,
    finishDraft,
    organizationPreview: preview,
    closeOrganization,
    applyOrganization,
    requestOrganize: (id: string, force = false) => generate(id, true, false, force),
    requestGroupSuggestion: (id: string) => generate(id, true, true),
    regenerateGroup: () => preview.value && generate(preview.value.id, true, true, true),
  }
}
