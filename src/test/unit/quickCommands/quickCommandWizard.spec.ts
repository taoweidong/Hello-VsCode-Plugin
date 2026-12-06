import { beforeEach, describe, expect, it } from 'vitest'
import * as vscode from 'vscode'
import {
  QuickCommandsService,
  MAX_SEQUENCE_LINES,
  type IQuickCommandsStore,
  type QuickCommandsData,
} from '../../../extension/features/quickCommands/quickCommandsService'
import {
  buildCommandPreviewItems,
  buildGroupPickItems,
  CLIPBOARD_BUTTON,
  initialWizardState,
  runQuickCommandWizard,
  validateCommandText,
  validateWizardName,
} from '../../../extension/features/quickCommands/quickCommandWizard'
import { __resetStubs, __stubs } from '../stubs/vscode'
import { fakeWizardPickFactory } from './wizardTestUtils'

/**
 * 四步向导（18 方案）：纯校验函数、条目构建与完整步骤流转。
 * 错误分支用最小假服务驱动，正常流程用假 QuickPick 工厂串行应答。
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

function makeService(data: QuickCommandsData = { groups: [], commands: [] }): QuickCommandsService {
  const store = new FakeStore()
  store.data = data
  return new QuickCommandsService(store)
}

const at = (id: string, command: string, name = id) => ({
  id,
  name,
  command,
  groupId: null,
  addedAt: '2026-01-01T00:00:00.000Z',
})

describe('向导纯函数（校验 / 条目构建 / 初始状态）', () => {
  beforeEach(() => __resetStubs())

  it('命令校验：空 / 超行 / 重复 / 上限 / 编辑排除自身', async () => {
    const service = makeService({
      groups: [],
      commands: Array.from({ length: 200 }, (_, index) => at(`c${index}`, `cmd-${index}`)),
    })
    await service.load()
    expect(validateCommandText('  ', service)).toBe('命令文本不能为空')
    expect(
      validateCommandText(
        Array.from({ length: MAX_SEQUENCE_LINES + 1 }, (_, i) => `c${i}`).join('\n'),
        service
      )
    ).toContain('最多 50 条')
    expect(validateCommandText('cmd-0', service)).toContain('已存在相同命令')
    expect(validateCommandText('new', service)).toContain('上限')
    expect(validateCommandText('cmd-0', service, 'c0')).toBeUndefined()
  })

  it('名称校验：空阻断；重名仅提醒不阻断', async () => {
    const service = makeService({ groups: [], commands: [at('c1', 'ls', 'push')] })
    await service.load()
    expect(validateWizardName('  ', service)).toBe('别名不能为空')
    expect(validateWizardName('push', service)).toContain('已有 1 条同名命令')
    expect(validateWizardName('push', service, 'c1')).toBeUndefined()
  })

  it('序列预览逐行编号；分组条目含未分组与新建入口', async () => {
    const service = makeService({
      groups: [{ id: 'g1', name: 'git', createdAt: 't' }],
      commands: [],
    })
    await service.load()
    expect(buildCommandPreviewItems(['a', 'b']).map((item) => item.label)).toEqual([
      '$(check) 1. a',
      '$(check) 2. b',
    ])
    expect(buildGroupPickItems(service).map((item) => item.label)).toEqual([
      'git',
      '未分组',
      '$(add) 新建分组…',
    ])
  })

  it('初始状态：新增取智能默认名；编辑保留全部字段', () => {
    expect(initialWizardState({ command: 'git push' })).toMatchObject({
      command: 'git push',
      name: 'git push',
      description: '',
      groupId: null,
    })
    expect(
      initialWizardState({
        command: 'ls',
        name: '列目录',
        description: '说明',
        groupId: 'g1',
        excludeId: 'c1',
      })
    ).toMatchObject({ name: '列目录', description: '说明', groupId: 'g1' })
  })
})

describe('runQuickCommandWizard（四步流转）', () => {
  beforeEach(() => __resetStubs())

  it('新增：命令 → 名称 → 说明 → 分组，返回完整字段', async () => {
    const service = makeService({
      groups: [{ id: 'g1', name: 'git', createdAt: 't' }],
      commands: [],
    })
    await service.load()
    const wizard = fakeWizardPickFactory()
    __stubs.dialogQueue.push('git push origin main', 'push', groupPick('g1'))

    const result = await runQuickCommandWizard(service, wizard.factory)

    expect(result).toMatchObject({
      command: 'git push origin main',
      name: 'push',
      description: '',
      groupId: 'g1',
    })
    expect(wizard.picks.map((pick) => pick.step)).toEqual([1, 2, 3, 4])
    expect(wizard.picks.every((pick) => pick.ignoreFocusOut && pick.totalSteps === 4)).toBe(true)
    expect(wizard.picks[0]!.buttons).toContain(CLIPBOARD_BUTTON)
  })

  it('取消：首步直接返回 undefined，不产生后续步骤', async () => {
    const service = makeService()
    await service.load()
    const wizard = fakeWizardPickFactory()
    expect(await runQuickCommandWizard(service, wizard.factory)).toBeUndefined()
    expect(wizard.picks).toHaveLength(1)
  })

  it('返回：第二步可回退到命令步骤且保留已填文本', async () => {
    const service = makeService()
    await service.load()
    const wizard = fakeWizardPickFactory()
    __stubs.dialogQueue.push('ls -la', { __back: true }, null)

    const result = await runQuickCommandWizard(service, wizard.factory)

    expect(result).toBeUndefined()
    expect(wizard.picks.map((pick) => pick.step)).toEqual([1, 2, 1])
    expect(wizard.picks[2]!.value).toBe('ls -la')
  })

  it('剪贴板按钮：读取多行 → 逐行预览 → 保存为序列', async () => {
    const service = makeService()
    await service.load()
    const wizard = fakeWizardPickFactory()
    __stubs.dialogQueue.push({ __clipboard: 'npm ci\nnpm test' }, 'build', groupPick(null))

    const result = await runQuickCommandWizard(service, wizard.factory)

    expect(result).toMatchObject({ command: 'npm ci\nnpm test', name: 'build', groupId: null })
    expect(wizard.picks[0]!.items).toHaveLength(2)
  })

  it('分组步骤内联新建分组：重名直接沿用既有分组', async () => {
    const service = makeService({
      groups: [{ id: 'g1', name: 'git', createdAt: 't' }],
      commands: [],
    })
    await service.load()
    const wizard = fakeWizardPickFactory()
    __stubs.dialogQueue.push('git pull', 'pull', { label: '$(add) 新建分组…', create: true }, 'git')

    const result = await runQuickCommandWizard(service, wizard.factory)

    expect(result?.groupId).toBe('g1')
    expect(service.listGroups()).toHaveLength(1)
    expect(__stubs.recorded.some((entry) => entry.kind === 'showInformationMessage')).toBe(true)
  })

  it('终端选区失败提示进入首步 placeholder', async () => {
    const service = makeService()
    await service.load()
    const wizard = fakeWizardPickFactory()
    __stubs.dialogQueue.push('pwd', '当前目录', null)
    await runQuickCommandWizard(service, wizard.factory, {
      notice: '未读到终端选区：请键入命令',
    })
    expect(wizard.picks[0]!.placeholder).toContain('终端选区')
  })
})

function groupPick(groupId: string | null): { label: string; groupId: string | null } {
  return { label: groupId ?? '未分组', groupId }
}
