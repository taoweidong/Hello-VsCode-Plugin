import * as vscode from 'vscode'
import { COMMAND } from '../constants'
import { TreeNodeCache } from '../services/treeNodeCache'
import { TreeRefreshPlanner } from '../services/treeRefresh'
import { findProbeByLabel } from '../tasks/probes'
import { TaskRunner } from '../tasks/taskRunner'
import type { TaskItem, TaskResult, TaskStatus } from '../tasks/types'

export type EnvTreeNode =
  | { kind: 'task'; result: TaskResult }
  | { kind: 'item'; item: TaskItem; taskId: string }
  | { kind: 'info'; text: string; icon: string }

const NODE_KEY = {
  task: (taskId: string): string => `env-task:${taskId}`,
  item: (taskId: string, label: string): string => `env-item:${taskId}:${label}`,
  info: (icon: string): string => `env-info:${icon}`,
}

const nodeKey = (node: EnvTreeNode): string => {
  if (node.kind === 'info') {
    return NODE_KEY.info(node.icon)
  }
  return node.kind === 'task'
    ? NODE_KEY.task(node.result.taskId)
    : NODE_KEY.item(node.taskId, node.item.label)
}

/** 渲染签名：任务节点覆盖标题 / 状态 / 耗时 / 完成时间与全部子条目字段。 */
const nodeSignature = (node: EnvTreeNode): string => {
  if (node.kind === 'info') {
    return `info\u0000${node.icon}\u0000${node.text}`
  }
  if (node.kind === 'item') {
    return [
      'item',
      node.taskId,
      node.item.label,
      node.item.description ?? '',
      node.item.status ?? '',
      node.item.tooltip ?? '',
    ].join('\u0000')
  }
  const items = node.result.items
    .map((item) =>
      [item.label, item.description ?? '', item.status ?? '', item.tooltip ?? ''].join('\u0001')
    )
    .join('\u0002')
  return [
    'task',
    node.result.taskId,
    node.result.taskTitle,
    node.result.status,
    node.result.durationMs,
    node.result.finishedAt,
    items,
  ].join('\u0000')
}

/** 任务级状态图标：与环境信息视图、右键菜单保持同一 codicon 语言。 */
const STATUS_ICONS: Record<TaskStatus | 'missing', string> = {
  ok: 'check',
  warn: 'warning',
  error: 'error',
  missing: 'circle-slash',
}

/**
 * 「环境信息」树视图：展示启动任务的执行结果。
 * - 任务执行中显示转圈占位，避免视图空白；
 * - 每个启动任务一个分组节点，其下是探测到的条目（版本号等）；
 * - 后续新增任务（动作类）无需改此视图，自动出现新分组。
 */
export class EnvironmentTreeProvider
  implements vscode.TreeDataProvider<EnvTreeNode>, vscode.Disposable
{
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<
    EnvTreeNode | EnvTreeNode[] | undefined | void
  >()
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event

  private readonly subscription: vscode.Disposable
  private readonly nodeCache = new TreeNodeCache<EnvTreeNode>()
  private readonly planner = new TreeRefreshPlanner<EnvTreeNode>()

  constructor(private readonly runner: TaskRunner) {
    this.subscription = runner.onDidChangeItems(() => {
      this.planner.apply(this.rootNodes(), nodeKey, nodeSignature, (payload) =>
        this._onDidChangeTreeData.fire(payload)
      )
    })
  }

  getTreeItem(node: EnvTreeNode): vscode.TreeItem {
    switch (node.kind) {
      case 'task': {
        const treeItem = new vscode.TreeItem(
          node.result.taskTitle,
          vscode.TreeItemCollapsibleState.Expanded
        )
        treeItem.description = `${STATUS_LABEL[node.result.status]} · ${node.result.durationMs}ms`
        treeItem.iconPath = new vscode.ThemeIcon(STATUS_ICONS[node.result.status])
        treeItem.contextValue = 'envTask'
        treeItem.id = NODE_KEY.task(node.result.taskId)
        treeItem.tooltip = new vscode.MarkdownString(
          `**${node.result.taskTitle}**\n\n- 状态：${STATUS_LABEL[node.result.status]}\n- 耗时：${node.result.durationMs}ms\n- 完成于：${new Date(node.result.finishedAt).toLocaleString()}`
        )
        return treeItem
      }
      case 'item': {
        const treeItem = new vscode.TreeItem(node.item.label, vscode.TreeItemCollapsibleState.None)
        treeItem.description = node.item.description ?? ''
        treeItem.iconPath = new vscode.ThemeIcon(STATUS_ICONS[node.item.status ?? 'missing'])
        treeItem.id = NODE_KEY.item(node.taskId, node.item.label)
        if (node.item.tooltip) {
          treeItem.tooltip = node.item.tooltip
        }
        // 09 方案 §6.1：探针条目绑定单击「重新检测此项」（经 refreshEnvironment
        // 带参路由，单探针重检不阻塞其他条目）；系统信息条目（OS/VSCode）不绑定。
        if (findProbeByLabel(node.item.label)) {
          treeItem.command = {
            command: COMMAND.refreshEnvironment,
            title: '重新检测此项',
            arguments: [node.item.label],
          }
        }
        return treeItem
      }
      default: {
        const treeItem = new vscode.TreeItem(node.text, vscode.TreeItemCollapsibleState.None)
        treeItem.iconPath = new vscode.ThemeIcon(node.icon)
        treeItem.id = NODE_KEY.info(node.icon)
        return treeItem
      }
    }
  }

  async getChildren(node?: EnvTreeNode): Promise<EnvTreeNode[]> {
    if (!node) {
      const nodes = this.rootNodes()
      this.planner.record(nodes, nodeKey, nodeSignature) // 视图取数即基线
      return nodes
    }
    if (node.kind === 'task') {
      const taskId = node.result.taskId
      const nodes: EnvTreeNode[] = []
      for (const item of node.result.items) {
        const itemNode = this.nodeCache.sync<Extract<EnvTreeNode, { kind: 'item' }>>(
          NODE_KEY.item(taskId, item.label),
          () => ({ kind: 'item', item, taskId })
        )
        itemNode.item = item
        nodes.push(itemNode)
      }
      return nodes
    }
    return []
  }

  private rootNodes(): EnvTreeNode[] {
    if (this.runner.isRunning) {
      return [this.infoNode('正在检测环境…', 'sync~spin')]
    }
    const results = this.runner.lastResults
    if (!results.length) {
      return [this.infoNode('尚未检测：点击右上角 ↻ 立即运行', 'info')]
    }
    const nodes: EnvTreeNode[] = []
    const keys: string[] = []
    for (const result of results) {
      const key = NODE_KEY.task(result.taskId)
      const taskNode = this.nodeCache.sync<Extract<EnvTreeNode, { kind: 'task' }>>(key, () => ({
        kind: 'task',
        result,
      }))
      taskNode.result = result // 重跑后结果对象换代：就地更新，节点身份不变
      nodes.push(taskNode)
      keys.push(key)
    }
    this.nodeCache.retain(keys)
    return nodes
  }

  private infoNode(text: string, icon: string): EnvTreeNode {
    const node = this.nodeCache.sync<Extract<EnvTreeNode, { kind: 'info' }>>(
      NODE_KEY.info(icon),
      () => ({ kind: 'info', text, icon })
    )
    node.text = text
    return node
  }

  dispose(): void {
    this.subscription.dispose()
    this._onDidChangeTreeData.dispose()
  }
}

const STATUS_LABEL: Record<TaskStatus, string> = {
  ok: '正常',
  warn: '部分缺失',
  error: '失败',
}
