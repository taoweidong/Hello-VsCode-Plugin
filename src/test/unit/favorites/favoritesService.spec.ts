import * as nodeFs from 'node:fs'
import * as nodeOs from 'node:os'
import * as nodePath from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as vscode from 'vscode'
import { STORAGE } from '../../../extension/constants'
import {
  absorbWorkspaceFavoritesFile,
  createFavoritesStore,
  FAVORITES_SCHEMA_VERSION,
  FavoritesService,
  JsonFavoritesStore,
  MAX_FAVORITES,
  migrateFavoritesMementoToFile,
  normalizeFavoriteList,
  type FavoriteItem,
} from '../../../extension/features/favorites/favoritesService'
import { __resetStubs, __stubs, createMementoStub } from '../stubs/vscode'
import { ConcurrentWriteError } from '../../../extension/services/errors'

/**
 * 收藏夹服务（v3.4，13 方案）：存储契约（信封 / 顶层兼容 / 损坏备份）、
 * 归一化守卫（丢坏条 / 上限裁剪 / 别名回退）、添加去重 / 批量 / 重命名 / 移除、
 * 相对路径解析与打开路由（文件 vscode.open / 文件夹 revealInExplorer）。
 */

let tmpRoot = ''

async function makeTmpWorkspace(): Promise<string> {
  const root = await nodeFs.promises.mkdtemp(nodePath.join(nodeOs.tmpdir(), 'favorites-'))
  await nodeFs.promises.mkdir(nodePath.join(root, '.vscode'))
  return root
}

function setWorkspace(root: string): void {
  __stubs.workspaceFolders = [
    { uri: vscode.Uri.file(root), name: nodePath.basename(root), index: 0 },
  ]
}

/**
 * 21 方案前的历史工作区落点（现仅用于构造「任意路径的 JSON 信封」与本方案的吸收来源；
 * 生产落点已是 globalStorage 全局文件）。
 */
function favoritesFileUri(root: string): vscode.Uri {
  return vscode.Uri.joinPath(vscode.Uri.file(root), '.vscode', 'favorites.json')
}

async function writeFile(root: string, rel: string, content = ''): Promise<vscode.Uri> {
  const abs = nodePath.join(root, rel)
  await nodeFs.promises.mkdir(nodePath.dirname(abs), { recursive: true })
  await nodeFs.promises.writeFile(abs, content)
  return vscode.Uri.file(abs)
}

function makeService(root = tmpRoot, onWarning?: (message: string) => void): FavoritesService {
  return new FavoritesService(new JsonFavoritesStore(favoritesFileUri(root), { onWarning }))
}

beforeEach(async () => {
  __resetStubs()
  tmpRoot = await makeTmpWorkspace()
  setWorkspace(tmpRoot)
})

afterEach(async () => {
  __stubs.workspaceFolders = undefined
  await nodeFs.promises.rm(tmpRoot, { recursive: true, force: true })
})

describe('JsonFavoritesStore（存储契约）', () => {
  it('① 文件不存在视为空数据（首次使用）', async () => {
    const store = new JsonFavoritesStore(favoritesFileUri(tmpRoot))
    await expect(store.load()).resolves.toEqual([])
  })

  it('② save → load 往返保持信封格式', async () => {
    const store = new JsonFavoritesStore(favoritesFileUri(tmpRoot))
    const items = [
      {
        id: 'a',
        name: '首页',
        path: 'index.html',
        isFolder: false,
        addedAt: '2026-11-08T00:00:00Z',
      },
    ]
    await store.save(items)
    await expect(store.load()).resolves.toEqual(items)
    const envelope = JSON.parse(
      await nodeFs.promises.readFile(favoritesFileUri(tmpRoot).fsPath, 'utf8')
    ) as { schemaVersion: number; items: unknown[] }
    expect(envelope.schemaVersion).toBe(FAVORITES_SCHEMA_VERSION)
    expect(Array.isArray(envelope.items)).toBe(true)
  })

  it('③ 顶层数组宽容读取（手写形态）', async () => {
    await nodeFs.promises.writeFile(
      favoritesFileUri(tmpRoot).fsPath,
      JSON.stringify([
        { path: 'src/app.ts', name: '入口', isFolder: false, addedAt: '2026-11-08T00:00:00Z' },
      ])
    )
    const store = new JsonFavoritesStore(favoritesFileUri(tmpRoot))
    const items = await store.load()
    expect(items).toHaveLength(1)
    expect(items[0]?.name).toBe('入口')
  })

  it('④ 损坏文件：复制 .bak 备份后按空数据继续，原文件保留', async () => {
    await nodeFs.promises.writeFile(favoritesFileUri(tmpRoot).fsPath, '{broken json')
    const warnings: string[] = []
    const store = new JsonFavoritesStore(favoritesFileUri(tmpRoot), {
      onWarning: (message) => warnings.push(message),
    })
    await expect(store.load()).resolves.toEqual([])
    const dirEntries = nodeFs.readdirSync(nodePath.join(tmpRoot, '.vscode'))
    expect(dirEntries.some((name) => name.includes('.bak'))).toBe(true)
    expect(warnings.some((message) => message.includes('损坏'))).toBe(true)
  })
})

describe('normalizeFavoriteList（归一化守卫）', () => {
  it('⑤ 丢弃非法条目、别名回退 basename、缺失 id/addedAt 补齐', () => {
    const items = normalizeFavoriteList([
      { path: 'src/app.ts' },
      { path: '', name: 'x' },
      'not-an-object',
      null,
      {
        id: 'keep',
        path: 'docs/README.md',
        name: '文档',
        isFolder: true,
        addedAt: '2026-11-08T00:00:00Z',
      },
    ])
    expect(items).toHaveLength(2)
    expect(items[0]?.name).toBe('app.ts')
    expect(items[0]?.id).toBeTruthy()
    expect(items[1]?.id).toBe('keep')
    expect(items[1]?.isFolder).toBe(true)
  })

  it('⑥ 超上限裁剪保留前 MAX 条', () => {
    const raw = Array.from({ length: MAX_FAVORITES + 5 }, (_, index) => ({
      path: `f${index}.txt`,
      addedAt: '2026-11-08T00:00:00Z',
    }))
    const items = normalizeFavoriteList(raw)
    expect(items).toHaveLength(MAX_FAVORITES)
    expect(items[0]?.path).toBe('f0.txt')
  })
})

describe('FavoritesService（业务服务）', () => {
  it('⑦ 添加单个文件：别名生效、存绝对 fsPath（21 方案）、落盘持久化', async () => {
    const fileUri = await writeFile(tmpRoot, 'src/index.ts')
    const service = makeService()
    const result = await service.add([fileUri], '入口文件')
    expect(result).toEqual({ added: 1, skipped: 0 })
    const [item] = service.list()
    expect(item?.name).toBe('入口文件')
    // 21 方案：全局存储里相对路径没有唯一基准（跨工作区会解析到错误文件），一律存绝对
    expect(item?.path).toBe(fileUri.fsPath)
    expect(nodePath.isAbsolute(item?.path ?? '')).toBe(true)
    expect(item?.isFolder).toBe(false)
    // 持久化：新实例读回同一条
    const reloaded = makeService()
    await reloaded.load()
    expect(reloaded.list()[0]?.name).toBe('入口文件')
  })

  it('⑧ 文件夹收藏 isFolder=true；批量添加别名取 basename', async () => {
    const folderUri = vscode.Uri.file(nodePath.join(tmpRoot, 'src'))
    await nodeFs.promises.mkdir(folderUri.fsPath, { recursive: true })
    const fileUri = await writeFile(tmpRoot, 'docs/readme.md')
    const service = makeService()
    const result = await service.add([folderUri, fileUri])
    expect(result.added).toBe(2)
    expect(service.list()[0]?.isFolder).toBe(true)
    expect(service.list()[0]?.path).toBe(folderUri.fsPath)
    expect(service.list()[1]?.name).toBe('readme.md')
  })

  it('⑨ 重复路径去重跳过', async () => {
    const fileUri = await writeFile(tmpRoot, 'app.js')
    const service = makeService()
    await service.add([fileUri])
    const again = await service.add([fileUri], '另一个名')
    expect(again).toEqual({ added: 0, skipped: 1 })
    expect(service.list()).toHaveLength(1)
  })

  it('⑩ 不可访问的 URI 计入 skipped', async () => {
    const service = makeService()
    const result = await service.add([vscode.Uri.file(nodePath.join(tmpRoot, 'no-such.txt'))])
    expect(result).toEqual({ added: 0, skipped: 1 })
  })

  it('⑪ 重命名与移除', async () => {
    const fileUri = await writeFile(tmpRoot, 'a.md')
    const service = makeService()
    await service.add([fileUri])
    const id = service.list()[0]?.id ?? ''
    await expect(service.rename(id, '  新别名 ')).resolves.toBe(true)
    expect(service.list()[0]?.name).toBe('新别名')
    await expect(service.rename(id, '   ')).resolves.toBe(false)
    await expect(service.remove(id)).resolves.toBe(true)
    expect(service.list()).toHaveLength(0)
    await expect(service.remove(id)).resolves.toBe(false)
  })

  it('⑫ 相对路径解析：命中工作区文件夹；绝对路径原样返回', async () => {
    await writeFile(tmpRoot, 'docs/guide.md')
    const service = makeService()
    await service.add([vscode.Uri.file(nodePath.join(tmpRoot, 'docs', 'guide.md'))])
    const item = service.list()[0] ?? failWith('应有收藏')
    const resolved = await service.resolveFavoriteUri(item)
    expect(resolved.fsPath).toBe(nodePath.join(tmpRoot, 'docs', 'guide.md'))
    const absolute = await service.resolveFavoriteUri({
      id: 'x',
      name: '外部',
      path: nodePath.join(tmpRoot, 'outside.txt'),
      isFolder: false,
      addedAt: '2026-11-08T00:00:00Z',
    })
    expect(absolute.fsPath).toBe(nodePath.join(tmpRoot, 'outside.txt'))
  })

  it('⑬ 打开路由：文件 vscode.open、文件夹 revealInExplorer（executeCommand 录制断言）', async () => {
    const fileUri = await writeFile(tmpRoot, 'page.html')
    const folderUri = vscode.Uri.file(nodePath.join(tmpRoot, 'docs'))
    await nodeFs.promises.mkdir(folderUri.fsPath, { recursive: true })
    const opened: string[] = []
    void vscode.commands.registerCommand('vscode.open', (uri: unknown) => {
      opened.push('vscode.open')
      return uri
    })
    void vscode.commands.registerCommand('revealInExplorer', (uri: unknown) => {
      opened.push('revealInExplorer')
      return uri
    })
    const service = makeService()
    await service.add([fileUri])
    await service.add([folderUri]) // 后添加的在头部（MRU 语义）
    const fileItem = service.list().find((entry) => !entry.isFolder) ?? failWith('缺文件收藏')
    const folderItem = service.list().find((entry) => entry.isFolder) ?? failWith('缺文件夹收藏')
    await service.open(fileItem)
    await service.open(folderItem)
    expect(opened).toEqual(['vscode.open', 'revealInExplorer'])
  })

  it('⑭ ensureDataFile：文件缺失写空信封；已存在不改写', async () => {
    const service = makeService()
    expect(service.dataFileUri().fsPath).toBe(favoritesFileUri(tmpRoot).fsPath)
    await service.ensureDataFile()
    const envelope = JSON.parse(
      await nodeFs.promises.readFile(favoritesFileUri(tmpRoot).fsPath, 'utf8')
    ) as { schemaVersion: number; items: unknown[] }
    expect(envelope).toEqual({ schemaVersion: FAVORITES_SCHEMA_VERSION, items: [] })
    await nodeFs.promises.writeFile(favoritesFileUri(tmpRoot).fsPath, 'KEEP')
    await service.ensureDataFile()
    await expect(nodeFs.promises.readFile(favoritesFileUri(tmpRoot).fsPath, 'utf8')).resolves.toBe(
      'KEEP'
    )
  })

  it('⑮ createFavoritesStore 装配：恒指向 globalStorage 全局文件（有工作区也不落 .vscode）', () => {
    setWorkspace(tmpRoot)
    const { context } = makeContext()
    expect(createFavoritesStore(context)).toBeInstanceOf(JsonFavoritesStore)
    const global = createFavoritesStore(context)
    expect(global.dataFileUri().fsPath).toBe(
      vscode.Uri.joinPath(context.globalStorageUri, STORAGE.favoritesGlobalFileName).fsPath
    )
    __stubs.workspaceFolders = undefined
    expect(createFavoritesStore(context).dataFileUri().fsPath).toBe(global.dataFileUri().fsPath)
  })

  it('P3-13：无工作区时相对路径无法解析 → 可读错误（不再返回怪异 URI）', async () => {
    const service = makeService()
    __stubs.workspaceFolders = undefined
    await expect(
      service.resolveFavoriteUri({
        id: 'x',
        name: 'x',
        path: 'src/a.ts',
        isFolder: false,
        addedAt: 'x',
      })
    ).rejects.toThrow('未打开工作区且路径不是绝对路径')
  })

  it('P3-14：相对路径包含「..」段 → 拒绝解析（可读错误，不逃逸工作区）', async () => {
    const service = makeService()
    // 手写 / 恶意数据文件可塞入 .. 段：joinPath 会逃逸出工作区外，须在解析层拒绝
    await expect(
      service.resolveFavoriteUri({
        id: 'x',
        name: 'x',
        path: '../outside.txt',
        isFolder: false,
        addedAt: 'x',
      })
    ).rejects.toThrow('包含「..」段')
    await expect(
      service.resolveFavoriteUri({
        id: 'y',
        name: 'y',
        path: 'src/../../outside.txt',
        isFolder: false,
        addedAt: 'x',
      })
    ).rejects.toThrow('包含「..」段')
    // 打开路由同样拒绝（open 内部先 resolve）
    await expect(
      service.open({
        id: 'z',
        name: 'z',
        path: '../escape.md',
        isFolder: false,
        addedAt: 'x',
      })
    ).rejects.toThrow('包含「..」段')
    // 工作区外绝对路径收藏（合法功能）不受影响
    const absolute = await service.resolveFavoriteUri({
      id: 'abs',
      name: '外部',
      path: nodePath.join(tmpRoot, 'outside-abs.txt'),
      isFolder: false,
      addedAt: 'x',
    })
    expect(absolute.fsPath).toBe(nodePath.join(tmpRoot, 'outside-abs.txt'))
  })

  it('⑯ 超上限 200：新收藏插头部，超出丢最旧（服务层，13 方案 §7）', async () => {
    // 内存 store：上限裁剪是纯服务逻辑，200+ 次落盘徒增 Windows 清理竞态（ENOTEMPTY）
    let saved: FavoriteItem[] = []
    const service = new FavoritesService({
      async load() {
        return saved
      },
      async save(next) {
        saved = next
      },
      dataFileUri: () => vscode.Uri.file('/memory/favorites.json'),
    })
    await service.load()
    const firstUri = await writeFile(tmpRoot, 'first.txt')
    await service.add([firstUri])
    for (let index = 0; index < MAX_FAVORITES; index += 1) {
      const uri = await writeFile(tmpRoot, `f${index}.txt`)
      await service.add([uri])
    }
    expect(service.list()).toHaveLength(MAX_FAVORITES)
    // f199 最新在头部；first.txt 最早，已在尾部被裁掉
    expect(service.list()[0]?.path).toBe(nodePath.join(tmpRoot, 'f199.txt'))
    expect(service.list().some((item) => item.path === nodePath.join(tmpRoot, 'first.txt'))).toBe(
      false
    )
    expect(saved).toHaveLength(MAX_FAVORITES)
  })
})

describe('JsonFavoritesStore（全局数据源，21 方案唯一实现）', () => {
  function globalFileUri(root: string): vscode.Uri {
    return vscode.Uri.joinPath(vscode.Uri.file(root), STORAGE.favoritesGlobalFileName)
  }

  it('⑰ save → load 往返；dataFileUri 透传传入文件；缺失目录自动创建（15 方案 §8）', async () => {
    const globalRoot = nodePath.join(tmpRoot, 'global-storage')
    // 15 方案 §8：显式断言 save 链路调用 createDirectory（原子写先建目录再落盘）
    const createDirectorySpy = vi.spyOn(vscode.workspace.fs, 'createDirectory')
    try {
      const store = new JsonFavoritesStore(globalFileUri(globalRoot))
      const items = [
        {
          id: 'g1',
          name: '全局',
          path: 'C:/out.txt',
          isFolder: false,
          addedAt: '2026-11-08T00:00:00Z',
        },
      ]
      await store.save(items)
      expect(createDirectorySpy).toHaveBeenCalledTimes(1)
      expect(createDirectorySpy.mock.calls[0]?.[0].fsPath).toBe(globalRoot)
      expect(nodeFs.existsSync(globalRoot)).toBe(true)
      await expect(store.load()).resolves.toEqual(items)
      expect(store.dataFileUri().fsPath).toBe(globalFileUri(globalRoot).fsPath)
    } finally {
      createDirectorySpy.mockRestore()
    }
  })

  it('⑱ 损坏全局文件：复制 .bak 备份后按空数据继续，原文件保留', async () => {
    const globalRoot = nodePath.join(tmpRoot, 'global-storage')
    await nodeFs.promises.mkdir(globalRoot, { recursive: true })
    await nodeFs.promises.writeFile(globalFileUri(globalRoot).fsPath, '{broken json')
    const warnings: string[] = []
    const store = new JsonFavoritesStore(globalFileUri(globalRoot), {
      onWarning: (message) => warnings.push(message),
    })
    await expect(store.load()).resolves.toEqual([])
    const dirEntries = nodeFs.readdirSync(globalRoot)
    expect(dirEntries.some((name) => name.includes('.bak'))).toBe(true)
    expect(warnings.some((message) => message.includes('损坏'))).toBe(true)
  })

  it('⑲ 信封格式与顶层数组宽容读取同工作区文件口径', async () => {
    const globalRoot = nodePath.join(tmpRoot, 'global-storage')
    await nodeFs.promises.mkdir(globalRoot, { recursive: true })
    await nodeFs.promises.writeFile(
      globalFileUri(globalRoot).fsPath,
      JSON.stringify([{ path: 'C:/out.txt', name: '备忘', addedAt: '2026-11-08T00:00:00Z' }])
    )
    const store = new JsonFavoritesStore(globalFileUri(globalRoot))
    const items = await store.load()
    expect(items).toHaveLength(1)
    expect(items[0]?.name).toBe('备忘')
    await store.save(items)
    const envelope = JSON.parse(
      await nodeFs.promises.readFile(globalFileUri(globalRoot).fsPath, 'utf8')
    )
    expect(envelope.schemaVersion).toBe(FAVORITES_SCHEMA_VERSION)
  })

  it('⑳ 并发写保护：load 后文件被别的窗口改写 → save 抛 ConcurrentWriteError（不覆盖）', async () => {
    const globalRoot = nodePath.join(tmpRoot, 'global-storage')
    await nodeFs.promises.mkdir(globalRoot, { recursive: true })
    const store = new JsonFavoritesStore(globalFileUri(globalRoot))
    await store.load() // 建立 CAS 基线（此刻文件不存在）
    // 模拟另一个窗口抢先写入：文件从「不存在」变成「存在」
    await nodeFs.promises.writeFile(
      globalFileUri(globalRoot).fsPath,
      JSON.stringify({ schemaVersion: FAVORITES_SCHEMA_VERSION, items: [] })
    )
    await expect(store.save([])).rejects.toThrow(ConcurrentWriteError)
    // 对方数据未被覆盖
    const onDisk = JSON.parse(
      await nodeFs.promises.readFile(globalFileUri(globalRoot).fsPath, 'utf8')
    ) as { schemaVersion: number }
    expect(onDisk.schemaVersion).toBe(FAVORITES_SCHEMA_VERSION)
  })

  it('㉑ 并发写保护：save 成功后基线刷新，连续两次保存互不误报', async () => {
    const globalRoot = nodePath.join(tmpRoot, 'global-storage')
    await nodeFs.promises.mkdir(globalRoot, { recursive: true })
    const store = new JsonFavoritesStore(globalFileUri(globalRoot))
    await store.save([])
    await expect(store.save([])).resolves.toBeUndefined()
  })
})

describe('migrateFavoritesMementoToFile（激活期一次性迁移，15 方案）', () => {
  const legacyItem = {
    id: 'm1',
    name: '备忘',
    path: 'C:/out.txt',
    isFolder: false,
    addedAt: '2026-11-08T00:00:00Z',
  }

  function globalFileUri(context: vscode.ExtensionContext): vscode.Uri {
    return vscode.Uri.joinPath(context.globalStorageUri, STORAGE.favoritesGlobalFileName)
  }

  it('⑳ Memento 无数据 → 静默跳过，不写文件', async () => {
    const { context } = makeContext()
    await expect(migrateFavoritesMementoToFile(context)).resolves.toBe(false)
    expect(nodeFs.existsSync(globalFileUri(context).fsPath)).toBe(false)
  })

  it('㉑ 全局文件已存在 → 旧键清除（旧数据作废不合并），文件内容不变', async () => {
    const { context, memento } = makeContext({ [STORAGE.favoritesMementoKey]: [legacyItem] })
    await vscode.workspace.fs.createDirectory(context.globalStorageUri)
    await nodeFs.promises.writeFile(globalFileUri(context).fsPath, 'PRESERVED')
    await expect(migrateFavoritesMementoToFile(context)).resolves.toBe(false)
    expect(memento.get(STORAGE.favoritesMementoKey)).toBeUndefined()
    await expect(nodeFs.promises.readFile(globalFileUri(context).fsPath, 'utf8')).resolves.toBe(
      'PRESERVED'
    )
  })

  it('㉒ 文件不存在 → 归一化写入信封 + 清旧键 + onMigrated 回调一次', async () => {
    const { context, memento } = makeContext({
      [STORAGE.favoritesMementoKey]: [legacyItem, { 非法: true }],
    })
    const warnings: string[] = []
    const migrated: vscode.Uri[] = []
    await expect(
      migrateFavoritesMementoToFile(context, {
        onWarning: (message) => warnings.push(message),
        onMigrated: (fileUri) => migrated.push(fileUri),
      })
    ).resolves.toBe(true)
    const envelope = JSON.parse(
      await nodeFs.promises.readFile(globalFileUri(context).fsPath, 'utf8')
    ) as { schemaVersion: number; items: unknown[] }
    expect(envelope.schemaVersion).toBe(FAVORITES_SCHEMA_VERSION)
    expect(envelope.items).toHaveLength(1)
    expect(memento.get(STORAGE.favoritesMementoKey)).toBeUndefined()
    expect(migrated).toHaveLength(1)
    expect(migrated[0]?.fsPath).toBe(globalFileUri(context).fsPath)
    // 幂等：旧键已清，再跑一次走无数据分支
    await expect(migrateFavoritesMementoToFile(context)).resolves.toBe(false)
  })

  it('㉓ 写入失败 → 抛错且旧键保留（宁可留旧数据，不可丢）', async () => {
    const blocker = nodePath.join(tmpRoot, 'blocker')
    await nodeFs.promises.writeFile(blocker, 'x')
    const { context, memento } = makeContext(
      { [STORAGE.favoritesMementoKey]: [legacyItem] },
      nodePath.join(blocker, 'gs')
    )
    await expect(migrateFavoritesMementoToFile(context)).rejects.toThrow()
    expect(memento.get(STORAGE.favoritesMementoKey)).toEqual([legacyItem])
  })
})

describe('写前重读（17 方案阶段 1，P1-1）', () => {
  /** 内存 store：load 返回 saved 的拷贝（模拟内存/磁盘两份状态）、save 覆写 saved。 */
  function makeMemoryService() {
    let saved: FavoriteItem[] = []
    const service = new FavoritesService({
      async load() {
        return saved.map((item) => ({ ...item }))
      },
      async save(next) {
        saved = next
      },
      dataFileUri: () => vscode.Uri.file('/memory/favorites.json'),
    })
    return { service, readSaved: () => saved }
  }

  it('① 加载后外部新增的收藏不被内存旧列表覆盖（另一窗口/手改文件场景）', async () => {
    const { service, readSaved } = makeMemoryService()
    await service.load()
    // 模拟另一窗口 / 用户手改数据文件后追加的收藏
    readSaved().push({
      id: 'ext-1',
      name: '外部新增',
      path: 'C:/abs/外部.ts',
      isFolder: false,
      addedAt: '2026-11-11T00:00:00.000Z',
    })
    const uri = await writeFile(tmpRoot, 'local.ts')
    const result = await service.add([uri])
    expect(result.added).toBe(1)
    // 修复前：内存旧列表（空）整文件覆盖 → 外部条目丢失；修复后：写前重读保留外部条目
    expect(readSaved().some((item) => item.id === 'ext-1')).toBe(true)
    expect(readSaved()).toHaveLength(2)
  })

  it('② 重读失败（非 FileNotFound IO 错误）：变更中止且不落盘，队列可恢复', async () => {
    let failRead = false
    let saved: FavoriteItem[] = []
    const service = new FavoritesService({
      async load() {
        if (failRead) {
          throw new Error('EBUSY')
        }
        return saved
      },
      async save(next) {
        saved = next
      },
      dataFileUri: () => vscode.Uri.file('/memory/favorites.json'),
    })
    await service.load()
    failRead = true
    const uri = await writeFile(tmpRoot, 'local.ts')
    await expect(service.add([uri])).rejects.toThrow('EBUSY')
    expect(saved).toEqual([]) // 未落盘
    failRead = false
    expect((await service.add([uri])).added).toBe(1) // 队列未毒化
    expect(service.list()).toHaveLength(1)
  })

  it('③ 首次变更等待加载完成：激活期 load 未返回时写入不抹掉已有数据（加载先行）', async () => {
    let releaseLoad: (() => void) | undefined
    let saved: FavoriteItem[] = [
      { id: 'seed-1', name: '既有', path: 'C:/abs/seed.ts', isFolder: false, addedAt: 'x' },
    ]
    const gate = new Promise<void>((resolve) => {
      releaseLoad = resolve
    })
    const service = new FavoritesService({
      async load() {
        await gate
        return saved.map((item) => ({ ...item }))
      },
      async save(next) {
        saved = next
      },
      dataFileUri: () => vscode.Uri.file('/memory/favorites.json'),
    })
    // 模拟激活期后台加载尚未完成：50ms 后才放行（写入的 stat 在 1ms 级先就绪）
    setTimeout(() => releaseLoad?.(), 50)
    const loading = service.load()
    const uri = await writeFile(tmpRoot, 'local.ts')
    const result = await service.add([uri])
    expect(result.added).toBe(1)
    await loading
    // 修复前：add 不等加载直接以内存空列表覆盖 → seed 丢失；修复后：加载先行保留 seed
    expect(saved.some((item) => item.id === 'seed-1')).toBe(true)
  })
})

describe('absorbWorkspaceFavoritesFile（21 方案：工作区旧文件合并）', () => {
  function globalStore(): JsonFavoritesStore {
    return new JsonFavoritesStore(
      vscode.Uri.joinPath(vscode.Uri.file(tmpRoot), 'global-storage', 'favorites.json')
    )
  }

  async function writeLegacy(items: unknown[]): Promise<void> {
    await nodeFs.promises.writeFile(favoritesFileUri(tmpRoot).fsPath, JSON.stringify(items), 'utf8')
  }

  it('① 无旧文件：no-op 并打标（后续激活不再 stat）', async () => {
    const { context, workspaceMemento } = makeContext()
    const result = await absorbWorkspaceFavoritesFile(context, globalStore())
    expect(result).toEqual({ found: false, added: 0, skipped: 0 })
    expect(workspaceMemento.get(STORAGE.favoritesAbsorbMarkerKey)).toBe(true)
  })

  it('② 合并旧文件：相对路径按工作区根展开为绝对；旧文件保留', async () => {
    await writeLegacy([
      { path: 'src/index.ts', name: '入口', isFolder: false, addedAt: '2026-01-01T00:00:00Z' },
      {
        path: nodePath.join(tmpRoot, 'abs.txt'),
        name: '绝对',
        isFolder: false,
        addedAt: '2026-01-02T00:00:00Z',
      },
    ])
    const store = globalStore()
    const { context } = makeContext()
    const merged: unknown[] = []
    const result = await absorbWorkspaceFavoritesFile(context, store, {
      onMerged: (value) => merged.push(value),
    })
    expect(result.found).toBe(true)
    expect(result.added).toBe(2)
    expect(result.skipped).toBe(0)
    expect(merged).toHaveLength(1)
    const items = await store.load()
    expect(items.map((item) => item.path)).toEqual([
      nodePath.join(tmpRoot, 'src', 'index.ts'),
      nodePath.join(tmpRoot, 'abs.txt'),
    ])
    expect(nodeFs.existsSync(favoritesFileUri(tmpRoot).fsPath)).toBe(true)
  })

  it('③ 去重：全局已有同路径 → skipped，不重复入库', async () => {
    const store = globalStore()
    await store.save([
      {
        id: 'g1',
        name: '已有',
        path: nodePath.join(tmpRoot, 'src', 'index.ts'),
        isFolder: false,
        addedAt: 't',
      },
    ])
    await writeLegacy([{ path: 'src/index.ts', addedAt: '2026-01-01T00:00:00Z' }])
    const { context } = makeContext()
    const result = await absorbWorkspaceFavoritesFile(context, store)
    expect(result.added).toBe(0)
    expect(result.skipped).toBe(1)
    await expect(store.load()).resolves.toHaveLength(1)
  })

  it('④ 「..」逃逸路径拒绝展开并计入 skipped', async () => {
    await writeLegacy([{ path: '../outside.txt', addedAt: 't' }])
    const store = globalStore()
    const { context } = makeContext()
    const result = await absorbWorkspaceFavoritesFile(context, store)
    expect(result.added).toBe(0)
    expect(result.skipped).toBe(1)
    await expect(store.load()).resolves.toEqual([])
  })

  it('⑤ 旧文件损坏：跳过合并、不打标（可重试）、原文件保留', async () => {
    await nodeFs.promises.writeFile(favoritesFileUri(tmpRoot).fsPath, '{broken', 'utf8')
    const { context, workspaceMemento } = makeContext()
    const warnings: string[] = []
    const result = await absorbWorkspaceFavoritesFile(context, globalStore(), {
      onWarning: (message) => warnings.push(message),
    })
    expect(result.found).toBe(true)
    expect(result.added).toBe(0)
    expect(workspaceMemento.get(STORAGE.favoritesAbsorbMarkerKey)).toBeUndefined()
    expect(warnings.join('\n')).toContain('无法解析')
    expect(nodeFs.existsSync(favoritesFileUri(tmpRoot).fsPath)).toBe(true)
  })

  it('⑥ 写失败：不打标（下次激活重试），旧文件保留', async () => {
    await writeLegacy([{ path: 'a.txt', addedAt: 't' }])
    const failing = {
      load: async () => [] as FavoriteItem[],
      save: async () => failWith('disk full'),
      dataFileUri: () => vscode.Uri.file('/memory/favorites.json'),
    }
    const { context, workspaceMemento } = makeContext()
    await expect(absorbWorkspaceFavoritesFile(context, failing)).rejects.toThrow('disk full')
    expect(workspaceMemento.get(STORAGE.favoritesAbsorbMarkerKey)).toBeUndefined()
    expect(nodeFs.existsSync(favoritesFileUri(tmpRoot).fsPath)).toBe(true)
  })

  it('⑦ 合并后超上限：按 addedAt 保留最新，added 只计真正落库条数', async () => {
    // 两侧各自都在上限内（读取侧裁剪不会先动手），合并后才超限 → 触发合并层裁剪
    const store = globalStore()
    await store.save(
      Array.from({ length: 100 }, (_, index) => ({
        id: `keep-${index}`,
        name: `全局${index}`,
        path: nodePath.join(tmpRoot, `keep-${index}.txt`),
        isFolder: false,
        addedAt: new Date(Date.UTC(2026, 2, 1, 0, 0, index)).toISOString(),
      }))
    )
    await writeLegacy(
      Array.from({ length: 150 }, (_, index) => ({
        path: `f${index}.txt`,
        addedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
      }))
    )
    const warnings: string[] = []
    const { context } = makeContext()
    const result = await absorbWorkspaceFavoritesFile(context, store, {
      onWarning: (message) => warnings.push(message),
    })
    expect(warnings.join('\n')).toContain(`超上限 ${MAX_FAVORITES}`)
    const items = await store.load()
    expect(items).toHaveLength(MAX_FAVORITES)
    // 旧工作区里最旧的 50 条被丢弃，较新的 100 条并入；added 只计落库的
    expect(result.added).toBe(100)
    expect(items.some((item) => item.path.endsWith('f0.txt'))).toBe(false)
    expect(items.some((item) => item.path.endsWith('f149.txt'))).toBe(true)
  })

  it('⑧ 无工作区：no-op 且不打标（之后打开工作区仍需吸收）', async () => {
    __stubs.workspaceFolders = undefined
    const { context, workspaceMemento } = makeContext()
    const result = await absorbWorkspaceFavoritesFile(context, globalStore())
    expect(result.found).toBe(false)
    expect(workspaceMemento.get(STORAGE.favoritesAbsorbMarkerKey)).toBeUndefined()
  })
})

describe('FavoritesService 文件监听（21 方案 §7：全局文件多窗口/手改同步）', () => {
  it('外部改写数据文件 → 去抖后自动重读', async () => {
    const service = makeService()
    await service.load()
    await nodeFs.promises.writeFile(
      favoritesFileUri(tmpRoot).fsPath,
      JSON.stringify({
        schemaVersion: FAVORITES_SCHEMA_VERSION,
        items: [
          {
            id: 'ext',
            name: '外部',
            path: nodePath.join(tmpRoot, 'ext.txt'),
            isFolder: false,
            addedAt: 't',
          },
        ],
      }),
      'utf8'
    )
    expect(__stubs.fileWatchers.length).toBeGreaterThan(0)
    __stubs.fileWatchers[0]!.__fireChange()
    await new Promise((resolve) => setTimeout(resolve, 260))
    expect(service.list().map((item) => item.id)).toEqual(['ext'])
    service.dispose()
  })
})

/* ------------------------------ 辅助 ------------------------------ */

function failWith(message: string): never {
  throw new Error(message)
}

/** 无工作区场景的 ExtensionContext 替身：globalStorageUri 默认落在 tmpRoot 下（随 afterEach 清理）。 */
function makeContext(
  initial: Record<string, unknown> = {},
  globalRoot = nodePath.join(tmpRoot, 'global-storage')
): {
  memento: ReturnType<typeof createMementoStub>
  workspaceMemento: ReturnType<typeof createMementoStub>
  context: vscode.ExtensionContext
} {
  const memento = createMementoStub(initial)
  const workspaceMemento = createMementoStub()
  const context = {
    globalState: memento,
    workspaceState: workspaceMemento,
    globalStorageUri: vscode.Uri.file(globalRoot),
  } as unknown as vscode.ExtensionContext
  return { memento, workspaceMemento, context }
}
