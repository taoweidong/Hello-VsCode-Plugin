/**
 * 树节点身份缓存：按稳定 key 复用节点对象。
 *
 * 视图的定向刷新（`onDidChangeTreeData.fire(元素)`）靠**元素对象身份**在已渲染树里
 * 定位节点；每次 getChildren 都新建对象会让定向刷新落空。数据对象换代（重读存储 /
 * 轮询拉取）时由调用方就地更新复用到的节点，节点身份保持不变。
 */
export class TreeNodeCache<T> {
  private readonly nodes = new Map<string, T>()

  /** 取同 key 的既有节点（不存在则建），返回值由调用方就地更新。 */
  sync<V extends T>(key: string, create: () => V): V {
    const existing = this.nodes.get(key)
    if (existing !== undefined) {
      return existing as V
    }
    const node = create()
    this.nodes.set(key, node)
    return node
  }

  /** 清理本轮未出现的 key，避免缓存随数据增删无限增长。 */
  retain(keys: Iterable<string>): void {
    const alive = new Set(keys)
    for (const key of [...this.nodes.keys()]) {
      if (!alive.has(key)) {
        this.nodes.delete(key)
      }
    }
  }
}
