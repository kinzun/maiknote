<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useNoteStore } from '@/stores/noteStore'
import type { Note } from '@/types/note'
import { isSensitive, validGroupName } from '@/utils/smartOrganize'

const props = defineProps<{ target: Note | string }>()
const emit = defineEmits<{ close: []; applied: [group: string] }>()
const { locale, t } = useI18n()
const zh = computed(() => locale.value === 'zh-CN')
const store = useNoteStore()
const dialog = ref<HTMLDialogElement>()
const note = typeof props.target === 'string' ? null : props.target
const previous = typeof props.target === 'string' ? props.target : ''
const existingRecord = computed(() => previous ? store.existingGroupRecord(previous) : undefined)
const heading = note ? (zh.value ? '调整分组' : 'Change group')
  : previous ? (zh.value ? '编辑分组' : 'Edit group') : (zh.value ? '新建分组' : 'New group')
const selected = ref(note?.smartGroup ?? '')
const draft = ref(previous)
const aliasesDraft = ref(existingRecord.value?.aliases?.join('、') ?? '')
const descDraft = ref(existingRecord.value?.description ?? '')
const editingName = computed(() => !note || selected.value === '/new')
const creatingNew = computed(() => (!note && !previous) || (!!note && selected.value === '/new'))
const adoptMatched = ref(true)
const warning = ref('')

const parsedAliases = computed(() =>
  aliasesDraft.value.split(/[,，、;；]/).map(s => s.trim()).filter(Boolean),
)

// 新建分组时 0ms 实时预览本地规则可立即归入的待整理笔记
const matchedInbox = computed(() => {
  if (!creatingNew.value) return []
  const name = draft.value.trim()
  if (!validGroupName(name)) return []
  if (store.hasGroupConflict(name, parsedAliases.value)) return []
  return store.previewNewGroupMatches(name, parsedAliases.value).filter(n => n.id !== note?.id)
})

watch(matchedInbox, (list) => {
  if (list.length) adoptMatched.value = true
})

onMounted(() => dialog.value?.showModal())

function submit() {
  const name = editingName.value ? draft.value.trim() : selected.value
  if (editingName.value) {
    if (!validGroupName(name)) {
      warning.value = zh.value ? '请使用有效的分组名称，最多 24 个字符。' : 'Enter a valid group name of up to 24 characters.'
      return
    }
    if (store.hasGroupConflict(name, parsedAliases.value, existingRecord.value?.id)) {
      warning.value = zh.value ? '名称或别名已被其他分组使用，请修改后重试。' : 'Another group already uses this name or alias.'
      return
    }
  }
  let success = false
  if (note) {
    if (name === '/auto') {
      success = store.releaseSmartGroup(note.id)
    } else if (selected.value === '/new') {
      const adoptIds = adoptMatched.value ? matchedInbox.value.map(n => n.id) : []
      success = store.createSmartGroup(name, {
        aliases: parsedAliases.value,
        description: descDraft.value,
        adoptIds,
      }) && store.setSmartGroup(note.id, name)
    } else {
      success = store.setSmartGroup(note.id, name)
    }
  } else if (previous) {
    success = store.updateSmartGroup(previous, {
      name,
      aliases: parsedAliases.value,
      description: descDraft.value,
    })
  } else {
    const adoptIds = adoptMatched.value ? matchedInbox.value.map(n => n.id) : []
    success = store.createSmartGroup(name, {
      aliases: parsedAliases.value,
      description: descDraft.value,
      adoptIds,
    })
  }
  if (!success) {
    warning.value = zh.value ? '无法修改，请检查名称或笔记的锁定状态。' : 'Check the name and whether the notes are locked.'
    return
  }
  emit('applied', note ? note.smartGroup ?? '' : name)
  emit('close')
}
</script>

<template>
  <dialog ref="dialog" aria-labelledby="topic-edit-title" @keydown.stop @cancel.prevent="emit('close')">
    <form @submit.prevent="submit" @input="warning = ''">
      <h2 id="topic-edit-title">{{ heading }}</h2>
      <template v-if="note">
        <p class="subject">{{ note.title }}</p>
        <select v-model="selected" :aria-label="zh ? '分组' : 'Group'">
          <option value="">{{ zh ? '待整理' : 'Inbox' }}</option>
          <option v-for="name in store.smartGroups" :key="name" :value="name">{{ name }}</option>
          <option value="/new">{{ zh ? '新建分组…' : 'New group…' }}</option>
          <option v-if="note.groupLock || note.groupManual" value="/auto">{{ zh ? '恢复自动分组' : 'Allow auto grouping' }}</option>
        </select>
      </template>
      <input
        v-if="editingName" v-model="draft" maxlength="24" required
        :aria-label="zh ? '分组名称' : 'Group name'" :placeholder="zh ? '输入分组名称' : 'Enter a name'"
      />

      <!-- 新建分组时即时匹配提示：0ms 扫描待整理，一键顺手收编 -->
      <div v-if="matchedInbox.length" class="match-box">
        <label class="match-check">
          <input type="checkbox" v-model="adoptMatched" />
          <span>{{ zh ? `同时归入 ${matchedInbox.length} 篇匹配的待整理笔记` : `File ${matchedInbox.length} matching inbox notes` }}</span>
        </label>
        <details class="match-preview">
          <summary>{{ zh ? '查看匹配笔记' : 'View matching notes' }}</summary>
          <ul>
            <li v-for="item in matchedInbox" :key="item.id">
              {{ isSensitive(item.title) ? '••••••' : item.title }}
            </li>
          </ul>
        </details>
      </div>

      <!-- 可选语义补充：默认折叠，保持简洁界面 -->
      <details v-if="editingName" class="advanced">
        <summary>{{ zh ? '分组别名与说明（可选，帮助更准确匹配）' : 'Aliases & description (optional)' }}</summary>
        <div class="advanced-fields">
          <input
            v-model="aliasesDraft"
            maxlength="80"
            :aria-label="zh ? '分组别名' : 'Aliases'"
            :placeholder="zh ? '别名/关键词，用逗号分隔，如：版本控制, 仓库' : 'Aliases, comma-separated'"
          />
          <input
            v-model="descDraft"
            maxlength="80"
            :aria-label="zh ? '分组说明' : 'Description'"
            :placeholder="zh ? '一句话说明该分组存放哪类笔记' : 'Brief note on what belongs here'"
          />
        </div>
      </details>

      <p v-if="warning" role="alert">{{ warning }}</p>
      <p v-else-if="selected === '/auto'">{{ zh ? '允许 AI 再次推荐分组，已有归属仍需确认后才会调整。' : 'Allow AI suggestions again.' }}</p>
      <p v-else-if="!note && !previous">{{ zh ? '输入名称后会自动扫描待整理中的匹配笔记；文件夹保持不变。' : 'Matching inbox notes are detected automatically. Folders stay unchanged.' }}</p>
      <p v-else>{{ zh ? '仅更改虚拟分组，文件位置不变。' : 'Only the virtual group changes. Files stay in place.' }}</p>
      <footer>
        <button type="button" @click="emit('close')">{{ t('common.cancel') }}</button>
        <button class="primary" :disabled="editingName && !draft.trim()">{{ t('common.confirm') }}</button>
      </footer>
    </form>
  </dialog>
</template>

<style scoped>
dialog {
  margin: auto;
  width: min(360px, 92vw);
  max-height: 92vh;
  padding: 18px;
  border: 1px solid var(--color-border);
  border-radius: 14px;
  background: var(--color-popup-bg);
  color: var(--color-text);
  font-size: 13px;
  box-shadow: 0 18px 46px rgba(0,0,0,.22);
}
dialog::backdrop { background: rgba(0,0,0,.26); backdrop-filter: blur(3px); }
form { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; }
h2 { font-size: 15px; margin: 0; }
p { color: var(--color-text-secondary); font-size: 12px; margin: 0; }
.subject { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
[role=alert] { color: var(--color-danger); }
input[type=text], input:not([type]), select, button {
  min-width: 0;
  font: inherit;
  color: inherit;
  padding: 6px 10px;
  border: 1px solid var(--color-border);
  border-radius: 7px;
  background: var(--color-popup-hover);
}
input { user-select: text; }
input:focus { outline: 2px solid var(--color-primary); }
.match-box {
  padding: 8px 10px;
  border-radius: 8px;
  background: rgba(16,185,129,.09);
  border: 1px solid rgba(16,185,129,.22);
  display: grid;
  gap: 6px;
}
.match-check { display: flex; align-items: center; gap: 7px; cursor: pointer; font-size: 12px; font-weight: 500; }
.match-check input { accent-color: var(--color-primary); }
.match-preview summary, .advanced summary { cursor: pointer; font-size: 12px; color: var(--color-text-secondary); }
.match-preview ul { margin: 4px 0 0; padding-left: 18px; max-height: 110px; overflow: auto; font-size: 12px; color: var(--color-text-secondary); }
.advanced-fields { display: grid; gap: 7px; margin-top: 7px; }
footer { display: flex; justify-content: flex-end; gap: 8px; }
.primary { background: var(--color-primary); color: white; padding-inline: 16px; border-color: transparent; }
.primary:disabled { opacity: .5; }
</style>
