import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as vscode from 'vscode'
import { TaskStatusTracker } from '../../../extension/features/taskExplorer/taskStatusTracker'
import { taskKey } from '../../../extension/features/taskExplorer/taskSource'
import { createLogger } from '../../../extension/services/logger'
import {
  __fireTaskEnd,
  __fireTaskEndProcess,
  __fireTaskStart,
  __resetStubs,
  __setTaskExecutions,
  __stubs,
  FakeTaskExecution,
} from '../stubs/vscode'
import { makeFolder, makeTask } from './support/fakeWorkspaceTask'

/**
 * 运行态跟踪（10 方案 §7.6/§8.3，§11.2 用例 ①-⑧）：
 * 事件 100ms 去抖、isRunning 实时扫描 taskExecutions、terminate 逐个吞错。
 * v5.2.0：进程结束事件 → 失败态（非零退出码）与日志。
 */

const root = makeFolder('work', '/repo/work')
const other = makeFolder('other', '/repo/other', 1)

beforeEach(() => {
  __resetStubs()
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

function makeTracker(): TaskStatusTracker {
  const logger = createLogger(vscode.window.createOutputChannel('test'), {
    readLevel: () => 'debug',
  })
  return new TaskStatusTracker(logger)
}

describe('TaskStatusTracker（运行态跟踪）', () => {
  it('① 开始事件 100ms 后触发一次变更', () => {
    const tracker = makeTracker()
    let events = 0
    tracker.onDidChange(() => (events += 1))
    const task = makeTask({ name: 'build', folder: root })
    const execution = new FakeTaskExecution(task)
    __setTaskExecutions([execution])

    __fireTaskStart(execution)
    expect(events).toBe(0) // 去抖窗口内未触发
    vi.advanceTimersByTime(100)
    expect(events).toBe(1)
    tracker.dispose()
  })

  it('② 结束事件触发变更；⑧ 去抖窗口内重复事件只发一次', () => {
    const tracker = makeTracker()
    let events = 0
    tracker.onDidChange(() => (events += 1))
    const task = makeTask({ name: 'build', folder: root })
    const execution = new FakeTaskExecution(task)

    __fireTaskStart(execution)
    __fireTaskEnd(execution)
    __fireTaskStart(execution)
    vi.advanceTimersByTime(100)
    expect(events).toBe(1)

    __fireTaskEnd(execution)
    vi.advanceTimersByTime(100)
    expect(events).toBe(2)
    tracker.dispose()
  })

  it('③ isRunning 按 key 命中/不命中', () => {
    const tracker = makeTracker()
    const task = makeTask({ name: 'build', folder: root })
    __setTaskExecutions([new FakeTaskExecution(task)])

    expect(tracker.isRunning(taskKey(task as unknown as vscode.Task))).toBe(true)
    expect(tracker.isRunning(`${String(root.uri)}\u0000Workspace\u0000missing`)).toBe(false)
    tracker.dispose()
  })

  it('④ 同根同名但不同文件夹不误判', () => {
    const tracker = makeTracker()
    const inRoot = makeTask({ name: 'build', folder: root })
    const inOther = makeTask({ name: 'build', folder: other })
    __setTaskExecutions([new FakeTaskExecution(inRoot)])

    expect(tracker.isRunning(taskKey(inOther as unknown as vscode.Task))).toBe(false)
    expect(tracker.isRunning(taskKey(inRoot as unknown as vscode.Task))).toBe(true)
    tracker.dispose()
  })

  it('⑤ 多个执行全部终止并返回匹配数', () => {
    const tracker = makeTracker()
    const task = makeTask({ name: 'build', folder: root })
    const first = new FakeTaskExecution(task)
    const second = new FakeTaskExecution(task)
    __setTaskExecutions([first, second])

    expect(tracker.terminate(taskKey(task as unknown as vscode.Task))).toBe(2)
    tracker.dispose()
  })

  it('⑥ terminate 抛错被吞并继续（输出通道记录）', () => {
    const tracker = makeTracker()
    const task = makeTask({ name: 'build', folder: root })
    const throwing = new FakeTaskExecution(task)
    throwing.terminate = () => {
      throw new Error('already finished')
    }
    const normal = new FakeTaskExecution(task)
    __setTaskExecutions([throwing, normal])

    expect(tracker.terminate(taskKey(task as unknown as vscode.Task))).toBe(2)
    expect(__stubs.outputLines.join('\n')).toContain('停止任务「build」失败')
    tracker.dispose()
  })

  it('⑦ dispose 后不再响应事件（去抖计时器也被清理）', () => {
    const tracker = makeTracker()
    let events = 0
    tracker.onDidChange(() => (events += 1))
    const execution = new FakeTaskExecution(makeTask({ name: 'build', folder: root }))

    tracker.dispose()
    __fireTaskStart(execution)
    vi.advanceTimersByTime(500)
    expect(events).toBe(0)
  })

  it('⑦b 去抖计时器未到即 dispose → 取消计时器', () => {
    const tracker = makeTracker()
    let events = 0
    tracker.onDidChange(() => (events += 1))
    const execution = new FakeTaskExecution(makeTask({ name: 'build', folder: root }))

    __fireTaskStart(execution)
    tracker.dispose() // 100ms 内 dispose：计时器被清理
    vi.advanceTimersByTime(500)
    expect(events).toBe(0)
  })

  /* ---------- v5.2.0：失败检测（进程退出码） ---------- */

  it('⑨ 进程非零退出 → 记为失败（key / 任务名 / 退出码 / 时间）并触发变更', () => {
    const tracker = makeTracker()
    let events = 0
    tracker.onDidChange(() => (events += 1))
    const task = makeTask({ name: 'build', folder: root })
    const key = taskKey(task as unknown as vscode.Task)

    __fireTaskEndProcess(new FakeTaskExecution(task), 2)
    expect(tracker.failedKeys().has(key)).toBe(true)
    expect(tracker.lastFailure(key)).toMatchObject({ key, name: 'build', exitCode: 2 })
    expect(typeof tracker.lastFailure(key)?.endedAt).toBe('number')
    vi.advanceTimersByTime(100)
    expect(events).toBe(1)
    tracker.dispose()
  })

  it('⑩ 进程零退出 → 清除既有失败记录', () => {
    const tracker = makeTracker()
    const task = makeTask({ name: 'build', folder: root })
    const key = taskKey(task as unknown as vscode.Task)
    const execution = new FakeTaskExecution(task)

    __fireTaskEndProcess(execution, 1)
    expect(tracker.failedKeys().has(key)).toBe(true)

    __fireTaskEndProcess(execution, 0)
    expect(tracker.failedKeys().has(key)).toBe(false)
    expect(tracker.lastFailure(key)).toBeUndefined()
    tracker.dispose()
  })

  it('⑪ 任务再次启动 → 清除失败态（运行中不显示上次失败）', () => {
    const tracker = makeTracker()
    const task = makeTask({ name: 'build', folder: root })
    const key = taskKey(task as unknown as vscode.Task)
    const execution = new FakeTaskExecution(task)

    __fireTaskEndProcess(execution, 1)
    __fireTaskStart(execution)
    expect(tracker.failedKeys().has(key)).toBe(false)
    tracker.dispose()
  })

  it('⑫ 进程被终止（exitCode undefined）→ 不判失败、不动既有记录', () => {
    const tracker = makeTracker()
    const task = makeTask({ name: 'build', folder: root })
    const key = taskKey(task as unknown as vscode.Task)
    const execution = new FakeTaskExecution(task)

    __fireTaskEndProcess(execution) // 被用户终止：无退出码
    expect(tracker.failedKeys().has(key)).toBe(false)

    __fireTaskEndProcess(execution, 3)
    __fireTaskEndProcess(execution) // 终止不覆盖既有失败记录
    expect(tracker.lastFailure(key)?.exitCode).toBe(3)
    tracker.dispose()
  })

  it('⑬ 失败写 error 日志（scope taskExplorer，含任务名与退出码）', () => {
    const tracker = makeTracker()
    const task = makeTask({ name: 'build', folder: root })

    __fireTaskEndProcess(new FakeTaskExecution(task), 2)
    const line = __stubs.outputLines.join('\n')
    expect(line).toContain('[error] [taskExplorer]')
    expect(line).toContain('build')
    expect(line).toContain('2')
    tracker.dispose()
  })

  it('⑭ failureRecords() 按结束时间倒序；dispose 后不再记录', () => {
    const tracker = makeTracker()
    const build = makeTask({ name: 'build', folder: root })
    const test = makeTask({ name: 'test', folder: root })

    vi.setSystemTime(new Date('2026-12-06T10:00:00.000'))
    __fireTaskEndProcess(new FakeTaskExecution(build), 1)
    vi.setSystemTime(new Date('2026-12-06T10:00:05.000'))
    __fireTaskEndProcess(new FakeTaskExecution(test), 2)

    expect(tracker.failureRecords().map((record) => record.name)).toEqual(['test', 'build'])

    tracker.dispose()
    __fireTaskEndProcess(new FakeTaskExecution(build), 9)
    expect(tracker.failureRecords()).toHaveLength(2)
  })
})
