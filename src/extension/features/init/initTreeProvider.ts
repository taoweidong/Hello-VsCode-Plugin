import * as vscode from 'vscode'
import { COMMAND } from '../../constants'
import { TreeRefreshPlanner } from '../../services/treeRefresh'
import type { StepState } from './initService'

const STATUS_ICONS: Record<StepState['status'], string> = {
  idle: 'circle-large-outline',
  running: 'sync~spin',
  done: 'check',
  failed: 'error',
}

const STATUS_LABEL: Record<StepState['status'], string> = {
  idle: '待执行',
  running: '执行中',
  done: '完成',
  failed: '失败',
}

const NODE_KEY = {
  step: (state: StepState): string => `init-step:${state.id}`,
}

const nodeKey = (state: StepState): string => NODE_KEY.step(state)

/** 渲染签名：覆盖 getTreeItem 消费的全部字段（StepState 原地 mutate，须按签名比对）。 */
const nodeSignature = (state: StepState): string =>
  [
    'step',
    state.id,
    state.title,
    state.description,
    state.status,
    state.message ?? '',
    state.durationMs ?? '',
  ].join('\u0000')

/**
 * 「环境初始化」树视图：初始化步骤清单。
 * 单击步骤即执行该步骤，执行结果（信息/耗时）显示在描述与 tooltip 中——
 * 演示「清单 + 单步动作」模式。
 */
export class InitTreeProvider implements vscode.TreeDataProvider<StepState>, vscode.Disposable {
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<
    StepState | StepState[] | undefined | void
  >()
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event

  private readonly planner = new TreeRefreshPlanner<StepState>()

  constructor(private readonly getStates: () => StepState[]) {}

  /** InitService 每次状态变化都会调用（extension.ts 订阅后转发）。 */
  refresh(): void {
    this.planner.apply(this.getStates(), nodeKey, nodeSignature, (payload) =>
      this._onDidChangeTreeData.fire(payload)
    )
  }

  getTreeItem(state: StepState): vscode.TreeItem {
    const treeItem = new vscode.TreeItem(state.title, vscode.TreeItemCollapsibleState.None)
    treeItem.description = state.message
      ? `${STATUS_LABEL[state.status]} · ${state.message}`
      : STATUS_LABEL[state.status]
    treeItem.iconPath = new vscode.ThemeIcon(STATUS_ICONS[state.status])
    treeItem.contextValue = 'initStep'
    // 稳定 id：步骤状态变化后选中态不丢（StepState 由 service 原地 mutate）
    treeItem.id = NODE_KEY.step(state)
    treeItem.tooltip = new vscode.MarkdownString(
      `**${state.title}**\n\n${state.description}` +
        (state.message ? `\n\n- 结果：${state.message}` : '') +
        (state.durationMs != null ? `\n- 耗时：${state.durationMs}ms` : '') +
        `\n\n- 单击执行该步骤`
    )
    treeItem.command = {
      command: COMMAND.runInitStep,
      title: '执行初始化步骤',
      arguments: [state.id],
    }
    return treeItem
  }

  async getChildren(): Promise<StepState[]> {
    const states = this.getStates()
    this.planner.record(states, nodeKey, nodeSignature) // 视图取数即基线
    return states
  }

  dispose(): void {
    this._onDidChangeTreeData.dispose()
  }
}
