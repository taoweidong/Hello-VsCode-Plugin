import * as vscode from 'vscode'
import { COMMAND } from '../../constants'
import { TreeNodeCache } from '../../services/treeNodeCache'
import { TreeRefreshPlanner } from '../../services/treeRefresh'
import type { FavoriteItem, FavoritesService } from './favoritesService'

/**
 * 「收藏夹」树视图（v3.4，13 方案）。
 *
 * - 数据唯一来源 FavoritesService（onDidChange 驱动刷新，无轮询）；
 * - 条目：label = 别名，description = 存储路径，图标按 文件/文件夹 区分；
 * - 单击条目路由 openFavorite（文件→编辑器；文件夹→资源管理器 reveal）；
 * - 空态 / 加载失败以 info 节点呈现（失败保留旧数据不清空）。
 * - v5.2.1：节点对象按条目 id 复用 + TreeItem.id 稳定——整树刷新后展开态 / 选中态不丢；
 *   数据事件按渲染签名决定刷新范围（无变化不 fire、改名单条只刷该条、增删才整树）。
 */

export type FavoriteTreeNode =
  { kind: 'favorite'; item: FavoriteItem } | { kind: 'info'; text: string; icon: string }

const NODE_KEY = {
  favorite: (item: FavoriteItem): string => `favorite:${item.id}`,
  info: (icon: string): string => `favorite-info:${icon}`,
}

const nodeKey = (node: FavoriteTreeNode): string =>
  node.kind === 'info' ? NODE_KEY.info(node.icon) : NODE_KEY.favorite(node.item)

/** 渲染签名：覆盖 getTreeItem 消费的全部字段。 */
const nodeSignature = (node: FavoriteTreeNode): string =>
  node.kind === 'info'
    ? `info\u0000${node.icon}\u0000${node.text}`
    : [
        'favorite',
        node.item.id,
        node.item.name,
        node.item.path,
        node.item.isFolder,
        node.item.addedAt,
      ].join('\u0000')

export class FavoritesTreeProvider
  implements vscode.TreeDataProvider<FavoriteTreeNode>, vscode.Disposable
{
  private readonly subscription: vscode.Disposable
  private readonly nodeCache = new TreeNodeCache<FavoriteTreeNode>()
  private readonly planner = new TreeRefreshPlanner<FavoriteTreeNode>()

  private readonly _onDidChangeTreeData = new vscode.EventEmitter<
    FavoriteTreeNode | FavoriteTreeNode[] | undefined | void
  >()
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event

  constructor(private readonly favorites: FavoritesService) {
    this.subscription = favorites.onDidChange(() => {
      this.planner.apply(this.rootNodes(), nodeKey, nodeSignature, (payload) =>
        this._onDidChangeTreeData.fire(payload)
      )
    })
  }

  getTreeItem(node: FavoriteTreeNode): vscode.TreeItem {
    if (node.kind === 'info') {
      const info = new vscode.TreeItem(node.text, vscode.TreeItemCollapsibleState.None)
      info.iconPath = new vscode.ThemeIcon(node.icon)
      info.id = NODE_KEY.info(node.icon)
      return info
    }
    const item = node.item
    const treeItem = new vscode.TreeItem(item.name, vscode.TreeItemCollapsibleState.None)
    treeItem.description = item.path
    treeItem.iconPath = new vscode.ThemeIcon(item.isFolder ? 'folder' : 'file')
    // 单击直达：文件→编辑器，文件夹→资源管理器 reveal（带参路由同一命令）
    treeItem.command = {
      command: COMMAND.openFavorite,
      title: '打开收藏项',
      arguments: [item],
    }
    treeItem.contextValue = 'favorite'
    treeItem.id = NODE_KEY.favorite(item)
    treeItem.tooltip = new vscode.MarkdownString(
      [
        `**${item.name}**（${item.isFolder ? '文件夹' : '文件'}）`,
        `- 路径：${item.path}`,
        `- 收藏于：${new Date(item.addedAt).toLocaleString()}`,
      ].join('\n')
    )
    return treeItem
  }

  async getChildren(): Promise<FavoriteTreeNode[]> {
    const nodes = this.rootNodes()
    this.planner.record(nodes, nodeKey, nodeSignature) // 视图取数即基线
    return nodes
  }

  private rootNodes(): FavoriteTreeNode[] {
    if (this.favorites.loadError) {
      return [this.infoNode(`收藏数据加载失败：${this.favorites.loadError}`, 'error')]
    }
    const items = this.favorites.list()
    if (items.length === 0) {
      return [this.infoNode('暂无收藏：在资源管理器右键文件/文件夹 → 添加到收藏夹', 'star-empty')]
    }
    const nodes: FavoriteTreeNode[] = []
    const keys: string[] = []
    for (const item of items) {
      const key = NODE_KEY.favorite(item)
      const node = this.nodeCache.sync<Extract<FavoriteTreeNode, { kind: 'favorite' }>>(
        key,
        () => ({
          kind: 'favorite',
          item,
        })
      )
      node.item = item // 数据对象换代（存储重读）后就地更新，节点身份不变
      nodes.push(node)
      keys.push(key)
    }
    this.nodeCache.retain(keys)
    return nodes
  }

  private infoNode(text: string, icon: string): FavoriteTreeNode {
    const node = this.nodeCache.sync<Extract<FavoriteTreeNode, { kind: 'info' }>>(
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
