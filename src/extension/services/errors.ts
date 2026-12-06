/**
 * 错误消息提取（跨 feature 共用的最小助手，P3-C1 收敛）：
 * Error 取 message，其他值 String 化——降级提示 / 输出通道 / 协议 error 的统一语义。
 */
export function reasonOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/**
 * 并发写冲突（21 方案 §7 / v5.4.0）。
 *
 * 数据落点统一为 globalStorage 全局文件后，同一份文件会被**所有窗口**共享——
 * 冲突面从「单工作区多窗口」放大到「全工作区多窗口」。写前重读（QueuedStoreMutations）
 * 已覆盖绝大多数情况，本错误用于兜住「重读与落盘之间被别的窗口改写」的窗口期：
 * 写入方发现文件版本（mtime + size）已变，就放弃这次写入并抛出，由调用方重试。
 *
 * 语义：**宁可让用户重试一次，也不静默覆盖另一个窗口刚写入的数据**。
 */
export class ConcurrentWriteError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'ConcurrentWriteError'
  }
}
