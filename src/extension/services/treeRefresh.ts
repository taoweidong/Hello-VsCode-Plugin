/**
 * 树刷新规划器：按「渲染签名」决定刷新范围。
 *
 * - 签名全等 → 不 fire（轮询 / 重复事件不再整树重建）；
 * - 局部节点签名变化 → 定向 fire 这些节点（依赖阶段 1 的节点对象复用）；
 * - 根节点集合（增删 / 顺序）变化 → 整树 fire（此时有稳定 TreeItem.id，展开态不丢）。
 *
 * 基线由 `record` 建立（视图取数时），`apply` 在数据事件到来时比对并触发 fire。
 */
export type TreeRefreshPlan<T> = { kind: 'none' } | { kind: 'nodes'; nodes: T[] } | { kind: 'root' }

export class TreeRefreshPlanner<T> {
  private keys: readonly string[] = []
  private signatures = new Map<string, string>()

  /** 比对新一批根节点，返回刷新范围（同时推进基线）。 */
  plan(
    nodes: readonly T[],
    keyOf: (node: T) => string,
    signatureOf: (node: T) => string
  ): TreeRefreshPlan<T> {
    const nextKeys: string[] = []
    const next = new Map<string, string>()
    const changed: T[] = []
    for (const node of nodes) {
      const key = keyOf(node)
      const signature = signatureOf(node)
      nextKeys.push(key)
      next.set(key, signature)
      if (this.signatures.get(key) !== signature) {
        changed.push(node)
      }
    }
    const structureChanged =
      nextKeys.length !== this.keys.length ||
      nextKeys.some((key, index) => key !== this.keys[index])
    this.keys = nextKeys
    this.signatures = next
    if (structureChanged) {
      return { kind: 'root' }
    }
    return changed.length > 0 ? { kind: 'nodes', nodes: changed } : { kind: 'none' }
  }

  /** 记录视图已取到的根节点作为基线（不触发刷新）。 */
  record(nodes: readonly T[], keyOf: (node: T) => string, signatureOf: (node: T) => string): void {
    this.plan(nodes, keyOf, signatureOf)
  }

  /** 比对并按结果触发 fire：none 不触发，nodes 单个传单节点、多个传数组，root 传 undefined。 */
  apply(
    nodes: readonly T[],
    keyOf: (node: T) => string,
    signatureOf: (node: T) => string,
    fire: (payload: T | T[] | undefined) => void
  ): void {
    const plan = this.plan(nodes, keyOf, signatureOf)
    if (plan.kind === 'root') {
      fire(undefined)
    } else if (plan.kind === 'nodes') {
      fire(plan.nodes.length === 1 ? plan.nodes[0] : plan.nodes)
    }
  }
}
