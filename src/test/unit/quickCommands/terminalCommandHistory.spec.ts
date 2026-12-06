import { beforeEach, describe, expect, it, vi } from 'vitest'
import type * as vscode from 'vscode'
import {
  MAX_TRACKED_TERMINALS,
  TerminalCommandHistory,
} from '../../../extension/features/quickCommands/terminalCommandHistory'
import { __fireShellExecution, __resetStubs, __stubs, Terminal } from '../stubs/vscode'

/** 测试桩终端只实现消费面，按结构化 cast 供生产签名使用（宿主 tsconfig 无完整 Terminal 桩类型）。 */
const asTerminal = (terminal: Terminal): vscode.Terminal => terminal as unknown as vscode.Terminal

/**
 * 终端最近命令历史（v5.3.1，19 方案）：Shell Integration 事件 → 按终端隔离的最近一条；
 * 纯内存、订阅失败降级、dispose 释放，不依赖剪贴板或选区。
 */
describe('TerminalCommandHistory（终端最近命令）', () => {
  beforeEach(() => __resetStubs())

  it('订阅事件后取活动终端最近一条命令，重复执行取最新', () => {
    const terminal = new Terminal('bash')
    __stubs.activeTerminal = terminal
    const history = new TerminalCommandHistory()
    try {
      expect(history.available).toBe(true)
      expect(history.recentCommandOf()).toBeUndefined()
      __fireShellExecution(terminal, 'git status')
      expect(history.recentCommandOf()).toBe('git status')
      __fireShellExecution(terminal, 'git push')
      expect(history.recentCommandOf()).toBe('git push')
    } finally {
      history.dispose()
    }
  })

  it('多终端隔离：同名终端按对象身份区分，切换活动终端不串台', () => {
    const first = new Terminal('bash')
    const second = new Terminal('bash')
    __stubs.activeTerminal = first
    const history = new TerminalCommandHistory()
    try {
      __fireShellExecution(first, 'echo A')
      __fireShellExecution(second, 'echo B')
      expect(history.recentCommandOf()).toBe('echo A')
      __stubs.activeTerminal = second
      expect(history.recentCommandOf()).toBe('echo B')
      expect(history.recentCommandOf(asTerminal(first))).toBe('echo A')
    } finally {
      history.dispose()
    }
  })

  it('空白命令行忽略；无活动终端返回 undefined', () => {
    const terminal = new Terminal('bash')
    __stubs.activeTerminal = terminal
    const history = new TerminalCommandHistory()
    try {
      __fireShellExecution(terminal, '   \n ')
      expect(history.recentCommandOf()).toBeUndefined()
      __fireShellExecution(terminal, 'pwd')
      __stubs.activeTerminal = undefined
      expect(history.recentCommandOf()).toBeUndefined()
      expect(history.recentCommandOf(asTerminal(terminal))).toBe('pwd')
    } finally {
      history.dispose()
    }
  })

  it('超过终端上限淘汰最旧记录', () => {
    const history = new TerminalCommandHistory()
    try {
      const terminals = Array.from({ length: MAX_TRACKED_TERMINALS + 3 }, (_, i) => {
        const terminal = new Terminal(`t${i}`)
        __fireShellExecution(terminal, `cmd-${i}`)
        return terminal
      })
      expect(history.size).toBe(MAX_TRACKED_TERMINALS)
      expect(history.recentCommandOf(asTerminal(terminals[0]!))).toBeUndefined()
      expect(history.recentCommandOf(asTerminal(terminals.at(-1)!))).toBe(
        `cmd-${MAX_TRACKED_TERMINALS + 2}`
      )
    } finally {
      history.dispose()
    }
  })

  it('订阅抛错 → available=false 且不影响调用方；dispose 释放订阅与记录', () => {
    const terminal = new Terminal('bash')
    __stubs.activeTerminal = terminal
    const history = new TerminalCommandHistory(() => {
      throw new Error('Shell Integration API 不可用')
    })
    expect(history.available).toBe(false)
    expect(history.recentCommandOf()).toBeUndefined()

    const disposable = { dispose: vi.fn() }
    let emit: ((event: vscode.TerminalShellExecutionStartEvent) => void) | undefined
    const injected = new TerminalCommandHistory((listener) => {
      emit = listener
      return disposable
    })
    emit!({
      terminal: asTerminal(terminal),
      execution: { commandLine: { value: 'echo injected' } },
    } as unknown as vscode.TerminalShellExecutionStartEvent)
    expect(injected.recentCommandOf()).toBe('echo injected')
    injected.dispose()
    expect(disposable.dispose).toHaveBeenCalledOnce()
    expect(injected.size).toBe(0)
  })
})
