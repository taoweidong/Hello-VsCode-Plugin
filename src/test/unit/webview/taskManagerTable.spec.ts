import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import type { VueWrapper } from '@vue/test-utils'
import { ref } from 'vue'
import TaskTable from '../../../webview/apps/taskManager/TaskTable.vue'
import type { TwoStepConfirm } from '../../../webview/composables/useTwoStepConfirm'
import type { TaskItemWire } from '../../../webview/protocol'

/**
 * 任务表格组件（17 方案阶段 3 遗留补做：App.vue 组件级拆分）：
 * 表格区（含分页导航）的渲染契约与事件上行；
 * P3-18 分页区不再有每页条数下拉（唯一一份在查询区）、
 * P3-19 布防行以单次判别渲染确认态按钮。
 */

function task(overrides: Partial<TaskItemWire> = {}): TaskItemWire {
  return {
    id: 'task-1',
    name: '任务甲',
    branch: 'release/1.0.0',
    buildType: 'full',
    status: 'success',
    progress: 100,
    notes: '备注甲',
    createdAt: '2026-10-25T00:00:00.000Z',
    finishedAt: '2026-10-25T01:00:00.000Z',
    ...overrides,
  }
}

/** 布防状态可编程的 TwoStepConfirm 测试替身（ref 响应式，渲染可追踪）。 */
function fakeConfirm(): TwoStepConfirm & { arm(id: string): void } {
  const armed = ref<string | undefined>(undefined)
  return {
    isArmed: (key: string) => armed.value === key,
    confirm: (key: string) => {
      if (armed.value === key) {
        armed.value = undefined
        return true
      }
      armed.value = key
      return false
    },
    disarm: () => {
      armed.value = undefined
    },
    arm: (id: string) => {
      armed.value = id
    },
  }
}

const baseProps = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  items: [],
  loading: false,
  total: 0,
  page: 1,
  totalPages: 1,
  canPrev: false,
  canNext: false,
  deleteConfirm: fakeConfirm(),
  ...overrides,
})

let wrapper: VueWrapper | undefined

beforeEach(() => {
  vi.clearAllMocks()
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = undefined
})

describe('TaskTable：渲染', () => {
  it('加载中显示占位行；空列表显示空态与新建入口（emit openCreate）', async () => {
    wrapper = mount(TaskTable, { props: baseProps({ loading: true }) })
    expect(wrapper.find('.task-table__placeholder').text()).toContain('加载任务列表')
    await wrapper.setProps({ loading: false })
    expect(wrapper.text()).toContain('暂无任务')
    await wrapper
      .findAll('button')
      .find((button) => button.text().includes('新建任务'))
      ?.trigger('click')
    expect(wrapper.emitted('openCreate')).toHaveLength(1)
  })

  it('渲染任务行：名称 / 分支 / 类型 / 状态 / 进度 / 备注；表头徽标共 N 条', async () => {
    wrapper = mount(TaskTable, {
      props: baseProps({
        items: [
          task({ status: 'running', progress: 42, message: '编译失败：语法错误' }),
          task({ id: 't2', name: '任务乙', buildType: 'incremental', status: 'failed', notes: '' }),
        ],
        total: 2,
      }),
    })
    const rows = wrapper.findAll('.task-row')
    expect(rows).toHaveLength(2)
    expect(rows[0]?.text()).toContain('任务甲')
    expect(rows[0]?.text()).toContain('运行中')
    expect(rows[0]?.text()).toContain('编译失败：语法错误')
    expect(rows[1]?.text()).toContain('增量构建')
    expect(rows[1]?.text()).toContain('—')
    expect(wrapper.text()).toContain('共 2 条')
    // 进度条 aria 契约
    const progress = rows[0]?.find('.task-progress')
    expect(progress?.attributes('aria-valuenow')).toBe('42')
  })

  it('P3-19：布防行切换为「再次点击确认删除」确认态按钮（单次判别渲染）', async () => {
    const deleteConfirm = fakeConfirm()
    wrapper = mount(TaskTable, {
      props: baseProps({ items: [task()], deleteConfirm }),
    })
    expect(wrapper.find('button[title="删除任务"]').exists()).toBe(true)
    expect(wrapper.find('button[title="再次点击确认删除"]').exists()).toBe(false)
    deleteConfirm.arm('task-1')
    await wrapper.vm.$nextTick()
    expect(wrapper.find('button[title="删除任务"]').exists()).toBe(false)
    const armed = wrapper.find('button[title="再次点击确认删除"]')
    expect(armed.exists()).toBe(true)
    expect(armed.classes()).toContain('task-row__delete--armed')
  })

  it('P3-18：分页区无每页条数下拉（唯一一份在查询区）', () => {
    wrapper = mount(TaskTable, { props: baseProps() })
    expect(wrapper.find('.task-pagination select').exists()).toBe(false)
  })
})

describe('TaskTable：事件上行', () => {
  it('编辑按钮 emit openEdit（携带任务）；删除按钮 emit delete', async () => {
    const deleteConfirm = fakeConfirm()
    wrapper = mount(TaskTable, {
      props: baseProps({ items: [task()], deleteConfirm }),
    })
    await wrapper.find('button[title="编辑任务"]').trigger('click')
    expect(wrapper.emitted('openEdit')?.[0]).toEqual([task()])
    await wrapper.find('button[title="删除任务"]').trigger('click')
    expect(wrapper.emitted('delete')?.[0]).toEqual([task()])
    // 删除事件不直接发确认：布防状态由 deleteConfirm 持有，页面层据此二次点击
    expect(deleteConfirm.isArmed('task-1')).toBe(false)
  })

  it('分页信息与上一页/下一页：禁用态正确，点击 emit gotoPage 目标页码', async () => {
    wrapper = mount(TaskTable, {
      props: baseProps({ page: 2, totalPages: 3, canPrev: true, canNext: true, total: 30 }),
    })
    expect(wrapper.find('.task-pagination__info').text()).toContain('第 2 / 3 页')
    expect(wrapper.find('button[title="上一页"]').attributes('disabled')).toBeUndefined()
    await wrapper.find('button[title="下一页"]').trigger('click')
    expect(wrapper.emitted('gotoPage')?.[0]).toEqual([3])
    await wrapper.setProps({ page: 3, canNext: false })
    expect(wrapper.find('button[title="下一页"]').attributes('disabled')).toBeDefined()
  })
})
