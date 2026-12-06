import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import * as vscode from 'vscode'
import {
  FIRST_PAINT_WAIT_MS,
  LOAD_TIMEOUT_MS,
  TaskExplorerTreeProvider,
  type TaskExplorerNode,
} from '../../../extension/features/taskExplorer/taskExplorerTreeProvider'
import { type WorkspaceTaskEntry } from '../../../extension/features/taskExplorer/taskSource'
import { TaskStatusTracker } from '../../../extension/features/taskExplorer/taskStatusTracker'
import { TaskUsageStore } from '../../../extension/features/taskExplorer/taskUsageStore'
import { createLogger } from '../../../extension/services/logger'
import {
  __fireTaskEnd,
  __fireTaskEndProcess,
  __fireTaskStart,
  __resetStubs,
  __setConfig,
  __setTaskExecutions,
  __stubs,
  createMementoStub,
  FakeTaskExecution,
  Task,
} from '../stubs/vscode'
import { makeFolder, makeShellExecution, makeTask, setWorkspace } from './support/fakeWorkspaceTask'

/**
 * 树视图（10 方案 §7，§11.2 用例 ①-⑭）：三组固定顺序、空态占位、
 * 四种 contextValue、运行态图标、失效 ref 隐藏、失败保留旧数据。
 * v5.1.5：首屏骨架 / 在途补刷 / 差分定向刷新 / 分组设置就地重建。
 * v5.2.0：加载竞态与超时 / 首屏计时器 / 渲染快照 / 失败态 / 加载埋点。
 */

const root = makeFolder('work', '/repo/work')

type GroupNode = { kind: 'group'; group: string; children: { kind: string }[]; count: number }

/** onDidChangeTreeData 的一次通知载荷：单节点 / 节点数组 / undefined（整树刷新）。 */
type TreeFire = TaskExplorerNode | TaskExplorerNode[] | undefined

beforeEach(() => {
  __resetStubs()
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

interface Harness {
  provider: TaskExplorerTreeProvider
  usage: TaskUsageStore
  status: TaskStatusTracker
}

function makeHarness(memento = createMementoStub()): Harness {
  const logger = createLogger(vscode.window.createOutputChannel('test'), {
    readLevel: () => 'debug',
  })
  const usage = new TaskUsageStore(memento, logger)
  const status = new TaskStatusTracker(logger)
  const provider = new TaskExplorerTreeProvider(usage, status, logger)
  return { provider, usage, status }
}

async function roots(provider: TaskExplorerTreeProvider): Promise<GroupNode[]> {
  return (await provider.getChildren()) as unknown as GroupNode[]
}

describe('TaskExplorerTreeProvider（三组根节点）', () => {
  it('① 根节点顺序 = 最近运行 → 收藏 → 工作区任务（空组也显示占位）（②）', async () => {
    setWorkspace([root], [])
    const { provider } = makeHarness()
    const groups = await roots(provider)
    expect(groups.map((node) => node.group)).toEqual(['recent', 'favorites', 'tasks'])
    expect(groups.every((node) => node.children.length === 1)).toBe(true) // 各一个「暂无」info
    const items = groups.map((node) => provider.getTreeItem(node as never))
    expect(items.map((item) => item.label)).toEqual(['最近运行', '收藏', '工作区任务'])
    expect(items.map((item) => (item.iconPath as vscode.ThemeIcon).id)).toEqual([
      'history',
      'star-full',
      'list-tree',
    ])
    provider.dispose()
  })

  it('② 空态占位文案与图标；首次 getChildren 惰性触发一次加载', async () => {
    setWorkspace([root], [])
    const { provider } = makeHarness()
    expect(__stubs.recorded.filter((e) => e.kind === 'fetchTasks')).toHaveLength(0)
    const groups = await roots(provider)
    expect(__stubs.recorded.filter((e) => e.kind === 'fetchTasks')).toHaveLength(1)
    expect(groups[0]?.children).toEqual([
      {
        kind: 'info',
        text: '暂无最近运行的任务',
        icon: 'info',
        tooltip: '运行过的任务会出现在这里',
      },
    ])
    expect(groups[1]?.children).toEqual([
      { kind: 'info', text: '暂无收藏的任务', icon: 'info', tooltip: '点击任务行内的星标收藏' },
    ])
    expect(groups[2]?.children).toEqual([
      { kind: 'info', text: '未在 .vscode/tasks.json 中发现任务', icon: 'info' },
    ])
    provider.dispose()
  })

  it('③ 未打开工作区 / 受限模式的专门空态', async () => {
    const { provider } = makeHarness()
    const groups = await roots(provider)
    expect(groups[2]?.children).toEqual([
      { kind: 'info', text: '未打开工作区文件夹：无法读取 .vscode/tasks.json', icon: 'info' },
    ])

    __stubs.isTrusted = false
    setWorkspace([root], [])
    await provider.refresh() // 工作区/信任变化由 controller 驱动，这里手动等价触发
    const groups2 = await roots(provider)
    expect(groups2[2]?.children).toEqual([
      { kind: 'info', text: '受限模式下不加载任务：信任工作区后自动刷新', icon: 'shield' },
    ])
    provider.dispose()
  })

  it('③b 最近运行按时间倒序、最多展示 10 条（匹配层）', async () => {
    const tasks: Task[] = []
    for (let i = 0; i < 12; i += 1) {
      tasks.push(makeTask({ name: `task-${i}`, folder: root }))
    }
    setWorkspace([root], tasks)
    const { provider, usage } = makeHarness()
    await provider.refresh()
    for (let i = 0; i < 12; i += 1) {
      usage.recordRun({ scopeUri: String(root.uri), source: 'Workspace', name: `task-${i}` }, i)
    }
    // usage 事件只重建分组，不重新 fetchTasks
    const groups = await roots(provider)
    const recent = groups[0]?.children ?? []
    expect(recent).toHaveLength(10)
    expect(recent[0]).toMatchObject({ kind: 'task' })
    // 最新的 task-11 在首位
    const first = provider.getTreeItem(recent[0] as never)
    expect(first.label).toBe('task-11')
    provider.dispose()
  })

  it('④ 收藏按任务名排序', async () => {
    const build = makeTask({ name: 'build', folder: root })
    const alpha = makeTask({ name: 'alpha', folder: root })
    setWorkspace([root], [build, alpha])
    const { provider, usage } = makeHarness()
    await provider.refresh()
    usage.addFavorite({ scopeUri: String(root.uri), source: 'Workspace', name: 'build' })
    usage.addFavorite({ scopeUri: String(root.uri), source: 'Workspace', name: 'alpha' })
    const groups = await roots(provider)
    const labels = (groups[1]?.children ?? []).map(
      (node) => provider.getTreeItem(node as never).label
    )
    expect(labels).toEqual(['alpha', 'build'])
    provider.dispose()
  })

  it('⑤ 失效 ref 隐藏且收藏保留（存储不删）；存储重置显示 warning', async () => {
    const memento = createMementoStub({
      'extStarter.taskExplorer.usage': {
        version: 1,
        favorites: [{ scopeUri: String(root.uri), source: 'Workspace', name: 'ghost' }],
        recent: [],
      },
    })
    setWorkspace([root], [])
    const { provider, usage } = makeHarness(memento)
    await provider.refresh()
    const groups = await roots(provider)
    expect(groups[1]?.children).toEqual([
      { kind: 'info', text: '暂无收藏的任务', icon: 'info', tooltip: '点击任务行内的星标收藏' },
    ])
    expect(usage.getFavorites()).toHaveLength(1) // 存储保留
    provider.dispose()
  })

  it('⑤b 存储损坏重置后，最近运行/收藏组下显示「本地记录已重置」', async () => {
    const memento = createMementoStub({
      'extStarter.taskExplorer.usage': { version: 2, favorites: 'broken', recent: [] },
    })
    setWorkspace([root], [])
    const { provider } = makeHarness(memento)
    const groups = await roots(provider)
    expect(groups[0]?.children).toContainEqual({
      kind: 'info',
      text: '本地记录已重置',
      icon: 'warning',
      tooltip: '阅读输出通道详情',
    })
    expect(groups[1]?.children).toContainEqual({
      kind: 'info',
      text: '本地记录已重置',
      icon: 'warning',
      tooltip: '阅读输出通道详情',
    })
    provider.dispose()
  })
})

describe('TaskExplorerTreeProvider（label 树形分组，v2.5 配置化 / v3.1 默认多层）', () => {
  /** 取 file 节点的直接 children（虚拟文件夹 + 叶子任务） */
  async function fileChildren(
    provider: TaskExplorerTreeProvider,
    groups: GroupNode[]
  ): Promise<
    {
      kind: string
      name?: string
      path?: string
      count?: number
      entry?: WorkspaceTaskEntry
      displayLabel?: string
    }[]
  > {
    const fileNode = (groups[2] as unknown as { children: { kind: string }[] }).children[0]
    return (await provider.getChildren(fileNode as never)) as never
  }

  it('默认配置：a-b-c → a → b → 叶子 c（默认 5 层 + 短名）', async () => {
    const deep = makeTask({ name: 'a-b-c', folder: root })
    const flat = makeTask({ name: 'plain', folder: root })
    setWorkspace([root], [deep, flat])
    const { provider } = makeHarness()
    await provider.refresh()
    const children = await fileChildren(provider, await roots(provider))

    const folderA = children.find((node) => node.kind === 'taskFolder' && node.name === 'a')
    expect(folderA).toBeDefined()
    expect(folderA?.count).toBe(1)
    expect(folderA?.path).toBe('a')
    const folderItem = provider.getTreeItem(folderA as never)
    expect(folderItem.contextValue).toBe('taskExplorerTaskFolder')
    expect(folderItem.description).toBe('1 个任务')
    expect((folderItem.iconPath as vscode.ThemeIcon).id).toBe('folder')
    expect(folderItem.id).toContain('taskFolder:')

    // 默认 maxLevel=5：第二段继续拆成文件夹 b
    const levelB = (await provider.getChildren(folderA as never)) as never as {
      kind: string
      name?: string
      path?: string
      count?: number
    }[]
    expect(levelB).toHaveLength(1)
    expect(levelB[0]).toMatchObject({ kind: 'taskFolder', name: 'b', path: 'a-b', count: 1 })

    const leaves = (await provider.getChildren(levelB[0] as never)) as never as {
      kind: string
      entry?: WorkspaceTaskEntry
      displayLabel?: string
    }[]
    expect(leaves).toHaveLength(1)
    expect(leaves[0]?.entry?.label).toBe('a-b-c') // entry 完整名不变（身份/匹配仍用全名）
    expect(leaves[0]?.displayLabel).toBe('c') // 剥掉分组前缀（剩余段）

    const leafItem = provider.getTreeItem(leaves[0] as never)
    expect(leafItem.label).toBe('c') // 树内显示短名
    expect(String((leafItem.tooltip as vscode.MarkdownString).value)).toContain('**a-b-c**') // tooltip 保留完整名

    // 无分隔符的任务仍是文件节点下的平铺叶子
    expect(children.find((node) => node.kind === 'task')?.entry?.label).toBe('plain')
    provider.dispose()
  })

  it('显式 maxLevel=1：a-b-c → 文件夹 a → 叶子显示 b-c（可回退单层分组）', async () => {
    __setConfig('extStarter', 'taskGroupMaxLevel', 1)
    const deep = makeTask({ name: 'a-b-c', folder: root })
    setWorkspace([root], [deep])
    const { provider } = makeHarness()
    await provider.refresh()
    const children = await fileChildren(provider, await roots(provider))

    const folderA = children.find((node) => node.kind === 'taskFolder' && node.name === 'a')!
    const leaves = (await provider.getChildren(folderA as never)) as never as {
      kind: string
      entry?: WorkspaceTaskEntry
      displayLabel?: string
    }[]
    expect(leaves).toHaveLength(1)
    expect(leaves[0]?.entry?.label).toBe('a-b-c')
    expect(leaves[0]?.displayLabel).toBe('b-c')
    expect(provider.getTreeItem(leaves[0] as never).label).toBe('b-c')
    provider.dispose()
  })

  it('maxLevel=15（钳制越界值）：17 段 label 拆满 15 层，剩余段保留在叶子', async () => {
    __setConfig('extStarter', 'taskGroupMaxLevel', 99) // 越界 → 钳到 15
    const segments = 'abcdefghijklmnopq'.split('')
    const task = makeTask({ name: segments.join('-'), folder: root })
    setWorkspace([root], [task])
    const { provider } = makeHarness()
    await provider.refresh()
    let nodes = await fileChildren(provider, await roots(provider))
    const visited: string[] = []
    for (let level = 0; level < 15; level += 1) {
      const folder = nodes.find((node) => node.kind === 'taskFolder')
      expect(folder, `第 ${level + 1} 层应存在虚拟文件夹`).toBeDefined()
      visited.push(folder!.name!)
      expect(folder!.count).toBe(1)
      nodes = (await provider.getChildren(folder as never)) as never as typeof nodes
    }
    expect(visited).toEqual(segments.slice(0, 15)) // a..o
    // 第 15 层下是叶子：显示第 16/17 段（p-q），不会继续生成文件夹
    expect(nodes).toHaveLength(1)
    expect(nodes[0]?.kind).toBe('task')
    expect(nodes[0]?.entry?.label).toBe(segments.join('-'))
    expect(nodes[0]?.displayLabel).toBe('p-q')
    provider.dispose()
  })

  it('连续分隔符按空段忽略且短名不带分隔符：a--b---c → a → b → c', async () => {
    const task = makeTask({ name: 'a--b---c', folder: root })
    setWorkspace([root], [task])
    const { provider } = makeHarness()
    await provider.refresh()
    const children = await fileChildren(provider, await roots(provider))
    const folderA = children.find((node) => node.kind === 'taskFolder' && node.name === 'a')!
    const levelB = (await provider.getChildren(folderA as never)) as never as {
      kind: string
      name?: string
      path?: string
    }[]
    expect(levelB[0]).toMatchObject({ kind: 'taskFolder', name: 'b', path: 'a-b' })
    const leaves = (await provider.getChildren(levelB[0] as never)) as never as {
      entry?: WorkspaceTaskEntry
      displayLabel?: string
    }[]
    expect(leaves[0]?.entry?.label).toBe('a--b---c')
    expect(leaves[0]?.displayLabel).toBe('c') // 分段重拼，不残留 -/--
    provider.dispose()
  })

  it('多字符分隔符（--）：a--b--c 拆三层；单横线的 a-b 保持叶子', async () => {
    __setConfig('extStarter', 'taskGroupSeparator', '--')
    const multi = makeTask({ name: 'a--b--c', folder: root })
    const single = makeTask({ name: 'a-b', folder: root })
    setWorkspace([root], [multi, single])
    const { provider } = makeHarness()
    await provider.refresh()
    const children = await fileChildren(provider, await roots(provider))

    const folderA = children.find((node) => node.kind === 'taskFolder' && node.name === 'a')!
    const levelB = (await provider.getChildren(folderA as never)) as never as {
      kind: string
      name?: string
    }[]
    expect(levelB[0]).toMatchObject({ kind: 'taskFolder', name: 'b' })
    const leaves = (await provider.getChildren(levelB[0] as never)) as never as {
      entry?: WorkspaceTaskEntry
      displayLabel?: string
    }[]
    expect(leaves[0]?.displayLabel).toBe('c')
    // 单横线不是 '--' 分隔符：a-b 直接挂在文件节点下（完整名）
    const flat = children.find((node) => node.kind === 'task')
    expect(flat?.entry?.label).toBe('a-b')
    provider.dispose()
  })

  it('混合深度：a-b-x / a-b-c-y / a-b-c-d-z 各自挂到对应层级', async () => {
    const tasks = [
      makeTask({ name: 'a-b-x', folder: root }),
      makeTask({ name: 'a-b-c-y', folder: root }),
      makeTask({ name: 'a-b-c-d-z', folder: root }),
    ]
    setWorkspace([root], tasks)
    const { provider } = makeHarness()
    await provider.refresh()
    const rootNodes = await fileChildren(provider, await roots(provider))
    const folderA = rootNodes.find((node) => node.kind === 'taskFolder' && node.name === 'a')!
    const levelB = (await provider.getChildren(folderA as never)) as never as {
      kind: string
      name?: string
      count?: number
    }[]
    const folderB = levelB.find((node) => node.kind === 'taskFolder' && node.name === 'b')!
    expect(folderB.count).toBe(3)
    const levelC = (await provider.getChildren(folderB as never)) as never as {
      kind: string
      name?: string
      entry?: WorkspaceTaskEntry
      displayLabel?: string
    }[]
    // b 层同时有叶子 x 与下一级文件夹 c
    expect(levelC.find((node) => node.kind === 'task')?.displayLabel).toBe('x')
    const folderC = levelC.find((node) => node.kind === 'taskFolder' && node.name === 'c')!
    const levelD = (await provider.getChildren(folderC as never)) as never as {
      kind: string
      name?: string
      displayLabel?: string
    }[]
    expect(levelD.find((node) => node.kind === 'task')?.displayLabel).toBe('y')
    const folderD = levelD.find((node) => node.kind === 'taskFolder' && node.name === 'd')!
    const leaves = (await provider.getChildren(folderD as never)) as never as {
      displayLabel?: string
    }[]
    expect(leaves[0]?.displayLabel).toBe('z')
    provider.dispose()
  })

  it('maxLevel=3 + stripLabel=false：a-b-c → a → b → 叶子完整显示（继承 groupMaxLevel/groupStripTaskLabel）', async () => {
    __setConfig('extStarter', 'taskGroupMaxLevel', 3)
    __setConfig('extStarter', 'taskGroupStripTaskLabel', false)
    const deep = makeTask({ name: 'a-b-c', folder: root })
    setWorkspace([root], [deep])
    const { provider } = makeHarness()
    await provider.refresh()
    const children = await fileChildren(provider, await roots(provider))
    const folderA = children.find((node) => node.kind === 'taskFolder' && node.name === 'a')!
    const levelB = (await provider.getChildren(folderA as never)) as never as {
      kind: string
      name?: string
    }[]
    const folderB = levelB.find((node) => node.kind === 'taskFolder' && node.name === 'b')!
    const leaves = (await provider.getChildren(folderB as never)) as never as {
      kind: string
      entry?: WorkspaceTaskEntry
      displayLabel?: string
    }[]
    expect(leaves[0]?.entry?.label).toBe('a-b-c')
    expect(leaves[0]?.displayLabel).toBeUndefined() // 不剥前缀
    const leafItem = provider.getTreeItem(leaves[0] as never)
    expect(leafItem.label).toBe('a-b-c')
    provider.dispose()
  })

  it('groupWithSeparator=false → 全部平铺叶子（继承分组开关）', async () => {
    __setConfig('extStarter', 'taskGroupWithSeparator', false)
    const build = makeTask({ name: 'common-build', folder: root })
    setWorkspace([root], [build])
    const { provider } = makeHarness()
    await provider.refresh()
    const children = await fileChildren(provider, await roots(provider))
    expect(children).toHaveLength(1)
    expect(children[0]?.kind).toBe('task')
    expect(children[0]?.entry?.label).toBe('common-build')
    provider.dispose()
  })

  it('自定义分隔符（/）：a/b/c 默认拆成 a → b → 叶子 c（继承 groupSeparator）', async () => {
    __setConfig('extStarter', 'taskGroupSeparator', '/')
    const task = makeTask({ name: 'a/b/c', folder: root })
    setWorkspace([root], [task])
    const { provider } = makeHarness()
    await provider.refresh()
    const children = await fileChildren(provider, await roots(provider))
    const folderA = children.find((node) => node.kind === 'taskFolder' && node.name === 'a')!
    const levelB = (await provider.getChildren(folderA as never)) as never as {
      kind: string
      name?: string
      path?: string
    }[]
    expect(levelB[0]).toMatchObject({ kind: 'taskFolder', name: 'b', path: 'a/b' })
    const leaves = (await provider.getChildren(levelB[0] as never)) as never as {
      displayLabel?: string
    }[]
    expect(leaves[0]?.displayLabel).toBe('c')
    provider.dispose()
  })

  it('任务名与虚拟文件夹同名 → 并入文件夹（同名任务显示全名）；文件夹先于叶子', async () => {
    const build = makeTask({ name: 'common-build', folder: root })
    const common = makeTask({ name: 'common', folder: root })
    const bSecond = makeTask({ name: 'common-second', folder: root })
    const other = makeTask({ name: 'alpha', folder: root })
    setWorkspace([root], [build, common, bSecond, other])
    const { provider } = makeHarness()
    await provider.refresh()
    const children = await fileChildren(provider, await roots(provider))

    expect(children[0]?.kind).toBe('taskFolder')
    expect(children[0]?.name).toBe('common')
    expect(children[0]?.count).toBe(3) // common（并入）+ build + second
    const inFolder = (await provider.getChildren(children[0] as never)) as never as {
      kind: string
      entry?: WorkspaceTaskEntry
      displayLabel?: string
    }[]
    expect(inFolder.map((node) => node.entry?.label)).toEqual([
      'common', // 同名任务并入（剥前缀无剩余 → 保完整名）
      'common-build',
      'common-second',
    ])
    expect(inFolder[0]?.displayLabel).toBeUndefined() // 剥前缀无剩余 → 回退完整名（显示即 common）
    expect(inFolder[1]?.displayLabel).toBe('build') // 短名
    // 文件夹之后的叶子
    const leaf = children.find((node) => node.kind === 'task')
    expect(leaf?.entry?.label).toBe('alpha')
    provider.dispose()
  })

  it('空段忽略：-x 与 x- 等价成叶子', async () => {
    const leading = makeTask({ name: '-lead', folder: root })
    const trailing = makeTask({ name: 'trail-', folder: root })
    setWorkspace([root], [leading, trailing])
    const { provider } = makeHarness()
    await provider.refresh()
    const children = await fileChildren(provider, await roots(provider))
    expect(children.every((node) => node.kind === 'task')).toBe(true)
    expect(children.map((node) => node.entry?.label)).toEqual(['-lead', 'trail-'])
    provider.dispose()
  })

  it('最近运行：展示条数可配（taskNumLastTasks）+ 运行中置顶', async () => {
    __setConfig('extStarter', 'taskNumLastTasks', 2)
    const a = makeTask({ name: 'rec-a', folder: root })
    const b = makeTask({ name: 'rec-b', folder: root })
    const c = makeTask({ name: 'rec-c', folder: root })
    setWorkspace([root], [a, b, c])
    const { provider, usage } = makeHarness()
    await provider.refresh()
    usage.recordRun({ scopeUri: String(root.uri), source: 'Workspace', name: 'rec-a' }, 100)
    usage.recordRun({ scopeUri: String(root.uri), source: 'Workspace', name: 'rec-b' }, 200)
    usage.recordRun({ scopeUri: String(root.uri), source: 'Workspace', name: 'rec-c' }, 300)

    // 运行中：rec-b 开始执行（真实事件流：start 事件 + 100ms 去抖）→ 置顶
    const execution = new FakeTaskExecution(b as unknown as Task)
    __setTaskExecutions([execution])
    __fireTaskStart(execution)
    await new Promise((resolve) => setTimeout(resolve, 150))
    const groups = await roots(provider)
    const recent = (
      groups[0] as unknown as { children: { kind: string; entry?: WorkspaceTaskEntry }[] }
    ).children
    expect(recent).toHaveLength(2) // taskNumLastTasks=2
    expect(recent[0]?.entry?.label).toBe('rec-b') // 运行中置顶（覆盖时间序）
    expect(recent[1]?.entry?.label).toBe('rec-c') // 其余按 lastRunAt 倒序
    provider.dispose()
  })

  it('taskExpanded 设置：favorites=false → 收藏组默认折叠', async () => {
    __setConfig('extStarter', 'taskExpanded', { recent: true, favorites: false })
    setWorkspace([root], [])
    const { provider } = makeHarness()
    const groups = await roots(provider)
    expect(provider.getTreeItem(groups[0] as never).collapsibleState).toBe(
      vscode.TreeItemCollapsibleState.Expanded
    )
    expect(provider.getTreeItem(groups[1] as never).collapsibleState).toBe(
      vscode.TreeItemCollapsibleState.Collapsed
    )
    expect(provider.getTreeItem(groups[2] as never).collapsibleState).toBe(
      vscode.TreeItemCollapsibleState.Expanded
    )
    provider.dispose()
  })
})

describe('TaskExplorerTreeProvider（图标显示）', () => {
  it('图标优先级：运行转圈 > 任务分组 > 任务类型 > terminal 兜底', async () => {
    const build = makeTask({ name: 'b', folder: root, group: vscode.TaskGroup.Build })
    const test = makeTask({ name: 't', folder: root, group: vscode.TaskGroup.Test })
    const shell = makeTask({ name: 's', folder: root })
    const proc = makeTask({ name: 'p', folder: root, definitionType: 'process' })
    const npm = makeTask({ name: 'n', folder: root, definitionType: 'npm' })
    const custom = makeTask({ name: 'c', folder: root, definitionType: 'gulp' })
    setWorkspace([root], [build, test, shell, proc, npm, custom])
    const { provider } = makeHarness()
    await provider.refresh()
    const groups = await roots(provider)
    const fileNode = (groups[2] as unknown as { children: { kind: string }[] }).children[0]
    const nodes = (await provider.getChildren(fileNode as never)) as unknown as {
      entry: WorkspaceTaskEntry
    }[]
    const iconOf = (label: string): string =>
      (
        provider.getTreeItem(nodes.find((n) => n.entry.label === label) as never) as unknown as {
          iconPath: vscode.ThemeIcon
        }
      ).iconPath.id

    expect(iconOf('b')).toBe('tools') // 分组优先于类型
    expect(iconOf('t')).toBe('beaker')
    expect(iconOf('s')).toBe('terminal') // shell 类型
    expect(iconOf('p')).toBe('gear') // process 类型
    expect(iconOf('n')).toBe('package') // npm 类型
    expect(iconOf('c')).toBe('terminal') // 未知 contributed 类型兜底

    // 运行态转圈优先于一切
    const execution = new FakeTaskExecution(nodes[0]!.entry.task as unknown as Task)
    __setTaskExecutions([execution])
    expect(iconOf('b')).toBe('sync~spin')
    provider.dispose()
  })
})

describe('TaskExplorerTreeProvider（tooltip 与 info 渲染）', () => {
  it('tooltip 三种执行形态与可选字段（process / command+args / 复合 / detail / isBackground）', async () => {
    const taskWithProcess = makeTask({ name: 'proc', folder: root })
    taskWithProcess.execution = {
      process: 'python',
      args: ['-u', 'x.py'],
      options: { cwd: '${workspaceRoot}/ci' },
    } as never
    const taskShellArgs = makeTask({ name: 'shellargs', folder: root })
    taskShellArgs.execution = {
      command: { value: 'npm' },
      args: ['run', 'compile'],
      options: {},
    } as never
    const taskDetail = makeTask({ name: 'detail', folder: root })
    taskDetail.detail = '编译全部包'
    taskDetail.isBackground = true
    const composite = makeTask({ name: 'composite', folder: root }) // 无 execution

    setWorkspace([root], [taskWithProcess, taskShellArgs, taskDetail, composite])
    const { provider } = makeHarness()
    await provider.refresh()
    const groups = await roots(provider)
    const fileNode = (groups[2] as unknown as { children: { kind: string }[] }).children[0]
    const nodes = (await provider.getChildren(fileNode as never)) as unknown as {
      entry: WorkspaceTaskEntry
    }[]
    const tooltipOf = (label: string): string =>
      String(
        (
          provider.getTreeItem(nodes.find((n) => n.entry.label === label) as never) as unknown as {
            tooltip: vscode.MarkdownString
          }
        ).tooltip.value
      )

    const procTooltip = tooltipOf('proc')
    expect(procTooltip).toContain('命令：`python -u x.py`')
    expect(procTooltip).toContain('工作目录：`${workspaceRoot}/ci`')
    expect(tooltipOf('shellargs')).toContain('命令：`npm run compile`')
    const detailTooltip = tooltipOf('detail')
    expect(detailTooltip).toContain('详情：编译全部包')
    expect(detailTooltip).toContain('后台任务：是')
    expect(tooltipOf('composite')).toContain('命令：`复合任务（无直接命令）`')
    provider.dispose()
  })

  it('info 节点渲染（含/不含 tooltip）；task/info 为叶子节点', async () => {
    setWorkspace([root], [])
    const { provider } = makeHarness()
    const groups = await roots(provider)
    const emptyInfo = groups[0]?.children[0] as unknown as {
      kind: string
      text: string
      tooltip?: string
    }
    const infoItem = provider.getTreeItem(emptyInfo as never)
    expect(infoItem.label).toBe('暂无最近运行的任务')
    expect(infoItem.tooltip).toBe('运行过的任务会出现在这里')
    expect((infoItem.iconPath as vscode.ThemeIcon).id).toBe('info')

    const noTooltipInfo = groups[2]?.children[0] as unknown as { kind: string; tooltip?: string }
    expect(provider.getTreeItem(noTooltipInfo as never).tooltip).toBeUndefined()
    expect(await provider.getChildren(emptyInfo as never)).toEqual([])
    provider.dispose()
  })
})

describe('TaskExplorerTreeProvider（工作区任务组）', () => {
  it('⑥ 单根：工作区任务 → tasks.json → 任务', async () => {
    const build = makeTask({ name: 'build', folder: root, group: vscode.TaskGroup.Build })
    const test = makeTask({ name: 'test', folder: root, group: vscode.TaskGroup.Test })
    setWorkspace([root], [build, test])
    const { provider } = makeHarness()
    await provider.refresh()
    const groups = await roots(provider)
    const tasksGroup = groups[2] as unknown as { children: { kind: string }[] }
    expect(tasksGroup.children).toHaveLength(1)
    const fileNode = tasksGroup.children[0] as unknown as {
      kind: string
      folder: { uri: { fsPath: string } }
      entries: unknown[]
    }
    expect(fileNode.kind).toBe('file')
    const fileItem = provider.getTreeItem(fileNode as never)
    expect(fileItem.label).toBe('tasks.json')
    expect(fileItem.description).toBe('2 个任务')
    expect(fileItem.contextValue).toBe('tasksFile')

    const taskNodes = (await provider.getChildren(fileNode as never)) as unknown as {
      entry: WorkspaceTaskEntry
    }[]
    expect(taskNodes.map((node) => node.entry.label)).toEqual(['build', 'test'])
    const buildItem = provider.getTreeItem(taskNodes[0] as never)
    expect(buildItem.label).toBe('build')
    expect(buildItem.description).toBe('构建')
    expect(buildItem.contextValue).toBe('workspaceTask')
    const testItem = provider.getTreeItem(taskNodes[1] as never)
    expect(testItem.description).toBe('测试')
    expect((testItem.iconPath as vscode.ThemeIcon).id).toBe('beaker')
    expect((buildItem.iconPath as vscode.ThemeIcon).id).toBe('tools')
    provider.dispose()
  })

  it('⑦ 多根：文件夹 → tasks.json → 任务（无任务文件夹不显示，按 workspaceFolders 顺序）', async () => {
    const first = makeFolder('first', '/repo/first')
    const second = makeFolder('second', '/repo/second', 1)
    const empty = makeFolder('empty', '/repo/empty', 2)
    const taskInSecond = makeTask({ name: 's', folder: second })
    const taskInFirst = makeTask({ name: 'f', folder: first })
    setWorkspace([first, second, empty], [taskInFirst, taskInSecond])
    const { provider } = makeHarness()
    await provider.refresh()
    const groups = await roots(provider)
    const folderNodes = (groups[2] as unknown as { children: { kind: string; folder: unknown }[] })
      .children
    expect(folderNodes.map((node) => node.folder)).toEqual([first, second])

    const fileChildren = (await provider.getChildren(folderNodes[0] as never)) as unknown as {
      kind: string
    }[]
    expect(fileChildren[0]?.kind).toBe('file')
    const folderItem = provider.getTreeItem(folderNodes[0] as never)
    expect(folderItem.contextValue).toBe('taskExplorerFolder')
    expect(folderItem.collapsibleState).toBe(vscode.TreeItemCollapsibleState.Collapsed)
    expect(folderItem.command?.command).toBe('extStarter.openTasksJson')
    expect(folderItem.command?.arguments?.[0]).toBe(first)
    provider.dispose()
  })

  it('⑧⑨ 四种 contextValue 组合与运行态图标（三处同 key 一致）', async () => {
    const build = makeTask({
      name: 'build',
      folder: root,
      execution: makeShellExecution('echo hi', '${workspaceFolder}'),
    })
    setWorkspace([root], [build])
    const { provider, usage, status } = makeHarness()
    await provider.refresh()
    const groups = await roots(provider)
    const fileNode = (groups[2] as unknown as { children: { kind: string }[] }).children[0]
    const taskNodes = (await provider.getChildren(fileNode as never)) as unknown as {
      entry: WorkspaceTaskEntry
    }[]
    const key = taskNodes[0]!.entry.key
    const itemOf = (): { contextValue?: string; iconPath?: unknown; tooltip?: unknown } =>
      provider.getTreeItem(taskNodes[0] as never) as never

    expect(itemOf().contextValue).toBe('workspaceTask')

    usage.addFavorite({ scopeUri: String(root.uri), source: 'Workspace', name: 'build' })
    expect(itemOf().contextValue).toBe('workspaceTaskFavorite')
    // 收藏组中的同 key 节点状态一致
    const favoritesGroup = (await roots(provider))[1] as unknown as { children: unknown[] }
    const favoriteItem = provider.getTreeItem(favoritesGroup.children[0] as never)
    expect(favoriteItem.contextValue).toBe('workspaceTaskFavorite')

    const execution = new FakeTaskExecution(taskNodes[0]!.entry.task as unknown as Task)
    __setTaskExecutions([execution])
    expect(status.isRunning(key)).toBe(true)
    expect(itemOf().contextValue).toBe('workspaceTaskRunningFavorite')
    expect((itemOf().iconPath as vscode.ThemeIcon).id).toBe('sync~spin')
    const tooltip = itemOf().tooltip as vscode.MarkdownString
    expect(String(tooltip.value)).toContain('状态：运行中、已收藏')
    expect(String(tooltip.value)).toContain('工作目录：`${workspaceFolder}`')
    expect(String(tooltip.value)).toContain('依赖：由 VS Code 任务引擎自动编排')

    // 最近运行组中的同 key 节点也是运行态
    usage.recordRun({ scopeUri: String(root.uri), source: 'Workspace', name: 'build' })
    const recentGroup = (await roots(provider))[0] as unknown as { children: unknown[] }
    const recentItem = provider.getTreeItem(recentGroup.children[0] as never)
    expect(recentItem.contextValue).toBe('workspaceTaskRunningFavorite')
    provider.dispose()
  })

  it('⑫ 任务 command 参数为原始 Task；file/folder 的 openTasksJson 参数为 folder', async () => {
    const build = makeTask({ name: 'build', folder: root })
    setWorkspace([root], [build])
    const { provider } = makeHarness()
    await provider.refresh()
    const groups = await roots(provider)
    const fileNode = (groups[2] as unknown as { children: { kind: string }[] }).children[0]
    const fileItem = provider.getTreeItem(fileNode as never)
    expect(fileItem.command?.arguments?.[0]).toBe(root)
    const taskNode = (
      (await provider.getChildren(fileNode as never)) as unknown as { entry: WorkspaceTaskEntry }[]
    )[0]!
    const taskItem = provider.getTreeItem(taskNode as never)
    expect(taskItem.command?.command).toBe('extStarter.runWorkspaceTask')
    expect(taskItem.command?.arguments?.[0]).toBe(taskNode.entry.task)
    expect(taskItem.id).toBe(`task:${taskNode.entry.key}`)
    provider.dispose()
  })

  it('⑪ 加载失败保留旧数据 + error info（三组均不受影响）', async () => {
    const build = makeTask({ name: 'build', folder: root })
    setWorkspace([root], [build])
    const { provider } = makeHarness()
    await provider.refresh()

    __stubs.fetchTasksError = new Error('host offline')
    await provider.refresh()
    const groups = await roots(provider)
    const tasksChildren = (groups[2] as unknown as { children: { kind: string; text?: string }[] })
      .children
    expect(tasksChildren[0]).toMatchObject({
      kind: 'info',
      text: '任务加载失败：host offline',
      icon: 'error',
    })
    expect(tasksChildren).toHaveLength(2) // 错误 info + 旧数据 file 节点
    expect(tasksChildren[1]?.kind).toBe('file')
    // 恢复后自动清除错误
    __stubs.fetchTasksError = undefined
    await provider.refresh()
    const recovered = (await roots(provider))[2] as unknown as { children: { kind: string }[] }
    expect(recovered.children).toHaveLength(1)
    provider.dispose()
  })

  it('⑬ usage/status 变化只 fire 不重新 fetchTasks；⑭ dispose 幂等', async () => {
    const build = makeTask({ name: 'build', folder: root })
    setWorkspace([root], [build])
    const { provider, usage } = makeHarness()
    await provider.refresh()
    const fetchCalls = (): number => __stubs.recorded.filter((e) => e.kind === 'fetchTasks').length
    expect(fetchCalls()).toBe(1)

    let fires = 0
    provider.onDidChangeTreeData(() => (fires += 1))
    usage.addFavorite({ scopeUri: String(root.uri), source: 'Workspace', name: 'build' })
    expect(fires).toBe(1)
    expect(fetchCalls()).toBe(1)

    provider.dispose()
    provider.dispose() // 幂等：不抛错
    expect(() =>
      usage.addFavorite({ scopeUri: 'file:///x', source: 'Workspace', name: 'y' })
    ).not.toThrow()
  })
})

describe('配置变更监听（v5.1.1 P3-16：显式键枚举；v5.1.5 就地重建）', () => {
  type ConfigChangeEvent = { affectsConfiguration(section: string): boolean }
  const asListener = (fn: (event: ConfigChangeEvent) => unknown) =>
    fn as unknown as (event: ConfigChangeEvent) => void

  /** 在 harness 创建前布防（spy 只记录布防之后的调用）。 */
  function armConfigSpy(): void {
    vi.spyOn(vscode.workspace, 'onDidChangeConfiguration')
  }

  /** 取 provider 注册的配置变更监听（每个 harness 恰好注册一个；须先 armConfigSpy）。 */
  function configListener(): (event: ConfigChangeEvent) => void {
    const spy = vscode.workspace.onDidChangeConfiguration as unknown as ReturnType<typeof vi.fn>
    return asListener(spy.mock.calls.at(-1)![0])
  }

  const affects = (section: string): ConfigChangeEvent => ({
    affectsConfiguration: (candidate) => candidate === section,
  })

  it('任务树相关配置键变更 → 就地重建（不重新 fetchTasks）并整树刷新', async () => {
    const deep = makeTask({ name: 'a-b-c', folder: root })
    setWorkspace([root], [deep])
    armConfigSpy()
    const { provider } = makeHarness()
    await provider.refresh()
    const fetchCalls = (): number =>
      __stubs.recorded.filter((event) => event.kind === 'fetchTasks').length
    /** 取当前 file 节点（模型换代后是新对象，每次重新取）。 */
    const currentFileNode = async (): Promise<TaskExplorerNode> =>
      (await roots(provider))[2]!.children[0] as unknown as TaskExplorerNode
    const before = await provider.getChildren(await currentFileNode())
    expect(before[0]).toMatchObject({ kind: 'taskFolder', name: 'a' })

    const fires: TreeFire[] = []
    provider.onDidChangeTreeData((element) => fires.push(element as TreeFire))
    __setConfig('extStarter', 'taskGroupMaxLevel', 1)
    configListener()(affects('extStarter.taskGroupMaxLevel'))

    expect(fetchCalls()).toBe(1) // 展示设置只重建，不重新拉取任务
    expect(fires).toEqual([undefined]) // 节点整体换代 → 整树刷新
    const folderA = (await provider.getChildren(await currentFileNode()))[0]
    const leaves = (await provider.getChildren(folderA)) as never as { displayLabel?: string }[]
    expect(leaves[0]?.displayLabel).toBe('b-c') // 新设置即时生效
    provider.dispose()
  })

  it('无关配置键变更 → 不重建、不刷新、不拉取', async () => {
    setWorkspace([root], [makeTask({ name: 'build', folder: root })])
    armConfigSpy()
    const { provider } = makeHarness()
    await provider.refresh()
    const fires: TreeFire[] = []
    provider.onDidChangeTreeData((element) => fires.push(element as TreeFire))
    const listener = configListener()
    const fetchBefore = __stubs.recorded.filter((event) => event.kind === 'fetchTasks').length

    listener(affects('extStarter.quickCommandReuseTerminal'))
    listener(affects('editor.fontSize'))
    expect(fires).toHaveLength(0)
    expect(__stubs.recorded.filter((event) => event.kind === 'fetchTasks').length).toBe(fetchBefore)
    provider.dispose()
  })
})

describe('TaskExplorerTreeProvider（首屏骨架与加载时序，v5.1.5）', () => {
  /** 可控的 fetchTasks：由用例决定何时返回（模拟慢宿主）。 */
  function deferredTasks(): { promise: Promise<Task[]>; resolve: (tasks: Task[]) => void } {
    let resolve!: (tasks: Task[]) => void
    const promise = new Promise<Task[]>((done) => {
      resolve = done
    })
    return { promise, resolve }
  }

  function stubSlowFetch(): ReturnType<typeof deferredTasks> {
    const pending = deferredTasks()
    vi.spyOn(vscode.tasks, 'fetchTasks').mockImplementation((() => pending.promise) as never)
    return pending
  }

  function capture(provider: TaskExplorerTreeProvider): TreeFire[] {
    const fires: TreeFire[] = []
    provider.onDidChangeTreeData((element) => fires.push(element as TreeFire))
    return fires
  }

  it('fetchTasks 在首屏等待上限内完成：直接出完整内容，不闪骨架、不多发一次刷新', async () => {
    const build = makeTask({ name: 'build', folder: root })
    setWorkspace([root], [build])
    const { provider } = makeHarness()
    const fires = capture(provider)

    const groups = await roots(provider)
    expect(fires).toHaveLength(0) // getChildren 自己带回了最新内容
    expect(groups[2]?.children[0]).toMatchObject({ kind: 'file' })
    expect(provider.getTreeItem(groups[0] as never).description).toBe('0 条')
    provider.dispose()
  })

  it('fetchTasks 超过首屏等待上限：先交出三组骨架，加载完成后再整树刷新', async () => {
    vi.useFakeTimers()
    const build = makeTask({ name: 'build', folder: root })
    setWorkspace([root], [build])
    const pending = stubSlowFetch()
    const { provider } = makeHarness()
    const fires = capture(provider)

    const firstPaint = roots(provider)
    await vi.advanceTimersByTimeAsync(FIRST_PAINT_WAIT_MS - 1)
    // 上限之内：仍在不出内容地等待（视图标题栏自带进度条）
    expect(fires).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(1)
    const skeleton = await firstPaint

    const loading = { kind: 'info', text: '正在加载任务…', icon: 'sync~spin' }
    expect(skeleton.map((node) => node.group)).toEqual(['recent', 'favorites', 'tasks'])
    for (const group of skeleton) {
      expect(group.children).toEqual([loading])
    }
    // 骨架的分组行与加载后同形：同标签 / 同图标 / 同展开态，只是暂不显示条数
    const items = skeleton.map((node) => provider.getTreeItem(node as never))
    expect(items.map((item) => item.label)).toEqual(['最近运行', '收藏', '工作区任务'])
    expect(items.map((item) => (item.iconPath as vscode.ThemeIcon).id)).toEqual([
      'history',
      'star-full',
      'list-tree',
    ])
    expect(
      items.map((item) => item.collapsibleState === vscode.TreeItemCollapsibleState.Expanded)
    ).toEqual([true, true, true])
    expect(items.every((item) => item.description === undefined)).toBe(true)
    expect(fires).toHaveLength(0) // 骨架期间无刷新通知

    pending.resolve([build])
    await vi.advanceTimersByTimeAsync(0)
    expect(fires).toEqual([undefined]) // 首次加载完成 → 整树刷新

    const loaded = await roots(provider)
    expect(loaded[0]?.children[0]).toMatchObject({ kind: 'info', text: '暂无最近运行的任务' })
    expect(loaded[2]?.children[0]).toMatchObject({ kind: 'file' })
    expect(provider.getTreeItem(loaded[2] as never).description).toBe('1 个')
    provider.dispose()
  })

  it('视图尚未请求过根节点时的加载（watcher / 工作区变化触发）不发刷新通知', async () => {
    const pending = stubSlowFetch()
    setWorkspace([root], [])
    const { provider } = makeHarness()
    const fires = capture(provider)

    const load = provider.refresh()
    pending.resolve([])
    await load
    expect(fires).toHaveLength(0) // 没有视图内容需要刷新；首次 getChildren 直接读到结果

    const groups = await roots(provider)
    expect(groups[2]?.children[0]).toMatchObject({ kind: 'info' })
    expect(fires).toHaveLength(0) // 首屏直接拿到已加载内容
    provider.dispose()
  })

  it('在途加载期间到达的刷新请求不被吞：在途结束后补刷一次', async () => {
    const pending = stubSlowFetch()
    setWorkspace([root], [])
    const { provider } = makeHarness()
    const fetchSpy = vscode.tasks.fetchTasks as unknown as ReturnType<typeof vi.fn>

    const first = provider.refresh()
    const second = provider.refresh() // 加载中改了 tasks.json → watcher 触发的刷新
    expect(fetchSpy).toHaveBeenCalledTimes(1) // 不并发叠加
    let secondSettled = false
    void second.then(() => {
      secondSettled = true
    })

    pending.resolve([])
    await first
    expect(fetchSpy).toHaveBeenCalledTimes(2) // 在途结束后补刷
    expect(secondSettled).toBe(true) // 在途期间发起的调用方等到补刷完成才落定

    // 落定后不再残留补刷
    const third = provider.refresh()
    expect(fetchSpy).toHaveBeenCalledTimes(3)
    await third
    provider.dispose()
  })

  it('视图首屏等待时已有加载在途：只跟随，不额外触发补刷', async () => {
    vi.useFakeTimers()
    const pending = stubSlowFetch()
    setWorkspace([root], [])
    const { provider } = makeHarness()
    const fetchSpy = vscode.tasks.fetchTasks as unknown as ReturnType<typeof vi.fn>

    const load = provider.refresh() // 如激活后 watcher 先一步触发
    const paint = roots(provider) // 视图随后请求根节点
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchSpy).toHaveBeenCalledTimes(1)

    pending.resolve([])
    await vi.advanceTimersByTimeAsync(0)
    await Promise.all([load, paint])
    expect(fetchSpy).toHaveBeenCalledTimes(1) // 首屏只跟随在途加载
    provider.dispose()
  })

  it('dispose 后不再发刷新通知（在途加载晚落定）', async () => {
    vi.useFakeTimers()
    const pending = stubSlowFetch()
    setWorkspace([root], [])
    const { provider } = makeHarness()
    const fires = capture(provider)
    const paint = roots(provider)
    await vi.advanceTimersByTimeAsync(FIRST_PAINT_WAIT_MS)
    const groups = await paint // 骨架已交给视图
    expect(groups[0]?.children[0]).toMatchObject({ kind: 'info', icon: 'sync~spin' })

    provider.dispose()
    pending.resolve([])
    await vi.advanceTimersByTimeAsync(0)
    expect(fires).toHaveLength(0)
  })
})

describe('TaskExplorerTreeProvider（差分定向刷新，v5.1.5）', () => {
  function capture(provider: TaskExplorerTreeProvider): TreeFire[] {
    const fires: TreeFire[] = []
    provider.onDidChangeTreeData((element) => fires.push(element as TreeFire))
    return fires
  }

  const ref = (name: string) => ({ scopeUri: String(root.uri), source: 'Workspace', name })

  it('运行任务：最近运行列表变化 → 只刷新「最近运行」分组', async () => {
    const build = makeTask({ name: 'build', folder: root })
    setWorkspace([root], [build])
    const { provider, usage } = makeHarness()
    await provider.refresh()
    const groups = await roots(provider)
    const fires = capture(provider)

    usage.recordRun(ref('build'))
    expect(fires).toHaveLength(1)
    expect(fires[0]).toBe(groups[0]) // 同一对象：分组节点持有固定实例
    expect(groups[2]?.children).toHaveLength(1) // 工作区任务结构未被重建
    provider.dispose()
  })

  it('收藏任务：刷新「收藏」分组 + 该任务在工作区树中的节点（同一对象），不动其余', async () => {
    const build = makeTask({ name: 'build', folder: root })
    const test = makeTask({ name: 'test', folder: root })
    setWorkspace([root], [build, test])
    const { provider, usage } = makeHarness()
    await provider.refresh()
    const groups = await roots(provider)
    const taskNodes = (await provider.getChildren(groups[2]?.children[0] as never)) as never as {
      entry: WorkspaceTaskEntry
    }[]
    const fires = capture(provider)

    usage.addFavorite(ref('build'))
    expect(fires).toHaveLength(1)
    const payload = fires[0] as TaskExplorerNode[]
    expect(payload).toContain(groups[1]) // 收藏列表变化
    expect(payload).toContain(taskNodes[0]) // 工作区树里的 build 行（行内星标按钮随 when 切换）
    expect(payload).not.toContain(groups[0])
    expect(payload).not.toContain(groups[2])
    expect(payload).not.toContain(taskNodes[1])
    provider.dispose()
  })

  it('运行态变化且列表顺序不变：只刷新该任务的节点，不刷新任何分组', async () => {
    const build = makeTask({ name: 'build', folder: root })
    const test = makeTask({ name: 'test', folder: root })
    setWorkspace([root], [build, test])
    const { provider } = makeHarness()
    await provider.refresh()
    const groups = await roots(provider)
    const taskNodes = (await provider.getChildren(groups[2]?.children[0] as never)) as never as {
      entry: WorkspaceTaskEntry
    }[]
    const fires = capture(provider)

    const execution = new FakeTaskExecution(test)
    __setTaskExecutions([execution])
    __fireTaskStart(execution)
    await new Promise((resolve) => setTimeout(resolve, 150)) // status 100ms 去抖

    expect(fires).toHaveLength(1)
    expect(fires[0]).toBe(taskNodes[1]) // 单个目标按节点本身通知：只有 test 行换成转圈
    const item = provider.getTreeItem(taskNodes[1] as never)
    expect(item.contextValue).toBe('workspaceTaskRunning')
    expect((item.iconPath as vscode.ThemeIcon).id).toBe('sync~spin')

    __setTaskExecutions([])
    __fireTaskEnd(execution)
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(fires).toHaveLength(2)
    expect(fires[1]).toBe(taskNodes[1]) // 停止后同样只刷新这一行
    provider.dispose()
  })

  it('与本树无关的任务执行（其他来源）不产生任何刷新', async () => {
    setWorkspace([root], [makeTask({ name: 'build', folder: root })])
    const { provider } = makeHarness()
    await provider.refresh()
    const fires = capture(provider)

    __fireTaskStart(new FakeTaskExecution(makeTask({ name: 'lint', folder: root, source: 'npm' })))
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(fires).toHaveLength(0)
    provider.dispose()
  })

  it('任务同时在最近运行中：运行态变化伴随置顶排序 → 分组与节点合并为一次通知', async () => {
    const build = makeTask({ name: 'build', folder: root })
    const test = makeTask({ name: 'test', folder: root })
    setWorkspace([root], [build, test])
    const { provider, usage } = makeHarness()
    await provider.refresh()
    usage.recordRun(ref('build'), 100)
    usage.recordRun(ref('test'), 200)
    const groups = await roots(provider)
    const taskNodes = (await provider.getChildren(groups[2]?.children[0] as never)) as never as {
      entry: WorkspaceTaskEntry
    }[]
    const fires = capture(provider)

    const execution = new FakeTaskExecution(build)
    __setTaskExecutions([execution])
    __fireTaskStart(execution)
    await new Promise((resolve) => setTimeout(resolve, 150))

    expect(fires).toHaveLength(1)
    const payload = fires[0] as TaskExplorerNode[]
    expect(payload).toContain(groups[0]) // 最近运行置顶 → 列表顺序变化
    expect(payload).toContain(taskNodes[0])
    expect(payload).not.toContain(taskNodes[1])
    provider.dispose()
  })

  it('虚拟文件夹树按模型缓存：重复展开 / 状态变化后返回同一数组（不重建）', async () => {
    const tasks = [
      makeTask({ name: 'common-build', folder: root }),
      makeTask({ name: 'common-test', folder: root }),
    ]
    setWorkspace([root], tasks)
    const { provider, usage } = makeHarness()
    await provider.refresh()
    const fileNode = (await roots(provider))[2]?.children[0] as never
    const first = await provider.getChildren(fileNode)
    const folderNode = first[0] as never
    const leavesFirst = await provider.getChildren(folderNode)

    usage.recordRun(ref('common-build'))
    expect(await provider.getChildren(fileNode)).toBe(first)
    expect(await provider.getChildren(folderNode)).toBe(leavesFirst)

    // 模型换代（重新加载）后才是新节点对象
    await provider.refresh()
    expect(await provider.getChildren(fileNode)).not.toBe(first)
    provider.dispose()
  })
})

describe('TaskExplorerTreeProvider（加载加固，v5.2.0）', () => {
  function deferredTasks(): { promise: Promise<Task[]>; resolve: (tasks: Task[]) => void } {
    let resolve!: (tasks: Task[]) => void
    const promise = new Promise<Task[]>((done) => {
      resolve = done
    })
    return { promise, resolve }
  }

  function stubSlowFetch(): ReturnType<typeof deferredTasks> {
    const pending = deferredTasks()
    vi.spyOn(vscode.tasks, 'fetchTasks').mockImplementation((() => pending.promise) as never)
    return pending
  }

  it('在途收尾间隙到达的刷新请求不被吞（循环退出后、inflight 清空前）', async () => {
    setWorkspace([root], [makeTask({ name: 'build', folder: root })])
    const { provider } = makeHarness()
    await roots(provider) // 首屏加载完成：此后加载结束会 fire 整树刷新
    const fetchSpy = vi.spyOn(vscode.tasks, 'fetchTasks')

    let late: Promise<void> | undefined
    provider.onDidChangeTreeData(() => {
      // 两层微任务：落在 drainRefresh 的 while 检查之后、inflight 清空之前
      late ??= Promise.resolve()
        .then(() => undefined)
        .then(() => provider.refresh())
    })

    await provider.refresh()
    await late
    expect(fetchSpy).toHaveBeenCalledTimes(2) // 收尾间隙的请求必须触发一次补刷
    provider.dispose()
  })

  it('fetchTasks 超过加载超时上限：置错误态、保留上次结果、晚到结果不覆盖', async () => {
    vi.useFakeTimers()
    const build = makeTask({ name: 'build', folder: root })
    const test = makeTask({ name: 'test', folder: root })
    setWorkspace([root], [build])
    const { provider } = makeHarness()
    await provider.refresh() // 上次成功结果

    const pending = stubSlowFetch()
    const load = provider.refresh()
    await vi.advanceTimersByTimeAsync(LOAD_TIMEOUT_MS)
    await load

    const groups = await roots(provider)
    expect(groups[2]?.children[0]).toMatchObject({ kind: 'info', icon: 'error' })
    expect(groups[2]?.children[1]).toMatchObject({ kind: 'file' }) // 上次结果仍在
    expect(__stubs.outputLines.join('\n')).toContain('超时')

    pending.resolve([test]) // 被放弃的加载晚到：不得覆盖当前模型
    await vi.advanceTimersByTimeAsync(0)
    const after = await roots(provider)
    const fileNode = after[2]?.children[1] as unknown as { entries: WorkspaceTaskEntry[] }
    expect(fileNode.entries.map((entry) => entry.label)).toEqual(['build'])
    provider.dispose()
  })

  it('并发首屏请求：后发起者不被先完成者清掉计时器（不会永久挂起）', async () => {
    vi.useFakeTimers()
    stubSlowFetch() // 全程不 resolve：只有首屏等待上限能把两组 getChildren 放行
    setWorkspace([root], [])
    const { provider } = makeHarness()

    const first = roots(provider)
    await vi.advanceTimersByTimeAsync(50)
    let secondSettled = false
    const second = roots(provider).then((nodes) => {
      secondSettled = true
      return nodes
    })

    await vi.advanceTimersByTimeAsync(FIRST_PAINT_WAIT_MS + 50)
    expect(await first).toHaveLength(3)
    expect(secondSettled).toBe(true)
    await second
    provider.dispose()
  })

  it('加载埋点：记录触发源 / 条目数 / 结果并写日志', async () => {
    setWorkspace([root], [makeTask({ name: 'build', folder: root })])
    const { provider } = makeHarness()

    await provider.refresh('watcher')
    const [record] = provider.recentLoads()
    expect(record).toMatchObject({ trigger: 'watcher', outcome: 'ok', count: 1 })
    expect(typeof record?.durationMs).toBe('number')
    expect(__stubs.outputLines.join('\n')).toContain('[taskExplorer]')

    await provider.refresh() // 缺省触发源 = 手动
    expect(provider.recentLoads()[0]?.trigger).toBe('manual')
    provider.dispose()
  })

  it('加载失败埋点：outcome=error 且日志含原因', async () => {
    setWorkspace([root], [])
    __stubs.fetchTasksError = new Error('boom')
    const { provider } = makeHarness()

    await provider.refresh('manual')
    expect(provider.recentLoads()[0]).toMatchObject({ outcome: 'error' })
    expect(__stubs.outputLines.join('\n')).toContain('boom')
    provider.dispose()
  })
})

describe('TaskExplorerTreeProvider（渲染快照与失败态，v5.2.0）', () => {
  const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 150))

  function capture(provider: TaskExplorerTreeProvider): TreeFire[] {
    const fires: TreeFire[] = []
    provider.onDidChangeTreeData((element) => fires.push(element as TreeFire))
    return fires
  }

  async function workspaceTaskNodes(
    provider: TaskExplorerTreeProvider
  ): Promise<TaskExplorerNode[]> {
    const groups = await roots(provider)
    return (await provider.getChildren(groups[2]?.children[0] as never)) as TaskExplorerNode[]
  }

  it('getTreeItem 用运行态 / 收藏态快照渲染，不再逐节点扫描', async () => {
    setWorkspace(
      [root],
      [makeTask({ name: 'build', folder: root }), makeTask({ name: 'test', folder: root })]
    )
    const { provider, status, usage } = makeHarness()
    await provider.refresh()
    const nodes = await workspaceTaskNodes(provider)
    const runningSpy = vi.spyOn(status, 'isRunning')
    const favoriteSpy = vi.spyOn(usage, 'isFavorite')

    for (const node of nodes) {
      provider.getTreeItem(node)
    }
    expect(runningSpy).not.toHaveBeenCalled()
    expect(favoriteSpy).not.toHaveBeenCalled()
    provider.dispose()
  })

  it('任务失败：图标 error + description 与 tooltip 含退出码', async () => {
    const build = makeTask({ name: 'build', folder: root })
    setWorkspace([root], [build])
    const { provider } = makeHarness()
    await provider.refresh()
    const [node] = await workspaceTaskNodes(provider)

    __fireTaskEndProcess(new FakeTaskExecution(build), 2)
    await tick()

    const item = provider.getTreeItem(node as never)
    expect((item.iconPath as vscode.ThemeIcon).id).toBe('error')
    expect(item.description).toContain('上次失败')
    expect(item.description).toContain('2')
    expect((item.tooltip as vscode.MarkdownString).value).toContain('退出码 2')
    provider.dispose()
  })

  it('失败态翻转：只刷新该任务节点（不刷新分组）', async () => {
    const build = makeTask({ name: 'build', folder: root })
    const test = makeTask({ name: 'test', folder: root })
    setWorkspace([root], [build, test])
    const { provider } = makeHarness()
    await provider.refresh()
    const nodes = await workspaceTaskNodes(provider)
    const fires = capture(provider)

    __fireTaskEndProcess(new FakeTaskExecution(build), 1)
    await tick()

    expect(fires).toHaveLength(1)
    expect(fires[0]).toBe(nodes[0])
    provider.dispose()
  })

  it('再次启动清除失败态；进程零退出后图标与 description 恢复', async () => {
    const build = makeTask({ name: 'build', folder: root })
    setWorkspace([root], [build])
    const { provider } = makeHarness()
    await provider.refresh()
    const [node] = await workspaceTaskNodes(provider)
    const execution = new FakeTaskExecution(build)

    __fireTaskEndProcess(execution, 1)
    await tick()
    expect((provider.getTreeItem(node as never).iconPath as vscode.ThemeIcon).id).toBe('error')

    __setTaskExecutions([execution])
    __fireTaskStart(execution) // 启动即清除失败态
    await tick()
    expect((provider.getTreeItem(node as never).iconPath as vscode.ThemeIcon).id).toBe('sync~spin')

    __setTaskExecutions([])
    __fireTaskEndProcess(execution, 0)
    await tick()
    const item = provider.getTreeItem(node as never)
    expect((item.iconPath as vscode.ThemeIcon).id).toBe('terminal')
    expect(item.description).toBeUndefined()
    provider.dispose()
  })
})

describe('TaskExplorerTreeProvider（info 节点 id，v5.2.1）', () => {
  it('info 节点带稳定 id：重复渲染与重复取数都不变', async () => {
    setWorkspace([root], [])
    const { provider } = makeHarness()
    const groups = await roots(provider)
    const info = groups[0]?.children[0] as never
    const id = provider.getTreeItem(info).id
    expect(typeof id).toBe('string')
    expect(id).toBeTruthy()
    expect(provider.getTreeItem(info).id).toBe(id)
    provider.dispose()
  })

  it('同一分组内的多个 info 节点 id 互不相同', async () => {
    const memento = createMementoStub({
      'extStarter.taskExplorer.usage': { version: 2, favorites: 'broken', recent: [] },
    })
    setWorkspace([root], [])
    const { provider } = makeHarness(memento)
    const groups = await roots(provider)
    const recent = groups[0] as unknown as { children: { kind: string }[] }
    const infos = recent.children.filter((node) => node.kind === 'info')
    const ids = infos.map((node) => provider.getTreeItem(node as never).id)
    expect(ids.length).toBeGreaterThan(1)
    expect(new Set(ids).size).toBe(ids.length)
    provider.dispose()
  })
})

describe('TaskExplorerTreeProvider（单次渲染成本，v5.2.1）', () => {
  const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 150))

  async function workspaceTasks(provider: TaskExplorerTreeProvider): Promise<TaskExplorerNode[]> {
    const groups = await roots(provider)
    return (await provider.getChildren(groups[2]?.children[0] as never)) as TaskExplorerNode[]
  }

  it('任务 tooltip 按渲染状态缓存：状态未变时复用同一对象', async () => {
    const build = makeTask({ name: 'build', folder: root })
    setWorkspace([root], [build])
    const { provider } = makeHarness()
    await provider.refresh()
    const [node] = await workspaceTasks(provider)

    const first = provider.getTreeItem(node as never).tooltip
    expect(first).toBeInstanceOf(vscode.MarkdownString)
    expect(provider.getTreeItem(node as never).tooltip).toBe(first)
    provider.dispose()
  })

  it('运行态变化后 tooltip 必须重建（缓存不掩盖状态变化）', async () => {
    const build = makeTask({ name: 'build', folder: root })
    setWorkspace([root], [build])
    const { provider } = makeHarness()
    await provider.refresh()
    const [node] = await workspaceTasks(provider)
    const idle = provider.getTreeItem(node as never).tooltip

    const execution = new FakeTaskExecution(build)
    __setTaskExecutions([execution])
    __fireTaskStart(execution)
    await tick()

    const running = provider.getTreeItem(node as never).tooltip
    expect(running).not.toBe(idle)
    expect((running as vscode.MarkdownString).value).toContain('运行中')
    provider.dispose()
  })

  it('收藏态变化后 tooltip 必须重建', async () => {
    const build = makeTask({ name: 'build', folder: root })
    setWorkspace([root], [build])
    const { provider, usage } = makeHarness()
    await provider.refresh()
    const [node] = await workspaceTasks(provider)
    const before = provider.getTreeItem(node as never).tooltip

    usage.addFavorite({ scopeUri: String(root.uri), source: 'Workspace', name: 'build' })
    await tick()

    const after = provider.getTreeItem(node as never).tooltip
    expect(after).not.toBe(before)
    expect((after as vscode.MarkdownString).value).toContain('已收藏')
    provider.dispose()
  })

  it('file 节点的 tasks.json URI 复用同一对象（不每次 joinPath）', async () => {
    const build = makeTask({ name: 'build', folder: root })
    setWorkspace([root], [build])
    const { provider } = makeHarness()
    await provider.refresh()
    const groups = await roots(provider)
    const file = groups[2]?.children[0] as never

    const first = provider.getTreeItem(file).resourceUri
    expect(first).toBeDefined()
    expect(provider.getTreeItem(file).resourceUri).toBe(first)
    provider.dispose()
  })
})
