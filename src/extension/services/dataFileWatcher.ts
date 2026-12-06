import * as path from 'path'
import * as vscode from 'vscode'

/**
 * 数据文件监听（21 方案 §7 / v5.4.0）。
 *
 * 数据落点从「工作区内 `.vscode/*.json`」改为 globalStorage 全局目录后，原先直接
 * 传绝对路径字符串给 `createFileSystemWatcher` 的写法落在部分平台解析不稳
 * （字符串被当 glob 解析，盘符冒号与分隔符都可能被误读）。统一改用
 * `RelativePattern(目录, 文件名)`——官方对「工作区外路径」的推荐形态。
 *
 * 事件去抖由调用方负责（各服务自带 scheduleReload，避免连写触发多次整树刷新）。
 */
export function createDataFileWatcher(
  fileUri: vscode.Uri,
  onChange: () => void
): vscode.FileSystemWatcher {
  const pattern = new vscode.RelativePattern(
    vscode.Uri.file(path.dirname(fileUri.fsPath)),
    path.basename(fileUri.fsPath)
  )
  const watcher = vscode.workspace.createFileSystemWatcher(pattern)
  watcher.onDidChange(onChange)
  watcher.onDidCreate(onChange)
  watcher.onDidDelete(onChange)
  return watcher
}
