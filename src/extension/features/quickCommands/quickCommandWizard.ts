import * as vscode from 'vscode'
import {
  defaultAlias,
  MAX_QUICK_COMMAND_GROUPS,
  MAX_QUICK_COMMANDS,
  MAX_SEQUENCE_LINES,
  splitCommandSequence,
  type QuickCommandsService,
} from './quickCommandsService'
import { reasonOf } from '../../services/errors'

/**
 * 快捷命令四步向导（18 方案 §5.1）：命令 → 名称 → 说明 → 分组。
 *
 * 分层：本文件的纯函数负责步骤流转 / 默认值 / 校验 / 条目构建，不碰 UI；
 * `runQuickCommandWizard` 只通过注入的 `WizardPickFactory` 操作原生 QuickPick，
 * 测试可注入假工厂而不需要真实宿主事件。三个新增入口（手动 / 剪贴板序列 /
 * 终端选区）与「编辑…」共用本向导，只有初始状态不同。
 */

export interface QuickCommandWizardInput {
  /** 预填命令文本（单条或序列；序列以换行连接） */
  command?: string
  /** 预填别名 */
  name?: string
  /** 预填说明 */
  description?: string
  /** 预填分组 */
  groupId?: string | null
  /** 编辑模式：排除自身命令文本的重复检测 */
  excludeId?: string
  /** 首步提示（终端选区读取失败时引导用户粘贴） */
  notice?: string
}

/** 命令步骤的「从剪贴板读取」按钮（与 Back 区分）。 */
export const CLIPBOARD_BUTTON: vscode.QuickInputButton = {
  iconPath: new vscode.ThemeIcon('clippy'),
  tooltip: '从剪贴板读取（多行）',
}

export interface QuickCommandWizardResult {
  command: string
  name: string
  description: string
  groupId: string | null
}

/** 原生 QuickPick 的最小消费面（便于测试注入）。 */
export interface WizardPick {
  title: string
  step: number
  totalSteps: number
  value: string
  items: vscode.QuickPickItem[]
  selectedItems?: readonly vscode.QuickPickItem[]
  buttons: readonly vscode.QuickInputButton[]
  validationMessage: string | undefined
  placeholder: string
  ignoreFocusOut: boolean
  onDidAccept(listener: () => void): vscode.Disposable
  onDidHide(listener: () => void): vscode.Disposable
  onDidChangeValue(listener: (value: string) => void): vscode.Disposable
  onDidTriggerButton(listener: (button: vscode.QuickInputButton) => void): vscode.Disposable
  show(): void
  hide(): void
  dispose(): void
}

export type WizardPickFactory = () => WizardPick

export type StepOutcome =
  | { kind: 'accept'; value: string; item?: vscode.QuickPickItem }
  | { kind: 'back' }
  | { kind: 'cancel' }

interface GroupPickItem extends vscode.QuickPickItem {
  groupId?: string | null
  create?: boolean
}

/** 命令步骤校验：空 / 超行 / 总数上限 / 全文重复（编辑时排除自身）。 */
export function validateCommandText(
  value: string,
  service: QuickCommandsService,
  excludeId?: string
): string | undefined {
  const text = value.trim()
  if (text.length === 0) {
    return '命令文本不能为空'
  }
  const lines = splitCommandSequence(text)
  if (lines.length > MAX_SEQUENCE_LINES) {
    return `命令序列最多 ${MAX_SEQUENCE_LINES} 条（当前 ${lines.length} 条）`
  }
  const duplicate = service
    .listCommands()
    .find((item) => item.id !== excludeId && item.command === text)
  if (duplicate) {
    return `已存在相同命令「${duplicate.name}」`
  }
  if (excludeId === undefined && service.listCommands().length >= MAX_QUICK_COMMANDS) {
    return `快捷命令数量已达上限（${MAX_QUICK_COMMANDS} 条）`
  }
  return undefined
}

/** 名称步骤校验：空阻断；重名仅提醒（不强制唯一，历史数据允许同名）。 */
export function validateWizardName(
  value: string,
  service: QuickCommandsService,
  excludeId?: string
): string | undefined {
  const name = value.trim()
  if (name.length === 0) {
    return '别名不能为空'
  }
  const same = service.listCommands().filter((item) => item.id !== excludeId && item.name === name)
  return same.length > 0 ? `已有 ${same.length} 条同名命令，建议换一个更易识别的别名` : undefined
}

/** 序列逐行预览条目（QuickPick 输入框为单行，多行只经剪贴板按钮进入）。 */
export function buildCommandPreviewItems(lines: string[]): vscode.QuickPickItem[] {
  return lines.map((line, index) => ({
    label: `$(check) ${index + 1}. ${line}`,
    description: index === 0 && lines.length > 1 ? `序列 · ${lines.length} 条` : undefined,
  }))
}

/** 分组步骤条目：显式分组 + 未分组 + 新建分组… */
export function buildGroupPickItems(service: QuickCommandsService): GroupPickItem[] {
  const items: GroupPickItem[] = []
  for (const group of service.listGroups()) {
    items.push({ label: group.name, groupId: group.id })
  }
  items.push({ label: '未分组', groupId: null })
  items.push({ label: '$(add) 新建分组…', create: true })
  return items
}

/** 初始状态：编辑模式保留原字段；新增模式用智能默认名。 */
export function initialWizardState(input: QuickCommandWizardInput): QuickCommandWizardResult {
  return {
    command: input.command ?? '',
    name: input.name ?? defaultAlias(input.command ?? ''),
    description: input.description ?? '',
    groupId: input.groupId === undefined ? null : input.groupId,
  }
}

async function showStep(
  createPick: WizardPickFactory,
  options: {
    title: string
    step: number
    value: string
    items?: vscode.QuickPickItem[]
    placeholder: string
    validationMessage?: string
    /** 校验未通过时是否阻断回车（命令步骤阻断；名称重名只提醒）。 */
    blockValidation?: boolean
    /** 命令步骤的额外按钮（从剪贴板读取多行）。 */
    extraButtons?: vscode.QuickInputButton[]
    onExtraButton?: (button: vscode.QuickInputButton, pick: WizardPick) => void
    onValueChange?: (pick: WizardPick, value: string) => void
  }
): Promise<StepOutcome> {
  const pick = createPick()
  pick.title = options.title
  pick.step = options.step
  pick.totalSteps = 4
  pick.value = options.value
  pick.items = options.items ?? []
  pick.placeholder = options.placeholder
  pick.validationMessage = options.validationMessage
  pick.ignoreFocusOut = true
  pick.buttons = [vscode.QuickInputButtons.Back, ...(options.extraButtons ?? [])]
  return await new Promise<StepOutcome>((resolve) => {
    let settled = false
    const finish = (outcome: StepOutcome): void => {
      if (settled) return
      settled = true
      resolve(outcome)
      pick.dispose()
    }
    pick.onDidAccept(() => {
      if (options.blockValidation && pick.validationMessage) return // 命令步骤校验未过：留在当前步
      finish({ kind: 'accept', value: pick.value, item: pick.selectedItems?.[0] })
    })
    pick.onDidHide(() => finish({ kind: 'cancel' }))
    pick.onDidChangeValue((value) => options.onValueChange?.(pick, value))
    pick.onDidTriggerButton((button) => {
      if (button === vscode.QuickInputButtons.Back) {
        finish({ kind: 'back' })
      } else {
        options.onExtraButton?.(button, pick)
      }
    })
    pick.show()
  })
}

/** 新建分组的内联输入：复用服务状态机，重复名直接沿用既有组。 */
async function resolveGroupId(
  item: GroupPickItem,
  service: QuickCommandsService
): Promise<string | null | undefined> {
  if (!item.create) {
    return item.groupId ?? null
  }
  const name = await vscode.window.showInputBox({ prompt: '新分组名称', ignoreFocusOut: true })
  if (name === undefined || name.trim().length === 0) {
    return undefined
  }
  const result = await service.createGroup(name)
  if (result.status === 'created') {
    return result.group.id
  }
  if (result.status === 'duplicate') {
    void vscode.window.showInformationMessage(`分组「${result.existing.name}」已存在，直接使用。`)
    return result.existing.id
  }
  if (result.status === 'invalid') {
    return undefined
  }
  void vscode.window.showWarningMessage(`分组数量已达上限（${MAX_QUICK_COMMAND_GROUPS} 个）。`)
  return undefined
}

/**
 * 运行向导。返回 undefined = 用户取消（不落盘）；否则返回四步收集到的完整字段。
 */
export async function runQuickCommandWizard(
  service: QuickCommandsService,
  createPick: WizardPickFactory,
  input: QuickCommandWizardInput = {}
): Promise<QuickCommandWizardResult | undefined> {
  let state = initialWizardState(input)
  let step = 1
  let previewLines = input.command ? splitCommandSequence(input.command) : []
  let previewMode = previewLines.length > 1

  while (step >= 1 && step <= 4) {
    if (step === 1) {
      const outcome = await showStep(createPick, {
        title: '快捷命令',
        step,
        value: state.command,
        items: previewMode ? buildCommandPreviewItems(previewLines) : [],
        placeholder: input.notice ?? '输入命令；多行序列请点「从剪贴板读取」按钮',
        blockValidation: true,
        validationMessage: validateCommandText(state.command, service, input.excludeId),
        extraButtons: [CLIPBOARD_BUTTON],
        onExtraButton: (button, pick) => {
          if (button !== CLIPBOARD_BUTTON) return
          void (async () => {
            try {
              const text = await vscode.env.clipboard.readText()
              const lines = splitCommandSequence(text)
              if (lines.length === 0) {
                pick.validationMessage = '剪贴板为空：请先复制命令'
                return
              }
              if (lines.length > MAX_SEQUENCE_LINES) {
                pick.validationMessage = `命令序列最多 ${MAX_SEQUENCE_LINES} 条`
                return
              }
              previewLines = lines
              previewMode = true
              pick.value = ''
              pick.items = buildCommandPreviewItems(lines)
              pick.validationMessage = validateCommandText(
                lines.join('\n'),
                service,
                input.excludeId
              )
            } catch (err) {
              pick.validationMessage = `读取剪贴板失败：${reasonOf(err)}`
            }
          })()
        },
        onValueChange: (pick, value) => {
          if (value !== '' && previewMode) {
            previewMode = false
            pick.items = []
          }
          pick.validationMessage = validateCommandText(value, service, input.excludeId)
        },
      })
      if (outcome.kind === 'cancel') return undefined
      if (outcome.kind === 'back') {
        return undefined // 第一步返回 = 取消
      }
      const typed = outcome.value.trim()
      state = {
        ...state,
        command: typed.length > 0 ? typed : previewMode ? previewLines.join('\n') : '',
      }
      step += 1
      continue
    }

    if (step === 2) {
      const outcome = await showStep(createPick, {
        title: '快捷命令',
        step,
        value: state.name || defaultAlias(state.command),
        placeholder: '别名（留空使用智能默认名）',
        validationMessage: validateWizardName(state.name, service, input.excludeId),
        onValueChange: (pick, value) => {
          pick.validationMessage = validateWizardName(value, service, input.excludeId)
        },
      })
      if (outcome.kind === 'cancel') return undefined
      if (outcome.kind === 'back') {
        step -= 1
        continue
      }
      state = { ...state, name: outcome.value.trim() || defaultAlias(state.command) }
      step += 1
      continue
    }

    if (step === 3) {
      const outcome = await showStep(createPick, {
        title: '快捷命令',
        step,
        value: state.description,
        placeholder: '这条命令做什么？（可留空，回车跳过）',
      })
      if (outcome.kind === 'cancel') return undefined
      if (outcome.kind === 'back') {
        step -= 1
        continue
      }
      state = { ...state, description: outcome.value.trim() }
      step += 1
      continue
    }

    const outcome = await showStep(createPick, {
      title: '快捷命令',
      step,
      value: '',
      items: buildGroupPickItems(service),
      placeholder: '选择分组（回车确认）',
    })
    if (outcome.kind === 'cancel') return undefined
    if (outcome.kind === 'back') {
      step -= 1
      continue
    }
    const picked = outcome.item as GroupPickItem | undefined
    const groupId = picked ? await resolveGroupId(picked, service) : undefined
    if (groupId === undefined) {
      continue // 建组取消 / 超限 / 未选中：留在分组步骤
    }
    return { ...state, groupId }
  }
  return undefined
}
