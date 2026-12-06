import type { LogEntry, LogLevel } from './logger'

/**
 * 诊断报告（v5.2.0）：把「环境 + 最近加载 + 最近失败 + 最近告警/错误」汇总成一段
 * Markdown，由 showDiagnostics 命令以未保存文档打开（不落盘、不新增 Webview 页面）。
 *
 * 纯函数 + 结构化入参：services 层不依赖任何 feature 类型，调用方传入的
 * `LoadRecord` / `TaskFailureRecord` 结构上兼容即可。
 */

/** 一次加载的结构化摘要（结构兼容 taskExplorer 的 LoadRecord） */
export interface DiagnosticsLoad {
  readonly trigger: string
  readonly outcome: string
  readonly count: number
  readonly durationMs: number
  readonly at: number
  readonly reason?: string
}

/** 一次任务失败的结构化摘要（结构兼容 taskStatusTracker 的 TaskFailureRecord） */
export interface DiagnosticsFailure {
  readonly name: string
  readonly exitCode: number
  readonly endedAt: number
}

export interface DiagnosticsInput {
  readonly version: string
  readonly logLevel: LogLevel
  readonly isTrusted: boolean
  readonly workspaceFolders: number
  /** 最近加载（最新在前） */
  readonly loads: readonly DiagnosticsLoad[]
  /** 最近失败（最新在前） */
  readonly failures: readonly DiagnosticsFailure[]
  /** 最近 warn 及以上日志（时间正序） */
  readonly logs: readonly LogEntry[]
}

const EMPTY = '暂无'

/** 表格单元格：转义管道符并压平换行，避免撑破 Markdown 表格 */
function cell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
}

function clock(at: number): string {
  const date = new Date(at)
  const pad = (value: number, width: number): string => String(value).padStart(width, '0')
  return `${pad(date.getHours(), 2)}:${pad(date.getMinutes(), 2)}:${pad(date.getSeconds(), 2)}.${pad(
    date.getMilliseconds(),
    3
  )}`
}

function loadsSection(loads: readonly DiagnosticsLoad[]): string[] {
  if (loads.length === 0) {
    return [EMPTY]
  }
  return [
    '| 时间 | 触发源 | 结果 | 条目数 | 耗时 | 原因 |',
    '| --- | --- | --- | --- | --- | --- |',
    ...loads.map(
      (load) =>
        `| ${clock(load.at)} | ${cell(load.trigger)} | ${cell(load.outcome)} | ${load.count} | ${load.durationMs}ms | ${cell(load.reason ?? '')} |`
    ),
  ]
}

function failuresSection(failures: readonly DiagnosticsFailure[]): string[] {
  if (failures.length === 0) {
    return [EMPTY]
  }
  return [
    '| 结束时间 | 任务 | 退出码 |',
    '| --- | --- | --- |',
    ...failures.map(
      (failure) => `| ${clock(failure.endedAt)} | ${cell(failure.name)} | ${failure.exitCode} |`
    ),
  ]
}

function logsSection(logs: readonly LogEntry[]): string[] {
  if (logs.length === 0) {
    return [EMPTY]
  }
  return logs.map(
    (entry) => `- \`${cell(entry.time)} [${entry.level}] [${entry.scope}] ${cell(entry.message)}\``
  )
}

export function buildDiagnosticsReport(input: DiagnosticsInput): string {
  return [
    '# 扩展诊断',
    '',
    `- 版本：${input.version}`,
    `- 日志级别：${input.logLevel}`,
    `- 工作区信任：${input.isTrusted ? '是' : '否'}`,
    `- 工作区文件夹：${input.workspaceFolders}`,
    '',
    `## 最近加载（${input.loads.length}）`,
    '',
    ...loadsSection(input.loads),
    '',
    `## 最近任务失败（${input.failures.length}）`,
    '',
    ...failuresSection(input.failures),
    '',
    `## 最近告警与错误（${input.logs.length}）`,
    '',
    ...logsSection(input.logs),
    '',
  ].join('\n')
}
