import { describe, expect, it, vi } from 'vitest'
import { TreeRefreshPlanner } from '../../../extension/services/treeRefresh'

/**
 * 树刷新规划器（v5.2.1 阶段 2）：
 * 按「渲染签名」比对根节点——无变化不 fire、局部变化定向 fire、结构变化才整树 fire。
 */

interface Node {
  key: string
  label: string
}

const keyOf = (node: Node): string => node.key
const signatureOf = (node: Node): string => node.label

describe('TreeRefreshPlanner', () => {
  it('record 只记基线，不触发 fire', () => {
    const planner = new TreeRefreshPlanner<Node>()
    const fire = vi.fn()
    planner.record([{ key: 'a', label: '甲' }], keyOf, signatureOf)
    expect(fire).not.toHaveBeenCalled()
  })

  it('与基线完全一致 → 不 fire', () => {
    const planner = new TreeRefreshPlanner<Node>()
    const fire = vi.fn()
    planner.record([{ key: 'a', label: '甲' }], keyOf, signatureOf)
    planner.apply([{ key: 'a', label: '甲' }], keyOf, signatureOf, fire)
    expect(fire).not.toHaveBeenCalled()
  })

  it('无基线（视图尚未取数）→ 整树刷新（fire(undefined)）', () => {
    const planner = new TreeRefreshPlanner<Node>()
    const fire = vi.fn()
    planner.apply([{ key: 'a', label: '甲' }], keyOf, signatureOf, fire)
    expect(fire).toHaveBeenCalledTimes(1)
    expect(fire).toHaveBeenCalledWith(undefined)
  })

  it('单个节点签名变化 → 只 fire 该节点（单节点载荷）', () => {
    const planner = new TreeRefreshPlanner<Node>()
    const fire = vi.fn()
    const a: Node = { key: 'a', label: '甲' }
    const b: Node = { key: 'b', label: '乙' }
    planner.record([a, b], keyOf, signatureOf)

    const nextA: Node = { key: 'a', label: '甲改' }
    planner.apply([nextA, b], keyOf, signatureOf, fire)
    expect(fire).toHaveBeenCalledTimes(1)
    expect(fire).toHaveBeenCalledWith(nextA)
  })

  it('多个节点签名变化 → fire 节点数组（只含变化节点）', () => {
    const planner = new TreeRefreshPlanner<Node>()
    const fire = vi.fn()
    planner.record(
      [
        { key: 'a', label: '甲' },
        { key: 'b', label: '乙' },
        { key: 'c', label: '丙' },
      ],
      keyOf,
      signatureOf
    )
    const nextA: Node = { key: 'a', label: '甲改' }
    const nextC: Node = { key: 'c', label: '丙改' }
    planner.apply([nextA, { key: 'b', label: '乙' }, nextC], keyOf, signatureOf, fire)
    expect(fire).toHaveBeenCalledWith([nextA, nextC])
  })

  it('节点增删 → 整树刷新', () => {
    const planner = new TreeRefreshPlanner<Node>()
    const fire = vi.fn()
    planner.record([{ key: 'a', label: '甲' }], keyOf, signatureOf)
    planner.apply(
      [
        { key: 'a', label: '甲' },
        { key: 'b', label: '乙' },
      ],
      keyOf,
      signatureOf,
      fire
    )
    expect(fire).toHaveBeenCalledWith(undefined)

    fire.mockClear()
    planner.apply([{ key: 'a', label: '甲' }], keyOf, signatureOf, fire)
    expect(fire).toHaveBeenCalledWith(undefined)
  })

  it('顺序变化 → 整树刷新', () => {
    const planner = new TreeRefreshPlanner<Node>()
    const fire = vi.fn()
    planner.record(
      [
        { key: 'a', label: '甲' },
        { key: 'b', label: '乙' },
      ],
      keyOf,
      signatureOf
    )
    planner.apply(
      [
        { key: 'b', label: '乙' },
        { key: 'a', label: '甲' },
      ],
      keyOf,
      signatureOf,
      fire
    )
    expect(fire).toHaveBeenCalledWith(undefined)
  })

  it('apply 之后基线推进：同一变化不会重复 fire', () => {
    const planner = new TreeRefreshPlanner<Node>()
    const fire = vi.fn()
    planner.record([{ key: 'a', label: '甲' }], keyOf, signatureOf)
    planner.apply([{ key: 'a', label: '甲改' }], keyOf, signatureOf, fire)
    planner.apply([{ key: 'a', label: '甲改' }], keyOf, signatureOf, fire)
    expect(fire).toHaveBeenCalledTimes(1)
  })
})
