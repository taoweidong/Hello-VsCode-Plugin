import * as vscode from 'vscode'
import {
  MAX_QUICK_COMMAND_GROUPS,
  MAX_QUICK_COMMANDS,
  MAX_SEQUENCE_LINES,
  splitCommandSequence,
  UNGROUPED_LABEL,
  type QuickCommandGroup,
  type QuickCommandItem,
  type QuickCommandsService,
} from '../features/quickCommands/quickCommandsService'
import { readTerminalSelectionViaClipboard } from '../features/quickCommands/terminalSelection'
import type { TerminalCommandHistory } from '../features/quickCommands/terminalCommandHistory'
import {
  runQuickCommandWizard,
  type QuickCommandWizardInput,
  type WizardPick,
  type WizardPickFactory,
} from '../features/quickCommands/quickCommandWizard'
import { COMMAND } from '../constants'
import { requireTreeItem, type CommandRegistrar, showError } from './shared'
import { reasonOf } from '../services/errors'

/**
 * 快捷命令场景命令分组（v3.5，16 方案）——12 条命令的薄壳，全部委托 QuickCommandsService。
 *
 * - addQuickCommand：InputBox 命令文本 → 别名（默认首词）→ QuickPick 选分组（可新建）；
 * - captureTerminalSelection：活动终端 → 剪贴板桥接读选区（16 方案 §4.2），
 *   无终端/无选区/桥接失败一律降级粘贴 InputBox，绝不抛错给用户；
 * - quickRunCommands：QuickPick 全量命令（分组 Separator 分节），回车即在终端执行；
 * - 带参命令（execute/edit/rename/move/copy/remove + 分组两个）无参调用只提示不抛错。
 */

export interface QuickCommandsCommandDeps {
  quickCommands: QuickCommandsService
  /** 新增 / 恢复后在树中展开并选中（index.ts 注入 TreeView.reveal）。 */
  revealCommand?: (id: string) => void
  /** 测试注入的 QuickPick 工厂；缺省使用原生 createQuickPick。 */
  createQuickPick?: WizardPickFactory
  /** 终端最近执行命令历史（19 方案：无选区时的兜底来源；缺省退化为原选区/粘贴路径）。 */
  terminalCommandHistory?: TerminalCommandHistory
}

const nativePickFactory: WizardPickFactory = () =>
  vscode.window.createQuickPick() as unknown as WizardPick

function isQuickCommandItem(value: unknown): value is QuickCommandItem {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { id?: unknown }).id === 'string' &&
    typeof (value as { command?: unknown }).command === 'string'
  )
}

function isQuickCommandGroup(value: unknown): value is QuickCommandGroup {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { id?: unknown }).id === 'string' &&
    typeof (value as { name?: unknown }).name === 'string' &&
    typeof (value as { command?: unknown }).command !== 'string'
  )
}

interface GroupPickItem extends vscode.QuickPickItem {
  groupId?: string | null
  create?: boolean
}

/**
 * 分组选择 QuickPick：分组列表（Separator 分节）+ 未分组 + 可选「新建分组…」。
 * 返回 undefined = 用户取消；否则 { groupId }（null = 未分组）。
 */
async function pickGroup(
  quickCommands: QuickCommandsService,
  options: { allowCreate: boolean }
): Promise<{ groupId: string | null } | undefined> {
  const items: GroupPickItem[] = []
  const groups = quickCommands.listGroups()
  if (groups.length > 0) {
    items.push({ label: '分组', kind: vscode.QuickPickItemKind.Separator })
    for (const group of groups) {
      items.push({ label: group.name, groupId: group.id })
    }
  }
  items.push({ label: UNGROUPED_LABEL, kind: vscode.QuickPickItemKind.Separator })
  items.push({ label: UNGROUPED_LABEL, groupId: null })
  if (options.allowCreate) {
    items.push({ label: '$(add) 新建分组…', create: true })
  }
  const picked = await vscode.window.showQuickPick(items, { placeHolder: '选择分组…' })
  if (!picked) {
    return undefined
  }
  const pick = picked as GroupPickItem
  if (pick.create) {
    const name = await vscode.window.showInputBox({ prompt: '新分组名称' })
    if (name === undefined || name.trim().length === 0) {
      return undefined
    }
    const result = await quickCommands.createGroup(name)
    if (result.status === 'created') {
      return { groupId: result.group.id }
    }
    if (result.status === 'duplicate') {
      void vscode.window.showInformationMessage(`分组「${result.existing.name}」已存在，直接使用。`)
      return { groupId: result.existing.id }
    }
    if (result.status === 'invalid') {
      return undefined // 空白名（P3-01：独立状态，不再误报数量上限）
    }
    void vscode.window.showWarningMessage(`分组数量已达上限（${MAX_QUICK_COMMAND_GROUPS} 个）。`)
    return undefined
  }
  return { groupId: pick.groupId ?? null }
}

/**
 * 四步向导 + 入库（新增 / 序列 / 终端选区共用）。
 * 成功后通知带「执行 / 撤销」动作，并请求树内定位。
 */
async function commitWizard(
  deps: QuickCommandsCommandDeps,
  input: QuickCommandWizardInput
): Promise<void> {
  const { quickCommands } = deps
  const result = await runQuickCommandWizard(
    quickCommands,
    deps.createQuickPick ?? nativePickFactory,
    input
  )
  if (!result) {
    return
  }
  try {
    const added = await quickCommands.addCommand(result)
    if (added.status === 'added') {
      const lineCount = splitCommandSequence(added.item.command).length
      deps.revealCommand?.(added.item.id)
      const message =
        lineCount > 1
          ? `已收藏命令序列「${added.item.name}」（${lineCount} 条）`
          : `已收藏快捷命令「${added.item.name}」`
      void vscode.window
        .showInformationMessage(`${message}。`, '执行', '撤销')
        .then(async (choice) => {
          if (choice === '执行') {
            try {
              await quickCommands.execute(added.item)
            } catch (err) {
              showError(err)
            }
          } else if (choice === '撤销') {
            await quickCommands.restoreCommand(added.item).catch(showError)
          }
        })
    } else if (added.status === 'duplicate') {
      void vscode.window
        .showInformationMessage(
          `已存在相同命令：「${added.existing.name}」（不重复收藏）。`,
          '定位已有'
        )
        .then((choice) => {
          if (choice === '定位已有') {
            deps.revealCommand?.(added.existing.id)
          }
        })
    } else if (added.status === 'cap') {
      void vscode.window.showWarningMessage(`快捷命令数量已达上限（${MAX_QUICK_COMMANDS} 条）。`)
    } else {
      void vscode.window.showWarningMessage('命令文本不能为空。')
    }
  } catch (err) {
    showError(err)
  }
}

/** QuickPick 快速执行的条目形态（分组 Separator 分节 + 未分组节）。 */
interface RunPickItem extends vscode.QuickPickItem {
  item?: QuickCommandItem
}

function buildRunItems(quickCommands: QuickCommandsService): RunPickItem[] {
  const items: RunPickItem[] = []
  const commands = quickCommands.listCommands()
  // 「最近使用」置顶（≤5 条），与任务管理器「最近运行」同构；无使用记录不进本节。
  const recent = [...commands]
    .filter((item) => item.lastUsedAt)
    .sort((a, b) => (b.lastUsedAt ?? '').localeCompare(a.lastUsedAt ?? ''))
    .slice(0, 5)
  if (recent.length > 0) {
    items.push({ label: '最近使用', kind: vscode.QuickPickItemKind.Separator })
    items.push(...recent.map((item) => runItemOf(item, undefined)))
  }
  for (const group of quickCommands.listGroups()) {
    const children = commands.filter((entry) => entry.groupId === group.id)
    if (children.length === 0) {
      continue
    }
    items.push({ label: group.name, kind: vscode.QuickPickItemKind.Separator })
    items.push(...children.map((item) => runItemOf(item, group.name)))
  }
  const ungrouped = commands.filter((entry) => entry.groupId === null)
  if (ungrouped.length > 0) {
    items.push({ label: UNGROUPED_LABEL, kind: vscode.QuickPickItemKind.Separator })
    items.push(...ungrouped.map((item) => runItemOf(item, UNGROUPED_LABEL)))
  }
  return items
}

function runItemOf(item: QuickCommandItem, groupName: string | undefined): RunPickItem {
  const lines = splitCommandSequence(item.command)
  const preview = (lines[0] ?? '').replace(/\s+/g, ' ').trim()
  const trigger = lines.length > 1 ? `回车逐条执行 · ${lines.length} 条` : '回车在终端执行'
  const status = item.useCount
    ? `已执行 ${item.useCount} 次 · 最近 ${new Date(item.lastUsedAt ?? item.addedAt).toLocaleDateString()}`
    : '从未执行'
  return {
    label: item.name,
    description:
      item.description || (lines.length > 1 ? `${preview}（序列 · ${lines.length} 条）` : preview),
    detail: `${groupName ?? '最近使用'} · ${trigger} · ${status}`,
    item,
  }
}

export function registerQuickCommandsCommands(
  register: CommandRegistrar,
  deps: QuickCommandsCommandDeps
): void {
  const { quickCommands } = deps

  register(COMMAND.addQuickCommand, async () => {
    await commitWizard(deps, {})
  })

  // v5.1.0：新增命令序列——读剪贴板多行文本，每行一条，保存为一个多行条目；
  // 执行时按行拆分、逐条 sendText（300ms 间隔），见 QuickCommandsService.execute
  register(COMMAND.addQuickCommandSequence, async () => {
    let text: string
    try {
      text = await vscode.env.clipboard.readText()
    } catch (err) {
      showError(err)
      return
    }
    const lines = splitCommandSequence(text)
    if (lines.length === 0) {
      void vscode.window.showInformationMessage(
        '剪贴板为空：请先复制多行命令（每行一条），再执行「新增命令序列」。'
      )
      return
    }
    if (lines.length > MAX_SEQUENCE_LINES) {
      void vscode.window.showWarningMessage(
        `命令序列最多 ${MAX_SEQUENCE_LINES} 条（剪贴板当前 ${lines.length} 条）。`
      )
      return
    }
    await commitWizard(deps, { command: lines.join(String.fromCharCode(10)) })
  })

  register(COMMAND.captureTerminalSelection, async () => {
    // 三级降级（19 方案）：显式选区 → Shell Integration 最近命令 → 向导内粘贴。
    // 不弹第二个浮层；读不到时只在向导首步提示，用户仍可直接键入或点剪贴板按钮。
    const terminal = vscode.window.activeTerminal
    const selected = terminal ? await readTerminalSelectionViaClipboard() : undefined
    const recent =
      selected === undefined ? deps.terminalCommandHistory?.recentCommandOf(terminal) : undefined
    const commandText = selected ?? recent
    const notice = commandText
      ? undefined
      : deps.terminalCommandHistory?.available === false
        ? '未读到终端命令：Shell 集成不可用，请键入命令或点「从剪贴板读取」按钮'
        : '未读到终端命令：请先执行或选中一条命令，也可键入或点「从剪贴板读取」按钮'
    await commitWizard(deps, { command: commandText, notice })
  })

  register(COMMAND.quickRunCommands, async () => {
    if (quickCommands.listCommands().length === 0) {
      void vscode.window.showInformationMessage('快捷命令为空：先新增或从终端收藏一条命令。')
      return
    }
    const picked = (await vscode.window.showQuickPick(buildRunItems(quickCommands), {
      placeHolder: '执行快捷命令…',
      matchOnDescription: true,
      matchOnDetail: true,
    })) as RunPickItem | undefined
    if (!picked?.item) {
      return
    }
    try {
      await quickCommands.execute(picked.item)
    } catch (err) {
      showError(err)
    }
  })

  register(COMMAND.executeQuickCommand, async (arg?: unknown) => {
    const item = requireTreeItem(arg, isQuickCommandItem, `请从「快捷命令」视图执行快捷命令。`)
    if (!item) {
      return
    }
    try {
      await quickCommands.execute(item)
    } catch (err) {
      showError(err)
    }
  })

  register(COMMAND.editQuickCommand, async (arg?: unknown) => {
    const item = requireTreeItem(arg, isQuickCommandItem, `请从「快捷命令」视图编辑命令。`)
    if (!item) {
      return
    }
    // 编辑合一：命令 / 名称 / 说明 / 分组在同一向导里改；序列首步逐行预览，
    // 可用「从剪贴板读取」按钮整体替换——不再需要「先复制再回来点编辑」。
    const edited = await runQuickCommandWizard(
      quickCommands,
      deps.createQuickPick ?? nativePickFactory,
      {
        command: item.command,
        name: item.name,
        description: item.description ?? '',
        groupId: item.groupId,
        excludeId: item.id,
      }
    )
    if (!edited) {
      return
    }
    try {
      const textResult = await quickCommands.updateCommandText(item.id, edited.command)
      if (textResult === 'duplicate') {
        void vscode.window.showInformationMessage('已存在相同命令，不重复收藏。')
        return
      }
      if (textResult === 'empty') {
        void vscode.window.showWarningMessage('命令文本不能为空。')
        return
      }
      if (textResult === 'notfound') {
        void vscode.window.showInformationMessage('快捷命令已不存在。')
        return
      }
      await quickCommands.updateCommandMeta(item.id, {
        name: edited.name,
        description: edited.description,
        groupId: edited.groupId,
      })
      const lineCount = splitCommandSequence(edited.command).length
      void vscode.window.showInformationMessage(
        lineCount > 1
          ? `已更新命令序列「${edited.name}」（${lineCount} 条）。`
          : `已更新「${edited.name}」。`
      )
    } catch (err) {
      showError(err)
    }
  })

  register(COMMAND.renameQuickCommand, async (arg?: unknown) => {
    const item = requireTreeItem(arg, isQuickCommandItem, `请从「快捷命令」视图重命名别名。`)
    if (!item) {
      return
    }
    const name = await vscode.window.showInputBox({
      prompt: '新的快捷命令别名',
      value: item.name,
    })
    if (name === undefined) {
      return
    }
    try {
      const renamed = await quickCommands.renameCommand(item.id, name)
      if (!renamed) {
        void vscode.window.showInformationMessage('别名不能为空，或快捷命令已不存在。')
      }
    } catch (err) {
      showError(err)
    }
  })

  register(COMMAND.moveQuickCommandToGroup, async (arg?: unknown) => {
    const item = requireTreeItem(arg, isQuickCommandItem, `请从「快捷命令」视图移动到分组。`)
    if (!item) {
      return
    }
    const group = await pickGroup(quickCommands, { allowCreate: true })
    if (group === undefined) {
      return
    }
    try {
      const moved = await quickCommands.moveCommandToGroup(item.id, group.groupId)
      if (!moved) {
        void vscode.window.showInformationMessage('分组不存在，或快捷命令已不存在。')
      }
    } catch (err) {
      showError(err)
    }
  })

  register(COMMAND.copyQuickCommand, async (arg?: unknown) => {
    const item = requireTreeItem(arg, isQuickCommandItem, `请从「快捷命令」视图复制命令文本。`)
    if (!item) {
      return
    }
    try {
      await vscode.env.clipboard.writeText(item.command)
      void vscode.window.showInformationMessage(`已复制命令：${item.command}`)
    } catch (err) {
      showError(err)
    }
  })

  register(COMMAND.removeQuickCommand, async (arg?: unknown) => {
    const item = requireTreeItem(arg, isQuickCommandItem, `请从「快捷命令」视图删除快捷命令。`)
    if (!item) {
      return
    }
    try {
      const removed = await quickCommands.removeCommand(item.id)
      if (removed) {
        void vscode.window
          .showInformationMessage(`已删除快捷命令「${item.name}」。`, '撤销')
          .then(async (choice) => {
            if (choice !== '撤销') {
              return
            }
            try {
              if (await quickCommands.restoreCommand(item)) {
                deps.revealCommand?.(item.id)
              }
            } catch (err) {
              showError(err)
            }
          })
      }
    } catch (err) {
      showError(err)
    }
  })

  register(COMMAND.createQuickCommandGroup, async () => {
    const name = await vscode.window.showInputBox({ prompt: '新分组名称' })
    if (name === undefined || name.trim().length === 0) {
      return
    }
    try {
      const result = await quickCommands.createGroup(name)
      if (result.status === 'created') {
        void vscode.window.showInformationMessage(`已创建分组「${result.group.name}」。`)
      } else if (result.status === 'duplicate') {
        void vscode.window.showInformationMessage(`分组「${result.existing.name}」已存在。`)
      } else if (result.status === 'invalid') {
        void vscode.window.showInformationMessage('分组名不能为空。')
      } else {
        void vscode.window.showWarningMessage(
          `分组数量已达上限（${MAX_QUICK_COMMAND_GROUPS} 个）。`
        )
      }
    } catch (err) {
      showError(err)
    }
  })

  register(COMMAND.renameQuickCommandGroup, async (arg?: unknown) => {
    const group = requireTreeItem(
      arg,
      isQuickCommandGroup,
      `请从「快捷命令」视图的分组节点重命名分组。`
    )
    if (!group) {
      return
    }
    const name = await vscode.window.showInputBox({
      prompt: '新的分组名称',
      value: group.name,
    })
    if (name === undefined) {
      return
    }
    try {
      const result = await quickCommands.renameGroup(group.id, name)
      if (result === 'duplicate') {
        void vscode.window.showInformationMessage('已存在同名分组。')
      } else if (result === 'notfound') {
        void vscode.window.showInformationMessage('分组不存在，或名称为空。')
      }
    } catch (err) {
      showError(err)
    }
  })

  register(COMMAND.removeQuickCommandGroup, async (arg?: unknown) => {
    const group = requireTreeItem(
      arg,
      isQuickCommandGroup,
      `请从「快捷命令」视图的分组节点删除分组。`
    )
    if (!group) {
      return
    }
    const count = quickCommands.listCommands().filter((entry) => entry.groupId === group.id).length
    const answer = await vscode.window.showWarningMessage(
      count > 0
        ? `删除分组「${group.name}」？组内 ${count} 条命令将回落到未分组。`
        : `删除空分组「${group.name}」？`,
      { modal: true },
      '删除'
    )
    if (answer !== '删除') {
      return
    }
    try {
      const removed = await quickCommands.removeGroup(group.id)
      if (removed) {
        void vscode.window.showInformationMessage(`已删除分组「${group.name}」。`)
      }
    } catch (err) {
      showError(err)
    }
  })

  // 17 方案阶段 4（对齐 15 方案）：打开数据文件——文件缺失先写空信封（所见即存储
  // 格式），手动备份/迁移直接拷该文件
  register(COMMAND.openQuickCommandsDataFile, async () => {
    try {
      await quickCommands.ensureDataFile()
      await vscode.commands.executeCommand('vscode.open', quickCommands.dataFileUri())
    } catch (err) {
      void vscode.window.showErrorMessage(
        err instanceof Error ? reasonOf(err) : `操作失败：${reasonOf(err)}`
      )
    }
  })

  // 18 方案：刷新 / 加载失败重试 / 手改数据文件后的手动同步入口。
  register(COMMAND.refreshQuickCommands, async () => {
    try {
      await quickCommands.reload()
    } catch (err) {
      showError(err)
    }
  })
}
