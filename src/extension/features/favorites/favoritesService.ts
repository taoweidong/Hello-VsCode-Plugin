import { randomUUID } from 'node:crypto'
import * as path from 'path'
import * as vscode from 'vscode'
import { STORAGE } from '../../constants'
import { writeJsonAtomic } from '../../services/stores/atomicWrite'
import {
  JsonEnvelopeFileStore,
  type EnvelopeParseResult,
} from '../../services/stores/jsonEnvelopeStore'
import { QueuedStoreMutations } from '../../services/stores/queuedFileStore'
import { createDataFileWatcher } from '../../services/dataFileWatcher'
import { reasonOf } from '../../services/errors'
import {
  ABSORB_NOOP,
  expandWorkspaceRelative,
  LEGACY_FAVORITES_FILE,
  readJsonIfExists,
  type AbsorbResult,
} from '../../services/legacyWorkspaceFiles'

/**
 * 收藏夹（v3.4，13 方案；v3.6 存储可迁移增强，15 方案）：文件 / 文件夹路径收藏 + 别名 + 单击跳转。
 *
 * - 存储契约与书签 / 快捷命令同口径：信封 { schemaVersion, items } + 原子写，
 *   损坏复制 .bak 后按空数据继续（绝无备份不覆盖）；顶层旧数组宽容读取；
 * - 数据落点（21 方案 / v5.4.0：**与工作区无关的全局唯一落点**）：恒为 globalStorage
 *   目录下的明文 JSON `favorites.json`（即 15 方案的全局文件升为唯一落点）；旧的
 *   工作区 `.vscode/favorites.json` 由激活期 absorbWorkspaceFavoritesFile 一次性吸收
 *   合并后不再写入；旧 globalState 数据由 migrateFavoritesMementoToFile 一次性迁移
 *   （幂等，迁移成功才清旧键）；
 * - 路径：**新写入一律绝对 fsPath**（全局文件里相对路径没有唯一基准，21 方案 §5）；
 *   读取侧仍兼容历史相对路径（逐工作区文件夹尝试存在性，全未命中回退第一个文件夹）；
 * - 去重按解析后的绝对路径；上限 200 条，新收藏插头部，超出丢最旧。
 */

/** 收藏条目（path 为存储形态：相对或绝对，解析见 resolveFavoriteUri）。 */
export interface FavoriteItem {
  id: string
  /** 别名（展示名，可重命名；默认 basename） */
  name: string
  /**
   * 绝对 fsPath（21 方案：新写入一律绝对——全局存储里相对路径没有唯一基准，
   * 跨工作区会被解析到错误文件）；历史数据中的相对路径仍可读（见 resolveFavoriteUri）。
   */
  path: string
  isFolder: boolean
  /** ISO 时间 */
  addedAt: string
}

/** 当前存储格式版本（信封 { schemaVersion, items }）。 */
export const FAVORITES_SCHEMA_VERSION = 1
/** 收藏上限：超出丢最旧（新收藏插头部）。 */
export const MAX_FAVORITES = 200
/** 数据文件变更去抖间隔（毫秒；与快捷命令 watch 口径一致）。 */
const RELOAD_DEBOUNCE_MS = 200

/** 归一化守卫：逐条校验（缺 path / 非 banana 形态整条丢弃），别名回退 basename，上限裁剪。 */
export function normalizeFavoriteList(
  raw: unknown,
  onWarning?: (message: string) => void
): FavoriteItem[] {
  if (!Array.isArray(raw)) {
    onWarning?.('收藏数据不是数组，已按空数据处理。')
    return []
  }
  const items: FavoriteItem[] = []
  let dropped = 0
  for (const entry of raw) {
    const item = normalizeFavoriteItem(entry)
    if (item) {
      items.push(item)
    } else {
      dropped += 1
    }
  }
  if (dropped > 0) {
    onWarning?.(`收藏数据中 ${dropped} 条记录缺少合法 path，已丢弃。`)
  }
  if (items.length > MAX_FAVORITES) {
    onWarning?.(
      `收藏数量 ${items.length} 超上限 ${MAX_FAVORITES}，已保留最新 ${MAX_FAVORITES} 条。`
    )
    items.length = MAX_FAVORITES
  }
  return items
}

function normalizeFavoriteItem(entry: unknown): FavoriteItem | undefined {
  if (typeof entry !== 'object' || entry === null) {
    return undefined
  }
  const record = entry as Record<string, unknown>
  if (typeof record.path !== 'string' || record.path.trim().length === 0) {
    return undefined
  }
  const fallbackName = path.basename(record.path) || record.path
  return {
    id: typeof record.id === 'string' && record.id.length > 0 ? record.id : randomUUID(),
    name:
      typeof record.name === 'string' && record.name.trim().length > 0 ? record.name : fallbackName,
    path: record.path,
    isFolder: record.isFolder === true,
    addedAt: typeof record.addedAt === 'string' ? record.addedAt : new Date().toISOString(),
  }
}

/** 收藏数据源抽象（21 方案后仅一个实现：globalStorage 明文文件；接口保留供测试注入）。 */
export interface IFavoritesStore {
  load(): Promise<FavoriteItem[]>
  save(items: FavoriteItem[]): Promise<void>
  /** 数据文件落点（「打开数据文件」命令与备份迁移口径依赖；15 方案）。 */
  dataFileUri(): vscode.Uri
}

/** 收藏数据内容解析（信封 + 顶层宽容读取，17 方案阶段 2 收敛到共享信封存储）。 */
function parseFavoritesContent(
  data: unknown,
  warn: (message: string) => void
): EnvelopeParseResult<FavoriteItem[]> {
  if (Array.isArray(data)) {
    // 顶层数组（手写常见形态）：宽容读取，下次保存自动迁移为信封
    warn('收藏数据文件为顶层数组格式，已兼容读取，下次保存自动迁移为信封格式。')
    return { ok: true, value: normalizeFavoriteList(data, warn) }
  }
  if (
    typeof data === 'object' &&
    data !== null &&
    Array.isArray((data as { items?: unknown }).items)
  ) {
    const envelope = data as { schemaVersion?: unknown; items: unknown[] }
    if (
      envelope.schemaVersion !== undefined &&
      envelope.schemaVersion !== FAVORITES_SCHEMA_VERSION
    ) {
      warn(
        `收藏数据 schemaVersion=${String(envelope.schemaVersion)} 与当前版本 ${FAVORITES_SCHEMA_VERSION} 不一致，已尽力按 items 读取。`
      )
    }
    return { ok: true, value: normalizeFavoriteList(envelope.items, warn) }
  }
  return { ok: false, reason: '根节点既不是数组，也不是含 items 数组的对象' }
}

/** 数据源：globalStorage 目录下的明文 JSON（21 方案唯一落点；损坏契约与共享信封存储一致）。 */
export class JsonFavoritesStore implements IFavoritesStore {
  private readonly inner: JsonEnvelopeFileStore<FavoriteItem[]>

  constructor(
    public readonly fileUri: vscode.Uri,
    options: { onWarning?: (message: string) => void } = {}
  ) {
    this.inner = new JsonEnvelopeFileStore<FavoriteItem[]>(fileUri, {
      label: '收藏',
      empty: () => [],
      parse: parseFavoritesContent,
      serialize: (items) => ({ schemaVersion: FAVORITES_SCHEMA_VERSION, items }),
      onWarning: options.onWarning,
    })
  }

  load(): Promise<FavoriteItem[]> {
    return this.inner.load()
  }

  async save(items: FavoriteItem[]): Promise<void> {
    await this.inner.save(items)
  }

  dataFileUri(): vscode.Uri {
    return this.fileUri
  }
}

/**
 * 激活期一次性迁移（15 方案 §3）：把旧 globalState（`extStarter.favorites`）数据
 * 搬到 globalStorage 明文 JSON——与当前有无工作区无关地无条件执行，消除
 * 「无工作区攒数据、之后打开工作区无人迁移」的孤儿窗口；对齐既有激活迁移
 * 先例；幂等（旧键清除后永不再触发）。
 *
 * 分支：① 无数据 → 静默跳过；② 全局文件已存在 → 旧键直接作废清除（不合并、
 * 不覆盖，对齐「旧键都清掉」口径）；③ 文件不存在 → 归一化写入
 * 信封，写成功才清旧键，onMigrated 回调一次；④ 写失败 → 错误向上抛，旧键保留。
 *
 * 返回是否有数据真正搬迁（② 分支返回 false）。
 */
export async function migrateFavoritesMementoToFile(
  context: vscode.ExtensionContext,
  options: {
    onWarning?: (message: string) => void
    onMigrated?: (fileUri: vscode.Uri) => void
  } = {}
): Promise<boolean> {
  const legacy = context.globalState.get<unknown>(STORAGE.favoritesMementoKey)
  if (legacy === undefined) {
    return false
  }
  const fileUri = vscode.Uri.joinPath(context.globalStorageUri, STORAGE.favoritesGlobalFileName)
  let exists = true
  try {
    await vscode.workspace.fs.stat(fileUri)
  } catch (err) {
    if (err instanceof vscode.FileSystemError && err.code === 'FileNotFound') {
      exists = false
    } else {
      throw err // stat 因别的原因失败：如实上抛（旧键保留），不做任何写入
    }
  }
  if (exists) {
    await context.globalState.update(STORAGE.favoritesMementoKey, undefined)
    return false
  }
  const items = normalizeFavoriteList(legacy, options.onWarning)
  await writeJsonAtomic(fileUri, { schemaVersion: FAVORITES_SCHEMA_VERSION, items })
  await context.globalState.update(STORAGE.favoritesMementoKey, undefined)
  options.onMigrated?.(fileUri)
  return true
}

/**
 * 激活期一次性「吸收」工作区旧数据文件（21 方案 §6.2 / v5.4.0）：
 * 把当前工作区的 `.vscode/favorites.json` 合并进全局文件，让升级用户零操作迁走数据。
 *
 * 契约：
 * - 幂等：`workspaceState` 打标（同一工作区只吸收一次）；即便标记丢失，按解析后
 *   绝对路径去重也保证重复吸收不产生重复条目；
 * - 旧文件**不删不改名**（零 git 噪音、可回退）；只有全局文件写成功才打标，
 *   写失败 → 不打标、下次激活重试；
 * - 旧条目相对路径按**该工作区根**展开为绝对（全局文件里相对路径没有唯一基准）；
 *   无法展开（含「..」段）或重复的计入 skipped；
 * - 旧文件损坏 → 跳过合并、不打标、不删文件，只告警（激活不受影响）；
 * - 超出 MAX_FAVORITES 时按 addedAt 保留最新，丢弃数与原因进告警。
 */
export async function absorbWorkspaceFavoritesFile(
  context: vscode.ExtensionContext,
  store: IFavoritesStore,
  options: {
    onWarning?: (message: string) => void
    onMerged?: (result: AbsorbResult) => void
  } = {}
): Promise<AbsorbResult> {
  const markerKey = STORAGE.favoritesAbsorbMarkerKey
  if (context.workspaceState.get<boolean>(markerKey) === true) {
    return ABSORB_NOOP
  }
  const root = vscode.workspace.workspaceFolders?.[0]?.uri
  if (!root) {
    // 无工作区：不可能存在工作区旧文件，且不能打标（之后打开工作区仍需吸收）
    return ABSORB_NOOP
  }
  const legacyFileUri = vscode.Uri.joinPath(root, ...LEGACY_FAVORITES_FILE.split('/'))
  const read = await readJsonIfExists(legacyFileUri)
  if (read.status === 'missing') {
    // 新用户常态：打标避免每次激活都 stat 一遍
    await context.workspaceState.update(markerKey, true)
    return ABSORB_NOOP
  }
  if (read.status === 'invalid') {
    options.onWarning?.(
      `旧工作区收藏数据文件无法解析（${read.reason}），本次跳过合并；原文件已保留，修复后下次激活重试。`
    )
    return { found: true, added: 0, skipped: 0, legacyFileUri }
  }
  const parsed = parseFavoritesContent(read.value, (message) => options.onWarning?.(message))
  if (!parsed.ok) {
    options.onWarning?.(
      `旧工作区收藏数据文件形态不符（${parsed.reason}），本次跳过合并；原文件已保留。`
    )
    return { found: true, added: 0, skipped: 0, legacyFileUri }
  }
  let skipped = 0
  const expanded: FavoriteItem[] = []
  for (const item of parsed.value) {
    const uri = expandWorkspaceRelative(root, item.path)
    if (!uri) {
      skipped += 1
      continue
    }
    expanded.push({ ...item, path: uri.fsPath })
  }
  const existing = await store.load()
  const seen = new Set(existing.map((entry) => toPathKey(entry.path)))
  const fresh: FavoriteItem[] = []
  for (const item of expanded) {
    const key = toPathKey(item.path)
    if (seen.has(key)) {
      skipped += 1
      continue
    }
    seen.add(key)
    fresh.push(item)
  }
  if (fresh.length === 0) {
    await context.workspaceState.update(markerKey, true)
    return { found: true, added: 0, skipped, legacyFileUri }
  }
  let merged = [...fresh, ...existing]
  let dropped = 0
  if (merged.length > MAX_FAVORITES) {
    // 跨工作区累积后更容易触顶：按 addedAt 保留最新，且不改变列表原有相对顺序
    const keepIds = new Set(
      [...merged]
        .sort((left, right) =>
          left.addedAt < right.addedAt ? 1 : left.addedAt > right.addedAt ? -1 : 0
        )
        .slice(0, MAX_FAVORITES)
        .map((item) => item.id)
    )
    const before = merged.length
    merged = merged.filter((item) => keepIds.has(item.id))
    dropped = before - merged.length
  }
  await store.save(merged)
  await context.workspaceState.update(markerKey, true)
  if (dropped > 0) {
    options.onWarning?.(
      `合并后收藏数量超上限 ${MAX_FAVORITES}，已按添加时间保留最新 ${MAX_FAVORITES} 条，丢弃 ${dropped} 条。`
    )
  }
  // added 以「真正落库的条数」为准（上限裁剪可能把刚并入的旧条目又丢掉）
  const mergedIds = new Set(merged.map((item) => item.id))
  const result: AbsorbResult = {
    found: true,
    added: fresh.filter((item) => mergedIds.has(item.id)).length,
    skipped,
    legacyFileUri,
  }
  options.onMerged?.(result)
  return result
}

/** 装配：恒为 globalStorage 明文 JSON（21 方案 / v5.4.0——落点与工作区无关，
 * 分支已删除；`writeJsonAtomic` 自带 createDirectory，目录不保证预建也无妨）。
 */
export function createFavoritesStore(
  context: vscode.ExtensionContext,
  options: { onWarning?: (message: string) => void } = {}
): IFavoritesStore {
  return new JsonFavoritesStore(
    vscode.Uri.joinPath(context.globalStorageUri, STORAGE.favoritesGlobalFileName),
    options
  )
}

/** 相对路径转 POSIX 分隔（存储形态统一，跨平台可迁移）。 */
function toPosix(value: string): string {
  return value.split('\\').join('/')
}

/**
 * 路径比较键（21 方案）：切正斜杠 + Windows 下统一小写。
 * Windows 文件系统不区分大小写，`C:\a.ts` 与 `c:\a.ts` 是同一条收藏——
 * 全局文件跨工作区累积后，只做大小写敏感比较会重复入库。
 */
function toPathKey(value: string): string {
  const posix = toPosix(value)
  return process.platform === 'win32' ? posix.toLowerCase() : posix
}

/** 添加结果（命令壳用于提示与集成断言）。 */
export interface AddFavoritesResult {
  added: number
  skipped: number
}

/** 收藏夹业务服务：命令与树视图的唯一数据入口。 */
export class FavoritesService implements vscode.Disposable {
  private items: FavoriteItem[] = []
  /** 首次 load 失败的原因（树视图以 info 节点呈现；成功后清空）。 */
  loadError: string | undefined

  private readonly _onDidChange = new vscode.EventEmitter<void>()
  readonly onDidChange = this._onDidChange.event

  /**
   * 数据文件监听（21 方案 §7）：落点已是与工作区无关的全局文件，多窗口 /
   * 手改 JSON 都需要跟上——与快捷命令同构（去抖后重读）。
   */
  private readonly watcher: vscode.FileSystemWatcher
  private reloadTimer: ReturnType<typeof setTimeout> | undefined

  /**
   * 数据完整性契约（17 方案阶段 1，P1-1）：所有写操作经串行队列
   * 「加载先行 → 写前重读 → 变更 → 落盘」，多窗口 / 激活期慢加载场景
   * 不会用陈旧内存列表整文件覆盖磁盘数据；重读失败中止变更不落盘。
   */
  private readonly mutations = new QueuedStoreMutations(
    () => {
      this.loadPromise ??= this.doLoad()
      return this.loadPromise
    },
    async () => {
      this.items = await this.store.load()
      this.loadError = undefined
    }
  )
  /** 初始加载缓存（幂等；写路径经 mutations.ensureLoaded 复用同一 promise）。 */
  private loadPromise: Promise<void> | undefined

  constructor(
    private readonly store: IFavoritesStore,
    /** 工作区文件夹提供者（可注入，测试友好；默认第一个工作区文件夹）。 */
    private readonly getWorkspaceFolder: () => vscode.WorkspaceFolder | undefined = () =>
      vscode.workspace.workspaceFolders?.[0]
  ) {
    // 自身写入触发的变更事件由「重读后签名一致 → 不高频重建」吸收，不特殊屏蔽
    this.watcher = createDataFileWatcher(this.store.dataFileUri(), () => this.scheduleReload())
  }

  /** 文件变更去抖重读（连写 / 编辑器保存产生的事件合并成一次）。 */
  private scheduleReload(): void {
    if (this.reloadTimer) {
      clearTimeout(this.reloadTimer)
    }
    this.reloadTimer = setTimeout(() => {
      this.reloadTimer = undefined
      void this.reload()
    }, RELOAD_DEBOUNCE_MS)
  }

  /** 重新从存储加载（刷新 / 文件监听共用）；走同一串行队列，与写入互斥。 */
  async reload(): Promise<void> {
    await this.mutations.run(async () => {
      await this.doLoad()
    })
    this._onDidChange.fire()
  }

  /** 加载持久化数据（激活时调用；失败保留空列表并记录原因；完成后触发变更事件）。 */
  async load(): Promise<void> {
    this.loadPromise = this.doLoad()
    try {
      await this.loadPromise
    } finally {
      this._onDidChange.fire()
    }
  }

  /** 加载实现（不触发事件——变更队列内隐式加载不应多发 onDidChange）。 */
  private async doLoad(): Promise<void> {
    try {
      this.items = await this.store.load()
      this.loadError = undefined
    } catch (err) {
      this.items = []
      this.loadError = reasonOf(err)
    }
  }

  list(): FavoriteItem[] {
    return [...this.items]
  }

  /** 数据文件落点（透传当前 store；「打开数据文件」命令依赖）。 */
  dataFileUri(): vscode.Uri {
    return this.store.dataFileUri()
  }

  /** 确保数据文件存在：缺失时写空信封（「打开数据文件」所见即存储格式）。 */
  async ensureDataFile(): Promise<void> {
    try {
      await vscode.workspace.fs.stat(this.store.dataFileUri())
    } catch (err) {
      if (err instanceof vscode.FileSystemError && err.code === 'FileNotFound') {
        await this.store.save([])
        return
      }
      throw err
    }
  }

  /** 批量添加（单选/多选统一入口）；重复路径跳过；别名缺省 basename；保持选择顺序插头部。 */
  add(uris: readonly vscode.Uri[], alias?: string): Promise<AddFavoritesResult> {
    return this.mutations.run(async () => {
      let added = 0
      let skipped = 0
      const fresh: FavoriteItem[] = []
      const seen = new Set<string>()
      for (const uri of uris) {
        const item = await this.buildItem(uri, alias)
        if (!item) {
          skipped += 1
          continue
        }
        const key = toPathKey(item.path)
        if (seen.has(key) || this.findByResolvedPath(item.path)) {
          skipped += 1
          continue
        }
        seen.add(key)
        fresh.push(item)
        added += 1
      }
      if (fresh.length > 0) {
        // 新收藏插头部且批量内保持选择顺序（第一批选中项在最前）
        this.items = [...fresh, ...this.items]
        this.trimToCap()
        await this.persist()
      }
      return { added, skipped }
    })
  }

  /** 重命名别名（id 不存在返回 false）。 */
  rename(id: string, name: string): Promise<boolean> {
    return this.mutations.run(async () => {
      const trimmed = name.trim()
      if (trimmed.length === 0) {
        return false
      }
      const item = this.items.find((entry) => entry.id === id)
      if (!item) {
        return false
      }
      item.name = trimmed
      await this.persist()
      return true
    })
  }

  /** 移除收藏（id 不存在返回 false）。 */
  remove(id: string): Promise<boolean> {
    return this.mutations.run(async () => {
      const before = this.items.length
      this.items = this.items.filter((entry) => entry.id !== id)
      if (this.items.length === before) {
        return false
      }
      await this.persist()
      return true
    })
  }

  /** 按 id 查条目。 */
  get(id: string): FavoriteItem | undefined {
    return this.items.find((entry) => entry.id === id)
  }

  /**
   * 把存储路径解析为可访问 URI：绝对路径（含工作区外收藏）直接 Uri.file；
   * 相对路径逐工作区文件夹尝试存在性（fs.stat），全未命中回退第一个文件夹
   * ——21 方案后新写入已一律绝对，此分支仅兼容历史数据与手改文件。
   * 文件不存在也返回最佳猜测 URI——由调用方决定错误呈现（如实提示，不静默）。
   * 相对路径含「..」段直接拒绝（P3-14）：手写 / 恶意数据文件可借此逃逸工作区。
   */
  async resolveFavoriteUri(item: FavoriteItem): Promise<vscode.Uri> {
    if (path.isAbsolute(item.path)) {
      return vscode.Uri.file(item.path)
    }
    if (item.path.split('/').some((segment) => segment === '..')) {
      throw new Error(`无法解析收藏路径：相对路径包含「..」段，已拒绝解析（${item.path}）。`)
    }
    const folders = vscode.workspace.workspaceFolders ?? []
    for (const folder of folders) {
      const candidate = vscode.Uri.joinPath(folder.uri, ...item.path.split('/'))
      try {
        await vscode.workspace.fs.stat(candidate)
        return candidate
      } catch {
        // 换下一个工作区文件夹
      }
    }
    const fallback = folders[0] ?? this.getWorkspaceFolder()
    if (!fallback) {
      // P3-13：无工作区时相对路径无法解析——给出可读错误（不再返回怪异 URI）
      throw new Error(`无法解析收藏路径：未打开工作区且路径不是绝对路径（${item.path}）。`)
    }
    return vscode.Uri.joinPath(fallback.uri, ...item.path.split('/'))
  }

  /** 打开收藏项：文件 → 编辑器；文件夹 → 资源管理器 reveal。返回目标 URI。 */
  async open(item: FavoriteItem): Promise<vscode.Uri> {
    const uri = await this.resolveFavoriteUri(item)
    if (item.isFolder) {
      await vscode.commands.executeCommand('revealInExplorer', uri)
    } else {
      await vscode.commands.executeCommand('vscode.open', uri)
    }
    return uri
  }

  /** 在资源管理器中显示（文件与文件夹同走 reveal）。 */
  async reveal(item: FavoriteItem): Promise<vscode.Uri> {
    const uri = await this.resolveFavoriteUri(item)
    await vscode.commands.executeCommand('revealInExplorer', uri)
    return uri
  }

  /** 解析后的绝对路径（复制路径用）。 */
  async absolutePath(item: FavoriteItem): Promise<string> {
    return (await this.resolveFavoriteUri(item)).fsPath
  }

  /** 单条去重判定：同解析形态路径已存在（Windows 下忽略大小写，见 toPathKey）。 */
  private findByResolvedPath(storagePath: string): boolean {
    const key = toPathKey(storagePath)
    return this.items.some((entry) => toPathKey(entry.path) === key)
  }

  dispose(): void {
    if (this.reloadTimer) {
      clearTimeout(this.reloadTimer)
      this.reloadTimer = undefined
    }
    this.watcher.dispose()
    this._onDidChange.dispose()
  }

  private trimToCap(): void {
    if (this.items.length > MAX_FAVORITES) {
      this.items.length = MAX_FAVORITES
    }
  }

  private async persist(): Promise<void> {
    await this.store.save(this.items)
    this._onDidChange.fire()
  }

  /**
   * 由 URI 构造收藏条目（21 方案：**一律存绝对 fsPath**——全局存储里相对路径
   * 没有唯一基准，跨工作区会被解析到错误文件；stat 失败视为不可访问，返回
   * undefined 计入 skipped）。
   */
  private async buildItem(uri: vscode.Uri, alias?: string): Promise<FavoriteItem | undefined> {
    let isFolder: boolean // catch 分支直接 return，初值无意义（no-useless-assignment）
    try {
      const stat = await vscode.workspace.fs.stat(uri)
      isFolder = (stat.type & vscode.FileType.Directory) !== 0
    } catch {
      return undefined
    }
    const fallbackName = path.basename(uri.fsPath) || uri.fsPath
    return {
      id: randomUUID(),
      name: alias && alias.trim().length > 0 ? alias.trim() : fallbackName,
      path: uri.fsPath,
      isFolder,
      addedAt: new Date().toISOString(),
    }
  }
}
