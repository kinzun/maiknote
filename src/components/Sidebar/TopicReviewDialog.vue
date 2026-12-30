<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { isNoteEmpty, useNoteStore } from '@/stores/noteStore'
import type { Note } from '@/types/note'
import type { TopicReviewItem } from '@/composables/useNoteTopics'
import { groupKey, isSensitive } from '@/utils/smartOrganize'

const props = defineProps<{ suggestions?: boolean }>()
const emit = defineEmits<{ close: []; applied: [group: string] }>()
const store = useNoteStore()
const { locale, t } = useI18n()
const zh = computed(() => locale.value === 'zh-CN')
const dialog = ref<HTMLDialogElement>()
const review = computed(() => store.topicReview)
const breakdown = computed(() => store.reviewBreakdown)
const byId = computed(() => new Map(store.activeNotes.map(n => [n.id, n])))
const choices = ref(new Map<string, string>())
const warning = ref('')

// 一站式弹窗内的用户勾选与单篇微调状态
const checkedNotes = ref(new Set<string>())
const overrideGroup = ref(new Map<string, string>())
const ignoredNotes = ref(new Set<string>())
const includeGrouped = computed({
  get: () => Boolean(review.value?.includeGrouped),
  set: (val: boolean) => {
    if (!review.value || review.value.applying || review.value.loading) return
    review.value.includeGrouped = val
    void store.generateTopics(val)
  },
})

const reviewItems = computed<TopicReviewItem[]>(() => {
  if (props.suggestions) return []
  return (review.value?.items ?? []).filter(item => !ignoredNotes.value.has(item.noteId))
})

// 同一次分析中，AI 只补充新条目，保留用户已调整的本地结果。
watch([review, () => review.value?.items], ([state, items], [previous, previousItems]) => {
  if (props.suggestions) return
  if (state !== previous) {
    checkedNotes.value.clear()
    overrideGroup.value.clear()
    ignoredNotes.value.clear()
  }
  const known = new Set(state === previous ? previousItems?.map(item => item.noteId) : [])
  for (const item of items ?? []) {
    if (!known.has(item.noteId) && item.existing && !item.isReassign) checkedNotes.value.add(item.noteId)
  }
}, { immediate: true })

interface GroupedBucket {
  key: string
  group: string
  existing: boolean
  isReassign: boolean
  items: TopicReviewItem[]
}

const directBuckets = computed<GroupedBucket[]>(() => {
  const map = new Map<string, GroupedBucket>()
  for (const item of reviewItems.value) {
    if (!item.existing || item.isReassign) continue
    const key = groupKey(item.group)
    const bucket = map.get(key) ?? { key, group: item.group, existing: true, isReassign: false, items: [] }
    bucket.items.push(item)
    map.set(key, bucket)
  }
  return [...map.values()]
})

const approvalBuckets = computed<GroupedBucket[]>(() => {
  const map = new Map<string, GroupedBucket>()
  for (const item of reviewItems.value) {
    if (item.existing && !item.isReassign) continue
    const key = groupKey(item.group)
    const bucket = map.get(key) ?? { key, group: item.group, existing: item.existing, isReassign: item.isReassign, items: [] }
    bucket.items.push(item)
    map.set(key, bucket)
  }
  return [...map.values()]
})

// 兼容侧栏「AI 分组建议」模式
const suggestionGroups = computed(() => {
  if (!props.suggestions) return []
  return store.groupSuggestions.map(({ group, ids }) => {
    const existing = store.smartGroups.includes(group)
    const changed = ids.filter(id => byId.value.get(id)?.smartGroup !== group)
    return { group, existing, ids: changed }
  }).filter(item => item.ids.length)
})

const hasResults = computed(() => !props.suggestions && review.value !== null && !review.value.loading && !review.value.error)
const targetPool = computed(() => includeGrouped.value ? breakdown.value.eligible : breakdown.value.inbox)

const counts = computed(() => {
  if (props.suggestions) return ''
  const poolLen = targetPool.value.length
  const local = review.value?.localMatched ?? 0
  const ai = review.value?.aiAnalyzed ?? 0
  const skipped = store.activeNotes.length - breakdown.value.eligible.length
  const remaining = Math.max(0, poolLen - local)
  if (zh.value) {
    const scope = includeGrouped.value ? `可分析 ${poolLen} 篇` : `待整理 ${poolLen} 篇`
    if (review.value?.loading && review.value?.aiPending) {
      return `${scope} · 规则命中 ${local} 篇 · 正在用 AI 分析剩余 ${remaining} 篇…`
    }
    if (review.value?.loading) return `${scope} · 正在分析…`
    const aiStatus = review.value?.aiError ? `AI 未完成 ${remaining} 篇` : `AI 分析 ${ai} 篇`
    return `${scope} · 规则命中 ${local} 篇 · ${aiStatus} · 跳过 ${skipped} 篇`
  }
  const aiStatus = review.value?.aiError ? `${remaining} AI incomplete` : `${ai} AI analyzed`
  return `${poolLen} notes · ${local} rule-matched · ${aiStatus} · ${skipped} skipped`
})

const sections = computed(() => {
  const { manual, locked, unavailable, inbox, grouped } = breakdown.value
  const shown = new Set((review.value?.items ?? []).map(item => item.noteId))
  const unmatchedInbox = inbox.filter(n => !shown.has(n.id))
  const unchangedGrouped = includeGrouped.value ? grouped.filter(n => !shown.has(n.id)) : []
  return [
    { label: zh.value ? '暂无法归类' : 'No match yet', notes: unmatchedInbox },
    { label: zh.value ? '保留原分组' : 'Unchanged', notes: unchangedGrouped },
    { label: zh.value ? '手动固定 · 已跳过' : 'Fixed · skipped', notes: manual },
    { label: zh.value ? '已锁定 · 已跳过' : 'Locked · skipped', notes: locked },
    { label: zh.value ? '信息不足或无法读取 · 已跳过' : 'Insufficient data or unreadable · skipped', notes: unavailable },
  ].filter(section => section.notes.length)
})

const collapsedSummary = computed(() => {
  if (!sections.value.length) return ''
  return sections.value.map(s => `${s.label} ${s.notes.length} 篇`).join(' · ')
})

const selectedCount = computed(() => {
  let count = 0
  for (const item of reviewItems.value) {
    if (checkedNotes.value.has(item.noteId)) count++
  }
  return count
})

const canApply = computed(() => selectedCount.value > 0 || ignoredNotes.value.size > 0)

const heading = computed(() => {
  if (props.suggestions) return zh.value ? 'AI 分组建议' : 'AI suggestions'
  return includeGrouped.value
    ? (zh.value ? '整理全部笔记' : 'Organize all notes')
    : (zh.value ? '整理待整理笔记' : 'Organize inbox')
})

onMounted(() => {
  dialog.value?.showModal()
  // 打开即自动运行：0ms 秒出本地规则命中结果，再静默补全模糊笔记的 AI 分析
  if (!props.suggestions && review.value && !review.value.loading && !review.value.items?.length && !review.value.error) {
    void store.generateTopics(review.value.includeGrouped)
  }
})

function cancel() {
  if (props.suggestions) emit('close')
  else if (!review.value?.applying) store.closeTopicReview()
}

function canSuggest(note?: Note) {
  return !!note && !note.isLocked && !note.loadError && !isNoteEmpty(note) && !review.value?.applying
}

async function suggest(id: string) {
  if (!canSuggest(byId.value.get(id))) return
  store.closeTopicReview()
  await nextTick()
  await store.requestGroupSuggestion(id)
}

function toggleNote(noteId: string) {
  const next = new Set(checkedNotes.value)
  if (next.has(noteId)) next.delete(noteId)
  else next.add(noteId)
  checkedNotes.value = next
}

function isBucketAllChecked(bucket: GroupedBucket) {
  return bucket.items.length > 0 && bucket.items.every(item => checkedNotes.value.has(item.noteId))
}

function toggleBucket(bucket: GroupedBucket) {
  const next = new Set(checkedNotes.value)
  const all = isBucketAllChecked(bucket)
  for (const item of bucket.items) {
    if (all) next.delete(item.noteId)
    else next.add(item.noteId)
  }
  checkedNotes.value = next
}

function setNoteGroupOverride(noteId: string, value: string) {
  const next = new Map(overrideGroup.value)
  if (value) next.set(noteId, value)
  else next.delete(noteId)
  overrideGroup.value = next
  const checked = new Set(checkedNotes.value)
  checked.add(noteId)
  checkedNotes.value = checked
}

function setBucketGroupOverride(bucket: GroupedBucket, value: string) {
  const next = new Map(overrideGroup.value)
  const checked = new Set(checkedNotes.value)
  for (const item of bucket.items) {
    if (value) {
      next.set(item.noteId, value)
      checked.add(item.noteId)
    } else {
      next.delete(item.noteId)
    }
  }
  overrideGroup.value = next
  checkedNotes.value = checked
}

function ignoreBucket(bucket: GroupedBucket) {
  for (const item of bucket.items) {
    ignoredNotes.value.add(item.noteId)
    checkedNotes.value.delete(item.noteId)
  }
}

async function applySelected() {
  if (!review.value || review.value.applying) return
  const assignments: {
    noteId: string
    group: string
    createIfMissing?: boolean
    manual?: boolean
    source?: 'rule' | 'ai'
    reason?: string
  }[] = []
  const ignored: { noteId: string; group: string }[] = []
  const deferred: { noteId: string; group: string; reason?: string }[] = []

  for (const item of review.value.items ?? []) {
    if (ignoredNotes.value.has(item.noteId)) {
      ignored.push({ noteId: item.noteId, group: item.group })
      continue
    }
    if (checkedNotes.value.has(item.noteId)) {
      const customGroup = overrideGroup.value.get(item.noteId)
      const targetGroup = customGroup || item.group
      assignments.push({
        noteId: item.noteId,
        group: targetGroup,
        createIfMissing: !customGroup && !item.existing,
        manual: Boolean(customGroup || item.isReassign),
        source: item.source,
        reason: item.reason,
      })
    } else if (!item.existing || item.isReassign) {
      // 未勾选也未忽略的新组/改组建议，保留为待确认建议，避免丢失
      deferred.push({ noteId: item.noteId, group: item.group, reason: item.reason })
    }
  }
  await store.applyTopicSelection({ assignments, ignored, deferred })
}

function resolve(group: string, to: string | null) {
  if (!store.resolveGroupSuggestion(group, to)) {
    warning.value = zh.value ? '分组或笔记已变化，请重新查看建议。' : 'Groups or notes changed. Please review the suggestions again.'
    return
  }
  warning.value = ''
  if (to) emit('applied', to)
  if (!store.groupSuggestions.length) emit('close')
}
</script>

<template>
  <dialog ref="dialog" aria-labelledby="topic-title" @cancel.prevent="cancel" @keydown.stop>
    <div class="panel">
      <header>
        <div class="head-row">
          <h2 id="topic-title"><i class="i-mdi-creation"></i>{{ heading }}</h2>
          <label v-if="!suggestions && review" class="scope-toggle">
            <input type="checkbox" v-model="includeGrouped" :disabled="review.loading || review.applying" />
            <span>{{ zh ? '同时检查已分组' : 'Include grouped' }}</span>
          </label>
        </div>
        <p v-if="suggestions">{{ zh ? `共 ${suggestionGroups.length} 条待确认建议。确认后才会新建或调整分组。` : `${suggestionGroups.length} pending suggestions.` }}</p>
        <p v-else class="counts" aria-live="polite">{{ counts }}</p>
      </header>

      <div class="list">
        <p v-if="warning || review?.error" role="alert">{{ warning || review?.error }}</p>
        <p v-else-if="!suggestions && review?.loading && !reviewItems.length" role="status">
          <i class="i-mdi-loading animate-spin"></i>{{ zh ? '正在分析笔记归属…' : 'Analyzing notes…' }}
        </p>

        <!-- 侧栏待确认建议模式 -->
        <template v-else-if="suggestions">
          <p v-if="!suggestionGroups.length">{{ zh ? '暂无待确认建议。' : 'No pending suggestions.' }}</p>
          <details v-for="(topic, index) in suggestionGroups" :key="topic.group" :open="index === 0">
            <summary>
              {{ topic.group }}
              <small v-if="!topic.existing" class="badge new">{{ zh ? '建议新建' : 'New' }}</small>
              <small class="count">{{ topic.ids.length }}</small>
            </summary>
            <div v-for="id in topic.ids" :key="id" class="item">
              <div>
                <span>{{ isSensitive(byId.get(id)?.title ?? '') ? '••••••' : byId.get(id)?.title }}</span>
                <small>{{ byId.get(id)?.smartGroup || (zh ? '待整理' : 'Inbox') }} → {{ topic.group }}</small>
                <small v-if="byId.get(id)?.groupSuggestion?.reason">{{ byId.get(id)?.groupSuggestion?.reason }}</small>
              </div>
            </div>
            <div class="actions">
              <select v-if="store.smartGroups.some(g => g !== topic.group)"
                :aria-label="(zh ? '选择归入分组 ' : 'Choose group for ') + topic.group"
                :value="choices.get(topic.group) || ''"
                @change="choices.set(topic.group, ($event.target as HTMLSelectElement).value)"
              >
                <option value="">{{ zh ? '改选已有组…' : 'Choose existing…' }}</option>
                <option v-for="group in store.smartGroups.filter(g => g !== topic.group)" :key="group">{{ group }}</option>
              </select>
              <button @click="resolve(topic.group, null)">{{ zh ? '忽略' : 'Ignore' }}</button>
              <button class="primary" @click="resolve(topic.group, choices.get(topic.group) || topic.group)">
                <template v-if="choices.get(topic.group)">{{ zh ? '归入已有组' : 'Use selected' }}</template>
                <template v-else-if="topic.existing">{{ zh ? '确认归入' : 'Confirm' }}</template>
                <template v-else>{{ zh ? '创建并归入' : 'Create and file' }}</template>
              </button>
            </div>
          </details>
        </template>

        <!-- 一站式整理模式 -->
        <template v-else>
          <p v-if="review?.aiError" role="alert">
            {{ zh ? review.aiError : 'AI analysis failed. Check your settings or retry.' }}
            <template v-if="review.localMatched">{{ zh ? '本地匹配仍可应用。' : 'Local matches are still available.' }}</template>
          </p>
          <p v-else-if="!targetPool.length && !review?.loading">
            {{ includeGrouped
              ? (zh ? '没有可分析的笔记，展开下方查看原因。' : 'No eligible notes.')
              : (zh ? '「待整理」已清空！如需复查已分组笔记，可勾选右上角「同时检查已分组」。' : 'Inbox is clear! Check "Include grouped" to review filed notes.') }}
          </p>
          <p v-else-if="hasResults && !directBuckets.length && !approvalBuckets.length">
            {{ zh ? '暂未发现明确归类建议。展开下方可查看详情或对单篇发起 AI 整理。' : 'No clear grouping suggestions found.' }}
          </p>

          <!-- 区块 A：直接归入已有分组（默认勾选） -->
          <section v-if="directBuckets.length" class="block">
            <h3 class="block-title">{{ zh ? '直接归入已有分组' : 'File into existing groups' }}</h3>
            <details v-for="bucket in directBuckets" :key="bucket.key" open>
              <summary class="bucket-head">
                <label class="bucket-check" @click.stop>
                  <input type="checkbox" :checked="isBucketAllChecked(bucket)" @change="toggleBucket(bucket)" />
                  <strong>{{ bucket.group }}</strong>
                </label>
                <span class="badges">
                  <small v-if="bucket.items.some(i => i.source === 'rule')" class="badge rule">{{ zh ? '规则' : 'Rule' }}</small>
                  <small v-if="bucket.items.some(i => i.source === 'ai')" class="badge ai">AI</small>
                  <small class="count">{{ bucket.items.length }}</small>
                </span>
              </summary>
              <div v-for="item in bucket.items" :key="item.noteId" class="item check-item">
                <label class="note-check">
                  <input type="checkbox" :checked="checkedNotes.has(item.noteId)" @change="toggleNote(item.noteId)" />
                  <div>
                    <span>{{ isSensitive(byId.get(item.noteId)?.title ?? '') ? '••••••' : byId.get(item.noteId)?.title }}</span>
                    <small v-if="item.reason && !isSensitive(item.reason)">
                      {{ item.source === 'rule' ? (zh ? '规则 · ' : 'Rule · ') : 'AI · ' }}{{ item.reason }}
                    </small>
                  </div>
                </label>
                <select
                  class="mini-select"
                  :aria-label="zh ? '调整目标分组' : 'Change target group'"
                  :value="overrideGroup.get(item.noteId) || item.group"
                  @change="setNoteGroupOverride(item.noteId, ($event.target as HTMLSelectElement).value)"
                >
                  <option v-for="g in store.smartGroups" :key="g" :value="g">{{ g }}</option>
                </select>
              </div>
            </details>
          </section>

          <p v-if="review?.aiPending" role="status" class="ai-status">
            <i class="i-mdi-loading animate-spin"></i>{{ zh ? '以上为本地规则即时匹配，正在用 AI 分析其余模糊笔记…' : 'Rule matches shown above. Analyzing remaining notes with AI…' }}
          </p>

          <!-- 区块 B：建议新建分组 / 建议改组（同一弹窗直接决定） -->
          <section v-if="approvalBuckets.length" class="block">
            <h3 class="block-title">{{ zh ? '建议新建或调整（勾选后应用生效）' : 'Suggested new groups or changes' }}</h3>
            <details v-for="bucket in approvalBuckets" :key="bucket.key" open>
              <summary class="bucket-head">
                <label class="bucket-check" @click.stop>
                  <input type="checkbox" :checked="isBucketAllChecked(bucket)" @change="toggleBucket(bucket)" />
                  <strong>{{ bucket.group }}</strong>
                  <small v-if="!bucket.existing" class="badge new">{{ zh ? '建议新建' : 'New' }}</small>
                  <small v-else class="badge move">{{ zh ? '建议调整' : 'Move' }}</small>
                </label>
                <span class="badges">
                  <small class="count">{{ bucket.items.length }}</small>
                </span>
              </summary>
              <div v-for="item in bucket.items" :key="item.noteId" class="item check-item">
                <label class="note-check">
                  <input type="checkbox" :checked="checkedNotes.has(item.noteId)" @change="toggleNote(item.noteId)" />
                  <div>
                    <span>{{ isSensitive(byId.get(item.noteId)?.title ?? '') ? '••••••' : byId.get(item.noteId)?.title }}</span>
                    <small>
                      {{ byId.get(item.noteId)?.smartGroup || (zh ? '待整理' : 'Inbox') }} → {{ overrideGroup.get(item.noteId) || bucket.group }}
                      <template v-if="item.reason && !isSensitive(item.reason)"> · {{ item.reason }}</template>
                    </small>
                  </div>
                </label>
              </div>
              <div class="actions compact">
                <select
                  v-if="store.smartGroups.length"
                  :aria-label="(zh ? '改选已有组 ' : 'Use existing group for ') + bucket.group"
                  :value="overrideGroup.get(bucket.items[0]?.noteId) || ''"
                  @change="setBucketGroupOverride(bucket, ($event.target as HTMLSelectElement).value)"
                >
                  <option value="">{{ zh ? '改选已有组…' : 'Use existing…' }}</option>
                  <option v-for="g in store.smartGroups.filter(x => x !== bucket.group)" :key="g" :value="g">{{ g }}</option>
                </select>
                <button type="button" @click="ignoreBucket(bucket)">{{ zh ? '忽略' : 'Ignore' }}</button>
              </div>
            </details>
          </section>

          <!-- 区块 C：折叠的未匹配与跳过明细 -->
          <details v-if="sections.length" class="skipped-box">
            <summary>{{ collapsedSummary }}</summary>
            <div v-for="section in sections" :key="section.label" class="sub-section">
              <div class="sub-title">{{ section.label }}（{{ section.notes.length }}）</div>
              <div v-for="note in section.notes" :key="note.id" class="item">
                <div>
                  <span>{{ isSensitive(note.title) ? '••••••' : note.title }}</span>
                  <small>{{ note.smartGroup || (zh ? '待整理' : 'Inbox') }}</small>
                </div>
                <button v-if="canSuggest(note)" class="suggest" @click="suggest(note.id)">{{ zh ? '单篇建议' : 'Suggest' }}</button>
              </div>
            </div>
          </details>
        </template>
      </div>

      <footer>
        <p v-if="review?.aiPending && canApply">{{ zh ? '现在应用将停止本次 AI 分析。' : 'Applying now stops the pending AI analysis.' }}</p>
        <p v-else-if="!suggestions && (review?.aiPending || review?.aiAnalyzed || review?.aiError)">{{ zh
          ? 'AI 可参考标题、分组等信息，缺少关键词和要点的草稿可附最多 120 字摘录。'
          : 'AI can use titles, group details and up to 120 characters from drafts without keywords or topics.' }}</p>
        <p>{{ zh ? '仅更新虚拟分组，不改动文件名、正文与文件夹位置。' : 'Only virtual groups change. Files and folders stay untouched.' }}</p>
        <div>
          <button @click="cancel" :disabled="review?.applying">
            {{ suggestions || (hasResults && !canApply) ? (zh ? '关闭' : 'Close') : t('common.cancel') }}
          </button>
          <button
            v-if="!suggestions && review"
            :disabled="review.loading || review.applying || !targetPool.length"
            @click="store.generateTopics(includeGrouped)"
          >
            {{ zh ? '重新分析' : 'Re-analyze' }}
          </button>
          <button
            v-if="!suggestions && review && canApply && !review.error"
            class="primary"
            :disabled="review.applying"
            @click="applySelected"
          >
            {{ selectedCount > 0 ? (zh ? `应用 (${selectedCount})` : `Apply (${selectedCount})`) : (zh ? '保存忽略' : 'Save') }}
          </button>
        </div>
      </footer>
    </div>
  </dialog>
</template>

<style scoped>
dialog { margin: auto; width: min(500px, 94vw); max-height: none; border: 1px solid var(--color-border); border-radius: 14px; padding: 0; background: var(--color-popup-bg, var(--color-surface)); color: var(--color-text); box-shadow: 0 18px 46px #0003; }
dialog::backdrop { background: #0004; backdrop-filter: blur(3px); }
.panel { display: flex; flex-direction: column; max-height: 89vh; font-size: 13px; }
header, footer { padding: 14px 18px; }
.head-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 6px; }
h2 { display: flex; align-items: center; gap: 7px; font-size: 15px; margin: 0; }
.scope-toggle { display: inline-flex; align-items: center; gap: 5px; font-size: 12px; color: var(--color-text-secondary); cursor: pointer; }
.scope-toggle input { accent-color: var(--color-primary); }
i { color: var(--color-primary); }
p, small { font-size: 12px; color: var(--color-text-secondary); line-height: 1.5; }
.list { padding: 0 18px; overflow: auto; }
.counts { color: var(--color-text); font-variant-numeric: tabular-nums; margin: 0; }
.list > p, .ai-status { padding: 8px 10px; margin: 0 0 8px; background: rgba(127,127,127,.07); border-radius: 8px; display: flex; align-items: center; gap: 6px; }
.block { margin-bottom: 10px; }
.block-title { font-size: 12px; font-weight: 600; color: var(--color-text-secondary); margin: 6px 0 4px; }
summary { cursor: pointer; padding: 7px 0; font-weight: 500; border-top: 1px solid var(--color-border); overflow-wrap: anywhere; }
.bucket-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.bucket-check { display: inline-flex; align-items: center; gap: 7px; cursor: pointer; }
.bucket-check input, .note-check input { accent-color: var(--color-primary); flex: none; }
.badges { display: inline-flex; align-items: center; gap: 6px; }
.badge { padding: 1px 6px; border-radius: 99px; font-size: 11px; font-weight: 500; }
.badge.rule { background: rgba(16,185,129,.14); color: #059669; }
.badge.ai { background: rgba(99,102,241,.14); color: var(--color-primary); }
.badge.new { background: rgba(245,158,11,.15); color: #d97706; }
.badge.move { background: rgba(59,130,246,.14); color: #2563eb; }
.count { font-variant-numeric: tabular-nums; }
.item { display: flex; justify-content: space-between; align-items: center; padding: 5px 0 5px 18px; gap: 8px; overflow-wrap: anywhere; }
.check-item { padding-left: 14px; }
.note-check { display: flex; align-items: flex-start; gap: 8px; cursor: pointer; flex: 1; min-width: 0; }
.note-check input { margin-top: 3px; }
.item small { display: block; }
.mini-select { max-width: 120px; padding: 3px 6px; font-size: 12px; }
.suggest { flex: none; padding: 3px 7px; border-color: transparent; color: var(--color-primary); font-size: 12px; }
.suggest:hover { background: var(--color-hover); }
.skipped-box { margin-top: 6px; }
.skipped-box > summary { font-size: 12px; color: var(--color-text-secondary); font-weight: 400; }
.sub-section { padding-left: 8px; margin-bottom: 6px; }
.sub-title { font-size: 11px; color: var(--color-text-secondary); font-weight: 600; padding: 4px 0 2px; }
footer p { margin: 0; }
footer div, .actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 10px; }
.actions { margin: 8px 0 12px 18px; }
.actions.compact { margin: 6px 0 10px 20px; }
.actions select { min-width: 0; flex: 1; }
button, select { cursor: pointer; border: 1px solid var(--color-border); background: transparent; color: inherit; border-radius: 7px; padding: 5px 11px; font: inherit; }
button:disabled { opacity: .5; cursor: default; }
button.primary { background: var(--color-primary); color: white; border-color: transparent; }
@media (max-height: 440px) {
  .panel { max-height: 93vh; }
  header, footer { padding-block: 10px; }
}
</style>
