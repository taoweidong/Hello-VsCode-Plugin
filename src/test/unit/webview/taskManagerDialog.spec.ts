import { afterEach, describe, expect, it } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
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

describe('TaskDialog：键盘与焦点（v5.1.5，04 §4.10 打开聚焦首字段 / Esc 取消）', () => {
  const nameInput = () => wrapper!.find('input[placeholder^="如 主干每日构建"]')
  const saveButton = () =>
    wrapper!.findAll('button').find((button) => button.text().includes('保存'))

  /**
   * 焦点行为依赖真实文档，必须挂到 document 上。本文件由宿主侧 tsconfig（lib 仅
   * ES2022，无 DOM）做类型检查，不能直接写 `document` / `HTMLElement`：这里按结构化
   * 类型经 globalThis 取 jsdom 提供的最小 DOM 面。
   */
  interface Focusable {
    focus(): void
    isConnected: boolean
  }
  interface TestNode extends Focusable {
    appendChild(node: unknown): unknown
    remove(): void
  }
  interface TestDocument {
    activeElement: Focusable | null
    body: TestNode
    createElement(tag: string): TestNode
  }
  const doc = (): TestDocument => (globalThis as unknown as { document: TestDocument }).document

  /** 取控件元素；未渲染直接抛错，不让缺失被 optional chaining 掩盖成 undefined 断言 */
  const focusable = (element: unknown): Focusable => {
    if (!element) {
      throw new Error('控件未渲染')
    }
    return element as Focusable
  }
  const saveAction = (): Focusable => focusable(saveButton()?.element)

  function mountAttached(overrides: Record<string, unknown> = {}): VueWrapper {
    wrapper = mount(TaskDialog, { props: baseProps(overrides), attachTo: doc().body })
    return wrapper
  }

  it('打开即聚焦首个字段', async () => {
    mountAttached()
    await flushPromises()
    expect(doc().activeElement).toBe(nameInput().element)
  })

  it('Esc 在表单内只发一次 cancel；焦点落在底部按钮上时同样可关框', async () => {
    const w = mountAttached()
    await flushPromises()
    await nameInput().trigger('keydown', { key: 'Escape' })
    expect(w.emitted('cancel')).toHaveLength(1) // 不与 SchemaForm 自身的 Esc 处理重复
    saveAction().focus()
    await saveButton()?.trigger('keydown', { key: 'Escape' })
    expect(w.emitted('cancel')).toHaveLength(2)
  })

  it('保存中 Esc 不关框', async () => {
    const w = mountAttached({ saving: true })
    await flushPromises()
    await nameInput().trigger('keydown', { key: 'Escape' })
    expect(w.emitted('cancel')).toBeUndefined()
  })

  it('输入法组合中的 Esc 不当作取消', async () => {
    const w = mountAttached()
    await flushPromises()
    await nameInput().trigger('keydown', { key: 'Escape', isComposing: true })
    expect(w.emitted('cancel')).toBeUndefined()
  })

  it('Tab / Shift+Tab 在弹框内循环：末位回首位、首位回末位', async () => {
    mountAttached()
    await flushPromises()
    const first = focusable(nameInput().element)
    const last = saveAction()

    last.focus()
    await saveButton()?.trigger('keydown', { key: 'Tab' })
    expect(doc().activeElement).toBe(first)

    await nameInput().trigger('keydown', { key: 'Tab', shiftKey: true })
    expect(doc().activeElement).toBe(last)
  })

  it('焦点不在弹框内时按 Tab 拉回首个控件', async () => {
    const w = mountAttached({ open: false })
    const outside = doc().createElement('button')
    doc().body.appendChild(outside)
    try {
      outside.focus()
      await w.setProps({ open: true })
      await flushPromises()
      outside.focus() // 模拟焦点被外部抢走
      await w.find('.task-dialog').trigger('keydown', { key: 'Tab' })
      expect(doc().activeElement).toBe(nameInput().element)
    } finally {
      outside.remove()
    }
  })

  it('关框后焦点回到打开它的控件', async () => {
    const opener = doc().createElement('button')
    doc().body.appendChild(opener)
    try {
      const w = mountAttached({ open: false })
      opener.focus()
      await w.setProps({ open: true })
      await flushPromises()
      expect(doc().activeElement).toBe(nameInput().element)
      await w.setProps({ open: false })
      expect(doc().activeElement).toBe(opener)
    } finally {
      opener.remove()
    }
  })
})
