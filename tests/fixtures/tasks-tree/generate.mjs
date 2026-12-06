#!/usr/bin/env node
/**
 * 任务树形分组夹具生成器：产出下级 .vscode/tasks.json（默认 256 条）。
 *
 *   node tests/fixtures/tasks-tree/generate.mjs              # 256 条
 *   node tests/fixtures/tasks-tree/generate.mjs --extra 300  # 再追加 300 条矩阵任务（压测）
 *
 * 夹具给「任务管理器」树视图喂数：label 用「-」分段成虚拟文件夹树（树默认 5 层封顶），
 * 形态覆盖 shell / process / npm / 复合任务（dependsOn）/ 后台任务 / 输入变量 /
 * 内联问题匹配器，用于首屏加载、分组展开、图标、tooltip、定向刷新的人工验收与压测。
 * 在树里查看：把 tests/fixtures/tasks-tree 文件夹加入工作区，或单独打开它。
 *
 * 约束（validate 逐条拦截，不满足即不落盘）：
 * - 命令只允许 echo / node，且只打印「[simulated] …」——夹具任务单击即运行，不能有副作用；
 * - 不生成 runOn=folderOpen 的自动任务（打开文件夹即执行，不适合演示）；
 * - label 唯一；dependsOn 必须指向存在的任务且不成环；有命令的任务都显式声明 problemMatcher；
 * - npm 型任务只能引用同目录 package.json 里存在的脚本（脚本名与仓库根 package.json
 *   一致，整份拷成仓库的 .vscode/tasks.json 时同样可解析）。
 *
 * 产物经仓库的 prettier 配置格式化，保证 `prettier --check` 通过。
 */
import { fileURLToPath } from 'node:url'
import * as path from 'node:path'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import prettier from 'prettier'

const here = path.dirname(fileURLToPath(import.meta.url))
const target = path.join(here, '.vscode', 'tasks.json')

/** 允许出现的可执行文件（见文件头「约束」） */
const SAFE_EXECUTABLES = new Set(['echo', 'node'])

/** 域级配置：group 决定任务分组（树图标 / 描述），order 是复合任务的依赖编排方式 */
const DOMAINS = {
  build: { group: 'build', order: 'sequence', pool: 'generic', offset: 0 },
  test: { group: 'test', order: 'parallel', pool: 'generic', offset: 1 },
  lint: { order: 'parallel', pool: 'lint', offset: 2 },
  deploy: { order: 'parallel', pool: 'deploy', offset: 3 },
  db: { order: 'sequence', pool: 'generic', offset: 4 },
  docs: { order: 'parallel', pool: 'generic', offset: 5 },
  release: { order: 'sequence', pool: 'generic', offset: 6 },
  watch: { order: 'parallel', pool: 'watch', offset: 7 },
  sync: { order: 'parallel', pool: 'generic', offset: 8 },
  tools: { order: 'parallel', pool: 'tools', offset: 9 },
  infra: { order: 'parallel', pool: 'generic', offset: 10 },
}

/** 步骤首尾相接的区域：每一步 dependsOn 上一步，区域聚合任务只依赖最后一步 */
const CHAIN_AREAS = new Set(['build-native', 'release-minor', 'release-major'])

/** 指定任务强制使用的形态（名字带破坏性的工作走「确认」输入变量，发版走版本号输入） */
const FORCED_SHAPES = {
  'release-tag-create': 'input-version',
  'release-hotfix-patch': 'input-version',
  'release-publish-npm': 'input-confirm',
  'db-restore-latest': 'input-confirm',
  'deploy-rollback-web': 'input-confirm',
}

/** 默认构建 / 测试任务（Ctrl+Shift+B 与「运行测试任务」的入口，全文件各一条） */
const DEFAULT_BUILD = 'build-web-bundle'
const DEFAULT_TEST = 'test-e2e-smoke'

/**
 * 标签树：域 → 区域 → 步骤。区域自动生成同名聚合任务（并入同名虚拟文件夹），
 * label 即「任务管理器」树里的路径——build-web-client-prod-cdn 是 5 层文件夹 + 叶子，
 * infra 的 7 段 label 超过 5 层，剩余段并入叶子（cluster-rolling）。
 */
const TREE = [
  {
    name: 'build',
    areas: [
      {
        name: 'web',
        steps: ['clean', 'bundle', 'minify'],
        areas: [
          {
            name: 'client',
            steps: ['dev', 'ssr', 'i18n', 'analyze'],
            areas: [{ name: 'prod', steps: ['cdn', 'gzip'] }],
          },
          { name: 'server', steps: ['dev', 'mock', 'canary'] },
          { name: 'shared', steps: ['types', 'ui', 'utils'] },
          { name: 'assets', steps: ['icons', 'images', 'fonts', 'sprites'] },
        ],
      },
      { name: 'node', steps: ['clean', 'compile', 'bundle', 'prune'] },
      { name: 'native', steps: ['clean', 'configure', 'compile', 'link', 'sign'] },
      { name: 'docker', steps: ['web', 'api', 'worker', 'nginx', 'cache', 'nocache', 'multiarch'] },
      {
        name: 'mobile',
        areas: [
          { name: 'android', steps: ['debug', 'release', 'bundle'] },
          { name: 'ios', steps: ['sim', 'store'] },
        ],
      },
      { name: 'vscode', steps: ['extension', 'webview', 'vsix'] },
    ],
  },
  {
    name: 'test',
    areas: [
      {
        name: 'unit',
        areas: [
          { name: 'web', steps: ['dom', 'ssr', 'hook'] },
          { name: 'node', steps: ['api', 'db', 'worker'] },
          { name: 'shared', steps: ['utils'] },
        ],
      },
      { name: 'integration', steps: ['api', 'db', 'queue'] },
      { name: 'e2e', steps: ['smoke', 'chrome', 'firefox', 'mobile'] },
      { name: 'perf', steps: ['load', 'stress', 'soak'] },
      { name: 'contract', steps: ['openapi', 'grpc'] },
      { name: 'coverage', steps: ['unit', 'integration', 'report'] },
      { name: 'security', steps: ['dependency', 'sast', 'secrets'] },
    ],
  },
  {
    name: 'lint',
    areas: [
      { name: 'eslint', steps: ['src', 'webview', 'tests'] },
      { name: 'stylelint', steps: ['css', 'scss'] },
      { name: 'prettier', steps: ['check', 'write'] },
      { name: 'commit', steps: ['message', 'conventional'] },
      { name: 'spelling', steps: ['docs', 'comments'] },
    ],
  },
  {
    name: 'deploy',
    areas: [
      { name: 'web', steps: ['dev', 'staging', 'prod'] },
      { name: 'api', steps: ['dev', 'staging', 'prod'] },
      { name: 'worker', steps: ['dev', 'staging', 'prod', 'scale'] },
      { name: 'rollback', steps: ['web', 'api', 'db'] },
      { name: 'canary', steps: ['start', 'promote', 'abort'] },
      { name: 'region', steps: ['cn-east', 'cn-north', 'us-west', 'eu-west'] },
    ],
  },
  {
    name: 'db',
    areas: [
      { name: 'migrate', steps: ['up', 'down', 'status', 'fresh'] },
      { name: 'seed', steps: ['dev', 'staging', 'demo'] },
      { name: 'backup', steps: ['full', 'incremental', 'verify'] },
      { name: 'restore', steps: ['latest', 'snapshot'] },
      { name: 'studio', steps: ['open', 'reset'] },
    ],
  },
  {
    name: 'docs',
    areas: [
      { name: 'api', steps: ['openapi', 'graphql'] },
      { name: 'guide', steps: ['quickstart', 'cookbook'] },
      { name: 'site', steps: ['dev', 'build', 'preview'] },
      { name: 'changelog', steps: ['preview', 'release'] },
    ],
  },
  {
    name: 'release',
    areas: [
      { name: 'hotfix', steps: ['patch', 'verify'] },
      { name: 'minor', steps: ['branch', 'bump', 'notes'] },
      { name: 'major', steps: ['branch', 'bump', 'migrate'] },
      { name: 'publish', steps: ['npm', 'vsix'] },
      { name: 'tag', steps: ['create', 'push', 'list'] },
    ],
  },
  {
    name: 'watch',
    areas: [
      { name: 'web', steps: ['client', 'server', 'css'] },
      { name: 'node', steps: ['api', 'worker'] },
      { name: 'docs', steps: ['site'] },
      { name: 'test', steps: ['unit', 'e2e'] },
    ],
  },
  {
    name: 'sync',
    areas: [
      { name: 'deps', steps: ['install', 'update', 'audit', 'outdated'] },
      { name: 'env', steps: ['pull', 'push', 'diff'] },
      { name: 'git', steps: ['fetch', 'pull', 'submodules'] },
    ],
  },
  {
    name: 'tools',
    areas: [
      { name: 'env', steps: ['show', 'path', 'node'] },
      { name: 'info', steps: ['versions', 'workspace', 'git'] },
      { name: 'http', steps: ['get', 'post', 'health'] },
      { name: 'codegen', steps: ['client', 'sdk', 'proto'] },
    ],
  },
  {
    name: 'infra',
    steps: [
      'k8s-prod-eu-west-cluster-rolling',
      'k8s-prod-eu-west-cluster-scale',
      'k8s-prod-us-east-cluster-rolling',
      'k8s-stage-cn-north-cluster-rolling',
    ],
  },
]

/** 不带分隔符的平铺任务（直接挂在 tasks.json 下） */
const FLAT = ['hello', 'status', 'doctor', 'cleanup']

/** 分隔符边界：连续 / 首尾分隔符的空段被忽略，归入对应文件夹 */
const EDGE = ['release--hotfix-quick', 'tools-selfcheck-', '-deploy-smoke']

const sim = (text) => `[simulated] ${text}`

/** 后台任务：起止模式驱动「开始 / 就绪」判定，独立或共享终端面板，60 秒后自行退出 */
function backgroundWatch(label, panel) {
  return {
    type: 'shell',
    command: 'node',
    args: [
      '-e',
      `console.log('watching: ${label}'); console.log('ready: ${label}'); setTimeout(() => {}, 60000)`,
    ],
    isBackground: true,
    problemMatcher: {
      owner: 'sim-watch',
      source: 'tasks-tree-fixture',
      fileLocation: ['relative', '${workspaceFolder}'],
      pattern: { regexp: '^ERROR:\\s+(.*):\\s+(.*)$', file: 1, message: 2 },
      background: { activeOnStart: true, beginsPattern: 'watching:.*', endsPattern: 'ready:.*' },
    },
    presentation: {
      reveal: 'silent',
      panel,
      clear: panel === 'dedicated',
      showReuseMessage: false,
    },
    promptOnClose: true,
  }
}

/** 叶子任务形态：name / note 写进 detail（tooltip「详情」行即形态说明） */
const SHAPES = [
  {
    id: 'shell-echo',
    name: 'shell',
    note: '单行命令',
    make: (label) => ({ type: 'shell', command: `echo "${sim(label)}"`, problemMatcher: [] }),
  },
  {
    id: 'shell-node-args',
    name: 'shell',
    note: 'command + args 数组 + cwd / env 选项',
    make: (label) => ({
      type: 'shell',
      command: 'node',
      args: ['-e', `console.log(${JSON.stringify(sim(label))})`],
      options: { cwd: '${workspaceFolder}', env: { NODE_ENV: 'production', CI: 'true' } },
      problemMatcher: [],
    }),
  },
  {
    id: 'shell-command-array',
    name: 'shell',
    note: 'command 写成数组（引擎按空格拼接）',
    make: (label) => ({ type: 'shell', command: ['echo', sim(label)], problemMatcher: [] }),
  },
  {
    id: 'shell-quoted-args',
    name: 'shell',
    note: 'args 指定引号策略（strong / weak）',
    make: (label) => ({
      type: 'shell',
      command: 'echo',
      args: [
        { value: sim(label), quoting: 'strong' },
        { value: 'second arg with spaces', quoting: 'weak' },
      ],
      problemMatcher: [],
    }),
  },
  {
    id: 'process-version',
    name: 'process',
    note: '独立进程（不经 shell），打印 Node 版本',
    make: () => ({ type: 'process', command: 'node', args: ['--version'], problemMatcher: [] }),
  },
  {
    id: 'process-os-overrides',
    name: 'process',
    note: 'windows / linux / osx 分别指定可执行文件',
    make: (label) => ({
      type: 'process',
      command: 'node',
      args: ['-e', `console.log(${JSON.stringify(sim(label))})`],
      windows: { command: 'node.exe' },
      linux: { command: 'node' },
      osx: { command: 'node' },
      problemMatcher: [],
    }),
  },
  {
    id: 'shell-custom-shell',
    name: 'shell',
    note: '按操作系统选择 shell（PowerShell / bash / zsh）',
    make: (label) => ({
      type: 'shell',
      command: `echo "${sim(label)}"`,
      windows: {
        options: { shell: { executable: 'powershell.exe', args: ['-NoProfile', '-Command'] } },
      },
      linux: { options: { shell: { executable: 'bash', args: ['-c'] } } },
      osx: { options: { shell: { executable: 'zsh', args: ['-c'] } } },
      problemMatcher: [],
    }),
  },
  {
    id: 'matcher-tsc',
    name: 'shell',
    note: '问题匹配器 $tsc',
    make: (label) => ({ type: 'shell', command: `echo "${sim(label)}"`, problemMatcher: '$tsc' }),
  },
  {
    id: 'matcher-eslint',
    name: 'shell',
    note: '问题匹配器 $eslint-compact',
    make: (label) => ({
      type: 'shell',
      command: `echo "${sim(label)}"`,
      problemMatcher: ['$eslint-compact'],
    }),
  },
  {
    id: 'matcher-styled',
    name: 'shell',
    note: '内联问题匹配器（路径:行:级别:编码；命名自定义匹配器受 schema 枚举限制，只能内联）',
    make: (label) => ({
      type: 'shell',
      command: 'node',
      args: ['-e', `console.log('src/app.ts:12:5: warning TS1234: ${label} simulated warning')`],
      problemMatcher: {
        owner: 'sim-styled',
        source: 'tasks-tree-fixture',
        fileLocation: ['relative', '${workspaceFolder}'],
        pattern: {
          regexp: '^(.+):(\\d+):(\\d+):\\s+(warning|error)\\s+(\\w+):\\s+(.+)$',
          file: 1,
          location: 2,
          severity: 4,
          code: 5,
          message: 6,
        },
      },
    }),
  },
  {
    id: 'matcher-inline',
    name: 'shell',
    note: '内联问题匹配器对象（不具名，仅匹配本次任务输出）',
    make: (label) => ({
      type: 'shell',
      command: 'echo',
      args: [`WARN src/app.ts:20: ${label} simulated warning`],
      problemMatcher: {
        owner: 'sim-inline',
        severity: 'warning',
        fileLocation: ['relative', '${workspaceFolder}'],
        pattern: { regexp: '^WARN\\s+(.*):\\d+:\\s+(.*)$', file: 1, message: 2 },
      },
    }),
  },
  {
    id: 'input-env',
    name: 'shell',
    note: '输入变量 ${input:targetEnv}（运行时下拉选择环境）',
    make: (label) => ({
      type: 'shell',
      command: 'echo',
      args: [`${sim(label)} -> \${input:targetEnv}`],
      problemMatcher: [],
    }),
  },
  {
    id: 'input-region',
    name: 'shell',
    note: '输入变量 ${input:deployRegion}（运行时下拉选择地域）',
    make: (label) => ({
      type: 'shell',
      command: 'echo',
      args: [`${sim(label)} -> \${input:deployRegion}`],
      problemMatcher: [],
    }),
  },
  {
    id: 'input-both',
    name: 'shell',
    note: '两个输入变量（环境 + 地域）',
    make: (label) => ({
      type: 'shell',
      command: 'echo',
      args: [sim(label), 'env=${input:targetEnv}', 'region=${input:deployRegion}'],
      problemMatcher: [],
    }),
  },
  {
    id: 'input-confirm',
    name: 'shell',
    note: '执行前确认（输入变量 ${input:confirmAction}，默认 no）',
    make: (label) => ({
      type: 'shell',
      command: 'echo',
      args: [sim(label), 'confirmed=${input:confirmAction}'],
      problemMatcher: [],
    }),
  },
  {
    id: 'input-version',
    name: 'shell',
    note: '输入变量 ${input:versionTag}（运行时输入版本号）',
    make: (label) => ({
      type: 'shell',
      command: 'echo',
      args: [sim(label), 'tag=${input:versionTag}'],
      problemMatcher: [],
    }),
  },
  {
    id: 'variables-demo',
    name: 'shell',
    note: '变量：workspaceFolder / cwd / pathSeparator / userHome',
    make: (label) => ({
      type: 'shell',
      command: 'echo',
      args: [
        sim(label),
        'workspaceFolder=${workspaceFolder}',
        'cwd=${cwd}',
        'pathSeparator=${pathSeparator}',
        'userHome=${userHome}',
      ],
      problemMatcher: [],
    }),
  },
  {
    id: 'env-path-demo',
    name: 'shell',
    note: '环境变量读取 + 默认值：${env:FIXTURE_ORIGIN|unset}（值来自文件顶部 options.env）',
    make: (label) => ({
      type: 'shell',
      command: 'echo',
      args: [sim(label), 'origin=${env:FIXTURE_ORIGIN|unset}'],
      problemMatcher: [],
    }),
  },
  {
    id: 'background-dedicated',
    name: 'shell（后台）',
    note: 'isBackground + 带起止模式的匹配器，独立终端面板，60 秒后自行退出',
    fixedPresentation: true,
    make: (label) => backgroundWatch(label, 'dedicated'),
  },
  {
    id: 'background-shared',
    name: 'shell（后台）',
    note: 'isBackground + 带起止模式的匹配器，共享终端面板，60 秒后自行退出',
    fixedPresentation: true,
    make: (label) => backgroundWatch(label, 'shared'),
  },
]

const SHAPES_BY_ID = new Map(SHAPES.map((shape) => [shape.id, shape]))

/** 各域的形态池：长度都与步长 5 互质，保证轮换覆盖每一种形态 */
const POOLS = {
  generic: [
    'shell-echo',
    'shell-node-args',
    'shell-command-array',
    'shell-quoted-args',
    'process-version',
    'process-os-overrides',
    'shell-custom-shell',
    'matcher-tsc',
    'matcher-eslint',
    'matcher-styled',
    'matcher-inline',
  ],
  lint: [
    'matcher-eslint',
    'shell-node-args',
    'matcher-styled',
    'matcher-inline',
    'shell-echo',
    'matcher-tsc',
  ],
  deploy: [
    'input-env',
    'input-region',
    'input-both',
    'shell-echo',
    'input-confirm',
    'shell-command-array',
  ],
  watch: ['background-dedicated', 'background-shared'],
  tools: [
    'variables-demo',
    'env-path-demo',
    'process-os-overrides',
    'shell-custom-shell',
    'shell-quoted-args',
    'process-version',
  ],
}

/** npm 型任务（contributed type）：script 必须存在于同目录 package.json */
const NPM_TASKS = [
  { script: 'compile', extra: { group: { kind: 'build' }, problemMatcher: '$tsc' } },
  { script: 'watch', extra: { isBackground: true, group: 'build', problemMatcher: [] } },
  { script: 'lint', extra: { problemMatcher: [] } },
  {
    script: 'format:check',
    extra: { problemMatcher: [], presentation: { reveal: 'silent', panel: 'shared' } },
  },
  { script: 'build:host', extra: { group: 'build', problemMatcher: [] } },
  { script: 'build:webview', extra: { group: 'build', problemMatcher: [] } },
  { script: 'test:unit', extra: { group: 'test', problemMatcher: [] } },
  { script: 'test:e2e', extra: { group: 'test', problemMatcher: [] } },
  {
    script: 'gate',
    extra: {
      group: 'build',
      problemMatcher: [],
      presentation: { reveal: 'always', panel: 'dedicated' },
    },
  },
  {
    script: 'package:vsix',
    extra: {
      problemMatcher: [],
      presentation: { reveal: 'silent', panel: 'shared', clear: true },
    },
  },
]

const INPUTS = [
  {
    id: 'targetEnv',
    type: 'pickString',
    description: '目标环境（夹具演示：只影响打印内容）',
    options: ['dev', 'staging', 'prod'],
    default: 'dev',
  },
  {
    id: 'deployRegion',
    type: 'pickString',
    description: '部署地域',
    options: ['cn-east', 'cn-north', 'us-west', 'eu-west'],
    default: 'cn-east',
  },
  { id: 'versionTag', type: 'promptString', description: '版本号', default: '1.0.0' },
  {
    id: 'confirmAction',
    type: 'pickString',
    description: '确认执行？（夹具命令只打印，没有副作用）',
    options: ['no', 'yes'],
    default: 'no',
  },
]

/** 自动轮换的终端呈现方式（后台任务自带，不参与） */
const PRESENTATIONS = [
  undefined,
  { reveal: 'silent', panel: 'dedicated', clear: true },
  { reveal: 'always', panel: 'shared', close: true },
  { reveal: 'never', panel: 'new', echo: false },
]

/** 产物里任务对象的键序（可读性；prettier 不会重排键） */
const KEY_ORDER = [
  'label',
  'type',
  'command',
  'args',
  'options',
  'windows',
  'linux',
  'osx',
  'dependsOn',
  'dependsOrder',
  'group',
  'isBackground',
  'problemMatcher',
  'presentation',
  'promptOnClose',
  'detail',
  'script',
]

function readExtraArgs(argv) {
  const index = argv.indexOf('--extra')
  if (index === -1) {
    return 0
  }
  const value = Number(argv[index + 1])
  if (!Number.isInteger(value) || value < 0) {
    throw new Error('--extra 后面要跟一个非负整数')
  }
  return value
}

function ordered(task) {
  const rank = (key) => {
    const index = KEY_ORDER.indexOf(key)
    return index === -1 ? KEY_ORDER.length : index
  }
  return Object.fromEntries(Object.entries(task).sort(([a], [b]) => rank(a) - rank(b)))
}

function build(extra) {
  const tasks = []
  const sections = []
  const shapeCount = new Map()
  const domainCount = {}
  const leafCounters = {}

  const add = (task) => {
    tasks.push(task)
    const domain = task.label.split('-')[0] || '边界'
    domainCount[domain] = (domainCount[domain] ?? 0) + 1
  }
  const countShape = (id) => shapeCount.set(id, (shapeCount.get(id) ?? 0) + 1)

  function makeLeaf(label, domain) {
    const info = DOMAINS[domain]
    const pool = POOLS[info.pool]
    const index = leafCounters[domain] ?? 0
    leafCounters[domain] = index + 1
    const shape = SHAPES_BY_ID.get(
      FORCED_SHAPES[label] ?? pool[(index * 5 + info.offset) % pool.length]
    )
    countShape(shape.id)
    const task = { label, ...shape.make(label) }
    const presentation = PRESENTATIONS[(index + info.offset) % PRESENTATIONS.length]
    if (presentation && !shape.fixedPresentation) {
      task.presentation = presentation
    }
    if (info.group) {
      // 字符串与对象两种写法交替出现（两种都是合法的 group 形态）
      task.group = index % 2 === 0 ? info.group : { kind: info.group }
    }
    task.detail = `${shape.name}：${shape.note}`
    return task
  }

  function makeComposite(label, dependsOn, domain, note) {
    const task = {
      label,
      dependsOn,
      dependsOrder: DOMAINS[domain].order,
      detail: `${note}：复合任务（dependsOn ${DOMAINS[domain].order === 'sequence' ? '顺序' : '并行'}，自身无命令）`,
    }
    if (DOMAINS[domain].group) {
      task.group = DOMAINS[domain].group
    }
    countShape('composite')
    return task
  }

  function buildArea(domain, prefixes, area) {
    const label = [...prefixes, area.name].join('-')
    const steps = area.steps ?? []
    const stepLabels = steps.map((step) => `${label}-${step}`)
    const chain = CHAIN_AREAS.has(label)
    const children = (area.areas ?? []).map((child) =>
      buildArea(domain, [...prefixes, area.name], child)
    )
    const aggregator = makeComposite(
      label,
      chain ? stepLabels.slice(-1) : [...stepLabels, ...children.map((child) => child.label)],
      domain,
      chain ? '区域聚合（步骤链的最后一步）' : '区域聚合'
    )
    const leaves = steps.map((step, index) => {
      const task = makeLeaf(`${label}-${step}`, domain)
      if (chain && index > 0) {
        task.dependsOn = [stepLabels[index - 1]]
        task.dependsOrder = 'sequence'
      }
      return task
    })
    return { label, nodes: [aggregator, ...leaves, ...children.flatMap((child) => child.nodes)] }
  }

  function buildDomain(definition) {
    const domain = definition.name
    const directLeaves = (definition.steps ?? []).map((step) =>
      makeLeaf(`${domain}-${step}`, domain)
    )
    const areas = (definition.areas ?? []).map((area) => buildArea(domain, [domain], area))
    const aggregator = makeComposite(
      domain,
      [...directLeaves.map((task) => task.label), ...areas.map((area) => area.label)],
      domain,
      '域聚合'
    )
    return [aggregator, ...directLeaves, ...areas.flatMap((area) => area.nodes)]
  }

  sections.push({
    title: '平铺任务（label 不带分隔符，直接挂在 tasks.json 下）',
    tasks: FLAT.map((label) => makeLeaf(label, 'tools')),
  })
  for (const definition of TREE) {
    sections.push({ title: `${definition.name} 域`, tasks: buildDomain(definition) })
  }
  const npmTasks = NPM_TASKS.map(({ script, extra: properties }) => ({
    label: `npm-${script.replace(':', '-')}`,
    type: 'npm',
    script,
    detail: 'npm：contributed type，由 npm 扩展解析 package.json 脚本',
    ...properties,
  }))
  npmTasks.forEach(() => countShape('npm'))
  sections.push({
    title: 'npm 型任务（contributed type；脚本见上级目录 package.json）',
    tasks: npmTasks,
  })
  sections.push({
    title: '分隔符边界（连续 / 首尾分隔符的空段被忽略）',
    tasks: EDGE.map((label) => makeLeaf(label, 'tools')),
  })
  if (extra > 0) {
    sections.push({
      title: `矩阵任务（--extra ${extra}；三级文件夹 + 流水号叶子）`,
      tasks: Array.from({ length: extra }, (_, index) =>
        makeLeaf(
          `bulk-m${(index % 12) + 1}-s${(index % 5) + 1}-${String(index + 1).padStart(4, '0')}`,
          'build'
        )
      ),
    })
  }

  for (const section of sections) {
    section.tasks = section.tasks.map(ordered)
    for (const task of section.tasks) {
      add(task)
    }
  }
  for (const label of [DEFAULT_BUILD, DEFAULT_TEST]) {
    const task = tasks.find((candidate) => candidate.label === label)
    const kind = label === DEFAULT_BUILD ? 'build' : 'test'
    task.group = { kind, isDefault: true }
  }

  return { tasks, sections, shapeCount, domainCount }
}

function validate(tasks, npmScripts) {
  const problems = []
  const labels = new Set()
  for (const task of tasks) {
    if (labels.has(task.label)) {
      problems.push(`label 重复：${task.label}`)
    }
    labels.add(task.label)
  }
  const byLabel = new Map(tasks.map((task) => [task.label, task]))
  for (const task of tasks) {
    for (const dependency of task.dependsOn ?? []) {
      if (!byLabel.has(dependency)) {
        problems.push(`${task.label} 的 dependsOn 指向不存在的任务：${dependency}`)
      }
    }
    if (task.runOn === 'folderOpen') {
      problems.push(`${task.label} 是自动任务（runOn=folderOpen）`)
    }
    if (task.type === undefined) {
      continue // 复合任务：没有命令
    }
    if (task.problemMatcher === undefined) {
      problems.push(`${task.label} 有命令但未声明 problemMatcher`)
    }
    if (task.type === 'npm') {
      if (!npmScripts.has(task.script)) {
        problems.push(`${task.label} 引用的 npm 脚本不存在：${task.script}`)
      }
      continue
    }
    const executable = Array.isArray(task.command)
      ? task.command[0]
      : String(task.command).split(' ')[0]
    if (!SAFE_EXECUTABLES.has(executable)) {
      problems.push(`${task.label} 的命令不在白名单（echo / node）：${executable}`)
    }
  }
  // dependsOn 成环检测（访问中 = 1，已完成 = 2）
  const state = new Map()
  const visit = (label, trail) => {
    if (state.get(label) === 1) {
      problems.push(`dependsOn 成环：${[...trail, label].join(' → ')}`)
      return
    }
    if (state.get(label) === 2 || !byLabel.has(label)) {
      return
    }
    state.set(label, 1)
    for (const dependency of byLabel.get(label).dependsOn ?? []) {
      visit(dependency, [...trail, label])
    }
    state.set(label, 2)
  }
  for (const task of tasks) {
    visit(task.label, [])
  }
  return problems
}

function indent(text, width) {
  const pad = ' '.repeat(width)
  return text
    .split('\n')
    .map((line, index) => (index === 0 ? line : pad + line))
    .join('\n')
}

async function render(sections, total) {
  const header = [
    '// 任务树形分组夹具——由上级目录的 generate.mjs 生成，勿手改。',
    '// 重新生成：node tests/fixtures/tasks-tree/generate.mjs [--extra 追加条数]',
    `// 共 ${total} 条。label 用「-」分段：任务管理器树按虚拟文件夹展示（默认最多 5 层，超出的段并入叶子）；`,
    '// 与文件夹同名的任务是聚合任务（dependsOn），会并入该文件夹。',
    '// 形态：shell / process / npm / 复合任务 / 后台任务 / 输入变量 / 内联问题匹配器。',
    '// 自定义问题匹配器只能内联：VS Code schema 的 problemMatcher 枚举只认内置 $ 名称（运行时才认 tasks.json 声明）。',
    '// 全部命令只打印「[simulated] …」，单击即运行也没有副作用；npm 型任务引用的脚本见上级目录 package.json。',
    '// 在树里查看：把 tests/fixtures/tasks-tree 文件夹加入工作区，或单独打开它。',
  ]
  const block = (name, value) => `  ${name}: ${indent(JSON.stringify(value, null, 2), 2)},`
  const tasksText = sections
    .map((section) =>
      [
        `// ===== ${section.title} =====`,
        section.tasks.map((task) => indent(JSON.stringify(task, null, 2), 4)).join(',\n'),
      ].join('\n')
    )
    .join(',\n\n')
  const text = [
    '{',
    ...header.map((line) => `  ${line}`),
    '  "version": "2.0.0",',
    block('options', { env: { FIXTURE_ORIGIN: 'tasks-tree' } }),
    block('windows', { options: { env: { FIXTURE_SHELL: 'powershell' } } }),
    block('linux', { options: { env: { FIXTURE_SHELL: 'bash' } } }),
    block('osx', { options: { env: { FIXTURE_SHELL: 'zsh' } } }),
    block('inputs', INPUTS),
    '  "tasks": [',
    indent(tasksText, 4),
    '  ]',
    '}',
  ].join('\n')
  return prettier.format(text, { ...(await prettier.resolveConfig(target)), filepath: target })
}

async function main() {
  const extra = readExtraArgs(process.argv.slice(2))
  const npmScripts = new Set(
    Object.keys(JSON.parse(readFileSync(path.join(here, 'package.json'), 'utf8')).scripts ?? {})
  )
  const { tasks, sections, shapeCount, domainCount } = build(extra)
  const problems = validate(tasks, npmScripts)
  if (problems.length > 0) {
    console.error(`夹具校验失败，未写入 ${target}：\n${problems.join('\n')}`)
    process.exit(1)
  }
  mkdirSync(path.dirname(target), { recursive: true })
  writeFileSync(target, await render(sections, tasks.length), 'utf8')
  console.log(
    `已生成 ${path.relative(path.resolve(here, '../../..'), target)}：${tasks.length} 条任务`
  )
  console.log(
    `按域：${Object.entries(domainCount)
      .map(([name, count]) => `${name} ${count}`)
      .join(' / ')}`
  )
  console.log(`按形态：${[...shapeCount].map(([name, count]) => `${name} ${count}`).join(' / ')}`)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
