import { beforeEach, describe, expect, it } from 'vitest'
import * as vscode from 'vscode'
import { createLogger, type LogLevel, type Logger } from '../../../extension/services/logger'
import { __resetStubs, __stubs } from '../stubs/vscode'

/**
 * 统一日志（级别 / 统一 scope 前缀 / 凭据脱敏 / 环形缓冲）：
 * 通道写入格式、级别过滤、脱敏、缓冲容量与诊断取数。
 */

const FIXED_NOW = new Date('2026-12-06T09:08:07.123')
const MASK = '***'

function makeLogger(level: LogLevel | (() => LogLevel) = 'debug', capacity?: number): Logger {
  const readLevel = typeof level === 'function' ? level : (): LogLevel => level
  return createLogger(vscode.window.createOutputChannel('test'), {
    readLevel,
    now: () => FIXED_NOW,
    ...(capacity === undefined ? {} : { capacity }),
  })
}

beforeEach(() => {
  __resetStubs()
})

describe('createLogger（级别与格式）', () => {
  it('级别低于配置时不写通道也不入缓冲', () => {
    const logger = makeLogger('info')
    logger.debug('调试细节')
    expect(__stubs.outputLines).toEqual([])
    expect(logger.entries()).toEqual([])
  })

  it('级别达标时写通道：时间戳 + 级别 + scope + 消息 + meta', () => {
    const logger = makeLogger('debug')
    logger.child('taskExplorer').info('任务加载完成', { count: 3 })
    expect(__stubs.outputLines).toEqual([
      '09:08:07.123 [info] [taskExplorer] 任务加载完成 {"count":3}',
    ])
  })

  it('readLevel 每次写入时读取：运行期调级别即时生效', () => {
    let level: LogLevel = 'off'
    const logger = makeLogger(() => level)
    logger.warn('被丢弃')
    expect(__stubs.outputLines).toEqual([])

    level = 'warn'
    logger.warn('被记录')
    expect(__stubs.outputLines).toHaveLength(1)
    expect(logger.entries()).toHaveLength(1)
  })

  it('off 关闭全部级别（含 error）', () => {
    const logger = makeLogger('off')
    logger.error('致命')
    expect(__stubs.outputLines).toEqual([])
    expect(logger.entries()).toEqual([])
  })
})

describe('createLogger（脱敏）', () => {
  it('消息文本中的凭据赋值被掩码（= / : / 空格三种写法）', () => {
    const logger = makeLogger()
    logger.error('登录失败 password=hunter2 token: abc123 --secret s3cr3t')
    const line = __stubs.outputLines[0] ?? ''
    expect(line).toContain('password=***')
    expect(line).toContain('token: ***')
    expect(line).toContain('--secret ***')
    expect(line).not.toContain('hunter2')
    expect(line).not.toContain('abc123')
    expect(line).not.toContain('s3cr3t')
  })

  it('meta 中 secret-like 键被掩码（含嵌套对象）', () => {
    const logger = makeLogger()
    logger.child('taskManager').warn('请求失败', {
      token: 'abc',
      nested: { apiKey: 'k-1', safe: 'ok' },
      list: [{ password: 'p-1' }],
    })
    const line = __stubs.outputLines[0] ?? ''
    expect(line).not.toContain('abc')
    expect(line).not.toContain('k-1')
    expect(line).not.toContain('p-1')
    expect(line).toContain('"safe":"ok"')
    expect(line.match(/\*\*\*/g)).toHaveLength(3)
  })

  it('路径与任务名不脱敏（定位需要）', () => {
    const logger = makeLogger()
    logger
      .child('taskExplorer')
      .info('加载失败', { path: '/repo/.vscode/tasks.json', task: 'build:prod' })
    const line = __stubs.outputLines[0] ?? ''
    expect(line).toContain('/repo/.vscode/tasks.json')
    expect(line).toContain('build:prod')
    expect(line).not.toContain(MASK)
  })
})

describe('createLogger（环形缓冲与诊断取数）', () => {
  it('缓冲只保留最近 capacity 条', () => {
    const logger = makeLogger('debug', 2)
    logger.info('一')
    logger.info('二')
    logger.info('三')
    expect(logger.entries().map((entry) => entry.message)).toEqual(['二', '三'])
  })

  it('entries() 返回快照：外部改动不影响内部缓冲', () => {
    const logger = makeLogger()
    logger.info('一')
    const snapshot = logger.entries() as unknown as { message: string }[]
    snapshot.push({ message: '伪造' })
    expect(logger.entries()).toHaveLength(1)
  })

  it('recent(minLevel) 只返回不低于该级别的条目（warn 含 error）', () => {
    const logger = makeLogger()
    logger.debug('d')
    logger.info('i')
    logger.warn('w')
    logger.error('e')
    expect(logger.recent('warn').map((entry) => entry.level)).toEqual(['warn', 'error'])
    expect(logger.recent('error').map((entry) => entry.message)).toEqual(['e'])
    expect(logger.recent('debug')).toHaveLength(4)
  })

  it('缓冲条目携带 time / level / scope / message', () => {
    const logger = makeLogger()
    logger.child('taskExplorer').error('任务失败')
    expect(logger.entries()).toEqual([
      { time: '09:08:07.123', level: 'error', scope: 'taskExplorer', message: '任务失败' },
    ])
  })
})
