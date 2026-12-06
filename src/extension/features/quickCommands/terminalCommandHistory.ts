import * as vscode from 'vscode'

/**
 * 终端「最近执行命令」历史（v5.3.1，19 方案）。
 *
 * 为什么不复用选区桥接：`workbench.action.terminal.copySelection` 读的是**当前选区**，
 * 用户刚执行完一条命令时通常没有选区，因此"提取最近命令"必然落空。稳定版读取
 * 已执行命令的唯一途径是 Shell Integration 的 `onDidStartTerminalShellExecution`
 * （VS Code ≥ 1.82，本项目 engines ^1.85 已覆盖）。
 *
 * 契约：纯内存、不落盘、按终端隔离；订阅失败只是 historical 不可用（降级由命令壳处理），
 * 绝不影响扩展激活；dispose 释放订阅。
 */

interface CommandRecord {
  terminal: vscode.Terminal
  command: string
  at: number
}

/** 同时跟踪的终端上限（超出淘汰最旧；避免长期开窗后无界增长）。 */
export const MAX_TRACKED_TERMINALS = 16

type ShellStartListener = (event: vscode.TerminalShellExecutionStartEvent) => void

/** 终端对象身份 → 稳定 key（同名终端如多个 bash 不会串台）。 */
const terminalIds = new WeakMap<object, string>()
let nextTerminalId = 0

function terminalKey(terminal: vscode.Terminal): string {
  let id = terminalIds.get(terminal)
  if (id === undefined) {
    id = `terminal-${++nextTerminalId}`
    terminalIds.set(terminal, id)
  }
  return id
}

export class TerminalCommandHistory implements vscode.Disposable {
  private readonly records = new Map<string, CommandRecord>()
  private readonly subscription: vscode.Disposable | undefined
  private unavailable = false

  constructor(
    subscribe: (listener: ShellStartListener) => vscode.Disposable = (listener) =>
      vscode.window.onDidStartTerminalShellExecution(listener)
  ) {
    try {
      this.subscription = subscribe((event) => this.record(event))
    } catch {
      // Shell Integration API 缺失 / 宿主旧版：标记不可用，命令壳改用粘贴兜底。
      this.unavailable = true
    }
  }

  /** 事件订阅是否可用（false = 没有稳定途径读取最近命令）。 */
  get available(): boolean {
    return !this.unavailable
  }

  /** 记录一条命令；测试可直接注入，生产由事件订阅触发。 */
  record(event: vscode.TerminalShellExecutionStartEvent): void {
    const command = event.execution.commandLine.value.trim()
    if (command.length === 0) {
      return
    }
    const key = terminalKey(event.terminal)
    // 先删后插：Map 的插入顺序即"最近使用"顺序，淘汰时取最旧。
    this.records.delete(key)
    this.records.set(key, { terminal: event.terminal, command, at: Date.now() })
    while (this.records.size > MAX_TRACKED_TERMINALS) {
      const oldest = this.records.keys().next()
      if (oldest.done) {
        break
      }
      this.records.delete(oldest.value)
    }
  }

  /** 取指定终端（缺省当前活动终端）最近一条命令。 */
  recentCommandOf(terminal?: vscode.Terminal): string | undefined {
    const target = terminal ?? vscode.window.activeTerminal
    if (!target) {
      return undefined
    }
    return this.records.get(terminalKey(target))?.command
  }

  /** 诊断 / 测试用：当前跟踪的终端数。 */
  get size(): number {
    return this.records.size
  }

  dispose(): void {
    this.subscription?.dispose()
    this.records.clear()
  }
}
