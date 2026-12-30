/**
 * Note data model
 */
export type GroupSource = 'folder' | 'user' | 'ai' | 'rule' | 'manual'
export type GroupLock = 'manual' | 'inbox'

export interface SmartGroup {
  id: string
  name: string
  aliases?: string[]
  description?: string
  source?: 'folder' | 'user' | 'ai'
  createdAt: number
  updatedAt: number
}

export interface GroupSuggestion {
  name: string
  groupId?: string
  reason?: string
  source: 'rule' | 'ai'
  contentHash?: string
}

export interface NoteAnalysis {
  version: 1 | 2
  contentHash: string
  /** 兼容旧版合并规则摘要 */
  rulesHash?: string
  /** 仅绑定模型与命名/关键词提示词（分组变更不使其失效） */
  contentRulesHash?: string
  /** 仅绑定模型、分组提示词与分组画像签名 */
  groupRulesHash?: string
  model: string
  analyzedAt: number
  topics: string[]
  group?: string
  groupId?: string
  reason?: string
}

interface OrganizationMetadata {
  aiAnalysis?: NoteAnalysis
  titleSource?: 'firstLine' | 'manual' | 'ai'
  aliases?: string[]
  /** 稳定分组外键，指向 metadata.groups[].id */
  groupId?: string
  /** 始终与 groupId 对应的可读组名，便于搜索与兼容旧版 */
  smartGroup?: string
  noteType?: string
  /** 归属来源：rule=本地规则 / ai=AI语义 / manual=手动指定 / folder=目录继承 */
  groupSource?: GroupSource
  /** 归属依据简述 */
  groupReason?: string
  /** 锁定模式：manual=固定在当前分组 / inbox=固定在待整理 */
  groupLock?: GroupLock
  /** 兼容旧版布尔锁字段，与 Boolean(groupLock) 保持同步 */
  groupManual?: boolean
  /** 仅存放需用户确认的新建分组或改组建议 */
  groupSuggestion?: GroupSuggestion
  /** 兼容旧版待确认建议名 */
  suggestedGroup?: string
  /** 用户明确拒绝过的分组名（可记录多个，正文变更或主动建同名组时清除） */
  rejectedGroups?: string[]
  /** 兼容旧版单值忽略字段 */
  ignoredGroup?: string
}

export interface Note extends OrganizationMetadata {
  id: string // Stable across renames
  title: string
  content: string // Markdown content
  createdAt: number // Unix timestamp
  updatedAt: number // Unix timestamp
  tags?: string[] // Optional tags
  isPinned: boolean // Whether the note is pinned
  isLocked: boolean // Whether the note is locked (cannot edit or delete)
  directoryId?: string // null/undefined = root directory
  backgroundColor?: string // Optional background color for the note
  color?: string // 文件树里显示的颜色（文字 + 图标）
  trashedAt?: number // Unix timestamp when moved to trash
  fileName?: string // 磁盘文件名（含 .md），默认取标题
  /** 读取失败的原因（仅运行时状态，不写入 metadata）；有值时暂停保存以免覆盖原文件 */
  loadError?: string
}

/**
 * Metadata structure for storing note index
 */
export interface NoteMetadata {
  version: number
  /** 结构化分组元数据（v2+ 权威源，带稳定 ID、别名与说明） */
  groups?: SmartGroup[]
  /** 兼容旧版的分组名清单 */
  smartGroups?: string[]
  notes: NoteMetadataItem[]
}

export interface NoteMetadataItem extends OrganizationMetadata {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  tags?: string[]
  isPinned: boolean
  isLocked: boolean
  directoryId?: string
  backgroundColor?: string
  color?: string
  trashedAt?: number
  fileName?: string
}

/**
 * Directory structure for organizing notes
 */
export interface Directory {
  id: string
  name: string
  parentId: string | null // null = root level
  createdAt: number
  updatedAt: number
  color?: string // 文件树里显示的颜色（文字 + 图标）
}

export interface DirectoryData {
  version: number
  directories: Directory[]
  rootDirColor?: string
}

/**
 * 磁盘上实际存在的笔记文件（用于发现 metadata 之外的残留文件）
 */
export interface NoteFileEntry {
  fileName: string // 磁盘文件名（含 .md）
  dir: string | null // 所在目录的相对路径（根目录为 null），如 "工作/子目录"
  path: string // 完整路径
  size: number // 字节
  modified: number | null // 修改时间（毫秒）
}
