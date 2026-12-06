import * as vscode from 'vscode'
import { COMMAND, CONFIG, VIEW } from '../../constants'
import type { WorkspaceTaskEntry } from './taskSource'
import { groupByFolder, loadWorkspaceTasks, taskKeyFromRef } from './taskSource'
import { reasonOf } from '../../services/errors'
import type { Logger, ScopedLogger } from '../../services/logger'
import type { TaskFailureRecord, TaskStatusTracker } from './taskStatusTracker'
import type { TaskUsageStore } from './taskUsageStore'

/**
 * 任务管理器树视图（v2.3，10 方案 §7；v2.4 任务树形分组）：三个根分组**固定显示、
 * 顺序固定**——「最近运行 → 收藏 → 工作区任务」，空组也显示「暂无」占位（可发现性）。
 *
 * - 工作区任务组：单根为 `tasks.json → 任务`，多根为「文件夹 → tasks.json → 任务」；
 *   v2.4 起任务 label 按 `-` 分段展示为**虚拟文件夹树**（如 `a-b-c` → a → b → 任务），
 *   只有叶子是真实可运行任务；最近运行 / 收藏保持平铺（操作性列表不加层级）；
 * - 三个 group 节点持有固定实例（只原地替换 children），刷新后展开状态不丢；
 * - 运行态在 getTreeItem 时实时查询 status.isRunning（不缓存布尔值），最近运行/
 *   收藏/工作区任务三处同 key 节点显示天然一致；
 * - usage / status 变化只通知刷新（不重新 fetchTasks）；fetchTasks 仅由 refresh()
 *   触发（首次展开、watcher、工作区/信任变化、手动刷新）；
 * - 失效 ref（任务改名/文件夹移除）直接隐藏：favorites 存储保留、recent 由上限淘汰。
 *
 * 加载与刷新模型（v5.1.5 流畅度优化）：
 * - **首屏骨架**：根 `getChildren` 至多等 {@link FIRST_PAINT_WAIT_MS}；超时先交出三组
 *   分组（各带一行加载占位），首次加载完成后再整树刷新。`fetchTasks` 够快时直接出
 *   完整内容、不闪占位——视图不再整段空白；
 * - **单飞不丢请求**：在途加载期间到达的刷新请求（watcher / 工作区 / 信任 / 手动）
 *   在在途结束后补刷一次。在途的 `fetchTasks` 可能早于触发这次请求的变化，直接
 *   复用会让树停在旧数据；
 * - **模型变化 → 整树刷新**：`fetchTasks` 结果或分组设置变化时重建工作区任务树
 *   （新节点对象）并 fire 根；分组设置变化只重建、不重新 `fetchTasks`；
 * - **状态变化 → 定向刷新**：运行态 / 收藏 / 最近运行变化不重建模型，按差分只通知
 *   受影响节点——列表变化刷新所在分组，仅状态变化只刷新对应任务节点。VS Code 按
 *   **对象身份**定位待刷新元素，所以分组节点持有固定实例、任务节点在同一代模型内
 *   复用同一对象（模型换代后一律走整树刷新，不依赖旧对象）。
 *
 * v5.2.0 加固：
 * - **收尾间隙不丢请求**：`inflight` 在 `drainRefresh` 的 `finally` 内清空（与循环
 *   退出同一同步段），此前用 `.finally()` 挂在 promise 上会留出一个微任务窗口；
 * - **加载超时**：`fetchTasks` 超过 {@link LOAD_TIMEOUT_MS} 判失败（保留上次结果 +
 *   error 节点 + 日志），被放弃的加载晚到时不再覆盖当前模型；
 * - **首屏等待单例**：并发根 `getChildren` 共享同一次首屏等待，不会互相清掉计时器；
 * - **渲染快照**：运行 / 收藏 / 失败态在建树时取快照，`getTreeItem` 不再逐节点扫描；
 * - **失败态**：进程非零退出（`onDidEndTaskProcess`）的任务显示 error 图标与
 *   「上次失败 · 退出码 N」，并纳入差分刷新维度；
 * - **加载埋点**：每次加载记录触发源 / 耗时 / 条目数 / 结果，供日志与诊断汇总。
 */

export type TaskExplorerGroup = 'recent' | 'favorites' | 'tasks'

/** 本树消费的配置键（变更即重建分组/刷新展示；P3-16 显式枚举单一来源）。 */
const TASK_TREE_CONFIG_KEYS = [
  CONFIG.taskGroupWithSeparator,
  CONFIG.taskGroupSeparator,
  CONFIG.taskGroupMaxLevel,
  CONFIG.taskGroupStripTaskLabel,
  CONFIG.taskNumLastTasks,
  CONFIG.taskExpanded,
] as const

export type TaskExplorerNode =
  | { kind: 'group'; group: TaskExplorerGroup; children: TaskExplorerNode[]; count: number }
  | { kind: 'folder'; folder: vscode.WorkspaceFolder; entries: WorkspaceTaskEntry[] }
  | { kind: 'file'; folder: vscode.WorkspaceFolder; entries: WorkspaceTaskEntry[] }
  | {
      kind: 'taskFolder'
      /** 最后一段显示名（如 a-b-c 的 b 层显示 b） */
      name: string
      /** 完整前缀路径（a-b），用于稳定 id 保持展开状态 */
      path: string
      folder: vscode.WorkspaceFolder
      children: TaskExplorerNode[]
      count: number
    }
  | {
      kind: 'task'
      entry: WorkspaceTaskEntry
      /** 树内显示名（剥前缀后的短名）；完整名恒为 entry.label */ displayLabel?: string
    }
  | { kind: 'info'; text: string; icon: string; tooltip?: string }

type GroupNode = Extract<TaskExplorerNode, { kind: 'group' }>
type TaskNode = Extract<TaskExplorerNode, { kind: 'task' }>

const GROUP_LABEL: Record<TaskExplorerGroup, string> = {
  recent: '最近运行',
  favorites: '收藏',
  tasks: '工作区任务',
}

const GROUP_ICON: Record<TaskExplorerGroup, string> = {
  recent: 'history',
  favorites: 'star-full',
  tasks: 'list-tree',
}

const GROUP_CONTEXT_VALUE: Record<TaskExplorerGroup, string> = {
  recent: VIEW.taskExplorerGroupRecentContextValue,
  favorites: VIEW.taskExplorerGroupFavoritesContextValue,
  tasks: VIEW.taskExplorerGroupTasksContextValue,
}

/**
 * task.group（按 id 比较）→ 展示中文名（仅设计覆盖的 build/test；其余不展示）。
 * 注意：真实宿主中对象形式分组（{"kind":"build","isDefault":true}）返回的
 * TaskGroup 不是 vscode.TaskGroup.Build 单例，必须用 `.id` 比较而非对象身份。
 */
const TASK_GROUP_LABEL: Record<string, string> = {
  build: '构建',
  test: '测试',
}

/** 非运行态图标第 1 优先级：任务分组（build → tools，test → beaker） */
const TASK_GROUP_ICON: Record<string, string> = {
  build: 'tools',
  test: 'beaker',
}

/**
 * 第 2 优先级：按任务执行类型区分（definition.type）——shell 普通终端脚本、
 * process 独立进程、npm 等 package 脚本一眼可辨；未知 contributed 类型回落 terminal。
 */
const TASK_TYPE_ICON: Record<string, string> = {
  shell: 'terminal',
  process: 'gear',
  npm: 'package',
}

function taskIcon(task: vscode.Task): string {
  const groupIcon = task.group ? TASK_GROUP_ICON[task.group.id] : undefined
  if (groupIcon) {
    return groupIcon
  }
  const type = (task.definition as { type?: unknown } | undefined)?.type
  return (typeof type === 'string' && TASK_TYPE_ICON[type]) || 'terminal'
}

function taskContextValue(running: boolean, favorite: boolean): string {
  if (running) {
    return favorite
      ? VIEW.taskExplorerTaskRunningFavoriteContextValue
      : VIEW.taskExplorerTaskRunningContextValue
  }
  return favorite ? VIEW.taskExplorerTaskFavoriteContextValue : VIEW.taskExplorerTaskContextValue
}

/* ---------------- 任务树形分组（v2.4 起按 label 分隔符分段；v3.1 默认 5 层、上限 15 层） ---------------- */

/** 构建期的临时桶：文件夹桶 + 直接挂在该层的任务 */
interface TaskBucket {
  folders: Map<string, TaskBucket>
  tasks: BucketedTask[]
}

/** 桶内叶子：entry 保留完整任务身份，displayLabel 仅在剥名时设置 */
interface BucketedTask {
  entry: WorkspaceTaskEntry
  displayLabel?: string
}

const byLabel = (a: { label: string }, b: { label: string }): number =>
  a.label.localeCompare(b.label, 'zh-Hans-CN')

/** 统计子树内的任务总数（虚拟文件夹 description 用） */
function countBucketTasks(bucket: TaskBucket): number {
  let total = bucket.tasks.length
  for (const child of bucket.folders.values()) {
    total += countBucketTasks(child)
  }
  return total
}

/** 分组配置（模型重建时读取一次，随设置变更整体换代） */
interface GroupingConfig {
  enabled: boolean
  separator: string
  maxLevel: number
  stripLabel: boolean
}

/** 开源项目 groupMaxLevel 的允许范围（v3.1 默认 5 层，上限 15 层） */
const DEFAULT_GROUP_MAX_LEVEL = 5
const MAX_GROUP_MAX_LEVEL = 15

function readGroupingConfig(): GroupingConfig {
  const cfg = vscode.workspace.getConfiguration(CONFIG.section)
  const separator = cfg.get<string>(CONFIG.taskGroupSeparator, '-') || '-'
  const rawLevel = cfg.get<number>(CONFIG.taskGroupMaxLevel, DEFAULT_GROUP_MAX_LEVEL)
  const numericLevel = Number(rawLevel)
  const maxLevel = Math.min(
    MAX_GROUP_MAX_LEVEL,
    Math.max(1, Math.floor(Number.isFinite(numericLevel) ? numericLevel : DEFAULT_GROUP_MAX_LEVEL))
  )
  return {
    enabled: cfg.get<boolean>(CONFIG.taskGroupWithSeparator, true),
    separator,
    maxLevel,
    stripLabel: cfg.get<boolean>(CONFIG.taskGroupStripTaskLabel, true),
  }
}

/**
 * 把平铺的任务列表按 label 分段构建虚拟文件夹树（v2.5 配置化，对齐
 * vscode-taskexplorer 的 groupWithSeparator / groupSeparator / groupMaxLevel /
 * groupStripTaskLabel）：
 *
 * - `groupWithSeparator=false` → 全部平铺叶子；
 * - 每层分隔符拆一段，默认拆 5 层（与开源项目一致），可配 1-15 层；`a-b-c-d`
 *   默认展示为 a → b → c → d；超过 `maxLevel` 的剩余段保留在叶子里；
 * - `stripLabel=true` 时叶子显示「剩余段用分隔符拼回」的短名（按分段而非字符
 *   切片，连续分隔符 `a--b` 也只会得到 `b`）；`stripLabel=false` 则叶子始终
 *   显示完整 label；
 * - 任务名与虚拟文件夹同名时，任务并入该文件夹（避免同层同名混淆）；
 *   空段（`-x` / `x-` / `a--b`）忽略；
 * - 叶子节点保留 `entry`（完整任务身份），显示名见 `displayLabel`。
 */
function buildTaskTree(
  entries: readonly WorkspaceTaskEntry[],
  folder: vscode.WorkspaceFolder,
  config: GroupingConfig
): TaskExplorerNode[] {
  const root: TaskBucket = { folders: new Map(), tasks: [] }
  for (const entry of entries) {
    const segments = config.enabled
      ? entry.label.split(config.separator).filter((segment) => segment.length > 0)
      : [entry.label]
    const folderCount = Math.max(0, Math.min(config.maxLevel, segments.length - 1))
    let bucket = root
    for (let i = 0; i < folderCount; i += 1) {
      let next = bucket.folders.get(segments[i])
      if (!next) {
        next = { folders: new Map(), tasks: [] }
        bucket.folders.set(segments[i], next)
      }
      bucket = next
    }
    // 短名按分段重拼，而不是按字符切片：连续/首尾分隔符不会把 `-` 带进显示名
    let displayLabel: string | undefined
    if (config.stripLabel && folderCount > 0) {
      const rest = segments.slice(folderCount).join(config.separator)
      if (rest.length > 0) {
        displayLabel = rest
      }
    }
    bucket.tasks.push({ entry, displayLabel })
  }
  const build = (bucket: TaskBucket, prefix: string): TaskExplorerNode[] => {
    const nodes: TaskExplorerNode[] = []
    const claimed = new Set<string>()
    for (const [name, child] of [...bucket.folders].sort((a, b) =>
      byLabel({ label: a[0] }, { label: b[0] })
    )) {
      const path = prefix ? `${prefix}${config.separator}${name}` : name
      // 任务名与虚拟文件夹同名 → 并入该文件夹统一排序（任务名唯一，至多一条）
      for (const task of bucket.tasks.filter((task) => task.entry.label === path)) {
        child.tasks.push({ entry: task.entry })
        claimed.add(path)
      }
      const childNodes = build(child, path)
      nodes.push({
        kind: 'taskFolder',
        name,
        path,
        folder,
        children: childNodes,
        count: countBucketTasks(child),
      })
    }
    for (const task of bucket.tasks
      .filter((task) => !claimed.has(task.entry.label))
      .sort((a, b) => byLabel(a.entry, b.entry))) {
      nodes.push({ kind: 'task', entry: task.entry, displayLabel: task.displayLabel })
    }
    return nodes
  }
  return build(root, '')
}

/** tooltip 命令行展示：Shell / Process / 复合任务三种形态分别降级（10 方案 §7.4） */
function describeExecution(task: vscode.Task): string {
  const execution = task.execution as vscode.ShellExecution | vscode.ProcessExecution | undefined
  if (!execution) {
    return '`复合任务（无直接命令）`'
  }
  if ('process' in execution) {
    const args = execution.args.length > 0 ? ` ${execution.args.join(' ')}` : ''
    return `\`${execution.process}${args}\``
  }
  if (typeof execution.commandLine === 'string') {
    return `\`${execution.commandLine}\``
  }
  const command =
    typeof execution.command === 'string' ? execution.command : (execution.command?.value ?? '')
  const args = (execution.args ?? [])
    .map((arg) => (typeof arg === 'string' ? arg : arg.value))
    .join(' ')
  return `\`${[command, args].filter(Boolean).join(' ')}\``
}

function executionCwd(task: vscode.Task): string | undefined {
  const execution = task.execution as vscode.ShellExecution | vscode.ProcessExecution | undefined
  const cwd = execution?.options?.cwd
  return cwd === undefined ? undefined : String(cwd)
}

function buildTaskTooltip(
  entry: WorkspaceTaskEntry,
  state: { running: boolean; favorite: boolean; failure?: TaskFailureRecord }
): vscode.MarkdownString {
  const task = entry.task
  const lines: string[] = [`**${task.name}**`, `来源：${task.source}（.vscode/tasks.json）`]
  const groupLabel = task.group ? TASK_GROUP_LABEL[task.group.id] : undefined
  if (groupLabel) {
    lines.push(`分组：${groupLabel}`)
  }
  if (task.detail) {
    lines.push(`详情：${task.detail}`)
  }
  lines.push(`命令：${describeExecution(task)}`)
  const cwd = executionCwd(task)
  if (cwd) {
    lines.push(`工作目录：\`${cwd}\``)
  }
  lines.push('依赖：由 VS Code 任务引擎自动编排（dependsOn / dependsOrder）')
  if (task.isBackground) {
    lines.push('后台任务：是（需 problemMatcher 判定就绪）')
  }
  const states: string[] = []
  if (state.running) {
    states.push('运行中')
  }
  if (state.favorite) {
    states.push('已收藏')
  }
  if (state.failure) {
    states.push(`上次失败（退出码 ${state.failure.exitCode}）`)
  }
  if (states.length > 0) {
    lines.push(`状态：${states.join('、')}`)
  }
  // isTrusted 保持默认 false：不拼接可执行命令链接
  return new vscode.MarkdownString(lines.join('\n'))
}

/* ---------------- 首屏骨架与差分刷新 ---------------- */

/**
 * 首屏等待上限（毫秒）：`fetchTasks` 在此之内完成则 getChildren 直接带回完整内容；
 * 超时先交出三组骨架。取值贴近「即时」感知阈值（约 100ms）——快加载场景不闪
 * 占位，慢加载场景也不至于整段空白。
 */
export const FIRST_PAINT_WAIT_MS = 120

/**
 * 单次 `fetchTasks` 的加载超时上限（毫秒）：超过即判失败——保留上次结果、置 error
 * 节点并写日志。`fetchTasks` 没有 AbortSignal，无法真正取消，只能放弃其结果：
 * 晚到的加载不再覆盖当前模型（否则「超时失败」会被晚到的旧数据静默抹平）。
 */
export const LOAD_TIMEOUT_MS = 10_000

/** 加载埋点保留条数（诊断命令汇总用） */
const LOAD_HISTORY_LIMIT = 20

/** 触发源：手动刷新 / tasks.json watcher / 工作区变化 / 信任授予 / 视图首屏 */
export type LoadTrigger = 'manual' | 'watcher' | 'workspace' | 'trust' | 'first-paint'

export type LoadOutcome = 'ok' | 'error'

/** 一次加载的埋点记录（诊断命令与日志共用） */
export interface LoadRecord {
  readonly trigger: LoadTrigger
  readonly outcome: LoadOutcome
  /** 本次加载后的任务条目数（失败时为保留的上次结果条数） */
  readonly count: number
  readonly durationMs: number
  readonly at: number
  /** 失败原因（outcome === 'error' 时有值） */
  readonly reason?: string
}

const LOADING_TEXT = '正在加载任务…'

/** 首屏骨架里各分组的加载占位（每处独立对象：树按对象身份登记节点） */
function loadingInfo(): TaskExplorerNode {
  return { kind: 'info', text: LOADING_TEXT, icon: 'sync~spin' }
}

function infoNode(text: string, icon: string, tooltip?: string): TaskExplorerNode {
  return tooltip === undefined
    ? { kind: 'info', text, icon }
    : { kind: 'info', text, icon, tooltip }
}

function resetInfo(): TaskExplorerNode {
  return infoNode('本地记录已重置', 'warning', '阅读输出通道详情')
}

/** 分组 children 的内容签名：列表成员或顺序变化才变；任务自身的运行/收藏态不在其中 */
function nodeSignature(nodes: readonly TaskExplorerNode[]): string {
  return nodes
    .map((node) => {
      if (node.kind === 'task') {
        return `task:${node.entry.key}`
      }
      return node.kind === 'info' ? `info:${node.text}` : node.kind
    })
    .join('\u0001')
}

/** 两个 key 集合的对称差：状态发生翻转的任务（新增或消失都算） */
function changedKeys(before: ReadonlySet<string>, after: ReadonlySet<string>): string[] {
  const changed: string[] = []
  for (const key of before) {
    if (!after.has(key)) {
      changed.push(key)
    }
  }
  for (const key of after) {
    if (!before.has(key)) {
      changed.push(key)
    }
  }
  return changed
}

/** 最近运行展示条数（taskNumLastTasks，存 20 展 N；非法值回落 10，并钳制到 1-20） */
function readRecentLimit(): number {
  return Math.max(
    1,
    Math.min(
      20,
      Math.floor(
        Number(
          vscode.workspace.getConfiguration(CONFIG.section).get(CONFIG.taskNumLastTasks, 10)
        ) || 10
      )
    )
  )
}

/** 特殊分组的默认展开态（taskExpanded.recent / .favorites）；工作区任务组恒展开 */
function readExpandedByDefault(): Record<TaskExplorerGroup, boolean> {
  const setting = vscode.workspace
    .getConfiguration(CONFIG.section)
    .get<{ recent?: boolean; favorites?: boolean } | undefined>(CONFIG.taskExpanded, undefined)
  return {
    recent: setting?.recent !== false,
    favorites: setting?.favorites !== false,
    tasks: true,
  }
}

export class TaskExplorerTreeProvider
  implements vscode.TreeDataProvider<TaskExplorerNode>, vscode.Disposable
{
  private entries: WorkspaceTaskEntry[] = []
  private entryByKey = new Map<string, WorkspaceTaskEntry>()
  private loadError: string | undefined
  private loaded = false
  private inflight: Promise<void> | undefined
  /** 在途加载期间又到达的刷新请求：在途结束后补刷一次 */
  private refreshQueued = false
  /** 视图已请求过根节点（此后加载完成才需要通知刷新） */
  private rootRequested = false
  /** 首屏 getChildren 仍在等待首次加载 */
  private firstPaintInFlight = false
  private firstPaintTimer: ReturnType<typeof setTimeout> | undefined
  /** 首屏等待单例：并发根 getChildren 共享同一次等待（不会互相清掉计时器） */
  private firstPaintPromise: Promise<void> | undefined
  /** 最近一次 refresh 请求的触发源（在途补刷沿用） */
  private queuedTrigger: LoadTrigger = 'manual'
  /** 加载埋点（最新在前，至多 LOAD_HISTORY_LIMIT 条） */
  private loads: LoadRecord[] = []

  private readonly groupNodes: Record<TaskExplorerGroup, GroupNode>

  /** 工作区任务组的直接子节点（folder / file / info）；模型换代时整体替换 */
  private tasksChildren: TaskExplorerNode[] = []
  /**
   * folder / file 节点的 children 缓存：同一代模型内不重复建树。模型换代时整体
   * 置空——上一代的残留节点不走缓存（兜底路径现建），不会读回旧树
   */
  private childrenCache = new WeakMap<TaskExplorerNode, TaskExplorerNode[]>()
  /** 工作区任务树内的全部任务节点（重建 key 索引用） */
  private workspaceTaskNodes: TaskNode[] = []
  /** 任务 key → 树内全部同 key 节点（三个分组都算）：定向刷新的查找表 */
  private taskNodesByKey = new Map<string, TaskNode[]>()
  /** 分组默认展开态：模型重建时读一次设置，渲染时不再查配置 */
  private expandedByDefault: Record<TaskExplorerGroup, boolean> = readExpandedByDefault()
  /** 上次重建分组时的收藏 / 运行态快照（差分刷新用） */
  private favoriteKeys: ReadonlySet<string> = new Set()
  private runningKeys: ReadonlySet<string> = new Set()
  /** 上次重建分组时的失败态快照（差分刷新用） */
  private failedKeys: ReadonlySet<string> = new Set()
  /** 渲染用失败记录索引（key → 记录；只随事件重建，getTreeItem 不再逐节点查询） */
  private failureByKey: ReadonlyMap<string, TaskFailureRecord> = new Map()
  /**
   * 渲染用运行态：`taskExecutions` 数组换代即重算一次。事件去抖窗口内（100ms）
   * 视图已在渲染，不能等事件——同一渲染批次内多次 getTreeItem 只算一次。
   */
  private renderExecutions: readonly vscode.TaskExecution[] | undefined
  private renderRunningKeys: ReadonlySet<string> = new Set()
  /** 分组配置快照：随 rebuildModel 换代，getChildren 兜底与建树不再各自读配置 */
  private groupingConfig: GroupingConfig = readGroupingConfig()
  /** tooltip 缓存：entry 对象换代即失效（WeakMap），渲染状态签名变化即重建 */
  private readonly tooltipCache = new WeakMap<
    WorkspaceTaskEntry,
    { signature: string; tooltip: vscode.MarkdownString }
  >()
  /** 各工作区文件夹的 tasks.json URI（渲染 file / taskFolder 时不再每次 joinPath） */
  private readonly tasksJsonUris = new Map<string, vscode.Uri>()

  private readonly _onDidChangeTreeData = new vscode.EventEmitter<
    TaskExplorerNode | TaskExplorerNode[] | undefined | void
  >()
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event

  private readonly subscriptions: vscode.Disposable[]

  private readonly log: ScopedLogger

  constructor(
    private readonly usage: TaskUsageStore,
    private readonly status: TaskStatusTracker,
    logger: Logger
  ) {
    this.log = logger.child('taskExplorer')
    // 首次加载完成前是首屏骨架：三个分组各带一行加载占位（展开态与加载后一致）
    this.groupNodes = {
      recent: { kind: 'group', group: 'recent', children: [loadingInfo()], count: 0 },
      favorites: { kind: 'group', group: 'favorites', children: [loadingInfo()], count: 0 },
      tasks: { kind: 'group', group: 'tasks', children: [loadingInfo()], count: 0 },
    }
    this.subscriptions = [
      // usage 变化（运行记录/收藏）与 status 变化都只重建分组 children、按差分定向
      // 刷新，都不重新 fetchTasks（10 方案 §9「运行态与数据刷新解耦」）。status 变化
      // 除刷新图标外还影响最近运行组的「运行中置顶」排序，故同样走分组重建
      usage.onDidChange(() => this.onStateChanged()),
      status.onDidChange(() => this.onStateChanged()),
      vscode.workspace.onDidChangeConfiguration((event) => {
        // P3-16：显式枚举本树消费的配置键——不再依赖 `extStarter.task` 前缀
        // 宽松匹配（该前缀并非真实配置键，语义脆弱）
        if (
          TASK_TREE_CONFIG_KEYS.some((key) =>
            event.affectsConfiguration(`${CONFIG.section}.${key}`)
          )
        ) {
          // 展示设置只影响建树与分组渲染：就地重建，不重新 fetchTasks。
          // 虚拟文件夹 children 建树时缓存，必须整体换代；在途加载结束时会按最新
          // 设置重建，此时无需重复
          this.expandedByDefault = readExpandedByDefault()
          if (this.loaded && !this.inflight) {
            this.rebuildModel()
            this.rebuildGroups()
            this._onDidChangeTreeData.fire()
          }
        }
      }),
    ]
  }

  // ---------- 加载 ----------

  /** 最近的加载埋点（最新在前；诊断命令汇总用） */
  recentLoads(): readonly LoadRecord[] {
    return [...this.loads]
  }

  /**
   * 重新 fetchTasks。在途期间再次调用不复用旧结果：标记补刷，在途结束后再加载一次
   * （所有调用方拿到的 Promise 都在补刷完成后才落定）。
   */
  refresh(trigger: LoadTrigger = 'manual'): Promise<void> {
    this.queuedTrigger = trigger
    this.refreshQueued = true
    if (!this.inflight) {
      this.inflight = this.drainRefresh()
    }
    return this.inflight
  }

  /**
   * 首轮 + 至多一轮补刷：在途期间到达的刷新请求不丢弃。
   * `inflight` 在 `finally` 内清空——与循环退出处于同一同步段，不留微任务窗口
   * （挂在 promise 上的 `.finally()` 会让「循环已退出、inflight 仍在」期间到达的
   * 请求被静默吞掉）。
   */
  private async drainRefresh(): Promise<void> {
    try {
      do {
        this.refreshQueued = false
        await this.doLoad(this.queuedTrigger)
      } while (this.refreshQueued)
    } finally {
      this.inflight = undefined
    }
  }

  private async doLoad(trigger: LoadTrigger): Promise<void> {
    const startedAt = Date.now()
    let outcome: LoadOutcome = 'ok'
    let reason: string | undefined
    try {
      this.entries = await this.fetchEntries()
      this.loadError = undefined
    } catch (error) {
      // 失败保留上次成功结果（与 TaskManagerTreeProvider 行为一致）
      outcome = 'error'
      reason = reasonOf(error)
      this.loadError = reason
    }
    const durationMs = Date.now() - startedAt
    this.recordLoad({
      trigger,
      outcome,
      count: this.entries.length,
      durationMs,
      at: startedAt,
      reason,
    })
    if (outcome === 'ok') {
      this.log.info('任务加载完成', { trigger, count: this.entries.length, durationMs })
    } else {
      this.log.error(`任务加载失败：${reason}`, { trigger, durationMs })
    }
    this.entryByKey = new Map(this.entries.map((entry) => [entry.key, entry]))
    this.rebuildModel()
    this.rebuildGroups()
    this.loaded = true
    // 视图手里是骨架或上一代数据 → 整树刷新。首屏仍在等待则由 getChildren 稍后直接
    // 带回最新内容（免一次冗余刷新）；视图尚未请求过根节点时更无需通知
    if (this.rootRequested && !this.firstPaintInFlight) {
      this._onDidChangeTreeData.fire()
    }
  }

  /**
   * 带超时的 fetchTasks：`fetchTasks` 没有 AbortSignal，超时只能放弃结果——晚到的
   * 加载既不覆盖当前模型，也不留下未处理拒绝。
   */
  private async fetchEntries(): Promise<WorkspaceTaskEntry[]> {
    const pending = loadWorkspaceTasks()
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), LOAD_TIMEOUT_MS)
    })
    try {
      const result = await Promise.race([pending, timeout])
      if (result === 'timeout') {
        pending.catch(() => undefined)
        throw new Error(`加载超时（超过 ${LOAD_TIMEOUT_MS}ms）`)
      }
      return result
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer)
      }
    }
  }

  private recordLoad(record: LoadRecord): void {
    this.loads = [record, ...this.loads].slice(0, LOAD_HISTORY_LIMIT)
  }

  /** 首屏：至多等 {@link FIRST_PAINT_WAIT_MS} 的首次加载；超时先把骨架交给视图 */
  private firstPaint(): Promise<void> {
    this.rootRequested = true
    this.firstPaintPromise ??= this.awaitFirstPaint()
    return this.firstPaintPromise
  }

  private async awaitFirstPaint(): Promise<void> {
    this.firstPaintInFlight = true
    const timeout = new Promise<'timeout'>((resolve) => {
      this.firstPaintTimer = setTimeout(() => resolve('timeout'), FIRST_PAINT_WAIT_MS)
    })
    try {
      // 已有加载在途时只跟随，不再发起（否则会触发一次多余的补刷）
      await Promise.race([
        (this.inflight ?? this.refresh('first-paint')).then(() => 'loaded'),
        timeout,
      ])
    } finally {
      if (this.firstPaintTimer !== undefined) {
        clearTimeout(this.firstPaintTimer)
        this.firstPaintTimer = undefined
      }
      this.firstPaintInFlight = false
      this.firstPaintPromise = undefined
    }
  }

  // ---------- 重建 ----------

  /** 模型换代：工作区任务结构随 entries 或分组设置整体重建（全部是新节点对象） */
  private rebuildModel(): void {
    this.expandedByDefault = readExpandedByDefault()
    this.groupingConfig = readGroupingConfig()
    this.workspaceTaskNodes = []
    this.childrenCache = new WeakMap()
    this.tasksChildren = this.buildTasksChildren()
  }

  /** 重建三组 children（不重新 fetchTasks）：复用同 key 的任务节点、更新计数与状态快照 */
  private rebuildGroups(): void {
    // 三态快照在建树时一次取全：getTreeItem 只做 O(1) 查表，不再逐节点扫描
    this.favoriteKeys = new Set(this.usage.getFavorites().map((ref) => taskKeyFromRef(ref)))
    this.runningKeys = this.status.runningKeys()
    this.failedKeys = this.status.failedKeys()
    this.failureByKey = new Map(this.status.failureRecords().map((record) => [record.key, record]))
    this.renderExecutions = vscode.tasks.taskExecutions
    this.renderRunningKeys = this.runningKeys

    const recent = this.groupNodes.recent
    const favorites = this.groupNodes.favorites
    const recentEntries = this.collectRecent(this.runningKeys)
    const favoriteEntries = this.collectFavorites()
    recent.children = [
      ...(this.usage.wasReset ? [resetInfo()] : []),
      ...(recentEntries.length > 0
        ? this.reuseTaskNodes(recent.children, recentEntries)
        : [infoNode('暂无最近运行的任务', 'info', '运行过的任务会出现在这里')]),
    ]
    favorites.children = [
      ...(this.usage.wasReset ? [resetInfo()] : []),
      ...(favoriteEntries.length > 0
        ? this.reuseTaskNodes(favorites.children, favoriteEntries)
        : [infoNode('暂无收藏的任务', 'info', '点击任务行内的星标收藏')]),
    ]
    this.groupNodes.tasks.children = this.tasksChildren
    recent.count = recentEntries.length
    favorites.count = favoriteEntries.length
    this.groupNodes.tasks.count = this.entries.length
    this.taskNodesByKey = this.indexTaskNodes([recent, favorites])
  }

  /** 最近运行组的任务条目：运行中置顶，其余按 lastRunAt 倒序，再按展示上限截断 */
  private collectRecent(running: ReadonlySet<string>): WorkspaceTaskEntry[] {
    const matched: WorkspaceTaskEntry[] = []
    const seen = new Set<string>()
    for (const ref of this.usage.getRecent()) {
      const entry = this.entryByKey.get(taskKeyFromRef(ref))
      if (entry && !seen.has(entry.key)) {
        seen.add(entry.key)
        matched.push(entry)
      }
    }
    return [
      ...matched.filter((entry) => running.has(entry.key)),
      ...matched.filter((entry) => !running.has(entry.key)),
    ].slice(0, readRecentLimit())
  }

  /** 收藏组的任务条目（匹配不到的 ref 直接隐藏；按任务名排序） */
  private collectFavorites(): WorkspaceTaskEntry[] {
    return this.usage
      .getFavorites()
      .map((ref) => this.entryByKey.get(taskKeyFromRef(ref)))
      .filter((entry): entry is WorkspaceTaskEntry => entry !== undefined)
      .sort((a, b) => a.label.localeCompare(b.label, 'zh-Hans-CN'))
  }

  /**
   * 复用同 key 的既有任务节点对象：对象身份稳定，定向刷新才能命中视图已登记的节点。
   * 仅当节点持有的是当代 entry 时才复用——fetchTasks 结果换代后 entry 对象全部更新，
   * 旧节点不得复用（TreeItem.command 必须传 fetchTasks 返回的原始 Task）。
   */
  private reuseTaskNodes(
    previous: readonly TaskExplorerNode[],
    entries: readonly WorkspaceTaskEntry[]
  ): TaskNode[] {
    const existing = new Map<string, TaskNode>()
    for (const node of previous) {
      if (node.kind === 'task' && node.entry === this.entryByKey.get(node.entry.key)) {
        existing.set(node.entry.key, node)
      }
    }
    return entries.map((entry) => existing.get(entry.key) ?? { kind: 'task', entry })
  }

  /** 任务 key → 树内全部同 key 节点：最近运行 / 收藏两组 + 工作区任务树 */
  private indexTaskNodes(groups: readonly GroupNode[]): Map<string, TaskNode[]> {
    const index = new Map<string, TaskNode[]>()
    const add = (node: TaskNode): void => {
      const list = index.get(node.entry.key)
      if (list) {
        list.push(node)
      } else {
        index.set(node.entry.key, [node])
      }
    }
    for (const group of groups) {
      for (const node of group.children) {
        if (node.kind === 'task') {
          add(node)
        }
      }
    }
    for (const node of this.workspaceTaskNodes) {
      add(node)
    }
    return index
  }

  /** 匹配不到的 ref 直接隐藏；重置提示 + 空态占位见 10 方案 §7.5。 */
  private buildTasksChildren(): TaskExplorerNode[] {
    if (!vscode.workspace.workspaceFolders || vscode.workspace.workspaceFolders.length === 0) {
      return [infoNode('未打开工作区文件夹：无法读取 .vscode/tasks.json', 'info')]
    }
    if (!vscode.workspace.isTrusted) {
      // fetchTasks 在受限模式下返回 []（信任门禁），必须单独识别才能给出可行动提示
      return [infoNode('受限模式下不加载任务：信任工作区后自动刷新', 'shield')]
    }
    const nodes: TaskExplorerNode[] = []
    if (this.loadError) {
      nodes.push(
        infoNode(
          `任务加载失败：${this.loadError}`,
          'error',
          '已保留上次成功加载的任务列表；查看输出通道了解详情'
        )
      )
    }
    if (this.entries.length === 0) {
      if (!this.loadError) {
        nodes.push(infoNode('未在 .vscode/tasks.json 中发现任务', 'info'))
      }
      return nodes
    }
    const config = this.groupingConfig
    const folders = vscode.workspace.workspaceFolders
    if (folders.length === 1) {
      return [...nodes, this.createFileNode(folders[0], this.entries, config)]
    }
    // 多根按 workspaceFolders 顺序展示（保持资源管理器顺序），无任务的文件夹不显示
    const groups = groupByFolder(this.entries)
    for (const folder of folders) {
      const entries = groups.get(folder)
      if (entries && entries.length > 0) {
        const folderNode: TaskExplorerNode = { kind: 'folder', folder, entries }
        this.childrenCache.set(folderNode, [this.createFileNode(folder, entries, config)])
        nodes.push(folderNode)
      }
    }
    return nodes
  }

  /** 建 file 节点，并同步建好其虚拟文件夹树（缓存 + 收集任务节点供索引） */
  private createFileNode(
    folder: vscode.WorkspaceFolder,
    entries: WorkspaceTaskEntry[],
    config: GroupingConfig
  ): TaskExplorerNode {
    const fileNode: TaskExplorerNode = { kind: 'file', folder, entries }
    const tree = buildTaskTree(entries, folder, config)
    this.childrenCache.set(fileNode, tree)
    this.collectTaskNodes(tree)
    return fileNode
  }

  private collectTaskNodes(nodes: readonly TaskExplorerNode[]): void {
    for (const node of nodes) {
      if (node.kind === 'task') {
        this.workspaceTaskNodes.push(node)
      } else if (node.kind === 'taskFolder') {
        this.collectTaskNodes(node.children)
      }
    }
  }

  // ---------- 状态变化 → 定向刷新 ----------

  /**
   * 渲染用运行态：`taskExecutions` 数组换代即重算一次（真实宿主每次访问都返回新数组，
   * 退化为每次 getTreeItem 一次扫描——与 v5.1.5 等价；桩与缓存命中时整批只算一次）。
   * 事件去抖窗口内视图已在渲染，不能等 status.onDidChange 才更新图标。
   */
  private renderRunning(): ReadonlySet<string> {
    const executions = vscode.tasks.taskExecutions
    if (executions !== this.renderExecutions) {
      this.renderExecutions = executions
      this.renderRunningKeys = this.status.runningKeys()
    }
    return this.renderRunningKeys
  }

  /** 任务 tooltip：渲染状态未变时复用上次构建的 MarkdownString。 */
  private taskTooltip(
    entry: WorkspaceTaskEntry,
    state: { running: boolean; favorite: boolean; failure?: TaskFailureRecord }
  ): vscode.MarkdownString {
    const signature = `${state.running}\u0000${state.favorite}\u0000${state.failure?.exitCode ?? ''}`
    const cached = this.tooltipCache.get(entry)
    if (cached?.signature === signature) {
      return cached.tooltip
    }
    const tooltip = buildTaskTooltip(entry, state)
    this.tooltipCache.set(entry, { signature, tooltip })
    return tooltip
  }

  private tasksJsonUri(folder: vscode.WorkspaceFolder): vscode.Uri {
    const key = String(folder.uri)
    let uri = this.tasksJsonUris.get(key)
    if (uri === undefined) {
      uri = vscode.Uri.joinPath(folder.uri, '.vscode', 'tasks.json')
      this.tasksJsonUris.set(key, uri)
    }
    return uri
  }

  /**
   * 运行 / 停止 / 收藏 / 最近运行 / 失败态变化：不重新 fetchTasks。重建分组后按差分
   * 通知——列表（成员或顺序）变化刷新所在分组；仅状态翻转的任务只刷新其自身节点。
   */
  private onStateChanged(): void {
    if (!this.loaded) {
      return // 首次加载完成前只有骨架，没有可刷新的内容
    }
    const before = {
      recent: nodeSignature(this.groupNodes.recent.children),
      favorites: nodeSignature(this.groupNodes.favorites.children),
      favoriteKeys: this.favoriteKeys,
      runningKeys: this.runningKeys,
      failedKeys: this.failedKeys,
    }
    this.rebuildGroups()
    const targets = new Set<TaskExplorerNode>()
    if (nodeSignature(this.groupNodes.recent.children) !== before.recent) {
      targets.add(this.groupNodes.recent)
    }
    if (nodeSignature(this.groupNodes.favorites.children) !== before.favorites) {
      targets.add(this.groupNodes.favorites)
    }
    for (const key of [
      ...changedKeys(before.favoriteKeys, this.favoriteKeys),
      ...changedKeys(before.runningKeys, this.runningKeys),
      ...changedKeys(before.failedKeys, this.failedKeys),
    ]) {
      for (const node of this.taskNodesByKey.get(key) ?? []) {
        targets.add(node)
      }
    }
    if (targets.size === 1) {
      this._onDidChangeTreeData.fire([...targets][0])
    } else if (targets.size > 1) {
      this._onDidChangeTreeData.fire([...targets])
    }
  }

  // ---------- 树视图协议 ----------

  async getChildren(element?: TaskExplorerNode): Promise<TaskExplorerNode[]> {
    if (element === undefined) {
      if (!this.loaded) {
        // 首屏：至多等一小会儿；fetchTasks 慢时先交出骨架（期间 View 标题栏自带进度条）
        await this.firstPaint()
      }
      return [this.groupNodes.recent, this.groupNodes.favorites, this.groupNodes.tasks]
    }
    switch (element.kind) {
      case 'group':
        return element.children
      case 'folder': {
        const cached = this.childrenCache.get(element)
        if (cached) {
          return cached
        }
        // 兜底（上一代模型的残留节点）：不缓存、不进索引，只保证可展开
        return [{ kind: 'file', folder: element.folder, entries: element.entries }]
      }
      case 'file': {
        const cached = this.childrenCache.get(element)
        if (cached) {
          return cached
        }
        // 兜底（上一代模型的残留节点）：不缓存、不进索引，只保证可展开
        return buildTaskTree(element.entries, element.folder, this.groupingConfig)
      }
      case 'taskFolder':
        return element.children
      case 'task':
      case 'info':
        return []
    }
  }

  getTreeItem(node: TaskExplorerNode): vscode.TreeItem {
    switch (node.kind) {
      case 'group': {
        // 特殊分组默认展开态可配（taskExpanded.recent / .favorites）；工作区任务组恒展开
        const item = new vscode.TreeItem(
          GROUP_LABEL[node.group],
          this.expandedByDefault[node.group]
            ? vscode.TreeItemCollapsibleState.Expanded
            : vscode.TreeItemCollapsibleState.Collapsed
        )
        item.iconPath = new vscode.ThemeIcon(GROUP_ICON[node.group])
        // 首屏骨架阶段条数未知：先不显示计数，加载完成后随刷新出现
        item.description = !this.loaded
          ? undefined
          : node.group === 'tasks'
            ? `${node.count} 个`
            : `${node.count} 条`
        item.contextValue = GROUP_CONTEXT_VALUE[node.group]
        item.id = `group:${node.group}`
        return item
      }
      case 'folder': {
        const item = new vscode.TreeItem(
          node.folder.name,
          vscode.TreeItemCollapsibleState.Collapsed
        )
        item.description = `${node.entries.length} 个任务`
        item.iconPath = new vscode.ThemeIcon('folder')
        item.contextValue = VIEW.taskExplorerFolderContextValue
        item.command = {
          command: COMMAND.openTasksJson,
          title: '打开 tasks.json',
          arguments: [node.folder],
        }
        item.id = `folder:${String(node.folder.uri)}`
        return item
      }
      case 'file': {
        const tasksJson = this.tasksJsonUri(node.folder)
        const item = new vscode.TreeItem('tasks.json', vscode.TreeItemCollapsibleState.Expanded)
        item.resourceUri = tasksJson
        item.description = `${node.entries.length} 个任务`
        item.contextValue = VIEW.taskExplorerFileContextValue
        item.command = {
          command: COMMAND.openTasksJson,
          title: '打开 tasks.json',
          arguments: [node.folder],
        }
        item.id = `file:${String(tasksJson)}`
        return item
      }
      case 'taskFolder': {
        const item = new vscode.TreeItem(node.name, vscode.TreeItemCollapsibleState.Expanded)
        item.iconPath = new vscode.ThemeIcon('folder')
        item.description = `${node.count} 个任务`
        item.contextValue = VIEW.taskExplorerTaskFolderContextValue
        // 稳定 id：刷新后保持展开状态（path 为去重后的完整前缀）
        item.id = `taskFolder:${String(this.tasksJsonUri(node.folder))}:${node.path}`
        return item
      }
      case 'task': {
        const { entry } = node
        const running = this.renderRunning().has(entry.key)
        const favorite = this.favoriteKeys.has(entry.key)
        const failure = this.failureByKey.get(entry.key)
        const item = new vscode.TreeItem(
          node.displayLabel ?? entry.label,
          vscode.TreeItemCollapsibleState.None
        )
        item.iconPath = new vscode.ThemeIcon(
          running ? 'sync~spin' : failure ? 'error' : taskIcon(entry.task)
        )
        item.description = failure
          ? `上次失败 · 退出码 ${failure.exitCode}`
          : entry.task.group
            ? TASK_GROUP_LABEL[entry.task.group.id]
            : undefined
        item.contextValue = taskContextValue(running, favorite)
        // TreeItem.command 传原始 vscode.Task（仓库约定）：executeTask 必须拿到
        // fetchTasks 返回的对象，重建节点会丢内部 _id 与依赖语义
        item.command = {
          command: COMMAND.runWorkspaceTask,
          title: '运行任务',
          arguments: [entry.task],
        }
        item.tooltip = this.taskTooltip(entry, { running, favorite, failure })
        item.id = `task:${entry.key}`
        return item
      }
      case 'info': {
        const item = new vscode.TreeItem(node.text, vscode.TreeItemCollapsibleState.None)
        item.iconPath = new vscode.ThemeIcon(node.icon)
        // 占位节点也带稳定 id：内容不变时刷新不丢选中态（同组多个占位靠文案区分）
        item.id = `info:${node.icon}:${node.text}`
        if (node.tooltip) {
          item.tooltip = node.tooltip
        }
        return item
      }
    }
  }

  dispose(): void {
    if (this.firstPaintTimer !== undefined) {
      clearTimeout(this.firstPaintTimer)
      this.firstPaintTimer = undefined
    }
    for (const subscription of this.subscriptions) {
      subscription.dispose()
    }
    this._onDidChangeTreeData.dispose()
  }
}
