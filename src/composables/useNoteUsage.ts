import { computed, ref, watch, type Ref } from 'vue'
import type { Note } from '@/types/note'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import { useSettingStore } from '@/stores/settingStore'

interface Usage { last: number; score: number }

export function useNoteUsage(active: Ref<Note[]>, current: Ref<string | null>) {
  const workspace = useWorkspaceStore()
  const settings = useSettingStore()
  const key = computed(() => 'note-usage:' + workspace.currentId)
  const usage = ref<Record<string, Usage>>({})
  watch(key, value => {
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

  function record(copied: boolean) {
    const id = current.value
    if (!id || workspace.switching || !settings.settings.smartOrganizeEnabled) return
    usage.value[id] = { last: Date.now(), score: usageScore(id) + (copied ? 2 : 1) }
    try {
      localStorage.setItem(key.value, JSON.stringify(usage.value))
    } catch { /* 使用记录不可用时仍然允许编辑 */ }
  }

  watch(current, () => record(false))
  const visited = computed(() => active.value.filter(n => usage.value[n.id] && !n.loadError && n.content.trim()))
  const recentNotes = computed(() => visited.value.slice()
    .sort((a, b) => usage.value[b.id].last - usage.value[a.id].last).slice(0, 5))
  const frequentNotes = computed(() => visited.value.filter(n => usageScore(n.id) >= 1.9)
    .sort((a, b) => usageScore(b.id) - usageScore(a.id)).slice(0, 5))
  return { recentNotes, frequentNotes, usageScore, recordCopy: () => record(true) }
}
