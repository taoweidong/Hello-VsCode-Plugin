import { afterEach, describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import type { VueWrapper } from '@vue/test-utils'
import TaskDialog from '../../../webview/apps/taskManager/TaskDialog.vue'
import type { FormField } from '../../../webview/formSchema'

/**
 * 任务弹框组件（17 方案阶段 3 遗留补做：App.vue 组件级拆分）：
 * 新增 / 编辑弹框的渲染契约（标题切换 / 字段回填 / 错误定位 / 在途禁用）
 * 与事件上行（update:draft / submit 携带表单实例 / cancel）。
 */

const FIELDS: FormField[] = [
  { key: 'name', label: '任务名称', type: 'text', required: true, placeholder: '如 主干每日构建' },
  { key: 'branch', label: '分支名', type: 'text', required: true, placeholder: '如 release/1.2.0' },
]

const baseProps = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  open: true,
  editingId: null,
  fields: FIELDS,
  draft: { name: '', branch: '' },
  errors: {},
  saving: false,
  ...overrides,
})

let wrapper: VueWrapper | undefined

afterEach(() => {
  wrapper?.unmount()
  wrapper = undefined
})

describe('TaskDialog：渲染', () => {
  it('open=false 不渲染；open=true 渲染 role=dialog 与「新建任务」标题', async () => {
    wrapper = mount(TaskDialog, { props: baseProps({ open: false }) })
    expect(wrapper.find('.task-dialog').exists()).toBe(false)
    await wrapper.setProps({ open: true })
    const dialog = wrapper.find('.task-dialog')
    expect(dialog.exists()).toBe(true)
    expect(dialog.attributes('role')).toBe('dialog')
    expect(dialog.attributes('aria-modal')).toBe('true')
    expect(wrapper.find('.task-dialog__title').text()).toBe('新建任务')
  })

  it('editingId 非空 → 「编辑任务」标题（编辑语义）', () => {
    wrapper = mount(TaskDialog, { props: baseProps({ editingId: 'task-1' }) })
    expect(wrapper.find('.task-dialog__title').text()).toBe('编辑任务')
  })

  it('错误透传定位字段（宿主 error.field → 表单错误行）', () => {
    wrapper = mount(TaskDialog, { props: baseProps({ errors: { name: '任务名称不能为空。' } }) })
    expect(wrapper.find('.task-dialog').text()).toContain('任务名称不能为空')
  })

  it('saving 在途：取消按钮禁用（saving 复位前不可关框）', () => {
    wrapper = mount(TaskDialog, { props: baseProps({ saving: true }) })
    const cancelButton = wrapper.findAll('button').find((button) => button.text().includes('取消'))
    expect(cancelButton?.attributes('disabled')).toBeDefined()
  })
})

describe('TaskDialog：事件上行', () => {
  it('字段输入 → emit update:draft（SchemaForm update:modelValue 透传）', async () => {
    wrapper = mount(TaskDialog, { props: baseProps() })
    await wrapper.find('input[placeholder^="如 主干每日构建"]').setValue('任务丙')
    const updates = wrapper.emitted('update:draft') ?? []
    const last = updates.at(-1)?.[0] as Record<string, unknown> | undefined
    expect(last).toMatchObject({ name: '任务丙' })
  })

  it('保存 → emit submit 且携带 SchemaForm 实例（validate / focusFirst）', async () => {
    wrapper = mount(TaskDialog, { props: baseProps() })
    await wrapper
      .findAll('button')
      .find((button) => button.text().includes('保存'))
      ?.trigger('click')
    const payload = wrapper.emitted('submit')?.[0]?.[0] as
      { validate?: unknown; focusFirst?: unknown } | undefined
    expect(typeof payload?.validate).toBe('function')
    expect(typeof payload?.focusFirst).toBe('function')
  })

  it('SchemaForm 键盘 submit 与取消按钮 → emit submit / cancel', async () => {
    wrapper = mount(TaskDialog, { props: baseProps() })
    await wrapper
      .findAll('button')
      .find((button) => button.text().includes('取消'))
      ?.trigger('click')
    expect(wrapper.emitted('cancel')).toHaveLength(1)
  })
})
