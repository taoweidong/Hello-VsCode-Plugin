import * as nodeFs from 'node:fs'
import * as nodeOs from 'node:os'
import * as nodePath from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import * as vscode from 'vscode'
import { COMMAND } from '../../../extension/constants'
import type {
  FavoriteItem,
  IFavoritesStore,
} from '../../../extension/features/favorites/favoritesService'
import { FavoritesService } from '../../../extension/features/favorites/favoritesService'
import {
  FavoritesTreeProvider,
  type FavoriteTreeNode,
} from '../../../extension/features/favorites/favoritesTreeProvider'
import { __resetStubs, TreeItemCollapsibleState } from '../stubs/vscode'

/**
 * 收藏夹树视图（v3.4，13 方案）：空态 info、条目渲染（label=别名 / description=路径 /
 * 单击路由 openFavorite / contextValue=favorite）、onDidChange 驱动刷新、加载失败 info。
 */

/** 内存存储（用例隔离，不落盘）。 */
function makeMemoryStore(initial: FavoriteItem[] = []): IFavoritesStore {
  let items = initial
  return {
    async load() {
      return items
    },
    async save(next) {
      items = next
    },
    dataFileUri: () => vscode.Uri.file('/memory/favorites.json'),
  }
}

async function makeRealFile(): Promise<vscode.Uri> {
  const dir = await nodeFs.promises.mkdtemp(nodePath.join(nodeOs.tmpdir(), 'favtree-'))
  const abs = nodePath.join(dir, 'index.html')
  await nodeFs.promises.writeFile(abs, '<html></html>')
  return vscode.Uri.file(abs)
}

/** 每次 load/save 深拷贝：模拟真实 JSON 存储——重读后条目对象全部换身。 */
function makeCloningStore(initial: FavoriteItem[] = []): IFavoritesStore {
  let items = initial
  return {
    async load() {
      return JSON.parse(JSON.stringify(items)) as FavoriteItem[]
    },
    async save(next) {
      items = JSON.parse(JSON.stringify(next)) as FavoriteItem[]
    },
    dataFileUri: () => vscode.Uri.file('/memory/favorites.json'),
  }
}

beforeEach(() => {
  __resetStubs()
})

describe('FavoritesTreeProvider（收藏夹树视图）', () => {
  it('① 空态渲染「暂无收藏」info 节点', async () => {
    const provider = new FavoritesTreeProvider(new FavoritesService(makeMemoryStore()))
    const children = await provider.getChildren()
    expect(children).toHaveLength(1)
    expect(children[0]?.kind).toBe('info')
    if (children[0]?.kind === 'info') {
      expect(children[0].text).toContain('暂无收藏')
      expect(children[0].icon).toBe('star-empty')
    }
  })

  it('② 条目渲染：label=别名、description=路径、单击路由 openFavorite、contextValue=favorite', async () => {
    const service = new FavoritesService(makeMemoryStore())
    const fileUri = await makeRealFile()
    await service.add([fileUri], '首页')
    const provider = new FavoritesTreeProvider(service)
    const children = await provider.getChildren()
    expect(children[0]?.kind).toBe('favorite')
    if (children[0]?.kind === 'favorite') {
      const treeItem = provider.getTreeItem(children[0])
      expect(treeItem.label).toBe('首页')
      expect(treeItem.description).toBe(children[0].item.path)
      expect(treeItem.command?.command).toBe(COMMAND.openFavorite)
      expect(treeItem.command?.arguments?.[0]).toBe(children[0].item)
      expect(treeItem.contextValue).toBe('favorite')
      expect(treeItem.collapsibleState).toBe(TreeItemCollapsibleState.None)
    }
  })

  it('③ 数据变化驱动刷新（service.onDidChange → fire）', async () => {
    const service = new FavoritesService(makeMemoryStore())
    const provider = new FavoritesTreeProvider(service)
    let fired = 0
    provider.onDidChangeTreeData(() => {
      fired += 1
    })
    await service.add([await makeRealFile()])
    expect(fired).toBeGreaterThanOrEqual(1)
  })

  it('④ 加载失败以 error info 呈现', async () => {
    const failing: IFavoritesStore = {
      load: () => Promise.reject(new Error('磁盘不可用')),
      save: () => Promise.resolve(),
      dataFileUri: () => vscode.Uri.file('/memory/favorites.json'),
    }
    const service = new FavoritesService(failing)
    await service.load()
    const provider = new FavoritesTreeProvider(service)
    const children = await provider.getChildren()
    if (children[0]?.kind === 'info') {
      expect(children[0].text).toContain('磁盘不可用')
      expect(children[0].icon).toBe('error')
    } else {
      throw new Error('应渲染 info 节点')
    }
  })
})

describe('FavoritesTreeProvider（节点身份与 TreeItem.id，v5.2.1）', () => {
  type FavoriteNode = Extract<FavoriteTreeNode, { kind: 'favorite' }>

  it('重复 getChildren 返回同一节点对象（元素身份稳定，定向刷新才能命中）', async () => {
    const service = new FavoritesService(makeMemoryStore())
    await service.add([await makeRealFile()])
    const provider = new FavoritesTreeProvider(service)
    const first = await provider.getChildren()
    const second = await provider.getChildren()
    expect(second[0]).toBe(first[0])
  })

  it('存储重读导致条目对象换身后，节点对象仍复用并就地更新', async () => {
    const service = new FavoritesService(makeCloningStore())
    await service.add([await makeRealFile()], '首页')
    const provider = new FavoritesTreeProvider(service)
    const before = (await provider.getChildren())[0] as FavoriteNode
    await service.rename(before.item.id, '新首页')
    const after = (await provider.getChildren())[0] as FavoriteNode
    expect(after).toBe(before)
    expect(after.item.name).toBe('新首页')
  })

  it('TreeItem.id 来自条目 id：兄弟唯一、改名不变', async () => {
    const service = new FavoritesService(makeMemoryStore())
    await service.add([await makeRealFile(), await makeRealFile()])
    const provider = new FavoritesTreeProvider(service)
    const nodes = (await provider.getChildren()) as FavoriteNode[]
    const ids = nodes.map((node) => provider.getTreeItem(node).id)
    expect(ids.every((id) => typeof id === 'string' && id.length > 0)).toBe(true)
    expect(new Set(ids).size).toBe(nodes.length)

    await service.rename(nodes[0]!.item.id, '改名')
    const renamed = (await provider.getChildren())[0] as FavoriteNode
    expect(provider.getTreeItem(renamed).id).toBe(ids[0])
  })

  it('info 占位节点也带 id，且重复取数保持不变', async () => {
    const provider = new FavoritesTreeProvider(new FavoritesService(makeMemoryStore()))
    const first = await provider.getChildren()
    const second = await provider.getChildren()
    const id = provider.getTreeItem(first[0]!).id
    expect(typeof id).toBe('string')
    expect(id).toBeTruthy()
    expect(provider.getTreeItem(second[0]!).id).toBe(id)
  })
})

describe('FavoritesTreeProvider（按需 / 定向刷新，v5.2.1）', () => {
  type FavoriteNode = Extract<FavoriteTreeNode, { kind: 'favorite' }>

  it('改名只定向刷新该节点，不整树刷新', async () => {
    const service = new FavoritesService(makeMemoryStore())
    await service.add([await makeRealFile(), await makeRealFile()])
    const provider = new FavoritesTreeProvider(service)
    const nodes = (await provider.getChildren()) as FavoriteNode[] // 取数即建立基线
    const payloads: unknown[] = []
    provider.onDidChangeTreeData((event) => payloads.push(event))

    await service.rename(nodes[0]!.item.id, '改名')

    expect(payloads).toEqual([nodes[0]])
  })

  it('新增条目 → 整树刷新（根节点集合变化）', async () => {
    const service = new FavoritesService(makeMemoryStore())
    await service.add([await makeRealFile()])
    const provider = new FavoritesTreeProvider(service)
    await provider.getChildren()
    const payloads: unknown[] = []
    provider.onDidChangeTreeData((event) => payloads.push(event))

    await service.add([await makeRealFile()])

    expect(payloads).toEqual([undefined])
  })

  it('视图尚未取数时的首次变更 → 整树刷新（不漏刷）', async () => {
    const service = new FavoritesService(makeMemoryStore())
    const provider = new FavoritesTreeProvider(service)
    const payloads: unknown[] = []
    provider.onDidChangeTreeData((event) => payloads.push(event))

    await service.add([await makeRealFile()])

    expect(payloads).toEqual([undefined])
  })
})
