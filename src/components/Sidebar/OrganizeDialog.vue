<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useNoteStore } from '@/stores/noteStore'
import { useSettingStore } from '@/stores/settingStore'
import { isSensitive, validGroupName } from '@/utils/smartOrganize'
import { isGroupRejected } from '@/utils/groupMatcher'

const store = useNoteStore()
const settings = useSettingStore()
const { locale, t } = useI18n()
const zh = computed(() => locale.value === 'zh-CN')
const preview = computed(() => store.organizationPreview)
const dialog = ref<HTMLDialogElement>()
const title = ref('')
const group = ref('')
const note = store.activeNotes.find(n => n.id === preview.value?.id)
const onlyGroup = computed(() => !!preview.value?.groupOnly || !!preview.value?.localOnly)
const busy = computed(() => preview.value?.applying || preview.value?.groupLoading)
const options = ref({
  name: false,
  group: false,
  groupPicked: false,
  createGroup: false,
  tags: false,
})
watch(onlyGroup, only => {
  options.value.name = !only && note?.titleSource !== 'manual' && !note?.isPinned
  options.value.tags = !only
  options.value.group = only || !note?.groupManual
}, { immediate: true })
const recommended = computed(() => {
  const name = preview.value?.result?.smartGroup
  if (!name || !validGroupName(name) || (note && isGroupRejected(note, name))) return ''
  return store.smartGroups.includes(name) || settings.settings.autoDiscoverGroups ? name : ''
})
const suggestion = computed(() => store.smartGroups.includes(recommended.value) ? '' : recommended.value)
const pending = computed(() => options.value.group && group.value && !options.value.createGroup && (
  group.value === suggestion.value || (!options.value.groupPicked && note?.smartGroup && group.value !== note.smartGroup)
))
const warning = computed(() => {
  if (!options.value.name && !options.value.group && !options.value.tags) {
    return zh.value ? '请至少选择一项。' : 'Select at least one change.'
  }
  if (onlyGroup.value && group.value === (note?.smartGroup ?? '')) {
    return zh.value ? '可采用建议或手动选择其他分组。' : 'Accept a suggestion or select a different group.'
  }
  const stem = title.value.trim()
  if (options.value.name && (!stem || /[\\/:*?"<>|]|^\.|\.$/u.test(stem) || isSensitive(stem))) {
    return zh.value ? '请输入不含敏感信息的有效文件名。' : 'Enter a safe filename.'
  }
  return ''
})
const notice = computed(() => {
  if (warning.value) return warning.value
  const rename = options.value.name
  if (options.value.createGroup) {
    return zh.value
      ? `确认后将新建「${group.value}」并归入本篇笔记${rename ? '，同时修改文件名' : ''}。`
      : `Create “${group.value}” and file this note${rename ? ' and rename its file' : ''}.`
  }
  if (pending.value) {
    return zh.value
      ? `${rename ? '文件名会更新，' : ''}分组建议留在侧栏等你确认。`
      : `${rename ? 'The file will be renamed. ' : ''}Review the group change in the sidebar.`
  }
  return rename
    ? (zh.value ? '同步修改文件名，保留正文和所在目录。' : 'Renames the file and keeps its contents and folder.')
    : (zh.value ? '保留原标题、文件名和正文。' : 'Keeps the current title, filename and contents.')
})
function resetTarget() {
  options.value.groupPicked = false
  options.value.createGroup = false
  group.value = (!note?.groupManual && recommended.value) || note?.smartGroup || ''
}
watch(() => preview.value?.result && preview.value, state => {
  if (!state?.result) return
  title.value = state.result.title
  resetTarget()
}, { immediate: true })
async function refreshGroup() {
  await store.regenerateGroup()
  if (!preview.value?.groupError && (!options.value.groupPicked || options.value.createGroup)) resetTarget()
}
function acceptGroup() {
  group.value = recommended.value
  options.value.group = true
  options.value.groupPicked = true
  options.value.createGroup = !!suggestion.value
}
function chooseGroup() {
  options.value.createGroup = false
  options.value.groupPicked = !suggestion.value || group.value !== suggestion.value
}
onMounted(() => dialog.value?.showModal())
function cancel() {
  if (!preview.value?.applying) store.closeOrganization()
}
</script>

<template>
  <dialog v-if="preview" ref="dialog" aria-labelledby="organize-dialog-title" @cancel.prevent="cancel" @keydown.stop>
    <form @submit.prevent="!busy && !warning && !preview.error && store.applyOrganization(title, group, options)">
      <header>
        <h2 id="organize-dialog-title"><i class="i-mdi-creation"></i>{{ preview.groupOnly ? (zh ? 'AI 分组建议' : 'Suggest a group') : (zh ? 'AI 智能整理' : 'Organize with AI') }}</h2>
        <p class="original" :title="preview.original">{{ preview.original }}{{ preview.cached ? (zh ? ' · 已复用上次分析' : ' · Reused previous analysis') : '' }}</p>
      </header>
      <p v-if="preview.error" role="alert">{{ preview.error }}</p>
      <p v-else-if="!preview.result" role="status">{{ zh ? '正在生成建议…' : 'Generating suggestions…' }}</p>
      <div v-else class="changes">
        <p v-if="preview.localOnly" role="status">{{ zh ? 'AI 未完成整理，可单独应用分组。关键词保持不变。' : 'AI did not finish. You can still apply the group. Keywords stay unchanged.' }}</p>
        <div v-if="!onlyGroup" class="change">
          <label><input type="checkbox" v-model="options.name" :disabled="preview.applying" />{{ zh ? '改名' : 'Rename' }}</label>
          <input v-model="title" type="text" :aria-label="zh ? '笔记名称' : 'Note name'" maxlength="50"
            required :aria-invalid="options.name && !!warning" :disabled="preview.applying || !options.name" />
        </div>
        <section class="group-panel">
          <div class="group-line">
            <p>{{ zh ? '当前分组' : 'Current' }} · {{ note?.smartGroup || (zh ? '待整理' : 'Inbox') }}<span v-if="note?.groupManual"> · {{ zh ? '已固定' : 'Fixed' }}</span></p>
            <button type="button" class="link" :disabled="busy" @click="refreshGroup">
              <i :class="preview.groupLoading ? 'i-mdi-loading animate-spin' : 'i-mdi-refresh'"></i>
              {{ preview.groupLoading ? (zh ? '正在生成…' : 'Generating…') : (zh ? '只重新生成分组' : 'Regenerate group') }}
            </button>
          </div>
          <div v-if="!recommended || pending || !options.group || group !== recommended" class="group-line" aria-live="polite">
            <p>
              {{ zh ? 'AI 建议' : 'Suggested' }} ·
              <strong>{{ recommended || (zh ? '暂时没有合适的分组' : 'No suitable group') }}</strong>
              <span v-if="suggestion">（{{ zh ? '新分组' : 'New' }}）</span>
              <span v-else-if="recommended && recommended === note?.smartGroup">（{{ zh ? '保持原组' : 'Keep current' }}）</span>
            </p>
            <button v-if="recommended && recommended !== note?.smartGroup" type="button" class="accept"
              :disabled="busy" @click="acceptGroup">
              {{ suggestion ? (zh ? '创建并归类' : 'Create and file') : (zh ? '采用' : 'Use') }}
            </button>
          </div>
          <p v-if="preview.groupError" role="alert">{{ preview.groupError }}</p>
          <p v-else-if="preview.groupReason">
            {{ preview.groupSource === 'rule' ? (zh ? '规则匹配' : 'Rule match') : (zh ? '分组依据' : 'Reason') }} · {{ preview.groupReason }}
          </p>
          <p v-if="preview.result.topics?.length">{{ zh ? '要点' : 'Topics' }} · {{ preview.result.topics.join(' · ') }}</p>
          <div class="change">
            <label v-if="!onlyGroup"><input type="checkbox" v-model="options.group" :disabled="busy" @change="!options.group && resetTarget()" />{{ zh ? '分组' : 'Group' }}</label>
            <label v-else for="organize-target">{{ zh ? '目标分组' : 'Move to' }}</label>
            <div class="topic" :class="{ inactive: !options.group }">
              <select id="organize-target" v-model="group" :aria-label="zh ? '虚拟分组' : 'Smart group'"
                :disabled="busy || !options.group" @change="chooseGroup">
                <option v-if="suggestion && (!note?.groupManual || options.createGroup)" :value="suggestion">{{ zh ? '建议新建' : 'Suggested' }} · {{ suggestion }}</option>
                <option v-for="name in store.smartGroups" :key="name" :value="name">{{ name }}</option>
                <option value="">{{ zh ? '待整理' : 'Inbox' }}</option>
              </select>
              <span>{{ preview.result.noteType }}</span>
            </div>
          </div>
        </section>
        <div v-if="!onlyGroup" class="change">
          <label><input type="checkbox" v-model="options.tags" :disabled="preview.applying" />{{ zh ? '关键词' : 'Keywords' }}</label>
          <p class="tags" :class="{ inactive: !options.tags }">
            <span v-for="tag in preview.result.tags" :key="tag">{{ tag }}</span>
          </p>
        </div>
      </div>
      <p v-if="preview.result && !preview.error" aria-live="polite">{{ notice }}</p>
      <footer>
        <button type="button" :disabled="preview.applying" @click="cancel">{{ t('common.cancel') }}</button>
        <button v-if="preview.error || (preview.result && !preview.groupOnly)" type="button" :disabled="busy" @click="preview.groupOnly ? store.requestGroupSuggestion(preview.id) : store.requestOrganize(preview.id, true)">
          {{ zh ? '重新生成' : 'Regenerate' }}
        </button>
        <button v-if="preview.result && !preview.error" class="primary" :disabled="!!warning || busy">
          {{ options.createGroup ? (zh ? '确认创建并应用' : 'Confirm and apply') : (zh ? '应用' : 'Apply') }}
        </button>
      </footer>
    </form>
  </dialog>
</template>

<style scoped>
dialog {
  margin: auto;
  width: min(450px, 92vw);
  max-height: 92vh;
  padding: 0;
  border-radius: 14px;
  border: 1px solid var(--color-border);
  background: var(--color-popup-bg, var(--color-surface));
  color: var(--color-text);
  font-size: 13px;
  box-shadow: 0 18px 46px rgba(0,0,0,.22);
}
dialog::backdrop { background: rgba(0,0,0,.26); backdrop-filter: blur(3px); }
.changes, .group-panel { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; }
form { display: flex; flex-direction: column; gap: 10px; max-height: 90vh; padding: 16px; box-sizing: border-box; }
form > :not(.changes) { flex: none; }
@media (max-height: 440px) {
  form { padding: 12px 16px; gap: 7px; }
  .changes { gap: 6px; }
}
.changes { overflow-y: auto; min-height: 0; }
h2, label, footer, .tags, .topic { display: flex; align-items: center; gap: 8px; }
h2 { font-size: 15px; font-weight: 600; }
h2 i { color: var(--color-primary); }
p { color: var(--color-text-secondary); overflow-wrap: anywhere; font-size: 12px; }
.original { margin-top: 4px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.change { display: grid; grid-template-columns: 6em minmax(0, 1fr); align-items: center; }
.group-panel { gap: 6px; padding-block: 8px; border-block: 1px solid var(--color-border); }
.group-line { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.group-line strong { color: var(--color-text); font-size: 13px; }
label { cursor: pointer; }
input[type=checkbox] { accent-color: var(--color-primary); }
input[type=text], select, button {
  font: inherit;
  color: inherit;
  padding: 6px 10px;
  border: 1px solid var(--color-border);
  border-radius: 7px;
  background: var(--color-hover, rgba(127,127,127,.09));
}
input[type=text], select { min-width: 0; user-select: text; }
.group-line button { display: flex; gap: 4px; align-items: center; flex-shrink: 0; font-size: 12px; color: var(--color-primary); padding: 3px 8px; }
.group-line button.link { background: transparent; padding-right: 0; border: none; }
.topic select { flex: 1; }
.topic span { color: var(--color-text-secondary); font-size: 12px; }
.tags { flex-wrap: wrap; gap: 5px; }
.tags span { padding: 3px 7px; border-radius: 6px; background: rgba(127,127,127,.12); }
footer { justify-content: flex-end; flex-wrap: wrap; }
button { cursor: pointer; }
.primary { background: var(--color-primary); color: white; padding-inline: 16px; }
:disabled:not(select), .inactive { opacity: .5; cursor: default; }
</style>
