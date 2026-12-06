<script setup lang="ts">
import { nextTick, useTemplateRef, watch } from 'vue'
import type { FormField } from '../../formSchema'
import SchemaForm from '../../components/SchemaForm.vue'
import VButton from '../../ui/VButton.vue'

/**
 * 任务弹框（17 方案阶段 3 遗留补做：App.vue 组件级拆分）——
 * 新增 / 编辑共用的模态表单。字段表（schema）由宿主 init 下发后经页面层透传；
 * 弹框草稿经 update:draft 双向同步到页面层（持久化归 useTaskPage）。
 *
 * 保存上行携带 SchemaForm 实例：必填本地校验（validate/focusFirst）在页面层
 * submitDialog 内完成（空必填不发 submit，就地定位控件）。
 *
 * 键盘与焦点（v5.1.5，对齐 04 §4.10「打开聚焦首字段 / Esc 取消」）：
 * - 打开即聚焦首个字段；关闭后焦点回到打开它的控件；
 * - Esc 在弹框任意位置（含底部按钮）都可关闭，保存中不响应；
 * - Tab / Shift+Tab 在弹框内循环，不落到遮罩背后的页面控件上。
 */

const props = defineProps<{
  open: boolean
  /** 编辑态的任务 id（null = 新建）；同时决定标题与 submit 的 id 语义。 */
  editingId: string | null
  fields: FormField[]
  draft: Record<string, unknown>
  errors: Record<string, string>
  saving: boolean
}>()

const emit = defineEmits<{
  (e: 'update:draft', value: Record<string, unknown>): void
  (e: 'submit', form: unknown): void
  (e: 'cancel'): void
}>()

/** 弹框表单模板引用：本地必填校验经 SchemaForm 的 validate/focusFirst 完成。 */
const dialogForm = useTemplateRef<typeof SchemaForm>('dialogForm')
const panel = useTemplateRef<HTMLElement>('panel')

/** 打开前持有焦点的元素：关框时还回去 */
let opener: HTMLElement | null = null

/** 弹框内可聚焦的控件（禁用的不算） */
const FOCUSABLE = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',')

function submit(): void {
  emit('submit', dialogForm.value ?? undefined)
}

/**
 * 捕获阶段统一处理 Esc：先于 SchemaForm 自己的键盘处理器截断，
 * 整个弹框只发一次 cancel，并带上「保存中不可关框」的约束。
 */
function onKeydown(event: KeyboardEvent): void {
  if (event.isComposing) {
    return // 输入法组合中不响应快捷键
  }
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    if (!props.saving) {
      emit('cancel')
    }
    return
  }
  if (event.key === 'Tab') {
    trapFocus(event)
  }
}

/** 模态焦点圈：首尾往返循环，焦点不在弹框内时拉回首（或末）个控件 */
function trapFocus(event: KeyboardEvent): void {
  const root = panel.value
  if (!root) {
    return
  }
  // Array.from（而非展开）：webview 工程 lib 不含 DOM.Iterable，NodeListOf 不可迭代
  const focusable = Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE))
  const first = focusable[0]
  const last = focusable[focusable.length - 1]
  if (!first || !last) {
    return
  }
  const active = document.activeElement
  const outside = !root.contains(active)
  if (event.shiftKey && (active === first || outside)) {
    event.preventDefault()
    last.focus()
  } else if (!event.shiftKey && (active === last || outside)) {
    event.preventDefault()
    first.focus()
  }
}

watch(
  () => props.open,
  async (open) => {
    if (!open) {
      // 关框：此刻弹框还在 DOM 里（焦点也被收在里面），先把焦点还给打开它的控件
      if (opener?.isConnected) {
        opener.focus()
      }
      opener = null
      return
    }
    opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    await nextTick() // 表单渲染出来再聚焦首字段
    dialogForm.value?.focusFirst()
  },
  { immediate: true }
)
</script>

<template>
  <div
    v-if="open"
    class="task-dialog"
    role="dialog"
    aria-modal="true"
    aria-label="任务表单"
    @keydown.capture="onKeydown"
  >
    <div ref="panel" class="task-dialog__panel">
      <h2 class="task-dialog__title">{{ editingId ? '编辑任务' : '新建任务' }}</h2>
      <SchemaForm
        ref="dialogForm"
        :schema="fields"
        :model-value="draft"
        :errors="errors"
        :disabled="saving"
        aria-label="任务表单"
        @update:model-value="emit('update:draft', $event)"
        @submit="submit"
      />
      <div class="task-dialog__footer">
        <VButton :disabled="saving" @click="emit('cancel')">取消</VButton>
        <VButton variant="primary" :loading="saving" @click="submit">保存</VButton>
      </div>
    </div>
  </div>
</template>

<style scoped>
.task-dialog {
  position: fixed;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  /* 第五轮：遮罩色登记为语义令牌（原 rgba 硬编码擦边过样式门禁） */
  background: var(--ui-dialog-scrim);
  z-index: 20;
}

.task-dialog__panel {
  width: min(var(--ui-form-max-width), 90%);
  max-height: 80vh;
  overflow: auto;
  /* 第五轮：原 --ui-space-5 未登记，var() 静默失效导致 padding 归零——改既有刻度 */
  padding: var(--ui-space-4);
  border-radius: var(--ui-radius);
  background: var(--ui-surface);
  border: 1px solid var(--ui-border);
}

.task-dialog__title {
  margin: 0 0 var(--ui-space-4);
  font-size: 1.1em;
}

.task-dialog__footer {
  display: flex;
  justify-content: flex-end;
  gap: var(--ui-space-2);
  margin-top: var(--ui-space-4);
}

.task-dialog__panel :deep(.v-button--icon) {
  width: var(--ui-task-action-size);
  height: var(--ui-task-action-size);
}
</style>
