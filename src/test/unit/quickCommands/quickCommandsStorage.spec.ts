import * as nodeFs from 'node:fs'
import * as nodeOs from 'node:os'
import * as nodePath from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as vscode from 'vscode'
import {
  absorbWorkspaceQuickCommandsFile,
  createQuickCommandsStore,
  JsonQuickCommandsStore,
  QuickCommandsService,
  migrateQuickCommandsMementoToFile,
  MAX_QUICK_COMMANDS,
  QUICK_COMMANDS_GLOBAL_FILE_NAME,
  QUICK_COMMANDS_MEMENTO_KEY,
  QUICK_COMMANDS_SCHEMA_VERSION,
  type QuickCommandsData,
} from '../../../extension/features/quickCommands/quickCommandsService'
import { STORAGE } from '../../../extension/constants'
import { __resetStubs, __stubs, createExtensionContextStub } from '../stubs/vscode'

/**
 * 快捷命令存储（v3.5，16 方案；v5.4.0 / 21 方案：落点统一为插件 globalStorage
 * 明文 JSON，与工作区无关——工作区 `.vscode/quick-commands.json` 仅作历史遗留
 * 文件被吸收）。覆盖信封 + 原子写 + 损坏备份、装配工厂、激活期一次性迁移。
 */

let tmpRoot = ''

async function makeTmpWorkspace(): Promise<string> {
  const root = await nodeFs.promises.mkdtemp(nodePath.join(nodeOs.tmpdir(), 'quick-commands-'))
  await nodeFs.promises.mkdir(nodePath.join(root, '.vscode'))
  return root
}

function setWorkspace(root: string): void {
  __stubs.workspaceFolders = [
    { uri: vscode.Uri.file(root), name: nodePath.basename(root), index: 0 },
  ]
}

/** 21 方案前的历史工作区落点（现仅用于构造「任意路径的 JSON 信封」与本方案的吸收来源）。 */
function quickCommandsFileUri(root: string): vscode.Uri {
  return vscode.Uri.joinPath(vscode.Uri.file(root), '.vscode', 'quick-commands.json')
}

function globalFileUri(root: string): vscode.Uri {
  return vscode.Uri.joinPath(vscode.Uri.file(root), STORAGE.quickCommandsGlobalFileName)
}

const sampleData: QuickCommandsData = {
  groups: [{ id: 'g1', name: 'git', createdAt: '2026-01-01T00:00:00.000Z' }],
  commands: [
    {
      id: 'c1',
      name: 'push',
      command: 'git push origin main',
      groupId: 'g1',
      addedAt: '2026-01-02T00:00:00.000Z',
    },
  ],
}

describe('JsonQuickCommandsStore（工作区文件存储）', () => {
  beforeEach(() => {
    __resetStubs()
  })

  afterEach(async () => {
    if (tmpRoot) {
      await nodeFs.promises.rm(tmpRoot, { recursive: true, force: true })
      tmpRoot = ''
    }
  })

  it('save → load 往返：信封格式落盘且字段一致', async () => {
    tmpRoot = await makeTmpWorkspace()
    setWorkspace(tmpRoot)
    const store = new JsonQuickCommandsStore(quickCommandsFileUri(tmpRoot))
    await store.save(sampleData)
    const loaded = await store.load()
    expect(loaded).toEqual(sampleData)

    const onDisk = JSON.parse(
      await nodeFs.promises.readFile(quickCommandsFileUri(tmpRoot).fsPath, 'utf8')
    ) as Record<string, unknown>
    expect(onDisk.schemaVersion).toBe(QUICK_COMMANDS_SCHEMA_VERSION)
    expect(Object.keys(onDisk)).toEqual(['schemaVersion', 'groups', 'commands'])
  })

  it('文件不存在（首次使用）→ 空数据且不告警', async () => {
    tmpRoot = await makeTmpWorkspace()
    const warnings: string[] = []
    const store = new JsonQuickCommandsStore(quickCommandsFileUri(tmpRoot), {
      onWarning: (message) => warnings.push(message),
    })
    expect(await store.load()).toEqual<QuickCommandsData>({ groups: [], commands: [] })
    expect(warnings).toEqual([])
  })

  it('损坏 JSON → 复制 .corrupt-*.bak 备份后按空数据继续（Review Focus 1）', async () => {
    tmpRoot = await makeTmpWorkspace()
    setWorkspace(tmpRoot)
    const fileUri = quickCommandsFileUri(tmpRoot)
    await nodeFs.promises.writeFile(fileUri.fsPath, '{ 不是 JSON', 'utf8')
    const warnings: string[] = []
    const store = new JsonQuickCommandsStore(fileUri, {
      onWarning: (message) => warnings.push(message),
    })

    expect(await store.load()).toEqual<QuickCommandsData>({ groups: [], commands: [] })

    const dirEntries = await nodeFs.promises.readdir(nodePath.join(tmpRoot, '.vscode'))
    const backups = dirEntries.filter((name) => name.includes('.corrupt-') && name.endsWith('.bak'))
    expect(backups).toHaveLength(1)
    expect(
      await nodeFs.promises.readFile(nodePath.join(tmpRoot, '.vscode', backups[0]!), 'utf8')
    ).toBe('{ 不是 JSON')
    // 原文件保留在原位（favorites 同契约：绝无备份不覆盖）
    expect(await nodeFs.promises.readFile(fileUri.fsPath, 'utf8')).toBe('{ 不是 JSON')
    expect(warnings.join('\n')).toContain('损坏')
  })

  it('BOM 头宽容读取', async () => {
    tmpRoot = await makeTmpWorkspace()
    const fileUri = quickCommandsFileUri(tmpRoot)
    await nodeFs.promises.writeFile(
      fileUri.fsPath,
      `\uFEFF${JSON.stringify({ schemaVersion: 1, groups: [], commands: [] })}`,
      'utf8'
    )
    expect(await new JsonQuickCommandsStore(fileUri).load()).toEqual<QuickCommandsData>({
      groups: [],
      commands: [],
    })
  })

  it('根节点形状不符（顶层数组）→ 备份后按空数据继续', async () => {
    tmpRoot = await makeTmpWorkspace()
    const fileUri = quickCommandsFileUri(tmpRoot)
    await nodeFs.promises.writeFile(fileUri.fsPath, '["legacy"]', 'utf8')
    const warnings: string[] = []
    const store = new JsonQuickCommandsStore(fileUri, {
      onWarning: (message) => warnings.push(message),
    })
    expect(await store.load()).toEqual<QuickCommandsData>({ groups: [], commands: [] })
    expect(warnings.join('\n')).toContain('损坏')
  })
})

describe('QuickCommandsService.ensureDataFile（打开数据文件入口）', () => {
  beforeEach(() => {
    __resetStubs()
  })

  afterEach(async () => {
    if (tmpRoot) {
      await nodeFs.promises.rm(tmpRoot, { recursive: true, force: true })
      tmpRoot = ''
    }
  })

  it('文件缺失 → 写空信封（所见即存储格式）；已存在 → 不改写', async () => {
    tmpRoot = await makeTmpWorkspace()
    setWorkspace(tmpRoot)
    const store = new JsonQuickCommandsStore(quickCommandsFileUri(tmpRoot))
    const service = new QuickCommandsService(store)

    await service.ensureDataFile()
    const envelope = JSON.parse(
      await nodeFs.promises.readFile(quickCommandsFileUri(tmpRoot).fsPath, 'utf8')
    ) as Record<string, unknown>
    expect(envelope).toEqual({
      schemaVersion: QUICK_COMMANDS_SCHEMA_VERSION,
      groups: [],
      commands: [],
    })

    await nodeFs.promises.writeFile(quickCommandsFileUri(tmpRoot).fsPath, 'KEEP', 'utf8')
    await service.ensureDataFile()
    expect(await nodeFs.promises.readFile(quickCommandsFileUri(tmpRoot).fsPath, 'utf8')).toBe(
      'KEEP'
    )
    expect(service.dataFileUri().fsPath).toBe(quickCommandsFileUri(tmpRoot).fsPath)
  })
})

describe('JsonQuickCommandsStore（全局数据源，21 方案唯一实现）', () => {
  beforeEach(() => {
    __resetStubs()
  })

  afterEach(async () => {
    if (tmpRoot) {
      await nodeFs.promises.rm(tmpRoot, { recursive: true, force: true })
      tmpRoot = ''
    }
  })

  it('save → load 往返；dataFileUri 透传传入文件；缺失目录自动创建', async () => {
    tmpRoot = await makeTmpWorkspace()
    const createDirectorySpy = vi.spyOn(vscode.workspace.fs, 'createDirectory')
    try {
      const store = new JsonQuickCommandsStore(globalFileUri(tmpRoot))
      await store.save(sampleData)
      expect(createDirectorySpy).toHaveBeenCalledTimes(1)
      expect(await store.load()).toEqual(sampleData)
      expect(store.dataFileUri().fsPath).toBe(globalFileUri(tmpRoot).fsPath)
    } finally {
      createDirectorySpy.mockRestore()
    }
  })

  it('损坏数据按守卫归一（缺省空数据）', async () => {
    tmpRoot = await makeTmpWorkspace()
    await nodeFs.promises.writeFile(globalFileUri(tmpRoot).fsPath, '{ broken', 'utf8')
    const warnings: string[] = []
    const store = new JsonQuickCommandsStore(globalFileUri(tmpRoot), {
      onWarning: (message) => warnings.push(message),
    })
    expect(await store.load()).toEqual<QuickCommandsData>({ groups: [], commands: [] })
    expect(warnings.join('\n')).toContain('损坏')
  })
})

describe('migrateQuickCommandsMementoToFile（激活期一次性迁移，17 方案阶段 4）', () => {
  beforeEach(() => {
    __resetStubs()
    tmpRoot = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'quick-commands-migrate-'))
  })

  afterEach(async () => {
    __stubs.workspaceFolders = undefined
    await nodeFs.promises.rm(tmpRoot, { recursive: true, force: true })
    tmpRoot = ''
  })

  function makeContext(initial: Record<string, unknown> = {}) {
    const memento = createExtensionContextStub().globalState
    const context = {
      globalState: memento,
      globalStorageUri: vscode.Uri.file(nodePath.join(tmpRoot, 'global-storage')),
    } as unknown as vscode.ExtensionContext
    if (Object.keys(initial).length > 0) {
      for (const [key, value] of Object.entries(initial)) {
        void context.globalState.update(key, value)
      }
    }
    return { memento, context }
  }

  it('无旧数据 → 静默跳过（不写文件）', async () => {
    const { memento, context } = makeContext()
    await expect(migrateQuickCommandsMementoToFile(context)).resolves.toBe(false)
    expect(memento.get(QUICK_COMMANDS_MEMENTO_KEY)).toBeUndefined()
  })

  it('全局文件已存在 → 旧键作废清除，不覆盖文件', async () => {
    const { memento, context } = makeContext({ [QUICK_COMMANDS_MEMENTO_KEY]: sampleData })
    nodeFs.mkdirSync(nodePath.join(tmpRoot, 'global-storage'), { recursive: true })
    // 全局文件已存在（globalStorage 目录内）
    await nodeFs.promises.writeFile(
      nodePath.join(tmpRoot, 'global-storage', STORAGE.quickCommandsGlobalFileName),
      'KEEP',
      'utf8'
    )
    await expect(migrateQuickCommandsMementoToFile(context)).resolves.toBe(false)
    expect(memento.get(QUICK_COMMANDS_MEMENTO_KEY)).toBeUndefined()
    expect(
      await nodeFs.promises.readFile(
        nodePath.join(tmpRoot, 'global-storage', STORAGE.quickCommandsGlobalFileName),
        'utf8'
      )
    ).toBe('KEEP')
  })

  it('文件不存在 → 归一化写入信封 + 清旧键 + onMigrated 回调一次', async () => {
    const { memento, context } = makeContext({ [QUICK_COMMANDS_MEMENTO_KEY]: sampleData })
    const migrated: vscode.Uri[] = []
    await expect(
      migrateQuickCommandsMementoToFile(context, { onMigrated: (uri) => migrated.push(uri) })
    ).resolves.toBe(true)
    expect(memento.get(QUICK_COMMANDS_MEMENTO_KEY)).toBeUndefined()
    expect(migrated).toHaveLength(1)
    const envelope = JSON.parse(
      await nodeFs.promises.readFile(
        nodePath.join(tmpRoot, 'global-storage', STORAGE.quickCommandsGlobalFileName),
        'utf8'
      )
    ) as Record<string, unknown>
    expect(envelope.schemaVersion).toBe(QUICK_COMMANDS_SCHEMA_VERSION)
    expect(envelope.groups).toEqual(sampleData.groups)
    expect(envelope.commands).toEqual(sampleData.commands)
  })

  it('写失败 → 错误上抛，旧键保留', async () => {
    const { memento, context } = makeContext({ [QUICK_COMMANDS_MEMENTO_KEY]: sampleData })
    const writeFileSpy = vi
      .spyOn(vscode.workspace.fs, 'writeFile')
      .mockRejectedValueOnce(Object.assign(new Error('disk full'), { code: 'EACCES' }))
    try {
      await expect(migrateQuickCommandsMementoToFile(context)).rejects.toThrow()
    } finally {
      writeFileSpy.mockRestore()
    }
    expect(memento.get(QUICK_COMMANDS_MEMENTO_KEY)).toEqual(sampleData)
  })
})

describe('createQuickCommandsStore（装配工厂）', () => {
  beforeEach(() => {
    __resetStubs()
  })

  afterEach(async () => {
    __stubs.workspaceFolders = undefined
    if (tmpRoot) {
      await nodeFs.promises.rm(tmpRoot, { recursive: true, force: true })
      tmpRoot = ''
    }
  })

  it('恒指向 globalStorage 明文 JSON：有工作区也不落 .vscode（21 方案去分支）', async () => {
    tmpRoot = await makeTmpWorkspace()
    setWorkspace(tmpRoot)
    const context = createExtensionContextStub() as unknown as {
      globalStorageUri: vscode.Uri
    } & vscode.ExtensionContext
    context.globalStorageUri = vscode.Uri.file(nodePath.join(tmpRoot, 'global-storage'))
    const store = createQuickCommandsStore(context as unknown as never)
    expect(store).toBeInstanceOf(JsonQuickCommandsStore)
    expect(store.dataFileUri().fsPath).toBe(
      vscode.Uri.joinPath(context.globalStorageUri, QUICK_COMMANDS_GLOBAL_FILE_NAME).fsPath
    )
    await store.save(sampleData)
    const onDisk = JSON.parse(
      await nodeFs.promises.readFile(
        nodePath.join(tmpRoot, 'global-storage', STORAGE.quickCommandsGlobalFileName),
        'utf8'
      )
    ) as Record<string, unknown>
    expect(onDisk.schemaVersion).toBe(QUICK_COMMANDS_SCHEMA_VERSION)
    // 关键断言：工作区目录下不再产生任何数据文件
    expect(nodeFs.existsSync(quickCommandsFileUri(tmpRoot).fsPath)).toBe(false)
  })

  it('无工作区同样指向 globalStorage（与有工作区分支完全一致）', async () => {
    tmpRoot = await makeTmpWorkspace()
    __stubs.workspaceFolders = undefined
    const context = createExtensionContextStub() as unknown as {
      globalStorageUri: vscode.Uri
    } & vscode.ExtensionContext
    context.globalStorageUri = vscode.Uri.file(nodePath.join(tmpRoot, 'global-storage'))
    const store = createQuickCommandsStore(context as unknown as never)
    expect(store.dataFileUri().fsPath).toBe(
      vscode.Uri.joinPath(context.globalStorageUri, QUICK_COMMANDS_GLOBAL_FILE_NAME).fsPath
    )
  })
})

describe('absorbWorkspaceQuickCommandsFile（21 方案：工作区旧文件合并）', () => {
  function globalStore(): JsonQuickCommandsStore {
    return new JsonQuickCommandsStore(globalFileUri(tmpRoot))
  }

  async function writeLegacy(data: unknown): Promise<void> {
    await nodeFs.promises.writeFile(
      quickCommandsFileUri(tmpRoot).fsPath,
      JSON.stringify(data),
      'utf8'
    )
  }

  function makeCtx(): {
    context: vscode.ExtensionContext
    workspaceState: ReturnType<typeof createExtensionContextStub>['workspaceState']
  } {
    const context = createExtensionContextStub()
    context.globalStorageUri = vscode.Uri.file(nodePath.join(tmpRoot, 'global-storage'))
    return {
      context: context as unknown as vscode.ExtensionContext,
      workspaceState: context.workspaceState,
    }
  }

  beforeEach(async () => {
    __resetStubs()
    tmpRoot = await makeTmpWorkspace()
    setWorkspace(tmpRoot)
  })

  afterEach(async () => {
    __stubs.workspaceFolders = undefined
    if (tmpRoot) {
      await nodeFs.promises.rm(tmpRoot, { recursive: true, force: true })
      tmpRoot = ''
    }
  })

  it('① 无旧文件：no-op 并打标（后续激活不再 stat）', async () => {
    const { context, workspaceState } = makeCtx()
    const result = await absorbWorkspaceQuickCommandsFile(context, globalStore())
    expect(result).toEqual({ found: false, added: 0, skipped: 0 })
    expect(workspaceState.get(STORAGE.quickCommandsAbsorbMarkerKey)).toBe(true)
  })

  it('② 合并：新分组并入、命令按全文去重、旧文件保留', async () => {
    const store = globalStore()
    await store.save({ groups: [], commands: [] })
    await writeLegacy({
      schemaVersion: 1,
      groups: [{ id: 'g1', name: 'git', createdAt: '2026-01-01T00:00:00.000Z' }],
      commands: [
        { id: 'c1', name: 'status', command: 'git status', groupId: 'g1', addedAt: 't1' },
        { id: 'c2', name: 'log', command: 'git log', groupId: 'g1', addedAt: 't2' },
      ],
    })
    const { context } = makeCtx()
    const merged: unknown[] = []
    const result = await absorbWorkspaceQuickCommandsFile(context, store, {
      onMerged: (value) => merged.push(value),
    })
    expect(result.found).toBe(true)
    expect(result.added).toBe(2)
    expect(result.addedGroups).toBe(1)
    expect(merged).toHaveLength(1)
    const data = await store.load()
    expect(data.groups.map((group) => group.name)).toEqual(['git'])
    expect(data.commands.map((item) => item.command)).toEqual(['git status', 'git log'])
    expect(nodeFs.existsSync(quickCommandsFileUri(tmpRoot).fsPath)).toBe(true)
  })

  it('③ 同名分组复用现有 id 并重映射组内命令（不产生重复分组）', async () => {
    const store = globalStore()
    await store.save({
      groups: [{ id: 'g-local', name: 'git', createdAt: 't' }],
      commands: [],
    })
    await writeLegacy({
      groups: [{ id: 'g-legacy', name: 'git', createdAt: 't' }],
      commands: [{ id: 'c1', command: 'git status', groupId: 'g-legacy', addedAt: 't' }],
    })
    const { context } = makeCtx()
    await absorbWorkspaceQuickCommandsFile(context, store)
    const data = await store.load()
    expect(data.groups).toHaveLength(1)
    expect(data.groups[0]?.id).toBe('g-local')
    expect(data.commands[0]?.groupId).toBe('g-local')
  })

  it('④ 旧分组 id 与现有冲突（不同名）：换新 id 并重映射命令引用', async () => {
    const store = globalStore()
    await store.save({ groups: [{ id: 'dup', name: '部署', createdAt: 't' }], commands: [] })
    await writeLegacy({
      groups: [{ id: 'dup', name: '构建', createdAt: 't' }],
      commands: [{ id: 'c1', command: 'make build', groupId: 'dup', addedAt: 't' }],
    })
    const { context } = makeCtx()
    await absorbWorkspaceQuickCommandsFile(context, store)
    const data = await store.load()
    const buildGroup = data.groups.find((group) => group.name === '构建')
    expect(buildGroup).toBeDefined()
    expect(buildGroup?.id).not.toBe('dup')
    expect(data.commands[0]?.groupId).toBe(buildGroup?.id)
  })

  it('⑤ 重复命令跳过（skipped 计数）', async () => {
    const store = globalStore()
    await store.save({
      groups: [],
      commands: [{ id: 'c0', name: 'ls', command: 'ls -la', groupId: null, addedAt: 't' }],
    })
    await writeLegacy({ commands: [{ id: 'c1', command: 'ls -la', groupId: null, addedAt: 't' }] })
    const { context } = makeCtx()
    const result = await absorbWorkspaceQuickCommandsFile(context, store)
    expect(result.added).toBe(0)
    expect(result.skipped).toBe(1)
    await expect(store.load()).resolves.toMatchObject({ commands: [{ id: 'c0' }] })
  })

  it('⑥ 旧文件损坏：跳过合并、不打标（可重试）、原文件保留', async () => {
    await nodeFs.promises.writeFile(quickCommandsFileUri(tmpRoot).fsPath, '{broken', 'utf8')
    const { context, workspaceState } = makeCtx()
    const warnings: string[] = []
    const result = await absorbWorkspaceQuickCommandsFile(context, globalStore(), {
      onWarning: (message) => warnings.push(message),
    })
    expect(result.found).toBe(true)
    expect(result.added).toBe(0)
    expect(workspaceState.get(STORAGE.quickCommandsAbsorbMarkerKey)).toBeUndefined()
    expect(warnings.join('\n')).toContain('无法解析')
    expect(nodeFs.existsSync(quickCommandsFileUri(tmpRoot).fsPath)).toBe(true)
  })

  it('⑦ 写失败：不打标（下次激活重试），旧文件保留', async () => {
    await writeLegacy({ commands: [{ id: 'c1', command: 'ls', groupId: null, addedAt: 't' }] })
    const failing = {
      load: async () => ({ groups: [], commands: [] }) as QuickCommandsData,
      save: async () => {
        throw new Error('disk full')
      },
      dataFileUri: () => vscode.Uri.file('/memory/quick-commands.json'),
    }
    const { context, workspaceState } = makeCtx()
    await expect(absorbWorkspaceQuickCommandsFile(context, failing)).rejects.toThrow('disk full')
    expect(workspaceState.get(STORAGE.quickCommandsAbsorbMarkerKey)).toBeUndefined()
    expect(nodeFs.existsSync(quickCommandsFileUri(tmpRoot).fsPath)).toBe(true)
  })

  it('⑧ 合并后超上限：裁剪并告警（added 只计落库条数）', async () => {
    const store = globalStore()
    await store.save({
      groups: [],
      commands: Array.from({ length: 100 }, (_, index) => ({
        id: `keep-${index}`,
        name: `全局${index}`,
        command: `keep ${index}`,
        groupId: null,
        addedAt: 't',
      })),
    })
    await writeLegacy({
      commands: Array.from({ length: 150 }, (_, index) => ({
        id: `legacy-${index}`,
        command: `legacy ${index}`,
        groupId: null,
        addedAt: 't',
      })),
    })
    const warnings: string[] = []
    const { context } = makeCtx()
    const result = await absorbWorkspaceQuickCommandsFile(context, store, {
      onWarning: (message) => warnings.push(message),
    })
    expect(warnings.join('\n')).toContain(`超上限 ${MAX_QUICK_COMMANDS}`)
    const data = await store.load()
    expect(data.commands).toHaveLength(MAX_QUICK_COMMANDS)
    // 并入的旧命令（150 条）全部落库；合并后超限的部分从列表尾部（最旧）裁掉
    expect(result.added).toBe(150)
    expect(data.commands.some((item) => item.command === 'legacy 0')).toBe(true)
  })

  it('⑨ 无工作区：no-op 且不打标（之后打开工作区仍需吸收）', async () => {
    __stubs.workspaceFolders = undefined
    const { context, workspaceState } = makeCtx()
    const result = await absorbWorkspaceQuickCommandsFile(context, globalStore())
    expect(result.found).toBe(false)
    expect(workspaceState.get(STORAGE.quickCommandsAbsorbMarkerKey)).toBeUndefined()
  })
})
