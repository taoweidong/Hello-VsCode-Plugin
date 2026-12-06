import * as vscode from 'vscode'
import { reasonOf } from '../../services/errors'
import type { Logger, ScopedLogger } from '../../services/logger'
import { taskKey } from './taskSource'

/**
 * 任务运行态跟踪（v2.3，10 方案 §7.6 / §8.3；v5.2.0 失败检测）。
 *
 * - 运行态一律以 `tasks.taskExecutions` 实时扫描为准，**不以事件计数为准**
 *   （不维护脆弱的「开始/结束计数」，事件只用来触发刷新）；
 * - `onDidStartTask` / `onDidEndTask` 触发时 `taskExecutions` 可能尚未更新，
 *   100ms 去抖后由 provider 重新渲染即可稳定；去抖窗口内的重复事件只发一次；
 * - 失败态来自 `onDidEndTaskProcess` 的退出码：非 0 记为失败并写 error 日志，
 *   0 清除记录；`exitCode === undefined`（任务被终止）不构成判定，也不覆盖既有记录；
 *   任务再次启动即清除失败态（运行中不显示「上次失败」）；
 * - `terminate` 终止匹配 key 的全部执行；`terminate()` 在任务已结束时可能抛错，
 *   逐个 try/catch 记录日志后继续（10 方案 §8.3）。
 */

/** 事件 → 变更通知的去抖间隔（onDidStartTask 时执行列表可能滞后） */
const CHANGE_DEBOUNCE_MS = 100

/** 上次失败记录（进程非零退出） */
export interface TaskFailureRecord {
  readonly key: string
  readonly name: string
  readonly exitCode: number
  readonly endedAt: number
}

export class TaskStatusTracker implements vscode.Disposable {
  private debounceTimer: ReturnType<typeof setTimeout> | undefined
  private readonly failures = new Map<string, TaskFailureRecord>()
  private readonly log: ScopedLogger

  private readonly _onDidChange = new vscode.EventEmitter<void>()
  readonly onDidChange = this._onDidChange.event

  private readonly subscriptions: vscode.Disposable[]

  constructor(logger: Logger) {
    this.log = logger.child('taskExplorer')
    this.subscriptions = [
      vscode.tasks.onDidStartTask((event) => this.onTaskStart(event.execution)),
      vscode.tasks.onDidEndTask(() => this.scheduleChange()),
      vscode.tasks.onDidEndTaskProcess((event) => this.onProcessEnd(event)),
    ]
  }

  /** 该 key（folder+source+name）当前是否有活动执行 */
  isRunning(key: string): boolean {
    return vscode.tasks.taskExecutions.some((execution) => taskKey(execution.task) === key)
  }

  /**
   * 当前全部活动执行对应的任务 key 集合（同样以 `taskExecutions` 实时扫描为准）。
   * 树 provider 用前后两次快照差分出运行态变化的任务，只刷新这些任务节点。
   */
  runningKeys(): ReadonlySet<string> {
    const keys = new Set<string>()
    for (const execution of vscode.tasks.taskExecutions) {
      keys.add(taskKey(execution.task))
    }
    return keys
  }

  /** 上次失败（进程非零退出）且尚未被成功运行 / 再次启动清除的任务 key 集合 */
  failedKeys(): ReadonlySet<string> {
    return new Set(this.failures.keys())
  }

  /** 指定 key 的上次失败记录 */
  lastFailure(key: string): TaskFailureRecord | undefined {
    return this.failures.get(key)
  }

  /** 全部失败记录，按结束时间倒序（诊断汇总用） */
  failureRecords(): readonly TaskFailureRecord[] {
    return [...this.failures.values()].sort((a, b) => b.endedAt - a.endedAt)
  }

  /**
   * 终止匹配 key 的全部 TaskExecution，返回匹配数量（含 terminate 抛错的执行）。
   * 运行中的依赖任务是否随之结束由引擎决定（API 无法枚举依赖）。
   */
  terminate(key: string): number {
    const executions = vscode.tasks.taskExecutions.filter(
      (execution) => taskKey(execution.task) === key
    )
    for (const execution of executions) {
      try {
        execution.terminate()
      } catch (error) {
        this.log.error(`停止任务「${execution.task.name}」失败：${reasonOf(error)}`)
      }
    }
    return executions.length
  }

  private onTaskStart(execution: vscode.TaskExecution): void {
    this.failures.delete(taskKey(execution.task))
    this.scheduleChange()
  }

  private onProcessEnd(event: vscode.TaskProcessEndEvent): void {
    const { exitCode } = event
    if (exitCode === undefined) {
      return // 被终止：无退出码，不构成失败判定
    }
    const key = taskKey(event.execution.task)
    if (exitCode === 0) {
      this.failures.delete(key)
    } else {
      const name = event.execution.task.name
      this.failures.set(key, { key, name, exitCode, endedAt: Date.now() })
      this.log.error(`任务「${name}」失败（退出码 ${exitCode}）`)
    }
    this.scheduleChange()
  }

  private scheduleChange(): void {
    if (this.debounceTimer !== undefined) {
      clearTimeout(this.debounceTimer)
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined
      this._onDidChange.fire()
    }, CHANGE_DEBOUNCE_MS)
  }

  dispose(): void {
    if (this.debounceTimer !== undefined) {
      clearTimeout(this.debounceTimer)
      this.debounceTimer = undefined
    }
    for (const subscription of this.subscriptions) {
      subscription.dispose()
    }
    this._onDidChange.dispose()
  }
}
