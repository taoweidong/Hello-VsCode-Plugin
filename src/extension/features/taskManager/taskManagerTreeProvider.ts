import * as vscode from 'vscode'
import { COMMAND } from '../../constants'
import { reasonOf } from '../../services/errors'
import { TreeNodeCache } from '../../services/treeNodeCache'
import { TreeRefreshPlanner } from '../../services/treeRefresh'
import type { TaskApiClient, TaskItem } from './taskApiClient'

/**
 * 「任务管理」树视图（侧边栏入口）。
 *
 * - 数据与弹框页同源（同一 TaskApiClient：打桩内存表 / 真实 HTTP 接口）；
 * - **可见期轮询**：视图可见时每 3s 拉取列表（onDidChangeVisibility 门控，
 *   隐藏即停——真实接口场景不空转）；标题栏刷新命令手动触发同一路径；
 * - 单击任务条目打开任务管理弹框（TreeItem.command 路由 openTaskManager）；
 * - 空态 / 拉取失败以 info 节点呈现（错误保留旧数据不清空）；
 * - 首次拉取落定前显示加载占位：视图先于首拉来取数时不会闪一下「暂无任务」。
 * - v5.2.1：节点对象按任务 id 复用 + TreeItem.id 稳定——轮询刷新不再丢选中态。
 */

export type TaskTreeNode =
  { kind: 'task'; task: TaskItem } | { kind: 'info'; text: string; icon: string }

const NODE_KEY = {
  task: (task: TaskItem): string => `task-manager-task:${task.id}`,
  info: (icon: string): string => `task-manager-info:${icon}`,
}

const nodeKey = (node: TaskTreeNode): string =>
  node.kind === 'info' ? NODE_KEY.info(node.icon) : NODE_KEY.task(node.task)

/** 渲染签名：覆盖 getTreeItem 消费的全部字段。 */
const nodeSignature = (node: TaskTreeNode): string =>
  node.kind === 'info'
    ? `info\u0000${node.icon}\u0000${node.text}`
    : [
        'task',
        node.task.id,
        node.task.name,
        node.task.branch,
        node.task.buildType,
        node.task.status,
        node.task.progress,
        node.task.message ?? '',
        node.task.notes ?? '',
        node.task.createdAt,
        node.task.finishedAt ?? '',
      ].join('\u0000')

const STATUS_ICONS: Record<TaskItem['status'], string> = {
  queued: 'clock',
  running: 'sync~spin',
  success: 'check',
  failed: 'error',
}

const STATUS_LABEL: Record<TaskItem['status'], string> = {
  queued: '排队中',
  running: '构建中',
  success: '成功',
  failed: '失败',
}

const BUILD_TYPE_LABEL: Record<TaskItem['buildType'], string> = {
  full: '完整',
  incremental: '增量',
}

const POLL_INTERVAL_MS = 3000
/** 树视图一次拉取的最大条数（超出时以弹框分页查询为准）。 */
const TREE_PAGE_SIZE = 100

export class TaskManagerTreeProvider
  implements vscode.TreeDataProvider<TaskTreeNode>, vscode.Disposable
{
  private tasks: TaskItem[] = []
  private loadError: string | undefined
  /** 首次拉取是否已落定：此前树里只有加载占位，不显示「暂无任务」空态 */
  private loaded = false
  private pollTimer: ReturnType<typeof setInterval> | undefined
  /** 进行中的拉取（单飞：树轮询 / 页面轮询 / 手动刷新并发时复用同一请求）。 */
  private inflight: Promise<void> | undefined
  private readonly nodeCache = new TreeNodeCache<TaskTreeNode>()
  private readonly planner = new TreeRefreshPlanner<TaskTreeNode>()

  private readonly _onDidChangeTreeData = new vscode.EventEmitter<
    TaskTreeNode | TaskTreeNode[] | undefined | void
  >()
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event

  constructor(private readonly api: TaskApiClient) {}

  /** 轮询开关（extension.ts 按视图可见性调用；幂等）。 */
  setPolling(enabled: boolean): void {
    if (enabled && this.pollTimer === undefined) {
      void this.refresh()
      this.pollTimer = setInterval(() => void this.refresh(), POLL_INTERVAL_MS)
    } else if (!enabled && this.pollTimer !== undefined) {
      clearInterval(this.pollTimer)
      this.pollTimer = undefined
    }
  }

  /**
   * 手动 / 轮询共用的拉取路径；进行中调用复用同一 Promise（单飞，对齐
   * taskExplorerTreeProvider 惯例：轮询与手动刷新并发不叠加请求）。
   * 失败保留旧数据并提示。
   */
  refresh(): Promise<void> {
    if (this.inflight) {
      return this.inflight
    }
    this.inflight = this.doLoad().finally(() => {
      this.inflight = undefined
    })
    return this.inflight
  }

  private async doLoad(): Promise<void> {
    try {
      const page = await this.api.query({ page: 1, pageSize: TREE_PAGE_SIZE })
      this.tasks = page.items
      this.loadError = undefined
    } catch (err) {
      this.loadError = reasonOf(err)
    }
    this.loaded = true
    // 轮询拉到相同数据时不 fire：3s 轮询不再整树重建（基线由 getChildren 建立）
    this.planner.apply(this.rootNodes(), nodeKey, nodeSignature, (payload) =>
      this._onDidChangeTreeData.fire(payload)
    )
  }

  getTreeItem(node: TaskTreeNode): vscode.TreeItem {
    if (node.kind === 'info') {
      const info = new vscode.TreeItem(node.text, vscode.TreeItemCollapsibleState.None)
      info.iconPath = new vscode.ThemeIcon(node.icon)
      info.id = NODE_KEY.info(node.icon)
      return info
    }
    const task = node.task
    const item = new vscode.TreeItem(task.name, vscode.TreeItemCollapsibleState.None)
    const statusLabel = STATUS_LABEL[task.status]
    item.description =
      task.status === 'running'
        ? `${statusLabel} ${task.progress}% · ${BUILD_TYPE_LABEL[task.buildType]}`
        : `${statusLabel} · ${BUILD_TYPE_LABEL[task.buildType]}`
    item.iconPath = new vscode.ThemeIcon(STATUS_ICONS[task.status])
    item.id = NODE_KEY.task(task)
    // 单击任务打开任务管理弹框（带参路由同一命令，无新增命令；
    // 条目无右键菜单，故不设 contextValue——第五轮清理：移除无引用的死配置）
    item.command = { command: COMMAND.openTaskManager, title: '在控制台查看', arguments: [] }
    item.tooltip = new vscode.MarkdownString(
      [
        `**${task.name}**（${task.branch}）`,
        `- 类型：${BUILD_TYPE_LABEL[task.buildType]}`,
        `- 状态：${statusLabel}${task.status === 'running' ? `（${task.progress}%）` : ''}`,
        task.message ? `- 信息：${task.message}` : '',
        task.notes ? `- 备注：${task.notes}` : '',
        `- 创建于：${new Date(task.createdAt).toLocaleString()}`,
        task.finishedAt ? `- 结束于：${new Date(task.finishedAt).toLocaleString()}` : '',
      ]
        .filter(Boolean)
        .join('\n')
    )
    return item
  }

  async getChildren(): Promise<TaskTreeNode[]> {
    const nodes = this.rootNodes()
    this.planner.record(nodes, nodeKey, nodeSignature) // 视图取数即基线
    return nodes
  }

  private rootNodes(): TaskTreeNode[] {
    if (!this.loaded) {
      // 首次拉取完成前视图可能先来取数：给加载占位，避免先闪一下「暂无任务」
      return [this.infoNode('正在加载任务列表…', 'sync~spin')]
    }
    if (this.loadError) {
      return [this.infoNode(`列表拉取失败：${this.loadError}`, 'error')]
    }
    if (this.tasks.length === 0) {
      return [this.infoNode('暂无任务：点击标题栏「打开控制台」新建', 'info')]
    }
    const nodes: TaskTreeNode[] = []
    const keys: string[] = []
    for (const task of this.tasks) {
      const key = NODE_KEY.task(task)
      const node = this.nodeCache.sync<Extract<TaskTreeNode, { kind: 'task' }>>(key, () => ({
        kind: 'task',
        task,
      }))
      node.task = task // 轮询拉取到新对象后就地更新，节点身份不变
      nodes.push(node)
      keys.push(key)
    }
    this.nodeCache.retain(keys)
    return nodes
  }

  private infoNode(text: string, icon: string): TaskTreeNode {
    const node = this.nodeCache.sync<Extract<TaskTreeNode, { kind: 'info' }>>(
      NODE_KEY.info(icon),
      () => ({ kind: 'info', text, icon })
    )
    node.text = text
    return node
  }

  dispose(): void {
    this.setPolling(false)
    this._onDidChangeTreeData.dispose()
  }
}
