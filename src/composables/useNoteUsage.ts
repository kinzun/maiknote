import { computed, ref, watch, type Ref } from 'vue'
import type { Note } from '@/types/note'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import { useSettingStore } from '@/stores/settingStore'

interface Usage { last: number; score: number }

export function useNoteUsage(active: Ref<Note[]>, current: Ref<string | null>, loading: Ref<boolean>) {
  const workspace = useWorkspaceStore()
  const settings = useSettingStore()
  const key = computed(() => 'note-usage:' + workspace.currentId)
  const usage = ref<Record<string, Usage>>({})
  let latestId = ''
  watch(key, value => {
    latestId = ''
    try {
      usage.value = JSON.parse(localStorage.getItem(value) ?? '{}') ?? {}
    } catch {
      usage.value = {}
    }
  }, { immediate: true, flush: 'sync' })

  // 每月权重减半，长期没用的记录会让位给近期常用笔记。
  function usageScore(id: string) {
    if (!settings.settings.smartOrganizeEnabled) return 0
    const entry = usage.value[id]
    return entry ? entry.score * 0.5 ** (Math.max(0, Date.now() - entry.last) / (30 * 86400000)) : 0
  }

  function record(id: string | null, weight: number) {
    if (!id || workspace.switching || !settings.settings.smartOrganizeEnabled) return
    // 连续输入只需置顶一次。编辑和改名不增加经常使用的分数。
    if (!weight && id === latestId) return
    const last = Math.max(Date.now(), (usage.value[latestId]?.last ?? 0) + 1)
    usage.value[id] = { last, score: usageScore(id) + weight }
    latestId = id
    try {
      localStorage.setItem(key.value, JSON.stringify(usage.value))
    } catch { /* 使用记录不可用时仍然允许编辑 */ }
  }

  // 恢复上次打开的笔记时保留原顺序，避免挤掉后台刚改名的笔记。
  watch(current, id => {
    if (!loading.value) record(id, 1)
  }, { flush: 'sync' })
  const visited = computed(() => active.value.filter(n => usage.value[n.id] && !n.loadError
    && (/[^\s\u200b]/.test(n.content) || (n.titleSource === 'manual' && n.title.trim()))))
  const recentNotes = computed(() => visited.value.slice()
    .sort((a, b) => usage.value[b.id].last - usage.value[a.id].last))
  const frequentNotes = computed(() => visited.value.filter(n => usageScore(n.id) >= 1.9)
    .sort((a, b) => usageScore(b.id) - usageScore(a.id)).slice(0, 5))
  return {
    recentNotes, frequentNotes, usageScore,
    recordCopy: () => record(current.value, 2),
    touchRecent: (id: string) => record(id, 0),
  }
}
