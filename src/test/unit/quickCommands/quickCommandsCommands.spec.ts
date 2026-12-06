import { beforeEach, describe, expect, it, vi } from 'vitest'
import * as vscode from 'vscode'
import {
  QuickCommandsService,
  type IQuickCommandsStore,
  type QuickCommandsData,
  type QuickCommandItem,
} from '../../../extension/features/quickCommands/quickCommandsService'
import { registerQuickCommandsCommands } from '../../../extension/commands/quickCommandsCommands'
import type { CommandRegistrar } from '../../../extension/commands/shared'
import { TerminalCommandHistory } from '../../../extension/features/quickCommands/terminalCommandHistory'
import { __fireShellExecution, __resetStubs, __stubs, Terminal } from '../stubs/vscode'
import { fakeWizardPickFactory, type FakeWizardPick } from './wizardTestUtils'

/**
 * 快捷命令命令壳（v3.5，16 方案 §6.2）：新增三步流程、选区捕获降级、
 * QuickPick 快速执行、编辑/分组管理；带参命令无参调用不抛错只提示。
 */

class FakeStore implements IQuickCommandsStore {
  data: QuickCommandsData = { groups: [], commands: [] }

  async load(): Promise<QuickCommandsData> {
    return JSON.parse(JSON.stringify(this.data)) as QuickCommandsData
  }

  async save(data: QuickCommandsData): Promise<void> {
    this.data = JSON.parse(JSON.stringify(data)) as QuickCommandsData
  }

  dataFileUri(): vscode.Uri {
    return vscode.Uri.file('/memory/quick-commands.json')
  }
}

/** 种子宽松形态：只填用例关心的字段，其余由辅助函数补默认值。 */
type GroupSeed = { id: string; name: string; createdAt?: string }
type ItemSeed = {
  id?: string
  name?: string
  command: string
  groupId?: string | null
  addedAt?: string
  useCount?: number
}

interface Host {
  service: QuickCommandsService
  registered: Map<string, (...args: unknown[]) => unknown>
  run: (id: string, ...args: unknown[]) => Promise<unknown>
  picks: FakeWizardPick[]
  revealed: string[]
}

function makeHost(
  data: { groups?: GroupSeed[]; commands?: ItemSeed[] } = {},
  terminalCommandHistory?: TerminalCommandHistory
): Host {
  const store = new FakeStore()
  store.data = {
    groups: (data.groups ?? []).map((group) => ({
      id: group.id,
      name: group.name,
      createdAt: group.createdAt ?? '2026-01-01T00:00:00.000Z',
    })),
    commands: (data.commands ?? []).map((item, index) => ({
      id: item.id ?? `seed-${index}`,
      name: item.name ?? item.command,
      command: item.command,
      groupId: item.groupId ?? null,
      addedAt: item.addedAt ?? '2026-01-01T00:00:00.000Z',
      ...(item.useCount !== undefined ? { useCount: item.useCount } : {}),
    })),
  }
  const service = new QuickCommandsService(store)
  const registered = new Map<string, (...args: unknown[]) => unknown>()
  const register: CommandRegistrar = (id, callback) => registered.set(id, callback)
  const wizard = fakeWizardPickFactory()
  const revealed: string[] = []
  registerQuickCommandsCommands(register, {
    quickCommands: service,
    createQuickPick: wizard.factory,
    revealCommand: (id) => revealed.push(id),
    terminalCommandHistory,
  })
  return {
    service,
    registered,
    run: (id, ...args) => Promise.resolve(registered.get(id)!(...args)),
    picks: wizard.picks,
    revealed,
  }
}

/** 假服务的方法调用记录（makeFakeHost 每次重建时清空，跨 describe 共享）。 */
let calls: Record<string, unknown[]> = {}

function recordedOf(kind: string): { kind: string; args: unknown[] }[] {
  return __stubs.recorded.filter((entry) => entry.kind === kind)
}

/** 最小假服务驱动的宿主：录制服务调用，供状态矩阵与新增分支用例共享。 */
function makeFakeHost(overrides: Record<string, (...args: unknown[]) => unknown> = {}): Host {
  calls = {}
  const record =
    (name: string) =>
    (...args: unknown[]) => {
      calls[name] = args
      return undefined
    }
  const item: QuickCommandItem = {
    id: 'c1',
    name: 'push',
    command: 'git push',
    groupId: null,
    addedAt: '2026-01-01T00:00:00.000Z',
  }
  const methods: Record<string, (...args: unknown[]) => unknown> = {
    load: async () => ({ groups: [], commands: [] }),
    listCommands: () => [] as QuickCommandItem[],
    listGroups: () => [] as never[],
    addCommand: async () => ({ status: 'added', item }),
    execute: () => undefined,
    updateCommandText: async () => 'updated',
    updateCommandMeta: async () => true,
    restoreCommand: async () => true,
    reload: async () => undefined,
    renameCommand: async () => true,
    moveCommandToGroup: async () => true,
    removeCommand: async () => true,
    createGroup: async () => ({
      status: 'created',
      group: { id: 'gn', name: '新组', createdAt: '2026-01-01T00:00:00.000Z' },
    }),
    renameGroup: async () => 'renamed',
    removeGroup: async () => true,
    ensureDataFile: () => undefined,
    dataFileUri: () => vscode.Uri.file('/memory/quick-commands.json'),
  }
  // 全部方法（含覆写）统一「先录制再委托」，calls 可断言
  const wrapped = Object.fromEntries(
    Object.entries({ ...methods, ...overrides }).map(([name, fn]) => [
      name,
      (...args: unknown[]) => {
        record(name)(...args)
        return fn(...args)
      },
    ])
  )
  const service = wrapped as unknown as QuickCommandsService
  const registered = new Map<string, (...args: unknown[]) => unknown>()
  const register: CommandRegistrar = (id, callback) => registered.set(id, callback)
  const wizard = fakeWizardPickFactory()
  const revealed: string[] = []
  registerQuickCommandsCommands(register, {
    quickCommands: service,
    createQuickPick: wizard.factory,
    revealCommand: (id) => revealed.push(id),
  })
  return {
    service,
    registered,
    run: (id, ...args) => Promise.resolve(registered.get(id)!(...args)),
    picks: wizard.picks,
    revealed,
  }
}

/** 立即注册 copySelection 行为（桥接用例）。 */
function stubCopySelection(behavior: () => void): void {
  __stubs.registeredCommands.set('workbench.action.terminal.copySelection', behavior)
}

const groupPick = (groupId: string | null) => ({ label: groupId ?? '未分组', groupId })
const createGroupPick = { label: '$(add) 新建分组…', create: true }

describe('快捷命令命令壳（v3.5）', () => {
  beforeEach(() => {
    __resetStubs()
  })

  describe('addQuickCommand（三步新增）', () => {
    it('全流程：命令 → 别名 → 选分组 → 入库并提示', async () => {
      const { service, run } = makeHost({ groups: [{ id: 'g1', name: 'git' }] })
      await service.load()
      __stubs.dialogQueue.push('git push origin main', 'push', groupPick('g1'))

      await run('extStarter.addQuickCommand')

      const items = service.listCommands()
      expect(items).toHaveLength(1)
      expect(items[0]).toMatchObject({
        name: 'push',
        command: 'git push origin main',
        groupId: 'g1',
      })
      expect(recordedOf('showInformationMessage').at(-1)!.args[0]).toMatchObject({
        message: expect.stringContaining('已收藏'),
      })
    })

    it('命令步骤取消 → 不入库且不再消费后续应答', async () => {
      const { service, run, picks } = makeHost()
      await service.load()

      await run('extStarter.addQuickCommand') // 队列空 → 向导首步取消

      expect(service.listCommands()).toEqual([])
      expect(picks).toHaveLength(1) // 未进入别名 / 说明 / 分组步骤
    })

    it('组内「新建分组…」：输入新组名 → 建组并归组', async () => {
      const { service, run } = makeHost()
      await service.load()
      __stubs.dialogQueue.push('npm run build', 'build', createGroupPick, '构建')

      await run('extStarter.addQuickCommand')

      expect(service.listGroups().map((group) => group.name)).toEqual(['构建'])
      expect(service.listCommands()[0]!.groupId).toBe(service.listGroups()[0]!.id)
    })

    it('重复命令文本 → 首步实时提示且不入库', async () => {
      const { service, run, picks } = makeHost({
        commands: [{ id: 'c1', name: 'push', command: 'git push', groupId: null }],
      })
      await service.load()
      __stubs.dialogQueue.push('git push', 'push', groupPick(null))

      await run('extStarter.addQuickCommand')

      expect(service.listCommands()).toHaveLength(1)
      expect(picks[0]!.validationMessage).toContain('已存在相同命令')
    })
  })

  describe('captureTerminalSelection（选区捕获）', () => {
    it('无活动终端 → 向导首步提示输入/粘贴（不再弹两个浮层）', async () => {
      const { service, run, picks } = makeHost()
      await service.load()
      __stubs.activeTerminal = undefined
      __stubs.dialogQueue.push('ls -la', 'ls', groupPick(null))

      await run('extStarter.captureTerminalSelection')

      expect(picks[0]!.placeholder).toContain('终端命令')
      expect(picks[0]!.placeholder).toContain('剪贴板')
      expect(
        recordedOf('showInformationMessage').some((entry) =>
          String((entry.args[0] as { message?: string }).message).includes('没有活动的终端')
        )
      ).toBe(false)
      expect(service.listCommands()[0]!.command).toBe('ls -la')
    })

    it('有终端 + 桥接成功 → 直接进入别名/分组流程入库', async () => {
      __stubs.workspaceFolders = [{ uri: vscode.Uri.file('/ws'), name: 'ws', index: 0 }]
      const { service, run } = makeHost({ groups: [{ id: 'g1', name: 'git' }] })
      await service.load()
      __stubs.activeTerminal = new (await import('../stubs/vscode')).Terminal('QuickCommand')
      stubCopySelection(() => {
        __stubs.clipboard = 'git push origin main'
      })
      __stubs.dialogQueue.push('push', groupPick('g1'))

      await run('extStarter.captureTerminalSelection')

      expect(service.listCommands()[0]).toMatchObject({
        command: 'git push origin main',
        groupId: 'g1',
      })
      expect(__stubs.clipboard).toBe('') // 备份（空）已恢复
    })

    it('有终端 + 桥接无选区 → 向导首步提示粘贴', async () => {
      const { service, run, picks } = makeHost()
      await service.load()
      __stubs.activeTerminal = new (await import('../stubs/vscode')).Terminal('QuickCommand')
      stubCopySelection(() => {})
      __stubs.dialogQueue.push('ls -la', 'ls', groupPick(null))

      await run('extStarter.captureTerminalSelection')

      expect(picks[0]!.placeholder).toContain('剪贴板')
      expect(service.listCommands()[0]!.command).toBe('ls -la')
    })
  })

  describe('quickRunCommands（QuickPick 快速执行）', () => {
    it('空列表 → 提示并返回', async () => {
      const { run } = makeHost()
      await run('extStarter.quickRunCommands')
      expect(recordedOf('showQuickPick')).toHaveLength(0)
      expect(recordedOf('showInformationMessage')).toHaveLength(1)
    })

    it('分组 Separator 分节；回车执行并回写 useCount', async () => {
      const { service, run } = makeHost({
        groups: [{ id: 'g1', name: 'git' }],
        commands: [{ id: 'c1', name: 'push', command: 'git push', groupId: 'g1' }],
      })
      await service.load()
      const item = service.get('c1')!
      __stubs.dialogQueue.push({ label: 'push', item })

      await run('extStarter.quickRunCommands')

      const pickRecord = recordedOf('showQuickPick')[0]!.args[0] as {
        items: { kind?: number; label?: string; item?: QuickCommandItem }[]
        options: { matchOnDescription?: boolean }
      }
      expect(pickRecord.items[0]).toMatchObject({ kind: -1, label: 'git' }) // Separator
      expect(pickRecord.options.matchOnDescription).toBe(true)
      expect(pickRecord.items.some((entry) => entry.item?.id === 'c1')).toBe(true)

      const sends = recordedOf('terminalSendText')
      expect(sends).toHaveLength(1)
      expect(sends[0]!.args[0]).toMatchObject({ text: 'git push', shouldExecute: true })
      expect(service.get('c1')!.useCount).toBe(1)
    })
  })

  describe('带参命令（守卫与主路径）', () => {
    const item: QuickCommandItem = {
      id: 'c1',
      name: 'push',
      command: 'git push',
      groupId: null,
      addedAt: '2026-01-01T00:00:00.000Z',
    }

    it('executeQuickCommand 无参 → 提示不抛错；带参 → 执行', async () => {
      const { service, run } = makeHost({ commands: [item] })
      await service.load()

      await run('extStarter.executeQuickCommand')
      expect(recordedOf('showInformationMessage')).toHaveLength(1)

      await run('extStarter.executeQuickCommand', service.get('c1'))
      expect(recordedOf('terminalSendText')).toHaveLength(1)
    })

    it('editQuickCommand：更新命令文本；与其他条目冲突 → 首步实时提示且不改动', async () => {
      const { service, run, picks } = makeHost({
        commands: [item, { ...item, id: 'c2', name: 'pwd', command: 'pwd' }],
      })
      await service.load()
      __stubs.dialogQueue.push({ __value: 'git pull --rebase' })
      await run('extStarter.editQuickCommand', service.get('c1'))
      expect(service.get('c1')!.command).toBe('git pull --rebase')

      __stubs.dialogQueue.push({ __value: 'pwd' })
      await run('extStarter.editQuickCommand', service.get('c1'))
      expect(picks.at(-1)!.validationMessage).toContain('已存在相同命令')
      expect(service.get('c1')!.command).toBe('git pull --rebase')
    })

    it('renameQuickCommand：更新别名；空名 → 提示', async () => {
      const { service, run } = makeHost({ commands: [item] })
      await service.load()
      __stubs.dialogQueue.push('推送')
      await run('extStarter.renameQuickCommand', service.get('c1'))
      expect(service.get('c1')!.name).toBe('推送')

      await run('extStarter.renameQuickCommand', service.get('c1')) // 队列空 → 取消
      expect(service.get('c1')!.name).toBe('推送')
    })

    it('moveQuickCommandToGroup：移动到选定分组', async () => {
      const { service, run } = makeHost({ groups: [{ id: 'g1', name: 'git' }], commands: [item] })
      await service.load()
      __stubs.dialogQueue.push(groupPick('g1'))
      await run('extStarter.moveQuickCommandToGroup', service.get('c1'))
      expect(service.get('c1')!.groupId).toBe('g1')
    })

    it('copyQuickCommand：命令文本进剪贴板', async () => {
      const { service, run } = makeHost({ commands: [item] })
      await service.load()
      await run('extStarter.copyQuickCommand', service.get('c1'))
      expect(__stubs.clipboard).toBe('git push')
    })

    it('removeQuickCommand：移除并提示', async () => {
      const { service, run } = makeHost({ commands: [item] })
      await service.load()
      await run('extStarter.removeQuickCommand', service.get('c1'))
      expect(service.listCommands()).toEqual([])
      expect(recordedOf('showInformationMessage').at(-1)!.args[0]).toMatchObject({
        message: expect.stringContaining('已删除'),
      })
    })

    it('createQuickCommandGroup：新建；重名 → 提示已存在', async () => {
      const { service, run } = makeHost({ groups: [{ id: 'g1', name: 'git' }] })
      await service.load()
      __stubs.dialogQueue.push('构建')
      await run('extStarter.createQuickCommandGroup')
      expect(service.listGroups().map((entry) => entry.name)).toEqual(['git', '构建'])

      __stubs.dialogQueue.push('git')
      await run('extStarter.createQuickCommandGroup')
      expect(service.listGroups()).toHaveLength(2)
      expect(recordedOf('showInformationMessage').at(-1)!.args[0]).toMatchObject({
        message: expect.stringContaining('已存在'),
      })
    })

    it('renameQuickCommandGroup：重命名', async () => {
      const { service, run } = makeHost({ groups: [{ id: 'g1', name: 'git' }] })
      await service.load()
      __stubs.dialogQueue.push('版本控制')
      await run('extStarter.renameQuickCommandGroup', service.getGroup('g1'))
      expect(service.listGroups()[0]!.name).toBe('版本控制')
    })

    it('removeQuickCommandGroup：模态确认后删除，组内命令回落未分组', async () => {
      const { service, run } = makeHost({
        groups: [{ id: 'g1', name: 'git' }],
        commands: [
          { id: 'c1', name: 'a', command: 'ls', groupId: 'g1' },
          { id: 'c2', name: 'b', command: 'pwd', groupId: 'g1' },
        ],
      })
      await service.load()
      __stubs.dialogQueue.push('删除')
      await run('extStarter.removeQuickCommandGroup', service.getGroup('g1'))

      expect(service.listGroups()).toEqual([])
      expect(service.get('c1')!.groupId).toBeNull()
      expect(service.get('c2')!.groupId).toBeNull()
      const warn = recordedOf('showWarningMessage')[0]!
      expect(warn.args[0]).toMatchObject({ message: expect.stringContaining('回落') })
    })

    it('removeQuickCommandGroup 取消 → 分组保留', async () => {
      const { service, run } = makeHost({
        groups: [{ id: 'g1', name: 'git' }],
        commands: [{ id: 'c1', name: 'a', command: 'ls', groupId: 'g1' }],
      })
      await service.load()
      await run('extStarter.removeQuickCommandGroup', service.getGroup('g1'))
      expect(service.listGroups()).toHaveLength(1)
    })

    it('全部带参命令无参调用 → 只提示不抛错', async () => {
      const { run } = makeHost()
      for (const id of [
        'extStarter.executeQuickCommand',
        'extStarter.editQuickCommand',
        'extStarter.renameQuickCommand',
        'extStarter.moveQuickCommandToGroup',
        'extStarter.copyQuickCommand',
        'extStarter.removeQuickCommand',
        'extStarter.renameQuickCommandGroup',
        'extStarter.removeQuickCommandGroup',
      ]) {
        await expect(run(id)).resolves.toBeUndefined()
      }
      expect(recordedOf('showInformationMessage').length).toBeGreaterThanOrEqual(8)
    })
  })
})

describe('命令序列（v5.1.0：剪贴板多行新增 / 逐条执行条目）', () => {
  const NL = String.fromCharCode(10)

  it('addQuickCommandSequence：剪贴板多行 → 单条目保存（保留换行）+ 别名 + 分组', async () => {
    const { service, run } = makeHost({ groups: [{ id: 'g1', name: '构建' }] })
    await service.load()
    __stubs.clipboard = ['npm ci', 'npm run build', 'npm test'].join(NL)
    __stubs.dialogQueue.push('build-all', groupPick('g1'))

    await run('extStarter.addQuickCommandSequence')

    const items = service.listCommands()
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({
      name: 'build-all',
      groupId: 'g1',
      command: ['npm ci', 'npm run build', 'npm test'].join(NL),
    })
    expect(recordedOf('showInformationMessage').at(-1)!.args[0]).toMatchObject({
      message: expect.stringContaining('命令序列'),
    })
  })

  it('addQuickCommandSequence：剪贴板为空 → 信息提示且不弹任何输入框', async () => {
    const { service, run } = makeHost()
    await service.load()
    __stubs.clipboard = '   '
    await run('extStarter.addQuickCommandSequence')
    expect(service.listCommands()).toEqual([])
    expect(recordedOf('showInputBox')).toHaveLength(0)
    expect(recordedOf('showInformationMessage').at(-1)!.args[0]).toMatchObject({
      message: expect.stringContaining('剪贴板为空'),
    })
  })

  it('addQuickCommandSequence：超过 50 条上限 → 告警且不入库', async () => {
    const { service, run } = makeHost()
    await service.load()
    __stubs.clipboard = Array.from({ length: 51 }, (_, index) => `cmd-${index}`).join(NL)
    await run('extStarter.addQuickCommandSequence')
    expect(service.listCommands()).toEqual([])
    expect(recordedOf('showWarningMessage').at(-1)!.args[0]).toMatchObject({
      message: expect.stringContaining('最多 50 条'),
    })
  })

  it('editQuickCommand：向导内「从剪贴板读取」整体替换序列；空剪贴板不改动', async () => {
    const { service, run, picks } = makeHost({
      commands: [{ id: 'c1', name: 'build', command: ['a', 'b'].join(NL) }],
    })
    await service.load()
    __stubs.dialogQueue.push({ __clipboard: ['a', 'c', 'd'].join(NL) })
    await run('extStarter.editQuickCommand', service.get('c1')!)
    expect(service.get('c1')!.command).toBe(['a', 'c', 'd'].join(NL))
    expect(picks[0]!.items).toHaveLength(3) // 逐行预览

    __stubs.dialogQueue.push({ __clipboard: '' })
    await run('extStarter.editQuickCommand', service.get('c1')!)
    expect(service.get('c1')!.command).toBe(['a', 'c', 'd'].join(NL))
    expect(picks.at(-1)!.validationMessage).toContain('剪贴板为空')
  })
})

describe('树节点包装解包（v4.0.1：inline / 右键按钮传入节点而非裸条目）', () => {
  const groupSeed = { id: 'g1', name: 'git', createdAt: '2026-01-01T00:00:00.000Z' }
  const nodeOf = (item: QuickCommandItem) => ({ kind: 'command' as const, item, group: null })

  it('executeQuickCommand / editQuickCommand 经节点包装生效', async () => {
    const { service, run } = makeHost({
      groups: [groupSeed],
      commands: [{ id: 'c1', name: 'push', command: 'git push', groupId: 'g1' }],
    })
    await service.load()
    await run('extStarter.executeQuickCommand', nodeOf(service.get('c1')!))
    expect(recordedOf('terminalSendText')).toHaveLength(1)

    __stubs.dialogQueue.push({ __value: 'git pull' })
    await run('extStarter.editQuickCommand', nodeOf(service.get('c1')!))
    expect(service.get('c1')!.command).toBe('git pull')
  })

  it('renameQuickCommand / removeQuickCommand 经节点包装生效', async () => {
    const { service, run } = makeHost({ commands: [{ id: 'c1', name: 'x', command: 'ls' }] })
    await service.load()
    __stubs.dialogQueue.push('列目录')
    await run('extStarter.renameQuickCommand', nodeOf(service.get('c1')!))
    expect(service.get('c1')!.name).toBe('列目录')
    await run('extStarter.removeQuickCommand', nodeOf(service.get('c1')!))
    expect(service.get('c1')).toBeUndefined()
  })

  it('renameQuickCommandGroup / removeQuickCommandGroup 经分组节点包装生效', async () => {
    const { service, run } = makeHost({ groups: [groupSeed] })
    await service.load()
    __stubs.dialogQueue.push('版本控制')
    const groupNode = { kind: 'group' as const, group: service.getGroup('g1')!, children: [] }
    await run('extStarter.renameQuickCommandGroup', groupNode)
    expect(service.getGroup('g1')!.name).toBe('版本控制')

    __stubs.dialogQueue.push('删除')
    await run('extStarter.removeQuickCommandGroup', groupNode)
    expect(service.getGroup('g1')).toBeUndefined()
  })
})

describe('openQuickCommandsDataFile（17 方案阶段 4）', () => {
  it('确保数据文件存在后用编辑器打开（注册 + 行为）', async () => {
    const { service, registered, run } = makeHost()
    await service.load()
    expect(registered.has('extStarter.openQuickCommandsDataFile')).toBe(true)
    void vscode.commands.registerCommand('vscode.open', () => undefined)
    await run('extStarter.openQuickCommandsDataFile')
    const opens = recordedOf('executeCommand').filter(
      (entry) => (entry.args[0] as { command?: string }).command === 'vscode.open'
    )
    expect(opens).toHaveLength(1)
    const openedUri = (opens[0]!.args[0] as { args: unknown[] }).args[0] as vscode.Uri
    expect(openedUri.fsPath).toBe(vscode.Uri.file('/memory/quick-commands.json').fsPath)
  })
})

describe('openQuickCommandsDataFile 错误路径（v5.1.1）', () => {
  it('ensureDataFile 失败（非 FileNotFound）→ showError 且不打开', async () => {
    __resetStubs()
    const { service, run } = makeHost()
    await service.load()
    const statSpy = vi
      .spyOn(vscode.workspace.fs, 'stat')
      .mockRejectedValue(Object.assign(new Error('EACCES'), { code: 'EACCES' }))
    try {
      await run('extStarter.openQuickCommandsDataFile')
    } finally {
      statSpy.mockRestore()
    }
    expect(recordedOf('showErrorMessage').length).toBeGreaterThanOrEqual(1)
    expect(recordedOf('executeCommand')).toHaveLength(0)
  })
})

/**
 * 服务状态矩阵与错误分支（17 方案阶段 5 补测：命令壳分支 71% → 补齐）。
 * 用最小假服务驱动 service 各返回状态 / 抛错路径，专测命令壳的分发与提示逻辑。
 */
describe('快捷命令命令壳：服务状态矩阵与错误分支', () => {
  const err = new Error('EIO: store unavailable')

  const recordedOf = (kind: string) => __stubs.recorded.filter((entry) => entry.kind === kind)
  const groupNode = {
    kind: 'group' as const,
    group: { id: 'g1', name: 'git', createdAt: '2026-01-01T00:00:00.000Z' },
    children: [],
  }
  const itemNode = {
    kind: 'command' as const,
    item: {
      id: 'c1',
      name: 'push',
      command: 'git push',
      groupId: null,
      addedAt: '2026-01-01T00:00:00.000Z',
    } satisfies QuickCommandItem,
    group: null,
  }

  beforeEach(() => {
    __resetStubs()
    void vscode.commands.registerCommand('vscode.open', () => undefined)
  })

  describe('addQuickCommand（别名 / 分组步骤取消与状态分支）', () => {
    it('命令文本全空白 → 首步实时校验阻断且不进入别名步骤', async () => {
      const { run, picks } = makeFakeHost()
      __stubs.dialogQueue.push('   ')
      await run('extStarter.addQuickCommand')
      expect(picks[0]!.validationMessage).toContain('命令文本不能为空')
      expect(calls['addCommand']).toBeUndefined()
    })

    it('别名步骤取消 → 不进入分组选择', async () => {
      const { run } = makeFakeHost()
      __stubs.dialogQueue.push('git push', undefined)
      await run('extStarter.addQuickCommand')
      expect(recordedOf('showQuickPick')).toHaveLength(0)
      expect(calls['addCommand']).toBeUndefined()
    })

    it('addCommand 返回 cap → 告警上限且不入库', async () => {
      const { run } = makeFakeHost({ addCommand: async () => ({ status: 'cap' }) })
      __stubs.dialogQueue.push('git push', 'push', groupPick(null))
      await run('extStarter.addQuickCommand')
      expect(recordedOf('showWarningMessage').at(-1)?.args[0]).toMatchObject({
        message: expect.stringContaining('上限'),
      })
    })

    it('addCommand 抛错 → showError', async () => {
      const { run } = makeFakeHost({ addCommand: async () => Promise.reject(err) })
      __stubs.dialogQueue.push('git push', 'push', groupPick(null))
      await expect(run('extStarter.addQuickCommand')).resolves.toBeUndefined()
      expect(recordedOf('showErrorMessage').at(-1)?.args[0]).toMatchObject({
        message: expect.stringContaining('EIO'),
      })
    })
  })

  describe('pickGroup（新建分组的四个返回状态）', () => {
    it('duplicate → 提示已存在并直接使用既有分组', async () => {
      const { run } = makeFakeHost({
        createGroup: async () => ({
          status: 'duplicate',
          existing: { id: 'g1', name: 'git', createdAt: '2026-01-01T00:00:00.000Z' },
        }),
      })
      __stubs.dialogQueue.push('git push', 'push', createGroupPick, 'git')
      await run('extStarter.addQuickCommand')
      expect(
        recordedOf('showInformationMessage').some((entry) =>
          String((entry.args[0] as { message?: string }).message).includes('已存在')
        )
      ).toBe(true)
      expect(calls['addCommand']?.[0]).toMatchObject({ groupId: 'g1' })
    })

    it('invalid（空白名）→ 不建组，留在分组步骤改选未分组', async () => {
      const { run } = makeFakeHost()
      __stubs.dialogQueue.push('git push', 'push', createGroupPick, '   ')
      await run('extStarter.addQuickCommand')
      expect(calls['createGroup']).toBeUndefined()
      expect(calls['addCommand']?.[0]).toMatchObject({ groupId: null })
    })

    it('cap → 告警分组上限并留在分组步骤改选未分组', async () => {
      const { run } = makeFakeHost({ createGroup: async () => ({ status: 'cap' }) })
      __stubs.dialogQueue.push('git push', 'push', createGroupPick, '构建')
      await run('extStarter.addQuickCommand')
      expect(recordedOf('showWarningMessage').at(-1)?.args[0]).toMatchObject({
        message: expect.stringContaining('上限'),
      })
      expect(calls['addCommand']?.[0]).toMatchObject({ groupId: null })
    })
  })

  describe('addQuickCommandSequence（剪贴板读取失败）', () => {
    it('clipboard.readText 抛错 → showError 且不弹输入框', async () => {
      const { run } = makeFakeHost()
      const readSpy = vi.spyOn(vscode.env.clipboard, 'readText').mockRejectedValue(err)
      try {
        await run('extStarter.addQuickCommandSequence')
      } finally {
        readSpy.mockRestore()
      }
      expect(recordedOf('showErrorMessage').at(-1)?.args[0]).toMatchObject({
        message: expect.stringContaining('EIO'),
      })
      expect(recordedOf('showInputBox')).toHaveLength(0)
    })
  })

  describe('quickRunCommands / executeQuickCommand（取消与执行失败）', () => {
    it('QuickPick 取消 → 不执行', async () => {
      const { run } = makeFakeHost({
        listCommands: () => [itemNode.item],
      })
      __stubs.dialogQueue.push(undefined)
      await run('extStarter.quickRunCommands')
      expect(calls['execute']).toBeUndefined()
    })

    it('quickRunCommands：execute 抛错 → showError', async () => {
      const { run } = makeFakeHost({
        listCommands: () => [itemNode.item],
        execute: async () => Promise.reject(err),
      })
      __stubs.dialogQueue.push({ label: 'push', item: itemNode.item })
      await run('extStarter.quickRunCommands')
      expect(recordedOf('showErrorMessage').at(-1)?.args[0]).toMatchObject({
        message: expect.stringContaining('EIO'),
      })
    })

    it('executeQuickCommand：execute 抛错 → showError', async () => {
      const { run } = makeFakeHost({ execute: async () => Promise.reject(err) })
      await run('extStarter.executeQuickCommand', itemNode.item)
      expect(recordedOf('showErrorMessage').at(-1)?.args[0]).toMatchObject({
        message: expect.stringContaining('EIO'),
      })
    })
  })

  describe('editQuickCommand（向导取消 / 剪贴板失败 / 结果状态）', () => {
    const NL = String.fromCharCode(10)
    const seqItem = {
      kind: 'command' as const,
      item: {
        id: 'c1',
        name: 'build',
        command: ['a', 'b'].join(NL),
        groupId: null,
        addedAt: '2026-01-01T00:00:00.000Z',
      } satisfies QuickCommandItem,
      group: null,
    }

    it('首步取消 → 不改动', async () => {
      const { run } = makeFakeHost()
      __stubs.dialogQueue.push(null)
      await run('extStarter.editQuickCommand', seqItem)
      expect(calls['updateCommandText']).toBeUndefined()
    })

    it('剪贴板读取抛错 → 首步提示错误且不改动', async () => {
      const { run, picks } = makeFakeHost()
      __stubs.dialogQueue.push({ __clipboard: 'a\nb' })
      const readSpy = vi.spyOn(vscode.env.clipboard, 'readText').mockRejectedValue(err)
      try {
        await run('extStarter.editQuickCommand', seqItem)
      } finally {
        readSpy.mockRestore()
      }
      expect(picks[0]!.validationMessage).toContain('EIO')
      expect(calls['updateCommandText']).toBeUndefined()
    })

    it('剪贴板超过 50 条上限 → 首步提示上限且不改动', async () => {
      const { run, picks } = makeFakeHost()
      __stubs.dialogQueue.push({
        __clipboard: Array.from({ length: 51 }, (_, i) => `cmd-${i}`).join(NL),
      })
      await run('extStarter.editQuickCommand', seqItem)
      expect(picks[0]!.validationMessage).toContain('最多 50 条')
      expect(calls['updateCommandText']).toBeUndefined()
    })

    it('单条编辑：updateCommandText 返回 empty / notfound 各给提示', async () => {
      const { run } = makeFakeHost({ updateCommandText: async () => 'empty' as const })
      __stubs.dialogQueue.push({ __value: '   ' })
      await run('extStarter.editQuickCommand', itemNode)
      expect(calls['updateCommandText']).toBeUndefined()

      const notfound = makeFakeHost({ updateCommandText: async () => 'notfound' as const })
      __stubs.dialogQueue.push({ __value: 'git pull' })
      await notfound.run('extStarter.editQuickCommand', itemNode)
      expect(recordedOf('showInformationMessage').at(-1)?.args[0]).toMatchObject({
        message: expect.stringContaining('已不存在'),
      })
    })

    it('单条编辑：updateCommandText 抛错 → showError', async () => {
      const { run } = makeFakeHost({ updateCommandText: async () => Promise.reject(err) })
      __stubs.dialogQueue.push({ __value: 'git pull' })
      await run('extStarter.editQuickCommand', itemNode)
      expect(recordedOf('showErrorMessage').at(-1)?.args[0]).toMatchObject({
        message: expect.stringContaining('EIO'),
      })
    })
  })

  describe('带参命令状态矩阵（false → 静默或提示 / 抛错 → showError）', () => {
    it('renameQuickCommand：renamed=false → 提示别名无效', async () => {
      const { run } = makeFakeHost({ renameCommand: async () => false })
      __stubs.dialogQueue.push('新名')
      await run('extStarter.renameQuickCommand', itemNode)
      expect(recordedOf('showInformationMessage').at(-1)?.args[0]).toMatchObject({
        message: expect.stringContaining('别名不能为空'),
      })
    })

    it('moveQuickCommandToGroup：分组不存在（moved=false）→ 提示；抛错 → showError', async () => {
      const { run } = makeFakeHost({ moveCommandToGroup: async () => false })
      __stubs.dialogQueue.push(groupPick('gone'))
      await run('extStarter.moveQuickCommandToGroup', itemNode)
      expect(recordedOf('showInformationMessage').at(-1)?.args[0]).toMatchObject({
        message: expect.stringContaining('分组不存在'),
      })

      const failing = makeFakeHost({ moveCommandToGroup: async () => Promise.reject(err) })
      __stubs.dialogQueue.push(groupPick('g1'))
      await failing.run('extStarter.moveQuickCommandToGroup', itemNode)
      expect(recordedOf('showErrorMessage').at(-1)?.args[0]).toMatchObject({
        message: expect.stringContaining('EIO'),
      })
    })

    it('copyQuickCommand：clipboard.writeText 抛错 → showError', async () => {
      const { run } = makeFakeHost()
      const writeSpy = vi
        .spyOn(vscode.env.clipboard, 'writeText')
        .mockRejectedValue(new Error('clipboard denied'))
      try {
        await run('extStarter.copyQuickCommand', itemNode)
      } finally {
        writeSpy.mockRestore()
      }
      expect(recordedOf('showErrorMessage').at(-1)?.args[0]).toMatchObject({
        message: expect.stringContaining('clipboard denied'),
      })
    })

    it('removeQuickCommand：removed=false → 静默；抛错 → showError', async () => {
      const { run } = makeFakeHost({ removeCommand: async () => false })
      await run('extStarter.removeQuickCommand', itemNode)
      expect(recordedOf('showInformationMessage')).toHaveLength(0)

      const failing = makeFakeHost({ removeCommand: async () => Promise.reject(err) })
      await failing.run('extStarter.removeQuickCommand', itemNode)
      expect(recordedOf('showErrorMessage').at(-1)?.args[0]).toMatchObject({
        message: expect.stringContaining('EIO'),
      })
    })
  })

  describe('分组管理命令（create / rename / remove 全状态）', () => {
    it('createQuickCommandGroup：空白名直接返回；invalid → 提示；cap → 告警；抛错 → showError', async () => {
      const { run } = makeFakeHost()
      __stubs.dialogQueue.push('   ')
      await run('extStarter.createQuickCommandGroup')
      expect(calls['createGroup']).toBeUndefined()

      const invalid = makeFakeHost({ createGroup: async () => ({ status: 'invalid' }) })
      __stubs.dialogQueue.push('构建')
      await invalid.run('extStarter.createQuickCommandGroup')
      expect(recordedOf('showInformationMessage').at(-1)?.args[0]).toMatchObject({
        message: expect.stringContaining('分组名不能为空'),
      })

      const cap = makeFakeHost({ createGroup: async () => ({ status: 'cap' }) })
      __stubs.dialogQueue.push('构建')
      await cap.run('extStarter.createQuickCommandGroup')
      expect(recordedOf('showWarningMessage').at(-1)?.args[0]).toMatchObject({
        message: expect.stringContaining('上限'),
      })

      const failing = makeFakeHost({ createGroup: async () => Promise.reject(err) })
      __stubs.dialogQueue.push('构建')
      await failing.run('extStarter.createQuickCommandGroup')
      expect(recordedOf('showErrorMessage').at(-1)?.args[0]).toMatchObject({
        message: expect.stringContaining('EIO'),
      })
    })

    it('renameQuickCommandGroup：取消 / duplicate / notfound / 抛错', async () => {
      const { run } = makeFakeHost()
      await run('extStarter.renameQuickCommandGroup', groupNode) // 队列空 → 取消
      expect(calls['renameGroup']).toBeUndefined()

      const duplicate = makeFakeHost({ renameGroup: async () => 'duplicate' as const })
      __stubs.dialogQueue.push('git')
      await duplicate.run('extStarter.renameQuickCommandGroup', groupNode)
      expect(recordedOf('showInformationMessage').at(-1)?.args[0]).toMatchObject({
        message: expect.stringContaining('同名'),
      })

      const notfound = makeFakeHost({ renameGroup: async () => 'notfound' as const })
      __stubs.dialogQueue.push('git')
      await notfound.run('extStarter.renameQuickCommandGroup', groupNode)
      expect(recordedOf('showInformationMessage').at(-1)?.args[0]).toMatchObject({
        message: expect.stringContaining('不存在'),
      })

      const failing = makeFakeHost({ renameGroup: async () => Promise.reject(err) })
      __stubs.dialogQueue.push('git')
      await failing.run('extStarter.renameQuickCommandGroup', groupNode)
      expect(recordedOf('showErrorMessage').at(-1)?.args[0]).toMatchObject({
        message: expect.stringContaining('EIO'),
      })
    })

    it('removeQuickCommandGroup：分组已不存在（removed=false）→ 静默；抛错 → showError', async () => {
      const { run } = makeFakeHost({ removeGroup: async () => false })
      __stubs.dialogQueue.push('删除')
      await run('extStarter.removeQuickCommandGroup', groupNode)
      expect(recordedOf('showInformationMessage')).toHaveLength(0)

      const failing = makeFakeHost({ removeGroup: async () => Promise.reject(err) })
      __stubs.dialogQueue.push('删除')
      await failing.run('extStarter.removeQuickCommandGroup', groupNode)
      expect(recordedOf('showErrorMessage').at(-1)?.args[0]).toMatchObject({
        message: expect.stringContaining('EIO'),
      })
    })
  })

  describe('openQuickCommandsDataFile（非 Error 抛错）', () => {
    it('抛出非 Error 值 → 「操作失败：」前缀呈现', async () => {
      const { run } = makeFakeHost({ ensureDataFile: async () => Promise.reject('字符串错误') })
      await run('extStarter.openQuickCommandsDataFile')
      expect(recordedOf('showErrorMessage').at(-1)?.args[0]).toMatchObject({
        message: expect.stringContaining('操作失败'),
      })
      expect(recordedOf('executeCommand')).toHaveLength(0)
    })
  })
})

/**
 * 18 方案新增交互分支：成功 toast 的三个动作、重复命令定位、刷新入口、
 * move 命令的分组内联新建、快速执行的信息层级，以及原生 QuickPick 工厂。
 */
describe('快捷命令命令壳：18 方案新增分支', () => {
  const err = new Error('EIO: store unavailable')
  const itemNode = {
    kind: 'command' as const,
    item: {
      id: 'c1',
      name: 'push',
      command: 'git push',
      groupId: null,
      addedAt: '2026-01-01T00:00:00.000Z',
    } satisfies QuickCommandItem,
    group: null,
  }

  beforeEach(() => __resetStubs())

  it('新增成功 toast：执行 / 撤销 / 执行失败，均只调一次对应服务方法', async () => {
    const added = makeFakeHost()
    __stubs.dialogQueue.push('git push', 'push', groupPick(null), '执行')
    await added.run('extStarter.addQuickCommand')
    await vi.waitFor(() => expect(calls['execute']).toBeDefined())
    expect(added.revealed).toEqual(['c1'])
    expect(calls['restoreCommand']).toBeUndefined()

    const undone = makeFakeHost()
    __stubs.dialogQueue.push('git push', 'push', groupPick(null), '撤销')
    await undone.run('extStarter.addQuickCommand')
    await vi.waitFor(() => expect(calls['restoreCommand']).toBeDefined())

    const failing = makeFakeHost({ execute: async () => Promise.reject(err) })
    __stubs.dialogQueue.push('git push', 'push', groupPick(null), '执行')
    await failing.run('extStarter.addQuickCommand')
    await vi.waitFor(() =>
      expect(recordedOf('showErrorMessage').at(-1)?.args[0]).toMatchObject({
        message: expect.stringContaining('EIO'),
      })
    )
  })

  it('重复命令 toast：点「定位已有」在树中选中既有条目', async () => {
    const host = makeFakeHost({
      addCommand: async () => ({
        status: 'duplicate',
        existing: { id: 'exist-1', name: '已存在' },
      }),
    })
    __stubs.dialogQueue.push('git push', 'push', groupPick(null), '定位已有')
    await host.run('extStarter.addQuickCommand')
    await vi.waitFor(() => expect(host.revealed).toEqual(['exist-1']))
    expect(calls['execute']).toBeUndefined()
  })

  it('addCommand 返回 invalid → 告警空命令，不触发 toast 动作', async () => {
    const host = makeFakeHost({ addCommand: async () => ({ status: 'invalid' }) })
    __stubs.dialogQueue.push('git push', 'push', groupPick(null))
    await host.run('extStarter.addQuickCommand')
    expect(recordedOf('showWarningMessage').at(-1)?.args[0]).toMatchObject({
      message: expect.stringContaining('命令文本不能为空'),
    })
  })

  it('refreshQuickCommands：重载成功静默；失败 → showError', async () => {
    const host = makeFakeHost()
    await host.run('extStarter.refreshQuickCommands')
    expect(calls['reload']).toBeDefined()

    const failing = makeFakeHost({ reload: async () => Promise.reject(err) })
    await failing.run('extStarter.refreshQuickCommands')
    expect(recordedOf('showErrorMessage').at(-1)?.args[0]).toMatchObject({
      message: expect.stringContaining('EIO'),
    })
  })

  it('moveToGroup 内联新建分组：created / duplicate / invalid / cap 四态', async () => {
    const groups = [{ id: 'g1', name: 'git', createdAt: 't' }]
    const created = makeFakeHost({ listGroups: () => groups })
    __stubs.dialogQueue.push(createGroupPick, '新组名')
    await created.run('extStarter.moveQuickCommandToGroup', itemNode)
    expect(calls['createGroup']).toEqual(['新组名'])
    expect(calls['moveCommandToGroup']).toEqual(['c1', 'gn'])

    const duplicate = makeFakeHost({
      listGroups: () => groups,
      createGroup: async () => ({ status: 'duplicate', existing: groups[0] }),
    })
    __stubs.dialogQueue.push(createGroupPick, 'git')
    await duplicate.run('extStarter.moveQuickCommandToGroup', itemNode)
    expect(calls['moveCommandToGroup']).toEqual(['c1', 'g1'])
    expect(recordedOf('showInformationMessage').at(-1)?.args[0]).toMatchObject({
      message: expect.stringContaining('已存在'),
    })

    const invalid = makeFakeHost({
      listGroups: () => groups,
      createGroup: async () => ({ status: 'invalid' }),
    })
    __stubs.dialogQueue.push(createGroupPick, '   ')
    await invalid.run('extStarter.moveQuickCommandToGroup', itemNode)
    expect(calls['moveCommandToGroup']).toBeUndefined()

    const cap = makeFakeHost({
      listGroups: () => groups,
      createGroup: async () => ({ status: 'cap' }),
    })
    __stubs.dialogQueue.push(createGroupPick, '新组名')
    await cap.run('extStarter.moveQuickCommandToGroup', itemNode)
    expect(calls['moveCommandToGroup']).toBeUndefined()
    expect(recordedOf('showWarningMessage').at(-1)?.args[0]).toMatchObject({
      message: expect.stringContaining('上限'),
    })
  })

  it('快速执行：最近使用置顶、空分组跳过、说明与状态进 detail，回车执行', async () => {
    const host = makeFakeHost({
      listCommands: () => [
        {
          id: 'c1',
          name: 'push',
          command: 'git push\ngit status',
          groupId: 'g1',
          description: '推送并查看',
          addedAt: 't',
          useCount: 3,
          lastUsedAt: '2026-06-01T00:00:00.000Z',
        },
        { id: 'c2', name: 'pwd', command: 'pwd\nls', groupId: null, addedAt: 't' },
      ],
      listGroups: () => [
        { id: 'g1', name: 'git', createdAt: 't' },
        { id: 'empty', name: '空组', createdAt: 't' },
      ],
    })
    await host.run('extStarter.quickRunCommands') // 无应答：录制条目后直接返回
    const pickRecord = recordedOf('showQuickPick').at(-1)!.args[0] as {
      items: {
        label: string
        description?: string
        detail?: string
        item?: QuickCommandItem
      }[]
    }
    const picks = pickRecord.items
    expect(picks.map((pick) => pick.label)).toEqual([
      '最近使用',
      'push',
      'git',
      'push',
      '未分组',
      'pwd',
    ])
    expect(picks[1]!.description).toBe('推送并查看')
    expect(picks[1]!.detail).toContain('回车逐条执行 · 2 条')
    expect(picks[1]!.detail).toContain('已执行 3 次')
    expect(picks[3]!.description).toBe('推送并查看')
    expect(picks[5]!.description).toBe('pwd（序列 · 2 条）')
    expect(picks[5]!.detail).toContain('从未执行')

    __stubs.dialogQueue.push(picks[1])
    await host.run('extStarter.quickRunCommands')
    expect(calls['execute']).toEqual([picks[1]!.item])
  })

  it('编辑结果 duplicate → 提示；重命名服务抛错 → showError', async () => {
    const duplicate = makeFakeHost({ updateCommandText: async () => 'duplicate' })
    __stubs.dialogQueue.push({ __value: 'git pull' })
    await duplicate.run('extStarter.editQuickCommand', itemNode)
    expect(recordedOf('showInformationMessage').at(-1)?.args[0]).toMatchObject({
      message: expect.stringContaining('已存在相同命令'),
    })

    const failing = makeFakeHost({ renameCommand: async () => Promise.reject(err) })
    __stubs.dialogQueue.push('新名')
    await failing.run('extStarter.renameQuickCommand', itemNode)
    expect(recordedOf('showErrorMessage').at(-1)?.args[0]).toMatchObject({
      message: expect.stringContaining('EIO'),
    })
  })

  it('未注入测试工厂时走原生 createQuickPick 工厂', async () => {
    const wizard = fakeWizardPickFactory()
    const windowStub = vscode.window as unknown as Record<string, unknown>
    const original = windowStub.createQuickPick
    windowStub.createQuickPick = wizard.factory
    try {
      const registered = new Map<string, (...args: unknown[]) => unknown>()
      registerQuickCommandsCommands((id, callback) => registered.set(id, callback), {
        quickCommands: new QuickCommandsService(new FakeStore()),
      })
      __stubs.dialogQueue.push('git push', 'push', groupPick(null))
      await registered.get('extStarter.addQuickCommand')!()
      expect(wizard.picks).toHaveLength(4)
    } finally {
      if (original === undefined) {
        delete windowStub.createQuickPick
      } else {
        windowStub.createQuickPick = original
      }
    }
  })

  it('删除通知点「撤销」：按原条目还原并在树中定位；失败如实提示', async () => {
    const host = makeFakeHost()
    __stubs.dialogQueue.push('撤销')
    await host.run('extStarter.removeQuickCommand', itemNode)
    await vi.waitFor(() => expect(calls['restoreCommand']).toEqual([itemNode.item]))
    expect(host.revealed).toEqual(['c1'])

    const skipped = makeFakeHost()
    await skipped.run('extStarter.removeQuickCommand', itemNode)
    expect(calls['restoreCommand']).toBeUndefined()

    const failing = makeFakeHost({ restoreCommand: async () => Promise.reject(err) })
    __stubs.dialogQueue.push('撤销')
    await failing.run('extStarter.removeQuickCommand', itemNode)
    await vi.waitFor(() =>
      expect(recordedOf('showErrorMessage').at(-1)?.args[0]).toMatchObject({
        message: expect.stringContaining('EIO'),
      })
    )
  })

  describe('captureTerminalSelection（19 方案：最近命令三级降级）', () => {
    it('无选区 → 从 Shell Integration 最近命令预填向导首步', async () => {
      const terminal = new Terminal('bash')
      __stubs.activeTerminal = terminal
      const history = new TerminalCommandHistory()
      try {
        __fireShellExecution(terminal, 'git status')
        const host = makeHost({}, history)
        await host.service.load()
        stubCopySelection(() => {}) // 无选区
        __stubs.dialogQueue.push('status', groupPick(null))
        await host.run('extStarter.captureTerminalSelection')
        expect(host.service.listCommands()[0]!.command).toBe('git status')
      } finally {
        history.dispose()
      }
    })

    it('显式选区优先；无记录提示先执行；订阅失败提示 Shell 集成不可用', async () => {
      const terminal = new Terminal('bash')
      __stubs.activeTerminal = terminal
      const withSelection = new TerminalCommandHistory()
      try {
        __fireShellExecution(terminal, 'git status')
        const host = makeHost({}, withSelection)
        await host.service.load()
        stubCopySelection(() => {
          __stubs.clipboard = '手动选中的命令'
        })
        __stubs.dialogQueue.push('alias', groupPick(null))
        await host.run('extStarter.captureTerminalSelection')
        expect(host.service.listCommands()[0]!.command).toBe('手动选中的命令')
      } finally {
        withSelection.dispose()
      }

      const empty = new TerminalCommandHistory()
      try {
        const host = makeHost({}, empty)
        await host.service.load()
        stubCopySelection(() => {})
        __stubs.dialogQueue.push('ls', 'ls', groupPick(null))
        await host.run('extStarter.captureTerminalSelection')
        expect(host.picks[0]!.placeholder).toContain('请先执行或选中')
      } finally {
        empty.dispose()
      }

      const unavailable = new TerminalCommandHistory(() => {
        throw new Error('no api')
      })
      try {
        const host = makeHost({}, unavailable)
        await host.service.load()
        stubCopySelection(() => {})
        __stubs.dialogQueue.push('ls', 'ls', groupPick(null))
        await host.run('extStarter.captureTerminalSelection')
        expect(host.picks[0]!.placeholder).toContain('Shell 集成不可用')
      } finally {
        unavailable.dispose()
      }
    })
  })
})
