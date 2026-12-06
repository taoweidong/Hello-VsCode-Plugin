import { randomUUID } from 'node:crypto'
import * as vscode from 'vscode'
import { CONFIG, STORAGE } from '../../constants'
import {
  JsonEnvelopeFileStore,
  type EnvelopeParseResult,
} from '../../services/stores/jsonEnvelopeStore'
import { QueuedStoreMutations } from '../../services/stores/queuedFileStore'
import { writeJsonAtomic } from '../../services/stores/atomicWrite'
import { createDataFileWatcher } from '../../services/dataFileWatcher'
import { reasonOf } from '../../services/errors'
import {
  ABSORB_NOOP,
  LEGACY_QUICK_COMMANDS_FILE,
  readJsonIfExists,
  type AbsorbResult,
} from '../../services/legacyWorkspaceFiles'

/**
 * 快捷命令（v3.5，16 方案）：终端命令收藏 + 别名 + 显式分组 + 单击在终端执行。
 *
 * - 存储契约与收藏夹同口径：信封 { schemaVersion, groups, commands } + 原子写，
 *   损坏复制 .bak 后按空数据继续；落点恒为 globalStorage 明文 JSON（21 方案 /
 *   v5.4.0：与工作区无关的全局唯一落点，装配分支已删除）；旧 globalState 数据由
 *   激活期 migrateQuickCommandsMementoToFile 一次性迁移；
 * - 分组为薄实体（名称 + 数组序），命令必属某组（null = 未分组），
 *   分组删除时组内命令回落未分组；
 * - 命令原样存取仅 trim 首尾空白（16 方案 A3）；去重按 trim 后全文精确匹配；
 * - 上限：命令 200 / 分组 50，超出拒绝新增（读取侧裁剪保留前 N 条）。
 */

/** 分组：薄实体，仅名称 + 数组序（顺序即展示顺序）。 */
export interface QuickCommandGroup {
  id: string
  /** 分组名，同一存储内唯一（trim 后比较，大小写敏感） */
  name: string
  /** ISO 时间 */
  createdAt: string
}

/** 快捷命令条目。 */
export interface QuickCommandItem {
  id: string
  /** 别名（展示名，可重命名；默认取命令首词） */
  name: string
  /** 命令文本，原样存取（仅 trim 首尾空白） */
  command: string
  /** 用途说明（可选，trim 后 ≤ 200 字符；展示面 L1/L2 消费） */
  description?: string
  /** 所属分组 id；null = 未分组 */
  groupId: string | null
  /** ISO 时间 */
  addedAt: string
  /** 最近一次执行时间（执行时回写） */
  lastUsedAt?: string
  /** 累计执行次数（执行时回写） */
  useCount?: number
}

/** 持久化数据形态（与信封一一对应）。 */
export interface QuickCommandsData {
  groups: QuickCommandGroup[]
  commands: QuickCommandItem[]
}

/** 当前存储格式版本（信封 { schemaVersion, groups, commands }）。 */
export const QUICK_COMMANDS_SCHEMA_VERSION = 1
/** 快捷命令上限：超出拒绝新增（读取侧保留前 N 条）。 */
export const MAX_QUICK_COMMANDS = 200
/** 分组上限：超出拒绝新增（读取侧保留前 N 个）。 */
export const MAX_QUICK_COMMAND_GROUPS = 50
/** 全局数据文件在 globalStorage 目录下的文件名（21 方案唯一落点，导出别名供测试）。 */
export const QUICK_COMMANDS_GLOBAL_FILE_NAME = STORAGE.quickCommandsGlobalFileName
/** 旧 globalState 的存储键（仅供激活期一次性迁移读取旧数据）。 */
export const QUICK_COMMANDS_MEMENTO_KEY = STORAGE.quickCommandsMementoKey

/** 说明字段上限（超长截断而非拒绝，避免手改 JSON 后整条丢失）。 */
export const MAX_DESCRIPTION_LENGTH = 200

/**
 * 智能默认别名（18 方案 §5.1.1）：单条命令第二词为纯字母时取前两词
 * （`git pull` → `git pull`），否则取首词（`ls -la` → `ls`）；序列跳过开头的
 * `cd` 行并缀「·N条」。始终截 20 字符，保持纯函数与旧调用签名。
 */
export function defaultAlias(command: string): string {
  const lines = splitCommandSequence(command)
  const effective = lines.find((line) => !/^cd\s+/i.test(line)) ?? lines[0] ?? ''
  const parts = effective.trim().split(/\s+/)
  const first = parts[0] ?? ''
  const second = parts[1] ?? ''
  const alias = /^[A-Za-z]+$/.test(second) ? `${first} ${second}` : first
  const suffix = lines.length > 1 ? ` ·${lines.length}条` : ''
  return `${alias}${suffix}`.slice(0, 20)
}

/** 说明字段归一化：非字符串 / 空白 → undefined；字符串 trim + 截长。 */
export function normalizeDescription(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined
  }
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed.slice(0, MAX_DESCRIPTION_LENGTH) : undefined
}

/** 归一化守卫：信封形态校验 + 逐条校验 + 悬空分组回落 + 重名去首 + 双上限裁剪。 */
export function normalizeQuickCommandData(
  raw: unknown,
  onWarning?: (message: string) => void
): QuickCommandsData {
  if (
    typeof raw !== 'object' ||
    raw === null ||
    Array.isArray(raw) ||
    (!Array.isArray((raw as { groups?: unknown }).groups) &&
      !Array.isArray((raw as { commands?: unknown }).commands))
  ) {
    onWarning?.('快捷命令数据不是合法的信封对象，已按空数据处理。')
    return { groups: [], commands: [] }
  }
  const envelope = raw as { schemaVersion?: unknown; groups?: unknown; commands?: unknown }
  if (
    envelope.schemaVersion !== undefined &&
    envelope.schemaVersion !== QUICK_COMMANDS_SCHEMA_VERSION
  ) {
    onWarning?.(
      `快捷命令数据 schemaVersion=${String(envelope.schemaVersion)} 与当前版本 ${QUICK_COMMANDS_SCHEMA_VERSION} 不一致，已尽力读取。`
    )
  }
  const groups = normalizeGroupList(envelope.groups, onWarning)
  const commands = normalizeCommandList(envelope.commands, groups, onWarning)
  return { groups, commands }
}

/** 分组守卫：缺合法 name 丢弃、重名保留首个、上限裁剪。 */
function normalizeGroupList(
  raw: unknown,
  onWarning?: (message: string) => void
): QuickCommandGroup[] {
  const entries = Array.isArray(raw) ? raw : []
  const groups: QuickCommandGroup[] = []
  const seen = new Set<string>()
  let dropped = 0
  let duplicated = 0
  for (const entry of entries) {
    const record =
      typeof entry === 'object' && entry !== null ? (entry as Record<string, unknown>) : undefined
    const name = typeof record?.name === 'string' ? record.name.trim() : ''
    if (!record || name.length === 0) {
      dropped += 1
      continue
    }
    if (seen.has(name)) {
      duplicated += 1
      continue
    }
    seen.add(name)
    groups.push({
      id: typeof record.id === 'string' && record.id.length > 0 ? record.id : randomUUID(),
      name,
      createdAt: typeof record.createdAt === 'string' ? record.createdAt : new Date().toISOString(),
    })
  }
  if (dropped > 0) {
    onWarning?.(`快捷命令分组数据中 ${dropped} 条记录缺少合法 name，已丢弃。`)
  }
  if (duplicated > 0) {
    onWarning?.(`快捷命令分组数据中 ${duplicated} 个重名分组（重名保留首个），已去重。`)
  }
  if (groups.length > MAX_QUICK_COMMAND_GROUPS) {
    onWarning?.(
      `快捷命令分组数量 ${groups.length} 超上限 ${MAX_QUICK_COMMAND_GROUPS}，已保留前 ${MAX_QUICK_COMMAND_GROUPS} 个。`
    )
    groups.length = MAX_QUICK_COMMAND_GROUPS
  }
  return groups
}

/** 命令守卫：缺合法 command 丢弃、悬空 groupId 回落未分组（汇总警告）、上限裁剪。 */
function normalizeCommandList(
  raw: unknown,
  groups: QuickCommandGroup[],
  onWarning?: (message: string) => void
): QuickCommandItem[] {
  const entries = Array.isArray(raw) ? raw : []
  const groupIds = new Set(groups.map((group) => group.id))
  const items: QuickCommandItem[] = []
  let dropped = 0
  let dangling = 0
  for (const entry of entries) {
    const record =
      typeof entry === 'object' && entry !== null ? (entry as Record<string, unknown>) : undefined
    const command = typeof record?.command === 'string' ? record.command.trim() : ''
    if (!record || command.length === 0) {
      dropped += 1
      continue
    }
    let groupId: string | null = null
    if (typeof record.groupId === 'string' && record.groupId.length > 0) {
      if (groupIds.has(record.groupId)) {
        groupId = record.groupId
      } else {
        dangling += 1
      }
    }
    items.push({
      id: typeof record.id === 'string' && record.id.length > 0 ? record.id : randomUUID(),
      name:
        typeof record.name === 'string' && record.name.trim().length > 0
          ? record.name.trim()
          : defaultAlias(command),
      command,
      description: normalizeDescription(record.description),
      groupId,
      addedAt: typeof record.addedAt === 'string' ? record.addedAt : new Date().toISOString(),
      lastUsedAt: typeof record.lastUsedAt === 'string' ? record.lastUsedAt : undefined,
      useCount:
        typeof record.useCount === 'number' &&
        Number.isInteger(record.useCount) &&
        record.useCount >= 0
          ? record.useCount
          : undefined,
    })
  }
  if (dropped > 0) {
    onWarning?.(`快捷命令数据中 ${dropped} 条记录缺少合法 command，已丢弃。`)
  }
  if (dangling > 0) {
    onWarning?.(`快捷命令数据中 ${dangling} 条记录的分组引用不存在，已回落未分组。`)
  }
  if (items.length > MAX_QUICK_COMMANDS) {
    onWarning?.(
      `快捷命令数量 ${items.length} 超上限 ${MAX_QUICK_COMMANDS}，已保留前 ${MAX_QUICK_COMMANDS} 条。`
    )
    items.length = MAX_QUICK_COMMANDS
  }
  return items
}

/** 快捷命令数据源抽象（21 方案后仅一个实现：globalStorage 明文文件；接口保留供测试注入）。 */
export interface IQuickCommandsStore {
  load(): Promise<QuickCommandsData>
  save(data: QuickCommandsData): Promise<void>
  /** 数据文件落点（「打开数据文件」命令依赖；对齐收藏夹 / 书签口径）。 */
  dataFileUri(): vscode.Uri
}

/**
 * 快捷命令数据内容解析（17 方案阶段 2 收敛到共享信封存储）。
 * 顶层**不做**裸数组宽容读取：本信封是 groups + commands 双集合，裸数组语义
 * 存在歧义（按 commands 解释可能静默丢掉手写的 groups）——判损坏并复制备份
 * 更安全（原文件可从备份恢复）；单一集合的 favorites 才有明确的宽容读取口径。
 */
function parseQuickCommandsContent(
  data: unknown,
  warn: (message: string) => void
): EnvelopeParseResult<QuickCommandsData> {
  if (
    typeof data === 'object' &&
    data !== null &&
    (Array.isArray((data as { groups?: unknown }).groups) ||
      Array.isArray((data as { commands?: unknown }).commands))
  ) {
    return { ok: true, value: normalizeQuickCommandData(data, warn) }
  }
  return { ok: false, reason: '根节点不是含 groups/commands 数组的信封对象' }
}

/** 数据源：globalStorage 目录下的明文 JSON（21 方案唯一落点；损坏契约与收藏夹一致）。 */
export class JsonQuickCommandsStore implements IQuickCommandsStore {
  private readonly inner: JsonEnvelopeFileStore<QuickCommandsData>

  constructor(
    public readonly fileUri: vscode.Uri,
    options: { onWarning?: (message: string) => void } = {}
  ) {
    this.inner = new JsonEnvelopeFileStore<QuickCommandsData>(fileUri, {
      label: '快捷命令',
      empty: () => ({ groups: [], commands: [] }),
      parse: parseQuickCommandsContent,
      serialize: (data) => ({
        schemaVersion: QUICK_COMMANDS_SCHEMA_VERSION,
        groups: data.groups,
        commands: data.commands,
      }),
      onWarning: options.onWarning,
    })
  }

  load(): Promise<QuickCommandsData> {
    return this.inner.load()
  }

  async save(data: QuickCommandsData): Promise<void> {
    await this.inner.save(data)
  }

  dataFileUri(): vscode.Uri {
    return this.fileUri
  }
}

/**
 * 装配：恒为 globalStorage 明文 JSON（21 方案 / v5.4.0——落点与工作区无关，
 * 分支已删除；`writeJsonAtomic` 自带 createDirectory，目录不保证预建也无妨）。
 */
export function createQuickCommandsStore(
  context: vscode.ExtensionContext,
  options: { onWarning?: (message: string) => void } = {}
): IQuickCommandsStore {
  return new JsonQuickCommandsStore(
    vscode.Uri.joinPath(context.globalStorageUri, STORAGE.quickCommandsGlobalFileName),
    options
  )
}

/**
 * 激活期一次性「吸收」工作区旧数据文件（21 方案 §6.3 / v5.4.0）：
 * 把当前工作区的 `.vscode/quick-commands.json` 合并进全局文件。
 *
 * 契约：
 * - 幂等：`workspaceState` 打标（同一工作区只吸收一次）；标记丢失时靠
 *   「分组按 name 复用、命令按 command 全文去重」保证重复吸收不产生重复数据；
 * - 旧文件**不删不改名**；全局文件写成功才打标，写失败不打标、下次激活重试；
 * - 分组按 name（trim 后）匹配现有分组：命中则复用其 id，未命中的新建；旧 id 与
 *   现有分组冲突时换新 id，并同步重映射组内命令的 groupId（不留悬空引用）；
 * - 旧文件损坏 → 跳过合并、不打标、不删文件，只告警（激活不受影响）；
 * - 超出双上限时裁剪并在告警中给出丢弃数（被裁掉分组的命令回落未分组）。
 */
export async function absorbWorkspaceQuickCommandsFile(
  context: vscode.ExtensionContext,
  store: IQuickCommandsStore,
  options: {
    onWarning?: (message: string) => void
    onMerged?: (result: AbsorbResult) => void
  } = {}
): Promise<AbsorbResult> {
  const markerKey = STORAGE.quickCommandsAbsorbMarkerKey
  if (context.workspaceState.get<boolean>(markerKey) === true) {
    return ABSORB_NOOP
  }
  const root = vscode.workspace.workspaceFolders?.[0]?.uri
  if (!root) {
    return ABSORB_NOOP
  }
  const legacyFileUri = vscode.Uri.joinPath(root, ...LEGACY_QUICK_COMMANDS_FILE.split('/'))
  const read = await readJsonIfExists(legacyFileUri)
  if (read.status === 'missing') {
    await context.workspaceState.update(markerKey, true)
    return ABSORB_NOOP
  }
  if (read.status === 'invalid') {
    options.onWarning?.(
      `旧工作区快捷命令文件无法解析（${read.reason}），本次跳过合并；原文件已保留，修复后下次激活重试。`
    )
    return { found: true, added: 0, skipped: 0, legacyFileUri }
  }
  const parsed = parseQuickCommandsContent(read.value, (message) => options.onWarning?.(message))
  if (!parsed.ok) {
    options.onWarning?.(
      `旧工作区快捷命令文件形态不符（${parsed.reason}），本次跳过合并；原文件已保留。`
    )
    return { found: true, added: 0, skipped: 0, legacyFileUri }
  }

  const existing = await store.load()
  const groupByName = new Map(existing.groups.map((group) => [group.name, group]))
  const usedGroupIds = new Set(existing.groups.map((group) => group.id))
  const groupIdRemap = new Map<string, string>()
  const freshGroups: QuickCommandGroup[] = []
  for (const group of parsed.value.groups) {
    const same = groupByName.get(group.name)
    if (same) {
      groupIdRemap.set(group.id, same.id) // 同名分组直接归并，不新建
      continue
    }
    const id = usedGroupIds.has(group.id) ? randomUUID() : group.id
    usedGroupIds.add(id)
    groupIdRemap.set(group.id, id)
    const created = { ...group, id }
    freshGroups.push(created)
    groupByName.set(created.name, created)
  }

  let skipped = 0
  const seenCommands = new Set(existing.commands.map((entry) => entry.command))
  const freshCommands: QuickCommandItem[] = []
  for (const item of parsed.value.commands) {
    if (seenCommands.has(item.command)) {
      skipped += 1
      continue
    }
    seenCommands.add(item.command)
    freshCommands.push({
      ...item,
      groupId: item.groupId ? (groupIdRemap.get(item.groupId) ?? null) : null,
    })
  }
  if (freshGroups.length === 0 && freshCommands.length === 0) {
    await context.workspaceState.update(markerKey, true)
    return { found: true, added: 0, skipped, legacyFileUri }
  }

  let groups = [...existing.groups, ...freshGroups]
  let commands = [...freshCommands, ...existing.commands]
  let droppedGroups = 0
  let droppedCommands = 0
  if (groups.length > MAX_QUICK_COMMAND_GROUPS) {
    droppedGroups = groups.length - MAX_QUICK_COMMAND_GROUPS
    groups = groups.slice(0, MAX_QUICK_COMMAND_GROUPS)
  }
  const survivingGroupIds = new Set(groups.map((group) => group.id))
  commands = commands.map((entry) =>
    entry.groupId !== null && !survivingGroupIds.has(entry.groupId)
      ? { ...entry, groupId: null }
      : entry
  )
  if (commands.length > MAX_QUICK_COMMANDS) {
    droppedCommands = commands.length - MAX_QUICK_COMMANDS
    commands = commands.slice(0, MAX_QUICK_COMMANDS)
  }
  const survivingCommandIds = new Set(commands.map((entry) => entry.id))
  await store.save({ groups, commands })
  await context.workspaceState.update(markerKey, true)
  if (droppedGroups > 0) {
    options.onWarning?.(
      `合并后分组数量超上限 ${MAX_QUICK_COMMAND_GROUPS}，已丢弃 ${droppedGroups} 个（组内命令回落未分组）。`
    )
  }
  if (droppedCommands > 0) {
    options.onWarning?.(
      `合并后快捷命令数量超上限 ${MAX_QUICK_COMMANDS}，已丢弃 ${droppedCommands} 条。`
    )
  }
  const result: AbsorbResult = {
    found: true,
    // added 以「真正落库的条数」为准（上限裁剪可能把刚并入的旧条目又丢掉）
    added: freshCommands.filter((item) => survivingCommandIds.has(item.id)).length,
    addedGroups: freshGroups.filter((group) => survivingGroupIds.has(group.id)).length,
    skipped,
    legacyFileUri,
  }
  options.onMerged?.(result)
  return result
}

/**
 * 激活期一次性迁移（17 方案阶段 4，对齐 migrateFavoritesMementoToFile 口径）：
 * 把旧 globalState（`extStarter.quickCommands`）数据搬到 globalStorage 明文 JSON——
 * 与有无工作区无关地无条件执行，消除孤儿窗口；幂等（旧键清除后永不再触发）。
 *
 * 分支：① 无数据 → 静默跳过；② 全局文件已存在 → 旧键直接作废清除（不合并）；
 * ③ 文件不存在 → 归一化写入信封，写成功才清旧键，onMigrated 回调一次；
 * ④ 写失败 → 错误向上抛，旧键保留。
 */
export async function migrateQuickCommandsMementoToFile(
  context: vscode.ExtensionContext,
  options: {
    onWarning?: (message: string) => void
    onMigrated?: (fileUri: vscode.Uri) => void
  } = {}
): Promise<boolean> {
  const legacy = context.globalState.get<unknown>(QUICK_COMMANDS_MEMENTO_KEY)
  if (legacy === undefined) {
    return false
  }
  const fileUri = vscode.Uri.joinPath(context.globalStorageUri, STORAGE.quickCommandsGlobalFileName)
  let exists = true
  try {
    await vscode.workspace.fs.stat(fileUri)
  } catch (err) {
    if (err instanceof vscode.FileSystemError && err.code === 'FileNotFound') {
      exists = false
    } else {
      throw err
    }
  }
  if (exists) {
    await context.globalState.update(QUICK_COMMANDS_MEMENTO_KEY, undefined)
    return false
  }
  const data = normalizeQuickCommandData(legacy, options.onWarning)
  await writeJsonAtomic(fileUri, {
    schemaVersion: QUICK_COMMANDS_SCHEMA_VERSION,
    groups: data.groups,
    commands: data.commands,
  })
  await context.globalState.update(QUICK_COMMANDS_MEMENTO_KEY, undefined)
  options.onMigrated?.(fileUri)
  return true
}

/** 添加结果（命令壳用于提示与分支渲染）。 */
export type AddCommandStatus =
  | { status: 'added'; item: QuickCommandItem }
  | { status: 'duplicate'; existing: QuickCommandItem }
  | { status: 'cap' }
  | { status: 'invalid' }

/** 修改命令文本结果（'duplicate' = 与其他条目命令文本相同）。 */
export type UpdateTextStatus = 'updated' | 'duplicate' | 'notfound' | 'empty'

/** 新建分组结果（duplicate 返回既有组，壳层可直接复用；invalid = 空白名，P3-01）。 */
export type GroupOp =
  | { status: 'created'; group: QuickCommandGroup }
  | { status: 'duplicate'; existing: QuickCommandGroup }
  | { status: 'cap' }
  | { status: 'invalid' }

/** 分组重命名结果。 */
export type RenameGroupStatus = 'renamed' | 'duplicate' | 'notfound'

/** 专用复用终端名（16 方案 §5：避免每次执行刷屏新建）。 */
export const QUICK_COMMAND_TERMINAL_NAME = 'QuickCommand'

/** 未分组节点的展示标签（groupId=null；此前 6 处字面量，P3-03 收敛）。 */
export const UNGROUPED_LABEL = '未分组'

/** 命令序列的逐条发送间隔（毫秒）：让每条命令在终端独立回车、便于观察顺序执行。 */
export const SEQUENCE_INTERVAL_MS = 300
/** 单条命令序列的命令数上限（防止误粘贴超长脚本批量下发）。 */
export const MAX_SEQUENCE_LINES = 50

/**
 * 命令序列拆分（v5.1.0）：按行拆分 → 逐行 trim → 去空行。
 * 单条命令返回长度 1 的数组；`command` 字段本身保持原始存储形态
 * （多行序列以换行连接存储，与单条命令同一字段，无 schema 变更）。
 */
export function splitCommandSequence(command: string): string[] {
  return command
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
}

/** 是否为多行命令序列（拆出 >1 条）。 */
export function isCommandSequence(command: string): boolean {
  return splitCommandSequence(command).length > 1
}

/** 延时（测试可注入 0 间隔）。 */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 快捷命令业务服务：命令与树视图的唯一数据入口。 */
export class QuickCommandsService implements vscode.Disposable {
  private groups: QuickCommandGroup[] = []
  private commands: QuickCommandItem[] = []
  /** 首次 load 失败的原因（树视图以 info 节点呈现；成功后清空）。 */
  loadError: string | undefined
  /** 首轮加载是否落定（未落定前树显示加载占位，避免欢迎页闪现）。 */
  private loaded = false
  /** 专用复用终端（exitStatus 非 undefined = 已被用户关闭，执行前重建）。 */
  private terminal: vscode.Terminal | undefined
  /** 数据文件监听（手改 JSON 后去抖重读；自身写入靠写前重读吸收）。 */
  private readonly watcher: vscode.FileSystemWatcher
  private reloadTimer: ReturnType<typeof setTimeout> | undefined

  private readonly _onDidChange = new vscode.EventEmitter<void>()
  readonly onDidChange = this._onDidChange.event
  private readonly _onDidAddCommand = new vscode.EventEmitter<QuickCommandItem>()
  /** 新增成功事件（命令壳据此在树中定位刚创建的条目）。 */
  readonly onDidAddCommand = this._onDidAddCommand.event
  /** 首轮加载是否落定（provider 消费）。 */
  get isLoaded(): boolean {
    return this.loaded
  }

  /**
   * 数据完整性契约（17 方案阶段 1，P1-1）：所有写操作经串行队列
   * 「加载先行 → 写前重读 → 变更 → 落盘」，多窗口 / 激活期慢加载场景
   * 不会用陈旧内存数据整文件覆盖磁盘数据；重读失败中止变更不落盘。
   */
  private readonly mutations = new QueuedStoreMutations(
    () => {
      this.loadPromise ??= this.doLoad()
      return this.loadPromise
    },
    async () => {
      const data = await this.store.load()
      this.groups = data.groups
      this.commands = data.commands
      this.loadError = undefined
      this.loaded = true
    }
  )
  /** 初始加载缓存（幂等；写路径经 mutations.ensureLoaded 复用同一 promise）。 */
  private loadPromise: Promise<void> | undefined

  constructor(
    private readonly store: IQuickCommandsStore,
    private readonly options: {
      /** 工作区根提供者（可注入，测试友好；默认第一个工作区文件夹）。 */
      getWorkspaceRoot?: () => vscode.Uri | undefined
      /** 是否复用专用终端（可注入；默认读 quickCommandReuseTerminal 配置，缺省 true）。 */
      getReuseTerminal?: () => boolean
      /** 命令序列逐条发送间隔（毫秒，可注入；默认 SEQUENCE_INTERVAL_MS）。 */
      getSequenceIntervalMs?: () => number
      /** 文件变更去抖间隔（毫秒，可注入；默认 200）。 */
      getReloadDebounceMs?: () => number
    } = {}
  ) {
    // 数据文件可能被外部手改（「打开数据文件」入口鼓励这么做）——监听后重读内存，
    // 让树与 QuickPick 在 1s 内跟上；21 方案：改用 RelativePattern（落点已在
    // 工作区外的 globalStorage 目录，绝对路径 glob 在部分平台解析不稳）。
    this.watcher = createDataFileWatcher(this.store.dataFileUri(), () => this.scheduleReload())
  }

  /** 文件变更去抖重读（自身写入触发的事件由签名比对吸收，不会重复渲染）。 */
  private scheduleReload(): void {
    if (this.reloadTimer) {
      clearTimeout(this.reloadTimer)
    }
    this.reloadTimer = setTimeout(() => {
      this.reloadTimer = undefined
      void this.reload()
    }, this.options.getReloadDebounceMs?.() ?? 200)
  }

  /** 重新从存储加载（刷新命令 / 失败重试 / 文件监听共用）。 */
  async reload(): Promise<void> {
    // 走同一串行队列：与进行中的写入互斥，避免重读与落盘交错。
    await this.mutations.run(async () => {
      await this.doLoad()
    })
    this._onDidChange.fire()
  }

  /** 加载持久化数据（激活时调用；失败保留空列表并记录原因；完成后触发变更事件）。 */
  async load(): Promise<void> {
    this.loadPromise = this.doLoad()
    try {
      await this.loadPromise
    } finally {
      this._onDidChange.fire()
    }
  }

  /** 加载实现（不触发事件——变更队列内隐式加载不应多发 onDidChange）。 */
  private async doLoad(): Promise<void> {
    try {
      const data = await this.store.load()
      this.groups = data.groups
      this.commands = data.commands
      this.loadError = undefined
    } catch (err) {
      this.groups = []
      this.commands = []
      this.loadError = reasonOf(err)
    } finally {
      this.loaded = true
    }
  }

  listCommands(): QuickCommandItem[] {
    return [...this.commands]
  }

  /** 数据文件落点（透传当前 store；「打开数据文件」命令依赖）。 */
  dataFileUri(): vscode.Uri {
    return this.store.dataFileUri()
  }

  /** 确保数据文件存在：缺失时写空信封（「打开数据文件」所见即存储格式）。 */
  async ensureDataFile(): Promise<void> {
    try {
      await vscode.workspace.fs.stat(this.store.dataFileUri())
    } catch (err) {
      if (err instanceof vscode.FileSystemError && err.code === 'FileNotFound') {
        await this.store.save({ groups: [], commands: [] })
        return
      }
      throw err
    }
  }

  listGroups(): QuickCommandGroup[] {
    return [...this.groups]
  }

  /** 按 id 查条目。 */
  get(id: string): QuickCommandItem | undefined {
    return this.commands.find((entry) => entry.id === id)
  }

  /** 按 id 查分组。 */
  getGroup(id: string): QuickCommandGroup | undefined {
    return this.groups.find((group) => group.id === id)
  }

  /**
   * 新增快捷命令：command trim 后全文精确去重（重复仅提示不覆盖，16 方案 §3.2）；
   * 新条目插入所在分组顶部（同 groupId 首个条目之前）。
   */
  addCommand(input: {
    command: string
    name?: string
    description?: string
    groupId?: string | null
  }): Promise<AddCommandStatus> {
    return this.mutations.run(async () => {
      const command = input.command.trim()
      const groupId = input.groupId ?? null
      if (command.length === 0 || (groupId !== null && !this.getGroup(groupId))) {
        return { status: 'invalid' }
      }
      const existing = this.commands.find((entry) => entry.command === command)
      if (existing) {
        return { status: 'duplicate', existing }
      }
      if (this.commands.length >= MAX_QUICK_COMMANDS) {
        return { status: 'cap' }
      }
      const item: QuickCommandItem = {
        id: randomUUID(),
        name:
          input.name && input.name.trim().length > 0 ? input.name.trim() : defaultAlias(command),
        command,
        description: normalizeDescription(input.description),
        groupId,
        addedAt: new Date().toISOString(),
      }
      this.insertAtGroupTop(item, groupId)
      await this.persist()
      this._onDidAddCommand.fire(item)
      return { status: 'added', item }
    })
  }

  /** 新条目插在所属分组顶部（新增与撤销删除共用）。 */
  private insertAtGroupTop(item: QuickCommandItem, groupId: string | null): void {
    const insertAt = this.commands.findIndex((entry) => entry.groupId === groupId)
    if (insertAt >= 0) {
      this.commands.splice(insertAt, 0, item)
    } else {
      this.commands.push(item)
    }
  }

  /**
   * 编辑合一：一次性更新名称 / 说明 / 分组（命令文本仍走 updateCommandText，
   * 保持去重与空值语义）。任一字段非法即整笔拒绝，不落盘。
   */
  updateCommandMeta(
    id: string,
    fields: { name?: string; description?: string; groupId?: string | null }
  ): Promise<boolean> {
    return this.mutations.run(async () => {
      const item = this.get(id)
      if (
        !item ||
        (fields.groupId !== undefined && fields.groupId !== null && !this.getGroup(fields.groupId))
      ) {
        return false
      }
      const name = fields.name === undefined ? undefined : fields.name.trim()
      if (name !== undefined && name.length === 0) {
        return false
      }
      if (name !== undefined) {
        item.name = name
      }
      if (fields.description !== undefined) {
        item.description = normalizeDescription(fields.description)
      }
      if (fields.groupId !== undefined) {
        item.groupId = fields.groupId
      }
      await this.persist()
      return true
    })
  }

  /** 撤销删除：按原 id / 字段还原，分组已删则回落未分组。 */
  restoreCommand(item: QuickCommandItem): Promise<boolean> {
    return this.mutations.run(async () => {
      if (this.get(item.id) || this.commands.length >= MAX_QUICK_COMMANDS) {
        return false
      }
      const restored: QuickCommandItem = { ...item }
      if (restored.groupId !== null && !this.getGroup(restored.groupId)) {
        restored.groupId = null
      }
      this.insertAtGroupTop(restored, restored.groupId)
      await this.persist()
      this._onDidAddCommand.fire(restored)
      return true
    })
  }

  /** 重命名别名（id 不存在或名字空白返回 false）。 */
  renameCommand(id: string, name: string): Promise<boolean> {
    return this.mutations.run(async () => {
      const trimmed = name.trim()
      const item = this.get(id)
      if (!item || trimmed.length === 0) {
        return false
      }
      item.name = trimmed
      await this.persist()
      return true
    })
  }

  /** 修改命令文本：trim 后与其他条目冲突 → 'duplicate'。 */
  updateCommandText(id: string, command: string): Promise<UpdateTextStatus> {
    return this.mutations.run(async () => {
      const trimmed = command.trim()
      if (trimmed.length === 0) {
        return 'empty'
      }
      const item = this.get(id)
      if (!item) {
        return 'notfound'
      }
      if (this.commands.some((entry) => entry.id !== id && entry.command === trimmed)) {
        return 'duplicate'
      }
      item.command = trimmed
      await this.persist()
      return 'updated'
    })
  }

  /** 移除快捷命令（id 不存在返回 false）。 */
  removeCommand(id: string): Promise<boolean> {
    return this.mutations.run(async () => {
      const before = this.commands.length
      this.commands = this.commands.filter((entry) => entry.id !== id)
      if (this.commands.length === before) {
        return false
      }
      await this.persist()
      return true
    })
  }

  /** 移动到分组（groupId=null 回到未分组；分组不存在或条目不存在返回 false）。 */
  moveCommandToGroup(id: string, groupId: string | null): Promise<boolean> {
    return this.mutations.run(async () => {
      const item = this.get(id)
      if (!item || (groupId !== null && !this.getGroup(groupId))) {
        return false
      }
      item.groupId = groupId
      await this.persist()
      return true
    })
  }

  /** 新建分组：trim 后唯一；超出上限返回 cap。 */
  createGroup(name: string): Promise<GroupOp> {
    return this.mutations.run(async () => {
      const trimmed = name.trim()
      if (trimmed.length === 0) {
        return { status: 'invalid' } // 空白名 ≠ 数量上限（P3-01 状态语义纠正）
      }
      const existing = this.groups.find((group) => group.name === trimmed)
      if (existing) {
        return { status: 'duplicate', existing }
      }
      if (this.groups.length >= MAX_QUICK_COMMAND_GROUPS) {
        return { status: 'cap' }
      }
      const group: QuickCommandGroup = {
        id: randomUUID(),
        name: trimmed,
        createdAt: new Date().toISOString(),
      }
      this.groups.push(group)
      await this.persist()
      return { status: 'created', group }
    })
  }

  /** 重命名分组：重名冲突 → 'duplicate'。 */
  renameGroup(id: string, name: string): Promise<RenameGroupStatus> {
    return this.mutations.run(async () => {
      const trimmed = name.trim()
      const group = this.getGroup(id)
      if (!group || trimmed.length === 0) {
        return 'notfound'
      }
      if (this.groups.some((entry) => entry.id !== id && entry.name === trimmed)) {
        return 'duplicate'
      }
      group.name = trimmed
      await this.persist()
      return 'renamed'
    })
  }

  /** 删除分组：组内命令回落未分组（16 方案 §3.3）；id 不存在返回 false。 */
  removeGroup(id: string): Promise<boolean> {
    return this.mutations.run(async () => {
      if (!this.getGroup(id)) {
        return false
      }
      this.groups = this.groups.filter((group) => group.id !== id)
      for (const item of this.commands) {
        if (item.groupId === id) {
          item.groupId = null
        }
      }
      await this.persist()
      return true
    })
  }

  /** 使用记录回写：lastUsedAt = now，useCount + 1（QuickPick MRU 留数据）。 */
  recordExecution(id: string): Promise<void> {
    return this.mutations.run(async () => {
      const item = this.get(id)
      if (!item) {
        return
      }
      item.lastUsedAt = new Date().toISOString()
      item.useCount = (item.useCount ?? 0) + 1
      await this.persist()
    })
  }

  /**
   * 在终端执行快捷命令（16 方案 §5；v5.1.0 支持命令序列）：复用名为
   * QuickCommand 的专用终端（被关闭后自动重建）；cwd = 工作区首目录。
   * - 单条命令：原样 sendText（不做任何改写）；
   * - 命令序列（多行）：按行拆分为独立命令，逐条 sendText（各自回车执行），
   *   每条之间间隔 getSequenceIntervalMs（默认 300ms）便于观察；
   *   某条发送异常时立即停止并抛出带序号的可读错误（命令层 showError 呈现）。
   */
  async execute(item: QuickCommandItem): Promise<void> {
    const reuse = this.options.getReuseTerminal
      ? this.options.getReuseTerminal()
      : vscode.workspace
          .getConfiguration(CONFIG.section)
          .get<boolean>(CONFIG.quickCommandReuseTerminal, true)
    if (!reuse || !this.terminal || this.terminal.exitStatus !== undefined) {
      this.terminal = vscode.window.createTerminal({
        name: QUICK_COMMAND_TERMINAL_NAME,
        cwd: this.options.getWorkspaceRoot
          ? this.options.getWorkspaceRoot()
          : vscode.workspace.workspaceFolders?.[0]?.uri,
      })
    }
    this.terminal.show()
    const lines = splitCommandSequence(item.command)
    const intervalMs = this.options.getSequenceIntervalMs?.() ?? SEQUENCE_INTERVAL_MS
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] ?? ''
      try {
        this.terminal.sendText(line, true)
      } catch (err) {
        throw new Error(
          lines.length > 1
            ? `命令序列第 ${index + 1} 条发送失败：${reasonOf(err)}`
            : `命令发送失败：${reasonOf(err)}`,
          { cause: err }
        )
      }
      if (index < lines.length - 1) {
        await delay(intervalMs)
      }
    }
    await this.recordExecution(item.id)
  }

  dispose(): void {
    if (this.reloadTimer) {
      clearTimeout(this.reloadTimer)
    }
    this.watcher.dispose()
    this._onDidChange.dispose()
    this._onDidAddCommand.dispose()
  }

  private async persist(): Promise<void> {
    await this.store.save({ groups: this.groups, commands: this.commands })
    this._onDidChange.fire()
  }
}
