<script setup lang="ts">
import AppShell from '../../ui/AppShell.vue'
import VButton from '../../ui/VButton.vue'
import VInput from '../../ui/VInput.vue'
import VSelect from '../../ui/VSelect.vue'
import VToolbar from '../../ui/VToolbar.vue'
import { useTaskPage } from './useTaskPage'
import TaskTable from './TaskTable.vue'
import TaskDialog from './TaskDialog.vue'

/**
 * 任务管理（v2.6）：典型 CRUD 实例——
 * 上部「查询参数区」（关键字 / 状态 / 类型 / 每页条数）+ 下部「数据表格区」+ 分页，
 * 支持新增 / 编辑 / 删除 / 查询。后端接口由宿主打桩模拟（stub）或真实 REST（HTTP），
 * 页面侧只认协议，两种实现零改动。
 *
 * 消息流（编排契约见 useTaskPage / useHostMessages，17 方案阶段 3 收敛）：
 * - `ready` → init（schema = TASK_FIELD_DEFS）；
 * - `taskListRequest`（查询 / 分页）→ 宿主 taskList 页；
 * - `submit`（新建 / 编辑，主按钮先过本地必填校验）→ 宿主写成功后 submitAck
 *   （页面据此关框 + 成功反馈）+ taskList（仅数据刷新）；失败 error（err.field
 *   定位表单控件；宿主提交生命周期 10s 超时兜底）；
 * - `taskDelete` → taskList（行内两段式布防确认，不依赖浏览器模态——webview 沙箱
 *   下 confirm 恒被忽略，见 useTwoStepConfirm / agent.md 硬性规约 9）；
 * - 轮询：init 完成 且 存在排队 / 运行中任务时每 3s 刷新当前查询条件，展示实时进度。
 * - 持久化：查询条件 / 页码 / 打开中的弹框草稿经 webview state 恢复（P2-F2）。
 *
 * 组件级拆分（17 方案阶段 3 遗留补做）：表格区在 TaskTable、增改弹框在 TaskDialog，
 * 本文件只剩查询区装配与事件接线。
 */

const {
  fields,
  loading,
  items,
  page,
  total,
  pageSize,
  query,
  feedback,
  totalPages,
  canPrev,
  canNext,
  search,
  resetQuery,
  changePageSize,
  gotoPage,
  dialogOpen,
  editingId,
  dialogDraft,
  dialogErrors,
  saving,
  openCreate,
  openEdit,
  closeDialog,
  submitDialog,
  deleteConfirm,
  confirmDelete,
} = useTaskPage()

const STATUS_OPTIONS = [
  { value: '', label: '全部状态' },
  { value: 'queued', label: '排队中' },
  { value: 'running', label: '运行中' },
  { value: 'success', label: '成功' },
  { value: 'failed', label: '失败' },
]

const BUILD_TYPE_OPTIONS = [
  { value: '', label: '全部类型' },
  { value: 'full', label: '完整构建' },
  { value: 'incremental', label: '增量构建' },
]

const PAGE_SIZE_OPTIONS = [
  { value: '10', label: '10 条 / 页' },
  { value: '20', label: '20 条 / 页' },
  { value: '50', label: '50 条 / 页' },
]
</script>

<template>
  <AppShell
    title="任务管理"
    subtitle="典型 CRUD 实例：查询参数 + 数据表格 + 分页（后端接口打桩模拟，可切真实 REST）"
    width="full"
  >
    <template #actions>
      <VButton variant="primary" icon="add" title="新建任务" @click="openCreate">
        新建任务
      </VButton>
    </template>

    <!-- 上部：查询参数区 -->
    <section class="task-filters" aria-label="查询参数">
      <VInput v-model="query.keyword" placeholder="按任务名称 / 分支关键字搜索" :invalid="false" />
      <VSelect v-model="query.status" :options="STATUS_OPTIONS" />
      <VSelect v-model="query.buildType" :options="BUILD_TYPE_OPTIONS" />
      <VSelect
        :model-value="String(pageSize)"
        :options="PAGE_SIZE_OPTIONS"
        @update:model-value="changePageSize"
      />
      <VToolbar label="查询操作">
        <VButton variant="primary" icon="search" title="查询" @click="search">查询</VButton>
        <VButton icon="refresh" title="重置条件" @click="resetQuery">重置</VButton>
      </VToolbar>
    </section>

    <p
      v-if="feedback"
      class="task-feedback"
      :class="`task-feedback--${feedback.kind}`"
      role="status"
    >
      {{ feedback.text }}
    </p>

    <!-- 下部：数据表格区（渲染契约见 TaskTable） -->
    <TaskTable
      :items="items"
      :loading="loading"
      :total="total"
      :page="page"
      :total-pages="totalPages"
      :can-prev="canPrev"
      :can-next="canNext"
      :delete-confirm="deleteConfirm"
      @open-create="openCreate"
      @open-edit="openEdit"
      @delete="confirmDelete"
      @goto-page="gotoPage"
    />

    <!-- 新增 / 编辑弹框（渲染与上行契约见 TaskDialog） -->
    <TaskDialog
      v-model:draft="dialogDraft"
      :open="dialogOpen"
      :editing-id="editingId"
      :fields="fields"
      :errors="dialogErrors"
      :saving="saving"
      @submit="submitDialog"
      @cancel="closeDialog"
    />
  </AppShell>
</template>

<style scoped>
.task-filters {
  display: grid;
  grid-template-columns:
    minmax(240px, 2fr) minmax(140px, 1fr) minmax(140px, 1fr) minmax(140px, 1fr)
    auto;
  gap: var(--ui-space-2);
  align-items: center;
  margin-bottom: var(--ui-space-4);
}

/* 排版优化：窄面板降级——关键字占整行、其余两列排布，避免五列互相挤压。
   断点为裸 px（媒体查询非尺寸声明，不受令牌门禁约束；同 AppShell 400px 先例） */
@media (max-width: 840px) {
  .task-filters {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .task-filters > :first-child {
    grid-column: 1 / -1;
  }
}

@media (max-width: 480px) {
  .task-filters {
    grid-template-columns: minmax(0, 1fr);
  }

  .task-filters > :last-child {
    justify-self: start;
  }
}

.task-feedback {
  margin: 0 0 var(--ui-space-3);
  padding: var(--ui-space-1) var(--ui-space-2);
  border-radius: var(--ui-radius);
  font-size: 0.9em;
}

.task-feedback--success {
  color: var(--ui-success, var(--ui-fg));
  background: var(--ui-surface-hover);
}

.task-feedback--error {
  color: var(--ui-error, var(--ui-fg));
  background: var(--ui-surface-hover);
}
</style>
