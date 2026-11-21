<script setup lang="ts">
import type { TaskBuildTypeWire, TaskItemStatusWire, TaskItemWire } from '../../protocol'
import VBadge from '../../ui/VBadge.vue'
import VButton from '../../ui/VButton.vue'
import VEmptyState from '../../ui/VEmptyState.vue'
import VLoading from '../../ui/VLoading.vue'
import VToolbar from '../../ui/VToolbar.vue'
import type { TwoStepConfirm } from '../../composables/useTwoStepConfirm'

/**
 * 任务表格区（17 方案阶段 3 遗留补做：App.vue 组件级拆分）——
 * 数据表格（八列）+ 行内操作 + 分页导航。纯呈现 + 事件上行：
 * 状态 / 分页 / 布防数据全部来自 props，删除布防状态由页面层 deleteConfirm 持有
 * （组件只按布防态切换按钮，不自行解除 / 发送 taskDelete）。
 *
 * P3-18：每页条数下拉只在查询区一份，分页区不再重复渲染；
 * P3-19：布防行以单次判别渲染确认态按钮（v-if 分支取代同行三次 isArmed 调用）。
 */

defineProps<{
  items: TaskItemWire[]
  loading: boolean
  total: number
  page: number
  totalPages: number
  canPrev: boolean
  canNext: boolean
  /** 行内两段式布防确认状态（页面层 useTwoStepConfirm 实例）。 */
  deleteConfirm: TwoStepConfirm
}>()

const emit = defineEmits<{
  (e: 'openCreate'): void
  (e: 'openEdit', task: TaskItemWire): void
  (e: 'delete', task: TaskItemWire): void
  (e: 'gotoPage', target: number): void
}>()

const STATUS_META: Record<TaskItemStatusWire, { label: string; cls: string }> = {
  queued: { label: '排队中', cls: 'task-status--queued' },
  running: { label: '运行中', cls: 'task-status--running' },
  success: { label: '成功', cls: 'task-status--success' },
  failed: { label: '失败', cls: 'task-status--failed' },
}

const BUILD_TYPE_LABEL: Record<TaskBuildTypeWire, string> = {
  full: '完整构建',
  incremental: '增量构建',
}

function formatTime(iso?: string): string {
  if (!iso) return '—'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '—'
  return date.toLocaleString('zh-CN', { hour12: false })
}

function progressWidth(task: TaskItemWire): string {
  return `${Math.min(100, Math.max(0, Math.round(task.progress)))}%`
}
</script>

<template>
  <section class="task-table-card" aria-label="任务数据表格">
    <div class="task-table-head">
      <h2 class="task-table-title">任务列表</h2>
      <VBadge :label="`共 ${total} 条`" />
      <span v-if="loading" class="task-table-loading">
        <VLoading label="加载中…" />
      </span>
    </div>

    <!-- 横向滚动容器：八列表格在窄面板下保列宽可读，宁滚不挤 -->
    <div class="task-table-scroll">
      <table class="task-table">
        <thead>
          <tr>
            <th scope="col">任务名称</th>
            <th scope="col">分支</th>
            <th scope="col">类型</th>
            <th scope="col">状态</th>
            <th scope="col">进度</th>
            <th scope="col">信息 / 备注</th>
            <th scope="col">创建时间</th>
            <th scope="col">操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="loading && items.length === 0">
            <td class="task-table__placeholder" colspan="8">
              <VLoading label="加载任务列表…" />
            </td>
          </tr>
          <tr v-else-if="items.length === 0">
            <td class="task-table__placeholder" colspan="8">
              <VEmptyState
                title="暂无任务"
                description="调整查询条件，或新建一个任务。"
                icon="info"
              >
                <template #action>
                  <VButton
                    variant="primary"
                    icon="add"
                    title="新建任务"
                    @click="emit('openCreate')"
                  >
                    新建任务
                  </VButton>
                </template>
              </VEmptyState>
            </td>
          </tr>
          <template v-else>
            <tr v-for="task in items" :key="task.id" class="task-row">
              <td class="task-row__name">{{ task.name }}</td>
              <td class="task-row__branch">{{ task.branch }}</td>
              <td class="task-row__type">
                {{ BUILD_TYPE_LABEL[task.buildType] ?? task.buildType }}
              </td>
              <td class="task-row__status">
                <span class="task-status" :class="STATUS_META[task.status].cls">
                  {{ STATUS_META[task.status].label }}
                </span>
              </td>
              <td class="task-row__progress">
                <div
                  class="task-progress"
                  role="progressbar"
                  :aria-valuenow="task.progress"
                  aria-valuemin="0"
                  aria-valuemax="100"
                >
                  <div class="task-progress__bar" :style="{ width: progressWidth(task) }"></div>
                </div>
                <span class="task-progress__text">{{ task.progress }}%</span>
              </td>
              <td class="task-row__message">
                <span v-if="task.message" class="task-row__message-text">{{ task.message }}</span>
                <span v-else-if="task.notes" class="task-row__notes">{{ task.notes }}</span>
                <span v-else class="task-row__notes muted">—</span>
              </td>
              <td class="task-row__time">{{ formatTime(task.createdAt) }}</td>
              <td class="task-row__actions">
                <VButton
                  variant="icon"
                  icon="edit"
                  title="编辑任务"
                  @click="emit('openEdit', task)"
                />
                <!-- 布防态独立渲染（P3-19）：确认态按钮与普通删除按钮互斥出现 -->
                <VButton
                  v-if="deleteConfirm.isArmed(task.id)"
                  variant="icon"
                  icon="warning"
                  title="再次点击确认删除"
                  class="task-row__delete--armed"
                  @click="emit('delete', task)"
                />
                <VButton
                  v-else
                  variant="icon"
                  icon="delete"
                  title="删除任务"
                  @click="emit('delete', task)"
                />
              </td>
            </tr>
          </template>
        </tbody>
      </table>
    </div>

    <!-- 分页（P3-18：每页条数下拉唯一一份在查询区，此处不再重复） -->
    <nav class="task-pagination" aria-label="分页">
      <span class="task-pagination__info">
        第 {{ page }} / {{ totalPages }} 页 · 共 {{ total }} 条
      </span>
      <VToolbar label="分页导航">
        <VButton
          variant="icon"
          icon="arrowUp"
          title="上一页"
          :disabled="!canPrev"
          @click="emit('gotoPage', page - 1)"
        />
        <VButton
          variant="icon"
          icon="arrowDown"
          title="下一页"
          :disabled="!canNext"
          @click="emit('gotoPage', page + 1)"
        />
      </VToolbar>
    </nav>
  </section>
</template>

<style scoped>
.task-table-card {
  border: 1px solid var(--ui-border);
  border-radius: var(--ui-radius);
  background: var(--ui-surface);
  overflow: hidden;
}

.task-table-head {
  display: flex;
  align-items: center;
  gap: var(--ui-space-2);
  padding: var(--ui-space-2) var(--ui-space-3);
  border-bottom: 1px solid var(--ui-border);
}

.task-table-title {
  margin: 0;
  font-size: 1em;
  font-weight: 600;
}

.task-table-loading {
  margin-left: auto;
}

.task-table-scroll {
  overflow-x: auto;
}

.task-table {
  width: 100%;
  min-width: var(--ui-task-table-min-width);
  border-collapse: collapse;
  font-size: 0.92em;
}

.task-table thead th {
  position: sticky;
  top: 0;
  text-align: left;
  padding: var(--ui-space-2) var(--ui-space-3);
  border-bottom: 1px solid var(--ui-border);
  background: var(--ui-surface-alt, var(--ui-surface));
  font-weight: 600;
  white-space: nowrap;
}

.task-table tbody td {
  padding: var(--ui-space-2) var(--ui-space-3);
  border-bottom: 1px solid var(--ui-border);
  vertical-align: middle;
}

.task-table__placeholder {
  /* 第五轮：原 --ui-space-8 未登记，var() 静默失效导致 padding 归零——改既有刻度 */
  padding: var(--ui-space-6) var(--ui-space-3) !important;
  text-align: center;
}

.task-row:hover {
  background: var(--ui-surface-hover);
}

.task-row__name {
  font-weight: 600;
  overflow-wrap: anywhere;
}

.task-row__branch,
.task-row__type,
.task-row__time {
  white-space: nowrap;
  color: var(--ui-fg-muted);
}

.task-row__message {
  max-width: var(--ui-task-message-max-width);
  word-break: break-word;
}

.task-row__message-text {
  color: var(--ui-error, var(--ui-fg));
}

.task-row__notes.muted {
  color: var(--ui-fg-muted);
}

.task-row__actions {
  white-space: nowrap;
  text-align: right;
}

.task-row__delete--armed {
  color: var(--ui-error);
}

.task-status {
  display: inline-flex;
  align-items: center;
  gap: var(--ui-space-1);
  padding: var(--ui-task-status-pad-y) var(--ui-space-1);
  border-radius: var(--ui-radius);
  background: var(--ui-surface-hover);
}

/* 排版优化：状态按语义着色（此前四种状态视觉无差别，只能靠文字区分） */
.task-status--queued {
  color: var(--ui-fg-muted);
}

.task-status--success {
  color: var(--ui-success);
}

.task-status--failed {
  color: var(--ui-error);
}

.task-status--running::before {
  content: '';
  display: inline-block;
  width: var(--ui-task-status-dot);
  height: var(--ui-task-status-dot);
  border-radius: 50%;
  background: currentColor;
  animation: task-pulse 1s ease-in-out infinite;
}

@keyframes task-pulse {
  50% {
    opacity: 0.3;
  }
}

.task-progress {
  display: inline-flex;
  align-items: center;
  width: var(--ui-task-progress-width);
  height: var(--ui-progress-height);
  border-radius: var(--ui-task-progress-radius);
  background: var(--ui-surface-hover);
  overflow: hidden;
}

.task-progress__bar {
  height: 100%;
  background: var(--ui-btn-bg);
  transition: width var(--ui-motion);
}

.task-progress__text {
  margin-left: var(--ui-space-1);
  font-size: 0.85em;
  color: var(--ui-fg-muted);
}

.task-pagination {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--ui-space-3);
  padding: var(--ui-space-2) var(--ui-space-3);
  border-top: 1px solid var(--ui-border);
}

.task-pagination__info {
  margin-left: auto;
  color: var(--ui-fg-muted);
}
</style>
