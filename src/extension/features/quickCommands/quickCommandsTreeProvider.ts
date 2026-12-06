import * as vscode from 'vscode'
import { COMMAND, VIEW } from '../../constants'
import { TreeNodeCache } from '../../services/treeNodeCache'
import { TreeRefreshPlanner } from '../../services/treeRefresh'
import { splitCommandSequence, UNGROUPED_LABEL } from './quickCommandsService'
import type {
  QuickCommandGroup,
  QuickCommandItem,
  QuickCommandsService,
} from './quickCommandsService'

/**
 * 「快捷命令」树视图（v3.5，16 方案）。
 *
 * - 数据唯一来源 QuickCommandsService（onDidChange 驱动刷新，无轮询）；
 * - 两级树：分组节点（label 含计数，未分组固定末位且无内容不显示）→ 命令节点；
 * - 命令节点：label = 别名，description = 命令单行截断，
 *   单击路由 executeQuickCommand（在专用终端执行）；
 * - 空态 / 加载失败以 info 节点呈现（失败保留旧数据不清空）。
 * - v5.2.1：分组 / 命令节点按 id 复用 + TreeItem.id 稳定——增删命令后其余分组不再弹回折叠；
 *   数据事件按分组签名决定刷新范围（命令变更只刷所属分组，分组增删才整树）。
 */

export type QuickCommandTreeNode =
  | { kind: 'group'; group: QuickCommandGroup | null; children: QuickCommandItem[] }
  | { kind: 'command'; item: QuickCommandItem; group: QuickCommandGroup | null }
  | { kind: 'info'; text: string; icon: string }

const NODE_KEY = {
  group: (group: QuickCommandGroup | null): string => `quick-group:${group?.id ?? '__ungrouped__'}`,
  command: (item: QuickCommandItem): string => `quick-command:${item.id}`,
  info: (icon: string): string => `quick-info:${icon}`,
}

const nodeKey = (node: QuickCommandTreeNode): string => {
  if (node.kind === 'info') {
    return NODE_KEY.info(node.icon)
  }
  return node.kind === 'group' ? NODE_KEY.group(node.group) : NODE_KEY.command(node.item)
}

/** 渲染签名：根节点（分组 / info）覆盖 label、计数与全部子命令的渲染字段。 */
const nodeSignature = (node: QuickCommandTreeNode): string => {
  if (node.kind === 'info') {
    return `info\u0000${node.icon}\u0000${node.text}`
  }
  if (node.kind === 'group') {
    const children = node.children
      .map((item) =>
        [
          item.id,
          item.name,
          item.command,
          item.description ?? '',
          item.groupId ?? '',
          item.addedAt,
          item.useCount ?? 0,
          item.lastUsedAt ?? '',
        ].join('\u0001')
      )
      .join('\u0002')
    return ['group', node.group?.id ?? '', node.group?.name ?? '', children].join('\u0000')
  }
  return ['command', node.item.id, node.item.name, node.item.command].join('\u0000')
}

/** 命令文本的单行展示形态（空白折叠 + 截断，仅影响展示不改存储）。 */
function singleLine(command: string, max = 60): string {
  const collapsed = command.replace(/\s+/g, ' ').trim()
  return collapsed.length > max ? `${collapsed.slice(0, max - 1)}…` : collapsed
}

export class QuickCommandsTreeProvider
  implements vscode.TreeDataProvider<QuickCommandTreeNode>, vscode.Disposable
{
  private readonly subscription: vscode.Disposable
  private readonly nodeCache = new TreeNodeCache<QuickCommandTreeNode>()
  private readonly planner = new TreeRefreshPlanner<QuickCommandTreeNode>()

  private readonly _onDidChangeTreeData = new vscode.EventEmitter<
    QuickCommandTreeNode | QuickCommandTreeNode[] | undefined | void
  >()
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event

  constructor(private readonly quickCommands: QuickCommandsService) {
    this.subscription = quickCommands.onDidChange(() => {
      this.planner.apply(this.rootNodes(), nodeKey, nodeSignature, (payload) =>
        this._onDidChangeTreeData.fire(payload)
      )
    })
  }

  getTreeItem(node: QuickCommandTreeNode): vscode.TreeItem {
    if (node.kind === 'info') {
      const info = new vscode.TreeItem(node.text, vscode.TreeItemCollapsibleState.None)
      info.iconPath = new vscode.ThemeIcon(node.icon)
      info.id = NODE_KEY.info(node.icon)
      if (node.icon === 'error') {
        info.command = { command: COMMAND.refreshQuickCommands, title: '重试加载' }
      }
      return info
    }
    if (node.kind === 'group') {
      const label = node.group ? node.group.name : UNGROUPED_LABEL
      const treeItem = new vscode.TreeItem(
        `${label} (${node.children.length})`,
        vscode.TreeItemCollapsibleState.Collapsed
      )
      treeItem.iconPath = new vscode.ThemeIcon(node.group ? 'folder' : 'inbox')
      treeItem.contextValue = node.group
        ? VIEW.quickCommandGroupContextValue
        : VIEW.quickCommandGroupUngroupedContextValue
      treeItem.id = NODE_KEY.group(node.group)
      return treeItem
    }
    const item = node.item
    const lines = splitCommandSequence(item.command)
    const treeItem = new vscode.TreeItem(item.name, vscode.TreeItemCollapsibleState.None)
    treeItem.description = item.description
      ? singleLine(item.description)
      : lines.length > 1
        ? `${singleLine(lines[0] ?? '')}（序列 · ${lines.length} 条）`
        : singleLine(item.command)
    treeItem.iconPath = new vscode.ThemeIcon(lines.length > 1 ? 'list-ordered' : 'terminal')
    // 单击直达：在专用终端执行（带参路由同一命令）
    treeItem.command = {
      command: COMMAND.executeQuickCommand,
      title: '执行快捷命令',
      arguments: [item],
    }
    treeItem.contextValue = VIEW.quickCommandContextValue
    treeItem.id = NODE_KEY.command(item)
    const commandSection =
      lines.length > 1
        ? [
            '- 命令序列（执行时逐条发送）：',
            ...lines.map((line, index) => `  ${index + 1}. \`${line.replace(/`/g, '\\`')}\``),
          ]
        : [`- 命令：\`${item.command.replace(/`/g, '\\`')}\``]
    treeItem.tooltip = new vscode.MarkdownString(
      [
        `**${item.name}**`,
        ...(item.description ? [`- 说明：${item.description}`] : []),
        ...commandSection,
        `- 分组：${node.group ? node.group.name : UNGROUPED_LABEL}`,
        `- 触发方式：${lines.length > 1 ? `单击逐条执行（${lines.length} 条，间隔 300ms）` : '单击在终端执行'}`,
        `- 状态：${item.useCount ? `已执行 ${item.useCount} 次 · 最近 ${new Date(item.lastUsedAt ?? item.addedAt).toLocaleString()}` : '从未执行'}`,
        `- 收藏于：${new Date(item.addedAt).toLocaleString()}`,
      ].join('\n')
    )
    return treeItem
  }

  async getChildren(element?: QuickCommandTreeNode): Promise<QuickCommandTreeNode[]> {
    if (element) {
      if (element.kind !== 'group') {
        return []
      }
      const nodes: QuickCommandTreeNode[] = []
      for (const item of element.children) {
        const node = this.nodeCache.sync<Extract<QuickCommandTreeNode, { kind: 'command' }>>(
          NODE_KEY.command(item),
          () => ({ kind: 'command', item, group: element.group })
        )
        node.item = item
        node.group = element.group
        nodes.push(node)
      }
      return nodes
    }
    const nodes = this.rootNodes()
    this.planner.record(nodes, nodeKey, nodeSignature) // 视图取数即基线
    return nodes
  }

  private rootNodes(): QuickCommandTreeNode[] {
    if (this.quickCommands.loadError) {
      return [this.infoNode(`快捷命令数据加载失败：${this.quickCommands.loadError}`, 'error')]
    }
    if (!this.quickCommands.isLoaded) {
      return [this.infoNode('正在加载快捷命令…', 'sync~spin')]
    }
    const commands = this.quickCommands.listCommands()
    const groups = this.quickCommands.listGroups()
    if (groups.length === 0 && commands.length === 0) {
      // 18 方案：空数组触发 viewsWelcome（可点击的按钮式空状态）。
      return []
    }
    // 一次分桶替代逐分组 filter（分组 × 命令 的重复扫描）
    const byGroup = new Map<string | null, QuickCommandItem[]>()
    for (const item of commands) {
      const bucket = byGroup.get(item.groupId)
      if (bucket) {
        bucket.push(item)
      } else {
        byGroup.set(item.groupId, [item])
      }
    }
    const nodes: QuickCommandTreeNode[] = []
    const keys: string[] = []
    const pushGroup = (group: QuickCommandGroup | null, children: QuickCommandItem[]): void => {
      const key = NODE_KEY.group(group)
      const node = this.nodeCache.sync<Extract<QuickCommandTreeNode, { kind: 'group' }>>(
        key,
        () => ({ kind: 'group', group, children })
      )
      node.group = group
      node.children = children
      nodes.push(node)
      keys.push(key)
    }
    for (const group of groups) {
      pushGroup(group, byGroup.get(group.id) ?? [])
    }
    const ungrouped = byGroup.get(null)
    if (ungrouped && ungrouped.length > 0) {
      pushGroup(null, ungrouped) // 未分组固定末位
    }
    // 分组与命令节点的 key 一次留存：分组分支不再单独清理，避免误删命令节点
    this.nodeCache.retain([...keys, ...commands.map((item) => NODE_KEY.command(item))])
    return nodes
  }

  /** 新增后定位：按 id 找到当前树节点（渲染签名稳定，v5.2.1 起节点身份可复用）。 */
  nodeForCommand(id: string): QuickCommandTreeNode | undefined {
    const item = this.quickCommands.listCommands().find((entry) => entry.id === id)
    if (!item) return undefined
    const group = item.groupId ? (this.quickCommands.getGroup(item.groupId) ?? null) : null
    return this.nodeCache.sync(NODE_KEY.command(item), () => ({ kind: 'command', item, group }))
  }

  /** TreeView.reveal 需要父链：命令 → 分组 → 根。 */
  getParent(element: QuickCommandTreeNode): QuickCommandTreeNode | undefined {
    if (element.kind !== 'command') return undefined
    const groupId = element.item.groupId
    return this.rootNodes().find(
      (node) => node.kind === 'group' && (node.group?.id ?? null) === groupId
    )
  }

  private infoNode(text: string, icon: string): QuickCommandTreeNode {
    const node = this.nodeCache.sync<Extract<QuickCommandTreeNode, { kind: 'info' }>>(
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
