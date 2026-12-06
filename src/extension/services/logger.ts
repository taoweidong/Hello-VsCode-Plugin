import * as vscode from 'vscode'

/**
 * 统一日志（v5.2.0）：
 * - 级别过滤（off / error / warn / info / debug），级别每次写入时读取，设置改动即时生效；
 * - 统一行格式 `HH:mm:ss.SSS [level] [scope] message {meta}`——scope 一律英文标识，
 *   消除此前 `[taskExplorer]` 与 `[收藏夹]` 混排（P3-17）；
 * - 凭据脱敏：消息文本中的 `password=` / `token:` / `--secret x` 与 meta 中的
 *   secret-like 键一律掩码为 `***`；路径与任务名不脱敏（定位需要）；
 * - 环形缓冲保留最近若干条，供诊断命令汇总（不落盘、不新增文件）。
 */

export type LogLevel = 'off' | 'error' | 'warn' | 'info' | 'debug'
export type LogRecordLevel = Exclude<LogLevel, 'off'>

export interface LogEntry {
  readonly time: string
  readonly level: LogRecordLevel
  readonly scope: string
  readonly message: string
}

export interface ScopedLogger {
  debug(message: string, meta?: Record<string, unknown>): void
  info(message: string, meta?: Record<string, unknown>): void
  warn(message: string, meta?: Record<string, unknown>): void
  error(message: string, meta?: Record<string, unknown>): void
}

export interface Logger extends ScopedLogger {
  /** 底层输出通道（尚未迁移到 logger 的模块仍可直接注入它） */
  readonly channel: vscode.OutputChannel
  /** 派生带 scope 的子日志器；同一 scope 复用同一实例 */
  child(scope: string): ScopedLogger
  /** 缓冲快照（按时间正序） */
  entries(): readonly LogEntry[]
  /** 不低于 minLevel 的缓冲条目（warn 含 error），供诊断汇总 */
  recent(minLevel: LogRecordLevel): readonly LogEntry[]
}

export interface LoggerOptions {
  readLevel: () => LogLevel
  /** 环形缓冲容量（默认 200） */
  capacity?: number
  now?: () => Date
}

const DEFAULT_CAPACITY = 200
const ROOT_SCOPE = 'extStarter'
const MASK = '***'

const LEVEL_RANK: Record<LogLevel, number> = { off: 0, error: 1, warn: 2, info: 3, debug: 4 }

const SECRET_KEY_PATTERN = /^(?:pass(?:word|wd)?|pwd|token|secret|api[_-]?key|authorization)$/i
const SECRET_ASSIGN_PATTERN =
  /((?:pass(?:word|wd)?|pwd|token|secret|api[_-]?key|authorization)\s*[=:]\s*)([^\s,;]+)/gi
const SECRET_FLAG_PATTERN =
  /(--?(?:pass(?:word|wd)?|pwd|token|secret|api[_-]?key|authorization)\s+)([^\s,;]+)/gi

function redactText(text: string): string {
  return text.replace(SECRET_ASSIGN_PATTERN, `$1${MASK}`).replace(SECRET_FLAG_PATTERN, `$1${MASK}`)
}

function redactValue(value: unknown): unknown {
  if (typeof value === 'string') {
    return redactText(value)
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item))
  }
  if (typeof value === 'object' && value !== null) {
    const result: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) {
      result[key] = SECRET_KEY_PATTERN.test(key) ? MASK : redactValue(item)
    }
    return result
  }
  return value
}

function formatTime(date: Date): string {
  const pad = (value: number, width: number): string => String(value).padStart(width, '0')
  return `${pad(date.getHours(), 2)}:${pad(date.getMinutes(), 2)}:${pad(date.getSeconds(), 2)}.${pad(
    date.getMilliseconds(),
    3
  )}`
}

export function createLogger(channel: vscode.OutputChannel, options: LoggerOptions): Logger {
  const capacity = options.capacity ?? DEFAULT_CAPACITY
  const now = options.now ?? ((): Date => new Date())
  const buffer: LogEntry[] = []

  const write = (
    level: LogRecordLevel,
    scope: string,
    message: string,
    meta?: Record<string, unknown>
  ): void => {
    if (LEVEL_RANK[level] > LEVEL_RANK[options.readLevel()]) {
      return
    }
    const safeMessage = redactText(message)
    buffer.push({ time: formatTime(now()), level, scope, message: safeMessage })
    if (buffer.length > capacity) {
      buffer.splice(0, buffer.length - capacity)
    }
    const suffix = meta === undefined ? '' : ` ${JSON.stringify(redactValue(meta))}`
    channel.appendLine(`${formatTime(now())} [${level}] [${scope}] ${safeMessage}${suffix}`)
  }

  const scoped = (scope: string): ScopedLogger => ({
    debug: (message, meta) => write('debug', scope, message, meta),
    info: (message, meta) => write('info', scope, message, meta),
    warn: (message, meta) => write('warn', scope, message, meta),
    error: (message, meta) => write('error', scope, message, meta),
  })

  return {
    channel,
    ...scoped(ROOT_SCOPE),
    child: scoped,
    entries: () => buffer.slice(),
    recent: (minLevel) => buffer.filter((entry) => LEVEL_RANK[entry.level] <= LEVEL_RANK[minLevel]),
  }
}
