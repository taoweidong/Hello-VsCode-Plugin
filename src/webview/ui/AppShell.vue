<script setup lang="ts">
/**
 * 页面骨架（docs/需求与优化方案/04 §4.11 / §5 布局模式）：
 * header（标题 1.3em/600 + 副标题 muted + 底部 1px 分隔）+ 内容区 + actions（右对齐）。
 * width 变体：form 560px / settings 720px / wizard 960px / full 全宽。
 * layout 变体：page（默认）内容自然撑高、整页滚动；fill 骨架占满视口高度，内容区是
 * 可收缩的纵向 flex 容器——供数据页固定工具栏 / 表头 / 分页、仅数据区滚动。
 */
withDefaults(
  defineProps<{
    title: string
    subtitle?: string
    width?: 'form' | 'settings' | 'wizard' | 'full'
    layout?: 'page' | 'fill'
  }>(),
  { width: 'form', layout: 'page' }
)
</script>

<template>
  <div class="app-shell" :class="{ 'app-shell--fill': layout === 'fill' }">
    <header class="app-shell__header">
      <div class="app-shell__heading">
        <h1 class="app-shell__title">{{ title }}</h1>
        <p v-if="subtitle" class="app-shell__subtitle">{{ subtitle }}</p>
      </div>
      <div v-if="$slots.actions" class="app-shell__actions">
        <slot name="actions"></slot>
      </div>
    </header>
    <main
      class="app-shell__main"
      :class="[`app-shell__main--${width}`, `app-shell__main--layout-${layout}`]"
    >
      <slot></slot>
    </main>
  </div>
</template>

<style scoped>
.app-shell {
  display: flex;
  flex-direction: column;
  min-height: 100vh;
  box-sizing: border-box;
}

.app-shell__header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--ui-space-4);
  padding: var(--ui-space-4) var(--ui-space-6) var(--ui-space-3);
  border-bottom: 1px solid var(--ui-border);
}

.app-shell__heading {
  min-width: 0;
}

.app-shell__title {
  margin: 0;
  font-size: 1.3em;
  font-weight: 600;
  color: var(--ui-fg);
}

.app-shell__subtitle {
  margin: var(--ui-space-1) 0 0;
  font-size: 0.9em;
  color: var(--ui-fg-muted);
}

.app-shell__actions {
  display: flex;
  align-items: center;
  gap: var(--ui-space-2);
  margin-left: auto;
  /* 操作区不参与收缩：窄面板下由标题 / 副标题让位，主按钮不被挤压 */
  flex: none;
}

.app-shell__main {
  box-sizing: border-box;
  width: 100%;
  padding: var(--ui-space-4) var(--ui-space-6) var(--ui-space-6);
}

/* R-U-2：窄屏同时收窄 header——否则标题左右 24px 与内容区 12px 错位 */
@media (max-width: 400px) {
  .app-shell__header {
    padding: var(--ui-space-4) var(--ui-space-3) var(--ui-space-3);
  }

  .app-shell__main {
    padding: var(--ui-space-4) var(--ui-space-3) var(--ui-space-6);
  }
}

.app-shell__main--form {
  max-width: var(--ui-shell-width-form);
  margin: 0 auto;
}

.app-shell__main--settings {
  max-width: var(--ui-shell-width-settings);
  margin: 0 auto;
}

.app-shell__main--wizard {
  max-width: var(--ui-shell-width-wizard);
  margin: 0 auto;
}

.app-shell__main--full {
  max-width: none;
}

/* layout=fill：骨架占满视口高度，header 不收缩，内容区成为可收缩的纵向 flex 容器
   （数据页把「可滚动」下放给数据区；内容连最小高度都放不下时仍由内容区兜底滚动） */
.app-shell--fill {
  height: 100vh;
}

.app-shell--fill .app-shell__header {
  flex: none;
}

.app-shell__main--layout-fill {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  min-height: 0;
  overflow: auto;
}
</style>
