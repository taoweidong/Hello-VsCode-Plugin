import * as vscode from 'vscode'
import {
  CLIPBOARD_BUTTON,
  type WizardPick,
  type WizardPickFactory,
} from '../../../extension/features/quickCommands/quickCommandWizard'
import { __stubs } from '../stubs/vscode'

/**
 * 向导测试替身：按 `dialogQueue` 串行驱动四步 QuickPick。
 *
 * 规则（让既有的「命令 → 别名 → 分组」用例继续可读）：
 * - 步骤 1 已有预填文本（编辑 / 剪贴板序列 / 终端选区）→ 直接接受预填，不消耗队列；
 * - 步骤 3（说明，可跳过）队列空 → 接受预填值；步骤 4 队列空 → 选「未分组」；
 * - 队列项 `null` = 取消；`{ __back: true }` = 返回；`{ __clipboard: ... }` = 读剪贴板按钮；
 * - 对象应答按字段匹配 `items` 里的条目（groupId / create / label）。
 */
interface SpecialAnswer {
  __back?: boolean
  __clipboard?: string
  __value?: string
  groupId?: string | null
  create?: boolean
  label?: string
}

export class FakeWizardPick implements WizardPick {
  title = ''
  step = 1
  totalSteps = 4
  value = ''
  items: vscode.QuickPickItem[] = []
  selectedItems: readonly vscode.QuickPickItem[] = []
  buttons: readonly vscode.QuickInputButton[] = []
  validationMessage: string | undefined
  placeholder = ''
  ignoreFocusOut = false
  disposed = false

  private readonly accept = new vscode.EventEmitter<void>()
  private readonly hideEmitter = new vscode.EventEmitter<void>()
  private readonly change = new vscode.EventEmitter<string>()
  private readonly button = new vscode.EventEmitter<vscode.QuickInputButton>()

  onDidAccept(listener: () => void): vscode.Disposable {
    return this.accept.event(listener)
  }
  onDidHide(listener: () => void): vscode.Disposable {
    return this.hideEmitter.event(listener)
  }
  onDidChangeValue(listener: (value: string) => void): vscode.Disposable {
    return this.change.event(listener)
  }
  onDidTriggerButton(listener: (button: vscode.QuickInputButton) => void): vscode.Disposable {
    return this.button.event(listener)
  }

  show(): void {
    const prefilled = this.value
    const hasPrefill = prefilled.length > 0
    const head: unknown = __stubs.dialogQueue[0]
    const queueLenBefore = __stubs.dialogQueue.length
    const isCommand =
      isSpecial(head) && ('__value' in head || '__clipboard' in head || '__back' in head)
    const answer: unknown =
      head === null || isCommand
        ? __stubs.dialogQueue.shift() // 显式取消 / 特殊按钮：预填步骤也生效
        : this.step === 3
          ? '' // 说明步骤默认跳过，不消耗后续分组应答
          : this.step === 1 && hasPrefill
            ? undefined
            : __stubs.dialogQueue.shift()

    if (answer === null) {
      this.hideEmitter.fire()
      return
    }
    if (isSpecial(answer) && answer.__back) {
      this.button.fire(vscode.QuickInputButtons.Back)
      return
    }
    if (isSpecial(answer) && answer.__value !== undefined) {
      this.value = answer.__value
      this.change.fire(answer.__value)
      if (this.step === 1 && this.validationMessage) {
        this.hideEmitter.fire()
        return
      }
      this.accept.fire()
      return
    }
    if (isSpecial(answer) && answer.__clipboard !== undefined) {
      __stubs.clipboard = answer.__clipboard
      this.button.fire(CLIPBOARD_BUTTON)
      // 剪贴板读取是异步的：等微任务跑完再回车，模拟用户看完预览后确认。
      setTimeout(() => {
        if (this.step === 1 && this.validationMessage) {
          this.hideEmitter.fire()
        } else {
          this.accept.fire()
        }
      }, 0)
      return
    }
    if (
      isSpecial(answer) &&
      (answer.groupId !== undefined || answer.create !== undefined || answer.label)
    ) {
      const matched =
        this.items.find(
          (item) =>
            (('groupId' in item ? item.groupId : undefined) ?? undefined) === answer.groupId &&
            ('create' in item ? item.create : undefined) === answer.create
        ) ?? this.items.find((item) => item.label === answer.label)
      if (matched) {
        this.selectedItems = [matched]
        this.accept.fire()
        return
      }
      this.hideEmitter.fire()
      return
    }
    if (typeof answer === 'string') {
      this.value = answer
      this.change.fire(answer)
      if (this.step === 1 && this.validationMessage) {
        this.hideEmitter.fire() // 校验阻断：模拟用户放弃
        return
      }
      this.accept.fire()
      return
    }
    if (head === undefined && this.step >= 2 && queueLenBefore === 0) {
      // 队列已空：沿用预填值 / 未分组，让「只关心命令与别名」的用例保持简洁
      if (this.step === 4) {
        const ungrouped = this.items.find((item) => 'groupId' in item && item.groupId === null)
        if (ungrouped) this.selectedItems = [ungrouped]
      }
      this.accept.fire()
      return
    }
    if (this.step === 1 && hasPrefill) {
      this.accept.fire() // 编辑 / 预填流程
      return
    }
    if (this.step === 4) {
      const ungrouped = this.items.find((item) => 'groupId' in item && item.groupId === null)
      if (ungrouped) {
        this.selectedItems = [ungrouped]
        this.accept.fire()
        return
      }
    }
    this.hideEmitter.fire()
  }

  hide(): void {
    this.hideEmitter.fire()
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.accept.dispose()
    this.hideEmitter.dispose()
    this.change.dispose()
    this.button.dispose()
  }
}

function isSpecial(value: unknown): value is SpecialAnswer {
  return typeof value === 'object' && value !== null
}

/** 创建注入命令壳的假工厂，并返回所有步骤的录制对象。 */
export function fakeWizardPickFactory(): { factory: WizardPickFactory; picks: FakeWizardPick[] } {
  const picks: FakeWizardPick[] = []
  return {
    picks,
    factory: () => {
      const pick = new FakeWizardPick()
      picks.push(pick)
      return pick
    },
  }
}
