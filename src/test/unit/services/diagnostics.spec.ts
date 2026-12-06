import { describe, expect, it } from 'vitest'
import { buildDiagnosticsReport } from '../../../extension/services/diagnostics'

/**
 * 诊断报告（v5.2.0）：纯函数汇总版本 / 日志级别 / 信任 / 最近加载 / 最近失败 /
 * 最近 warn+error 日志，供 showDiagnostics 命令以未保存 Markdown 打开。
 */

const base = {
  version: '5.2.0',
  logLevel: 'info' as const,
  isTrusted: true,
  workspaceFolders: 2,
}

describe('buildDiagnosticsReport', () => {
  it('环境段：版本 / 日志级别 / 信任 / 文件夹数', () => {
    const report = buildDiagnosticsReport({
      ...base,
      loads: [],
      failures: [],
      logs: [],
    })
    expect(report).toContain('5.2.0')
    expect(report).toContain('info')
    expect(report).toContain('是')
    expect(report).toContain('2')
  })

  it('三段均为空时给出「暂无」占位', () => {
    const report = buildDiagnosticsReport({
      ...base,
      loads: [],
      failures: [],
      logs: [],
    })
    expect(report.match(/暂无/g) ?? []).toHaveLength(3)
  })

  it('最近加载：触发源 / 结果 / 条目数 / 耗时 / 失败原因', () => {
    const report = buildDiagnosticsReport({
      ...base,
      loads: [
        {
          trigger: 'watcher',
          outcome: 'error',
          count: 3,
          durationMs: 12,
          at: Date.UTC(2026, 11, 6, 1, 2, 3),
          reason: '加载超时（超过 10000ms）',
        },
        { trigger: 'manual', outcome: 'ok', count: 1, durationMs: 4, at: Date.UTC(2026, 11, 6) },
      ],
      failures: [],
      logs: [],
    })
    expect(report).toContain('watcher')
    expect(report).toContain('加载超时（超过 10000ms）')
    expect(report).toContain('manual')
    expect(report).toContain('12ms')
  })

  it('最近失败：任务名与退出码', () => {
    const report = buildDiagnosticsReport({
      ...base,
      loads: [],
      failures: [{ name: 'build', exitCode: 2, endedAt: Date.UTC(2026, 11, 6) }],
      logs: [],
    })
    expect(report).toContain('build')
    expect(report).toContain('2')
  })

  it('最近告警与错误：原样带出时间 / 级别 / scope / 消息', () => {
    const report = buildDiagnosticsReport({
      ...base,
      loads: [],
      failures: [],
      logs: [
        {
          time: '09:08:07.123',
          level: 'error',
          scope: 'taskExplorer',
          message: '任务「build」失败',
        },
      ],
    })
    expect(report).toContain('09:08:07.123')
    expect(report).toContain('[error]')
    expect(report).toContain('[taskExplorer]')
    expect(report).toContain('任务「build」失败')
  })

  it('表格单元格里的管道符被转义，不会撑破 Markdown 表格', () => {
    const report = buildDiagnosticsReport({
      ...base,
      loads: [],
      failures: [],
      logs: [{ time: '09:08:07.123', level: 'warn', scope: 'x', message: 'a|b' }],
    })
    expect(report).toContain('a\\|b')
  })
})
