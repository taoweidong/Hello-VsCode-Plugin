import { beforeEach, describe, expect, it, vi } from 'vitest'
import * as vscode from 'vscode'
import {
  defaultAlias,
  isCommandSequence,
  MAX_QUICK_COMMAND_GROUPS,
  MAX_QUICK_COMMANDS,
  MAX_DESCRIPTION_LENGTH,
  normalizeDescription,
  normalizeQuickCommandData,
  QUICK_COMMANDS_SCHEMA_VERSION,
  QuickCommandsService,
  splitCommandSequence,
  type IQuickCommandsStore,
  type QuickCommandGroup,
  type QuickCommandsData,
} from '../../../extension/features/quickCommands/quickCommandsService'
import { __resetStubs, __setConfig, __stubs } from '../stubs/vscode'

/**
 * 快捷命令服务（v3.5，16 方案）：归一化守卫（信封读入 / 丢坏条 / 悬空分组引用 /
 * 分组重名 / 双上限裁剪）与默认别名规则；存储契约与业务方法见同文件后续 describe。
 */

function envelope(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { schemaVersion: QUICK_COMMANDS_SCHEMA_VERSION, groups: [], commands: [], ...overrides }
}

describe('normalizeQuickCommandData（v3.5 快捷命令守卫）', () => {
  beforeEach(() => {
    __resetStubs()
  })

  it('信封数据读入：分组与命令字段原样保留', () => {
    const warnings: string[] = []
    const data = normalizeQuickCommandData(
      envelope({
        groups: [{ id: 'g1', name: 'git', createdAt: '2026-01-01T00:00:00.000Z' }],
        commands: [
          {
            id: 'c1',
            name: 'push',
            command: 'git push origin main',
            groupId: 'g1',
            addedAt: '2026-01-02T00:00:00.000Z',
            lastUsedAt: '2026-01-03T00:00:00.000Z',
            useCount: 3,
          },
        ],
      }),
      (message) => warnings.push(message)
    )
    expect(data.groups).toEqual([{ id: 'g1', name: 'git', createdAt: '2026-01-01T00:00:00.000Z' }])
    expect(data.commands).toEqual([
      {
        id: 'c1',
        name: 'push',
        command: 'git push origin main',
        groupId: 'g1',
        addedAt: '2026-01-02T00:00:00.000Z',
        lastUsedAt: '2026-01-03T00:00:00.000Z',
        useCount: 3,
      },
    ])
    expect(warnings).toEqual([])
  })

  it.each([
    ['数字', 42],
    ['null', null],
    ['数组', [{ command: 'ls' }]],
    ['空对象（无数组字段）', {}],
  ])('非信封形态（%s）→ 警告 + 空数据', (_name, raw) => {
    const warnings: string[] = []
    const data = normalizeQuickCommandData(raw, (message) => warnings.push(message))
    expect(data).toEqual<QuickCommandsData>({ groups: [], commands: [] })
    expect(warnings.length).toBeGreaterThan(0)
  })

  it('信封缺 groups 数组（仅 commands）→ 宽容读取，groups 视为空', () => {
    const warnings: string[] = []
    const data = normalizeQuickCommandData(
      { schemaVersion: 1, commands: [{ command: 'ls' }] },
      (message) => warnings.push(message)
    )
    expect(data.groups).toEqual([])
    expect(data.commands).toHaveLength(1)
    expect(warnings).toEqual([])
  })

  it('schemaVersion 不一致 → 警告并尽力读取', () => {
    const warnings: string[] = []
    const data = normalizeQuickCommandData(
      { schemaVersion: 99, groups: [], commands: [{ command: 'ls' }] },
      (message) => warnings.push(message)
    )
    expect(data.commands).toHaveLength(1)
    expect(warnings.join('\n')).toContain('schemaVersion')
  })

  it('命令缺 command / command 为空白 → 整条丢弃并警告', () => {
    const warnings: string[] = []
    const data = normalizeQuickCommandData(
      envelope({ commands: [{ id: 'c9', name: '缺命令' }, { command: '   ' }] }),
      (message) => warnings.push(message)
    )
    expect(data.commands).toEqual([])
    expect(warnings.join('\n')).toContain('2 条')
  })

  it('command 原样存取仅 trim 首尾空白（A3）', () => {
    const data = normalizeQuickCommandData(envelope({ commands: [{ command: '  git status \n' }] }))
    expect(data.commands[0]!.command).toBe('git status')
  })

  it('name 缺省/空白 → defaultAlias(command)；提供则 trim 保留', () => {
    const data = normalizeQuickCommandData(
      envelope({
        commands: [{ command: 'git push' }, { command: 'npm run build', name: '  构建  ' }],
      })
    )
    expect(data.commands[0]!.name).toBe('git push')
    expect(data.commands[1]!.name).toBe('构建')
  })

  it('id/addedAt 缺失 → 随机补齐；useCount/lastUsedAt 非法 → 丢弃字段', () => {
    const data = normalizeQuickCommandData(
      envelope({ commands: [{ command: 'ls', useCount: -1, lastUsedAt: 42 }] })
    )
    const item = data.commands[0]!
    expect(item.id.length).toBeGreaterThan(0)
    expect(item.addedAt.length).toBeGreaterThan(0)
    expect(item.useCount).toBeUndefined()
    expect(item.lastUsedAt).toBeUndefined()
  })

  it('悬空 groupId → 回落未分组并汇总警告（Review Focus 2）', () => {
    const warnings: string[] = []
    const data = normalizeQuickCommandData(
      envelope({
        groups: [{ id: 'g1', name: 'git', createdAt: 't1' }],
        commands: [
          { command: 'git push', groupId: 'g1' },
          { command: 'ls', groupId: 'gX' },
          { command: 'pwd', groupId: 'gY' },
        ],
      }),
      (message) => warnings.push(message)
    )
    expect(data.commands.map((item) => item.groupId)).toEqual(['g1', null, null])
    expect(warnings.join('\n')).toContain('回落')
    expect(warnings.join('\n')).toContain('2')
  })

  it('分组重名保留首个并警告；分组名空白整条丢弃', () => {
    const warnings: string[] = []
    const data = normalizeQuickCommandData(
      envelope({
        groups: [
          { id: 'g1', name: 'git', createdAt: 't1' },
          { id: 'g2', name: ' git ', createdAt: 't2' },
          { id: 'g3', name: '   ', createdAt: 't3' },
        ],
        commands: [{ command: 'ls', groupId: 'g1' }],
      }),
      (message) => warnings.push(message)
    )
    expect(data.groups).toEqual([{ id: 'g1', name: 'git', createdAt: 't1' }])
    expect(warnings.join('\n')).toContain('重名')
    expect(warnings.join('\n')).toContain('分组')
  })

  it(`命令超过 ${MAX_QUICK_COMMANDS} 条 → 保留前 ${MAX_QUICK_COMMANDS} 条并警告`, () => {
    const warnings: string[] = []
    const many = Array.from({ length: MAX_QUICK_COMMANDS + 1 }, (_, index) => ({
      command: `cmd-${index}`,
    }))
    const data = normalizeQuickCommandData(envelope({ commands: many }), (message) =>
      warnings.push(message)
    )
    expect(data.commands).toHaveLength(MAX_QUICK_COMMANDS)
    expect(data.commands[0]!.command).toBe('cmd-0')
    expect(warnings.join('\n')).toContain('超上限')
  })

  it(`分组超过 ${MAX_QUICK_COMMAND_GROUPS} 个 → 保留前 ${MAX_QUICK_COMMAND_GROUPS} 个并警告`, () => {
    const warnings: string[] = []
    const many = Array.from({ length: MAX_QUICK_COMMAND_GROUPS + 1 }, (_, index) => ({
      id: `g${index}`,
      name: `分组${index}`,
      createdAt: 't',
    }))
    const data = normalizeQuickCommandData(envelope({ groups: many }), (message) =>
      warnings.push(message)
    )
    expect(data.groups).toHaveLength(MAX_QUICK_COMMAND_GROUPS)
    expect(warnings.join('\n')).toContain('超上限')
  })
})

describe('defaultAlias（智能默认别名，18 方案）', () => {
  it.each([
    ['git push origin main', 'git push'],
    ['  npm   run dev  ', 'npm run'],
    ['ls -la', 'ls'],
    ['node scripts/build.js', 'node'],
    ['x'.repeat(30), 'x'.repeat(20)],
    [`cd /usr1${String.fromCharCode(10)}python -V`, 'python ·2条'],
  ])('%s → %s', (command, expected) => {
    expect(defaultAlias(command)).toBe(expected)
  })

  it('description 归一化：trim / 空值丢弃 / 超长截断', () => {
    expect(normalizeDescription('  部署用  ')).toBe('部署用')
    expect(normalizeDescription('  ')).toBeUndefined()
    expect(normalizeDescription(42)).toBeUndefined()
    expect(normalizeDescription('x'.repeat(300))).toHaveLength(MAX_DESCRIPTION_LENGTH)
  })

  it('信封读入保留 description（白名单重建不丢字段）', () => {
    const data = normalizeQuickCommandData(
      envelope({ commands: [{ command: 'git push', description: ' 推远端  ' }] })
    )
    expect(data.commands[0]!.description).toBe('推远端')
  })
})

/** 内存假存储：深拷贝隔离，save 后可断言落盘形态。 */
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
  lastUsedAt?: string
  useCount?: number
}

function makeService(data: { groups?: GroupSeed[]; commands?: ItemSeed[] } = {}): {
  service: QuickCommandsService
  store: FakeStore
} {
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
      ...(item.lastUsedAt !== undefined ? { lastUsedAt: item.lastUsedAt } : {}),
      ...(item.useCount !== undefined ? { useCount: item.useCount } : {}),
    })),
  }
  return { service: new QuickCommandsService(store), store }
}

describe('QuickCommandsService（业务服务）', () => {
  beforeEach(() => {
    __resetStubs()
  })

  it('load：成功后 listCommands/listGroups 反映数据并触发变更', async () => {
    const { service } = makeService({
      groups: [{ id: 'g1', name: 'git' }],
      commands: [{ id: 'c1', name: 'push', command: 'git push', groupId: 'g1' }],
    })
    await service.load()
    expect(service.listGroups().map((group) => group.name)).toEqual(['git'])
    expect(service.listCommands().map((item) => item.name)).toEqual(['push'])
  })

  it('load：失败置 loadError 并保留空数据（info 节点呈现）', async () => {
    const failing = new (class implements IQuickCommandsStore {
      async load(): Promise<QuickCommandsData> {
        throw new Error('磁盘炸了')
      }
      async save(): Promise<void> {}
      dataFileUri(): vscode.Uri {
        return vscode.Uri.file('/memory/quick-commands.json')
      }
    })()
    const service = new QuickCommandsService(failing)
    await service.load()
    expect(service.loadError).toBe('磁盘炸了')
    expect(service.listCommands()).toEqual([])
  })

  it('addCommand：新增成功（返回条目并落盘），别名缺省 defaultAlias', async () => {
    const { service, store } = makeService()
    await service.load()
    const result = await service.addCommand({ command: '  git status  ', groupId: null })
    expect(result.status).toBe('added')
    if (result.status !== 'added') return
    expect(result.item.command).toBe('git status')
    expect(result.item.name).toBe('git status')
    expect(store.data.commands).toHaveLength(1)
  })

  it('addCommand：插入所在分组顶部（组内既有条目之前）', async () => {
    const { service } = makeService({
      groups: [{ id: 'g1', name: 'git' }],
      commands: [{ id: 'c-old', name: 'old', command: 'git old', groupId: 'g1' }],
    })
    await service.load()
    await service.addCommand({ command: 'git new', name: 'new', groupId: 'g1' })
    expect(
      service
        .listCommands()
        .filter((item) => item.groupId === 'g1')
        .map((i) => i.name)
    ).toEqual(['new', 'old'])
  })

  it('addCommand：重复命令文本仅提示（既有条目字段不变，Review Focus 5）', async () => {
    const { service } = makeService({
      commands: [
        {
          id: 'c1',
          name: 'push',
          command: 'git push',
          groupId: null,
          useCount: 7,
        },
      ],
    })
    await service.load()
    const result = await service.addCommand({ command: 'git push', name: '别名覆盖尝试' })
    expect(result.status).toBe('duplicate')
    if (result.status !== 'duplicate') return
    expect(result.existing.id).toBe('c1')
    expect(result.existing.name).toBe('push')
    expect(result.existing.useCount).toBe(7)
  })

  it('addCommand：空/空白命令 → invalid；非法 groupId → invalid', async () => {
    const { service } = makeService({ groups: [{ id: 'g1', name: 'git' }] })
    await service.load()
    expect((await service.addCommand({ command: '   ', groupId: null })).status).toBe('invalid')
    expect((await service.addCommand({ command: 'ls', groupId: 'gX' })).status).toBe('invalid')
  })

  it('addCommand：达到命令上限 → cap', async () => {
    const full = Array.from({ length: MAX_QUICK_COMMANDS }, (_, index) => ({
      id: `c${index}`,
      name: `n${index}`,
      command: `cmd-${index}`,
      groupId: null,
    }))
    const { service } = makeService({ commands: full })
    await service.load()
    expect((await service.addCommand({ command: 'another', groupId: null })).status).toBe('cap')
  })

  it('renameCommand：成功 / 空名 false / 不存在 false', async () => {
    const { service } = makeService({ commands: [{ id: 'c1', name: 'a', command: 'ls' }] })
    await service.load()
    expect(await service.renameCommand('c1', '  新别名  ')).toBe(true)
    expect(service.get('c1')!.name).toBe('新别名')
    expect(await service.renameCommand('c1', '   ')).toBe(false)
    expect(await service.renameCommand('cX', 'x')).toBe(false)
  })

  it('updateCommandText：updated / duplicate / notfound / empty', async () => {
    const { service } = makeService({
      commands: [
        { id: 'c1', name: 'a', command: 'ls' },
        { id: 'c2', name: 'b', command: 'pwd' },
      ],
    })
    await service.load()
    expect(await service.updateCommandText('c1', '  git status  ')).toBe('updated')
    expect(service.get('c1')!.command).toBe('git status')
    expect(await service.updateCommandText('c1', 'pwd')).toBe('duplicate')
    expect(await service.updateCommandText('cX', 'ls')).toBe('notfound')
    expect(await service.updateCommandText('c1', '  ')).toBe('empty')
  })

  it('moveCommandToGroup：移入分组 / 回到未分组 / 非法分组或条目 false', async () => {
    const { service } = makeService({
      groups: [{ id: 'g1', name: 'git' }],
      commands: [{ id: 'c1', name: 'a', command: 'ls', groupId: null }],
    })
    await service.load()
    expect(await service.moveCommandToGroup('c1', 'g1')).toBe(true)
    expect(service.get('c1')!.groupId).toBe('g1')
    expect(await service.moveCommandToGroup('c1', null)).toBe(true)
    expect(service.get('c1')!.groupId).toBeNull()
    expect(await service.moveCommandToGroup('c1', 'gX')).toBe(false)
    expect(await service.moveCommandToGroup('cX', 'g1')).toBe(false)
  })

  it('createGroup：created / duplicate（返回既有组）/ cap', async () => {
    const manyGroups: QuickCommandGroup[] = Array.from(
      { length: MAX_QUICK_COMMAND_GROUPS },
      (_, index) => ({ id: `g${index}`, name: `组${index}`, createdAt: 't' })
    )
    const { service } = makeService({ groups: manyGroups.slice(0, 1) })
    await service.load()
    const created = await service.createGroup(' 构建 ')
    expect(created.status).toBe('created')
    if (created.status !== 'created') return
    expect(created.group.name).toBe('构建')
    const duplicate = await service.createGroup('构建')
    expect(duplicate.status).toBe('duplicate')

    const full = new QuickCommandsService(
      new (class implements IQuickCommandsStore {
        async load(): Promise<QuickCommandsData> {
          return { groups: manyGroups, commands: [] }
        }
        async save(): Promise<void> {}
        dataFileUri(): vscode.Uri {
          return vscode.Uri.file('/memory/quick-commands.json')
        }
      })()
    )
    await full.load()
    expect((await full.createGroup('新组')).status).toBe('cap')
  })

  it('createGroup：空白名返回 invalid（P3-01 状态语义，不再误报 cap）', async () => {
    const { service } = makeService()
    await service.load()
    expect(await service.createGroup('   ')).toEqual({ status: 'invalid' })
    expect(service.listGroups()).toEqual([])
  })

  it('renameGroup：renamed / duplicate / notfound', async () => {
    const { service } = makeService({
      groups: [
        { id: 'g1', name: 'git' },
        { id: 'g2', name: 'build' },
      ],
    })
    await service.load()
    expect(await service.renameGroup('g1', '  版本控制 ')).toBe('renamed')
    expect(service.listGroups()[0]!.name).toBe('版本控制')
    expect(await service.renameGroup('g1', 'build')).toBe('duplicate')
    expect(await service.renameGroup('gX', 'x')).toBe('notfound')
  })

  it('removeGroup：组内命令回落未分组；不存在 false', async () => {
    const { service, store } = makeService({
      groups: [{ id: 'g1', name: 'git' }],
      commands: [
        { id: 'c1', name: 'a', command: 'ls', groupId: 'g1' },
        { id: 'c2', name: 'b', command: 'pwd', groupId: null },
      ],
    })
    await service.load()
    expect(await service.removeGroup('g1')).toBe(true)
    expect(service.listGroups()).toEqual([])
    expect(service.get('c1')!.groupId).toBeNull()
    expect(store.data.groups).toEqual([])
    expect(await service.removeGroup('gX')).toBe(false)
  })

  it('removeCommand：移除成功 / 不存在 false', async () => {
    const { service } = makeService({ commands: [{ id: 'c1', name: 'a', command: 'ls' }] })
    await service.load()
    expect(await service.removeCommand('c1')).toBe(true)
    expect(service.listCommands()).toEqual([])
    expect(await service.removeCommand('c1')).toBe(false)
  })

  it('recordExecution：回写 lastUsedAt/useCount 并落盘', async () => {
    const { service, store } = makeService({
      commands: [{ id: 'c1', name: 'a', command: 'ls', useCount: 2 }],
    })
    await service.load()
    await service.recordExecution('c1')
    const item = service.get('c1')!
    expect(item.useCount).toBe(3)
    expect(typeof item.lastUsedAt).toBe('string')
    expect(store.data.commands[0]!.useCount).toBe(3)
  })

  it('每次成功持久化触发 onDidChange', async () => {
    const { service } = makeService()
    await service.load()
    let fired = 0
    service.onDidChange(() => {
      fired += 1
    })
    await service.addCommand({ command: 'ls', groupId: null })
    expect(fired).toBeGreaterThan(0)
  })
})

describe('命令序列（v5.1.0：多行条目逐条执行）', () => {
  const NL = String.fromCharCode(10)

  it('splitCommandSequence：按行拆分 / trim / 去空行；单行返回 1 条', () => {
    expect(splitCommandSequence(['  npm ci ', '', 'npm test'].join(NL))).toEqual([
      'npm ci',
      'npm test',
    ])
    expect(splitCommandSequence(`a${String.fromCharCode(13)}${NL}b`)).toEqual(['a', 'b'])
    expect(splitCommandSequence('ls')).toEqual(['ls'])
    expect(splitCommandSequence('   ')).toEqual([])
    expect(isCommandSequence(['a', 'b'].join(NL))).toBe(true)
    expect(isCommandSequence('ls')).toBe(false)
  })

  function makeSequenceService(lines: string[]): {
    service: QuickCommandsService
    store: FakeStore
  } {
    const store = new FakeStore()
    store.data = {
      groups: [],
      commands: [
        {
          id: 'c1',
          name: 'build',
          command: lines.join(NL),
          groupId: null,
          addedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    }
    const service = new QuickCommandsService(store, {
      getReuseTerminal: () => false,
      getSequenceIntervalMs: () => 0,
    })
    return { service, store }
  }

  it('execute：按行逐条 sendText（顺序与文本一致），执行记录只回写一次', async () => {
    __resetStubs()
    __stubs.workspaceFolders = [{ uri: vscode.Uri.file('/ws-root'), name: 'ws', index: 0 }]
    const { service } = makeSequenceService(['npm ci', 'npm run build', 'npm test'])
    await service.load()
    await service.execute(service.get('c1')!)

    const sends = __stubs.recorded
      .filter((entry) => entry.kind === 'terminalSendText')
      .map((entry) => (entry.args[0] as { text: string; shouldExecute: boolean }).text)
    expect(sends).toEqual(['npm ci', 'npm run build', 'npm test'])
    expect(service.get('c1')!.useCount).toBe(1)
  })

  it('execute：某条发送异常 → 立即停止并抛出带序号错误，不回写执行次数', async () => {
    __resetStubs()
    const terminal = {
      show: vi.fn(),
      exitStatus: undefined,
      sendText: vi.fn((text: string) => {
        if (text === 'bad') {
          throw new Error('terminal disposed')
        }
      }),
    }
    const spy = vi.spyOn(vscode.window, 'createTerminal').mockReturnValue(terminal as never)
    try {
      const { service } = makeSequenceService(['ok-1', 'bad', 'ok-3'])
      await service.load()
      await expect(service.execute(service.get('c1')!)).rejects.toThrow('命令序列第 2 条发送失败')
      expect(terminal.sendText).toHaveBeenCalledTimes(2)
      expect(service.get('c1')!.useCount).toBeUndefined()
    } finally {
      spy.mockRestore()
    }
  })
})

describe('QuickCommandsService.execute（专用终端，v3.5）', () => {
  beforeEach(() => {
    __resetStubs()
  })

  function recordedOf(kind: string): { kind: string; args: unknown[] }[] {
    return __stubs.recorded.filter((entry) => entry.kind === kind)
  }

  it('首次执行：创建专用终端（cwd=工作区首目录）→ show → sendText 原样执行 → 回写 useCount', async () => {
    __stubs.workspaceFolders = [{ uri: vscode.Uri.file('/ws-root'), name: 'ws', index: 0 }]
    const { service } = makeService({
      commands: [{ id: 'c1', name: 'a', command: 'git push --force-with-lease' }],
    })
    await service.load()
    await service.execute(service.get('c1')!)

    const creates = recordedOf('createTerminal')
    expect(creates).toHaveLength(1)
    const options = creates[0]!.args[0] as { name?: string; cwd?: { fsPath: string } }
    expect(options.name).toBe('QuickCommand')
    expect(options.cwd?.fsPath).toContain('ws-root')

    const shows = recordedOf('terminalShow')
    expect(shows).toHaveLength(1)

    const sends = recordedOf('terminalSendText')
    expect(sends).toHaveLength(1)
    expect(sends[0]!.args[0]).toMatchObject({
      name: 'QuickCommand',
      text: 'git push --force-with-lease',
      shouldExecute: true,
    })
    expect(service.get('c1')!.useCount).toBe(1)
    expect(typeof service.get('c1')!.lastUsedAt).toBe('string')
  })

  it('二次执行复用既有终端（仅一次 createTerminal；Review Focus 4 的正常面）', async () => {
    __stubs.workspaceFolders = [{ uri: vscode.Uri.file('/ws-root'), name: 'ws', index: 0 }]
    const { service } = makeService({ commands: [{ id: 'c1', name: 'a', command: 'ls' }] })
    await service.load()
    await service.execute(service.get('c1')!)
    await service.execute(service.get('c1')!)
    expect(recordedOf('createTerminal')).toHaveLength(1)
    expect(recordedOf('terminalSendText')).toHaveLength(2)
  })

  it('终端被用户关闭（exitStatus 置值）后再次执行 → 自动重建', async () => {
    __stubs.workspaceFolders = [{ uri: vscode.Uri.file('/ws-root'), name: 'ws', index: 0 }]
    const { service } = makeService({ commands: [{ id: 'c1', name: 'a', command: 'ls' }] })
    await service.load()
    await service.execute(service.get('c1')!)
    __stubs.terminals[0]!.exitStatus = { reason: 'closed' }
    await service.execute(service.get('c1')!)
    expect(recordedOf('createTerminal')).toHaveLength(2)
    expect(recordedOf('terminalSendText')).toHaveLength(2)
  })

  it('配置 quickCommandReuseTerminal=false → 每次执行新建终端', async () => {
    __stubs.workspaceFolders = [{ uri: vscode.Uri.file('/ws-root'), name: 'ws', index: 0 }]
    __setConfig('extStarter', 'quickCommandReuseTerminal', false)
    const { service } = makeService({ commands: [{ id: 'c1', name: 'a', command: 'ls' }] })
    await service.load()
    await service.execute(service.get('c1')!)
    await service.execute(service.get('c1')!)
    expect(recordedOf('createTerminal')).toHaveLength(2)
  })

  it('getReuseTerminal 注入 false → 每次新建（不读配置）', async () => {
    const store = new FakeStore()
    store.data = {
      groups: [],
      commands: [{ id: 'c1', name: 'a', command: 'ls', groupId: null, addedAt: 't' }],
    }
    const service = new QuickCommandsService(store, { getReuseTerminal: () => false })
    await service.load()
    await service.execute(service.get('c1')!)
    await service.execute(service.get('c1')!)
    expect(recordedOf('createTerminal')).toHaveLength(2)
  })

  it('无工作区 → createTerminal 的 cwd 为 undefined（VSCode 默认位置）', async () => {
    __stubs.workspaceFolders = undefined
    const { service } = makeService({ commands: [{ id: 'c1', name: 'a', command: 'ls' }] })
    await service.load()
    await service.execute(service.get('c1')!)
    const options = recordedOf('createTerminal')[0]!.args[0] as { cwd?: unknown }
    expect(options.cwd).toBeUndefined()
  })
})

describe('写前重读（17 方案阶段 1，P1-1）', () => {
  it('addCommand：加载后外部新增的命令不被内存旧列表覆盖（另一窗口/手改文件场景）', async () => {
    const store = new FakeStore()
    const service = new QuickCommandsService(store)
    await service.load()
    // 模拟另一窗口 / 用户手改数据后追加的命令（FakeStore.load 每次深拷贝最新 data）
    store.data = {
      groups: [],
      commands: [
        { id: 'ext-1', name: '外部', command: 'external-cmd', groupId: null, addedAt: 't' },
      ],
    }
    const result = await service.addCommand({ command: 'local-cmd' })
    expect(result.status).toBe('added')
    // 修复前：内存旧列表（空）整文件覆盖 → 外部条目丢失；修复后：写前重读保留外部条目
    expect(store.data.commands.some((item) => item.id === 'ext-1')).toBe(true)
    expect(store.data.commands).toHaveLength(2)
  })

  it('重读失败（非 FileNotFound IO 错误）：变更中止且不落盘，队列可恢复', async () => {
    let failRead = false
    const store = new FakeStore()
    // 让 load 抛错模拟磁盘 IO 故障（非 FileNotFound）
    failRead = true
    const failing = new Proxy(store, {
      get(target, prop, receiver) {
        if (prop === 'load') {
          return async () => {
            if (failRead) {
              throw new Error('EBUSY')
            }
            return target.load()
          }
        }
        return Reflect.get(target, prop, receiver)
      },
    })
    const wrapped = new QuickCommandsService(failing)
    await wrapped.load()
    await expect(wrapped.addCommand({ command: 'local-cmd' })).rejects.toThrow('EBUSY')
    failRead = false
    expect((await wrapped.addCommand({ command: 'local-cmd' })).status).toBe('added')
  })

  it('首次变更等待加载完成：激活期 load 未返回时写入不抹掉已有数据（加载先行）', async () => {
    let releaseLoad: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      releaseLoad = resolve
    })
    const store = new FakeStore()
    store.data = {
      groups: [],
      commands: [{ id: 'seed-1', name: '既有', command: 'seed-cmd', groupId: null, addedAt: 't' }],
    }
    const gated = new Proxy(store, {
      get(target, prop, receiver) {
        if (prop === 'load') {
          return async () => {
            await gate
            return target.load()
          }
        }
        return Reflect.get(target, prop, receiver)
      },
    })
    const service = new QuickCommandsService(gated)
    // 模拟激活期后台加载尚未完成（未 await）
    const loading = service.load()
    const adding = service.addCommand({ command: 'local-cmd' })
    releaseLoad?.()
    await loading
    expect((await adding).status).toBe('added')
    expect(store.data.commands.some((item) => item.id === 'seed-1')).toBe(true)
  })
})

describe('体验优化新增能力（18 方案）', () => {
  beforeEach(() => {
    __resetStubs()
  })

  it('addCommand：说明落盘并触发 onDidAddCommand（供树内定位）', async () => {
    const { service, store } = makeService()
    await service.load()
    const added: string[] = []
    service.onDidAddCommand((item) => added.push(item.id))
    expect(service.isLoaded).toBe(true)
    const result = await service.addCommand({ command: 'git push', description: ' 部署用 ' })
    expect(result.status).toBe('added')
    if (result.status !== 'added') return
    expect(result.item.description).toBe('部署用')
    expect(store.data.commands[0]!.description).toBe('部署用')
    expect(added).toEqual([result.item.id])
  })

  it('updateCommandMeta：名称/说明/分组一次更新；非法字段整笔拒绝', async () => {
    const { service } = makeService({
      groups: [{ id: 'g1', name: 'git' }],
      commands: [{ id: 'c1', name: 'a', command: 'ls' }],
    })
    await service.load()
    expect(
      await service.updateCommandMeta('c1', {
        name: ' 推送 ',
        description: '上线用',
        groupId: 'g1',
      })
    ).toBe(true)
    const item = service.get('c1')!
    expect(item).toMatchObject({ name: '推送', description: '上线用', groupId: 'g1' })
    expect(await service.updateCommandMeta('c1', { name: '  ' })).toBe(false)
    expect(await service.updateCommandMeta('c1', { groupId: '不存在' })).toBe(false)
    expect(await service.updateCommandMeta('不存在', { name: 'x' })).toBe(false)
  })

  it('restoreCommand：按原条目撤销删除；分组已删回落未分组；重复/满额拒绝', async () => {
    const { service } = makeService({
      groups: [{ id: 'g1', name: 'git' }],
      commands: [{ id: 'c1', name: 'push', command: 'git push', groupId: 'g1' }],
    })
    await service.load()
    const removed = service.get('c1')!
    await service.removeCommand('c1')
    expect(await service.restoreCommand(removed)).toBe(true)
    expect(service.get('c1')).toEqual(removed)
    expect(await service.restoreCommand(removed)).toBe(false)
    await service.removeGroup('g1')
    await service.removeCommand('c1')
    expect(await service.restoreCommand(removed)).toBe(true)
    expect(service.get('c1')!.groupId).toBeNull()
  })

  it('reload：手改文件后重读内存并按新数据渲染', async () => {
    const { service, store } = makeService()
    await service.load()
    store.data = {
      groups: [],
      commands: [{ id: 'ext', name: '外部', command: 'external', groupId: null, addedAt: 't' }],
    }
    await service.reload()
    expect(service.listCommands().map((item) => item.id)).toEqual(['ext'])
  })

  it('文件监听：外部变更去抖 0ms 后自动重读（手改 JSON 场景）', async () => {
    const store = new FakeStore()
    store.data = { groups: [], commands: [] }
    const service = new QuickCommandsService(store, { getReloadDebounceMs: () => 0 })
    await service.load()
    store.data = {
      groups: [],
      commands: [{ id: 'ext', name: '外部', command: 'external', groupId: null, addedAt: 't' }],
    }
    expect(__stubs.fileWatchers).toHaveLength(1)
    __stubs.fileWatchers[0]!.__fireChange()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(service.listCommands().map((item) => item.id)).toEqual(['ext'])
    service.dispose()
  })
})
