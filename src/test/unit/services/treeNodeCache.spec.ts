import { describe, expect, it, vi } from 'vitest'
import { TreeNodeCache } from '../../../extension/services/treeNodeCache'

/**
 * 树节点身份缓存（v5.2.1 阶段 1）：
 * 元素对象身份跨刷新稳定，是「定向 fire 能命中视图已登记节点」的前提。
 */

describe('TreeNodeCache', () => {
  it('同 key 重复 sync 返回同一对象引用（create 只在首次执行）', () => {
    const cache = new TreeNodeCache<{ label: string }>()
    const created = vi.fn(() => ({ label: '一' }))
    const first = cache.sync('a', created)
    const second = cache.sync('a', created)
    expect(second).toBe(first)
    expect(created).toHaveBeenCalledTimes(1)
  })

  it('不同 key 各自独立建对象', () => {
    const cache = new TreeNodeCache<{ label: string }>()
    const a = cache.sync('a', () => ({ label: '甲' }))
    const b = cache.sync('b', () => ({ label: '乙' }))
    expect(a).not.toBe(b)
    expect(b.label).toBe('乙')
  })

  it('调用方就地更新后，后续 sync 拿到同一对象且带新值', () => {
    const cache = new TreeNodeCache<{ label: string }>()
    const node = cache.sync('a', () => ({ label: '旧' }))
    node.label = '新'
    expect(cache.sync('a', () => ({ label: '不该执行' })).label).toBe('新')
  })

  it('retain 清理本轮未出现的 key：之后 sync 重新建对象', () => {
    const cache = new TreeNodeCache<{ label: string }>()
    const a = cache.sync('a', () => ({ label: '甲' }))
    cache.sync('b', () => ({ label: '乙' }))
    cache.retain(['a'])
    expect(cache.sync('a', () => ({ label: '重建' }))).toBe(a) // 仍命中
    expect(cache.sync('b', () => ({ label: '重建' })).label).toBe('重建') // 已清理
  })
})
