import * as path from 'path'
import * as vscode from 'vscode'
import { reasonOf } from './errors'

/**
 * 旧「工作区级」数据文件的读取工具（21 方案 / v5.4.0，收藏夹与快捷命令共用）。
 *
 * 背景：v5.4.0 之前两类数据写在 `.vscode/favorites.json` / `.vscode/quick-commands.json`，
 * 与工作区绑定。全局化后这两个文件名**只作为历史遗留读取来源存在**——激活期由各
 * feature 的 `absorb*` 函数合并进 globalStorage 全局文件（不写入、不删除旧文件）。
 *
 * 边界（21 方案 §6.4）：历史工作区目录不可枚举（VS Code 无此 API），所以合并只能
 * 「打开某工作区时吸收该工作区的旧文件」逐工作区进行，跨会话自然收敛。
 */

/** 旧收藏夹数据文件（相对工作区根；仅历史遗留读取）。 */
export const LEGACY_FAVORITES_FILE = '.vscode/favorites.json'
/** 旧快捷命令数据文件（相对工作区根；仅历史遗留读取）。 */
export const LEGACY_QUICK_COMMANDS_FILE = '.vscode/quick-commands.json'

/** 旧文件读取结果（三态：不存在 / 内容非法 / 读到内容）。 */
export type LegacyReadResult =
  { status: 'missing' } | { status: 'invalid'; reason: string } | { status: 'ok'; value: unknown }

/** 一次吸收的结果（供日志与提示使用）。 */
export interface AbsorbResult {
  /** 是否发现旧文件（false = 无旧文件，纯 no-op） */
  found: boolean
  /** 新并入的条目数（收藏夹 = 收藏数；快捷命令 = 命令条数） */
  added: number
  /** 快捷命令专用：新并入的分组数（收藏夹无分组，恒为 undefined） */
  addedGroups?: number
  /** 因重复 / 路径非法 / 超出上限而跳过的条目数 */
  skipped: number
  /** 旧文件落点（found=true 时有值） */
  legacyFileUri?: vscode.Uri
}

/** 无旧文件时的结果（避免各处重复字面量）。 */
export const ABSORB_NOOP: AbsorbResult = { found: false, added: 0, skipped: 0 }

/**
 * 读取旧数据文件：
 * - 文件不存在 → `{ status: 'missing' }`（首次使用 / 新用户 / 已升级工作区的常态）；
 * - 内容不是合法 JSON → `{ status: 'invalid' }`（调用方跳过本次合并，旧文件保留）；
 * - 其他 IO 错误（无权限 / 被占用）→ 上抛，调用方决定呈现（不静默吞掉）。
 * BOM 与信封形态交给各 feature 自己的 parse 回调处理，这里只做「读文本 + JSON.parse」。
 */
export async function readJsonIfExists(fileUri: vscode.Uri): Promise<LegacyReadResult> {
  let raw: Uint8Array
  try {
    raw = await vscode.workspace.fs.readFile(fileUri)
  } catch (err) {
    if (err instanceof vscode.FileSystemError && err.code === 'FileNotFound') {
      return { status: 'missing' }
    }
    throw err
  }
  let text = Buffer.from(raw).toString('utf8')
  if (text.charCodeAt(0) === 0xfeff) {
    text = text.slice(1) // 剥离 BOM，避免被误判为损坏
  }
  try {
    return { status: 'ok', value: JSON.parse(text) as unknown }
  } catch (err) {
    return { status: 'invalid', reason: reasonOf(err) }
  }
}

/**
 * 把旧条目里的存储路径展开为可访问 URI：
 * - 绝对路径 → 原样 `Uri.file`；
 * - 相对路径 → 按旧数据所属工作区根拼接（21 方案核心消歧：全局文件里相对路径没有
 *   唯一基准，必须用「写它的那个工作区」作基准展开成绝对路径再入库）；
 * - 含「..」段 → undefined（沿用 resolveFavoriteUri 的拒绝口径，防手写数据逃逸工作区）。
 */
export function expandWorkspaceRelative(
  root: vscode.Uri,
  storagePath: string
): vscode.Uri | undefined {
  if (path.isAbsolute(storagePath)) {
    return vscode.Uri.file(storagePath)
  }
  if (storagePath.split('/').some((segment) => segment === '..')) {
    return undefined
  }
  return vscode.Uri.joinPath(root, ...storagePath.split('/'))
}
