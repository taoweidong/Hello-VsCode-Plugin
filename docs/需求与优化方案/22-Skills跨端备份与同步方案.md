# 22 · Skills 跨端备份与同步方案（zip 压缩上传 / 原路径恢复 / 含服务端 / 实施级）

> 状态：**待评审**（编制：2026-12-12；同日五次补充后定稿；自审 §17 的两处矛盾与 O1 已采纳；**本文档为实施级——含服务端完整设计与可执行步骤，Agent 可据此从零落地**）。
> 需求原文：`新特性，当前插件是运行在 vscode-server 和 windows 上 vscode 环境中的插件，期望，能够支持自动备份，不同环境中的 agent 配置 重点是 skills ，现阶段只考虑skills，后续拓展agent的mcp配置等核心配置，探索现有代码和网络，给出一个设计方案，目标：支持不同客户端将数据备份到服务端，自动合并，客户端也支持拉取服务端数据到本地客户端指定目录`
> 补充要求 1：`客户端手动触发备份，备份时如果服务端存在直接覆盖，不考虑冲突场景；客户端拉取时，如果客户端对应目录下也存在也直接覆盖，不考虑冲突，上报和拉取的时候提醒用户风险点即可，简化设计`
> 补充要求 2：`客户端备份时，通过触发自动识别有skill的目录，自动加载出来，提醒用户可以备份，用户确认后直接上报备份，支持一键备份；注意备份时，记录客户端对应路径，恢复时优先使用备份时的路径，如果恢复时，客户端没有，则自动创建，也支持恢复到用户指定目录下`
> 补充要求 3：`客户端可以获取一个10位数字的工号，标记用户`
> 补充要求 4：`1、工号获取：封装一个函数用于获取，当前阶段，写死指定工号，后续补充；2、增加服务端设计，在一个设计方案中包含；3、完善方案，方案需要指导 agent 完整进行落地方案`
> 补充要求 5（2026-12-12）：`本地 skill 压缩后上传备份，服务端，写入本地指定目录存储，后续服务端切换到 obs 存储，优化更新方案`
> **决策演进**：首轮"服务端定序 LWW + 败者留档" → 补充 1 改为纯覆盖 + 风险确认（删 revision / archive / restore / watcher / 定时）→ 补充 2 改为**触发式自动发现 + 一键备份**、**包内记录来源路径 + 恢复优先原路径** → 补充 3 增加**工号标记用户 + 服务端按工号隔离命名空间** → 自审采纳：**`sourcePath` 规范化为 `~/` 平台无关形式**、**解除 token↔工号强绑定**、**备份按 hash 跳过未变更项** → 补充 4：**工号收敛为单函数封装（P1 写死常量）**、**服务端设计并入本文档**、**全文升级为实施级** → 补充 5：**备份体从 JSON 信封改为 zip 压缩包（二进制原样，不再 base64）**、**服务端写入本地指定目录 `STORAGE_DIR`**、**存储层抽象为 `StorageBackend`，P2 可切 OBS**。
> 一句话结论：用户点一次"备份 Skills"→ 自动发现含 `SKILL.md` 的目录并列出 → 确认后**打成 zip 压缩包上传**（同名覆盖、未变更项按 hash 跳过、请求头带 10 位工号）；包内 `manifest.json` 记 `~/` 规范的 `sourcePath`，恢复按**当前宿主**展开该路径、缺失自动创建、也支持指定目录；服务端把 zip **原样写入本地指定目录**并配一份 `meta.json` 索引，业务层只依赖 `StorageBackend` 抽象，**P2 切 OBS 时业务代码零改动**；工号由 `getEmployeeId()` 单函数提供，P1 写死常量。
>
> **配图**：8 张 PlantUML 设计图位于 [`images/22/`](images/22/)，源文件 `.puml` 与产物 `.svg` 同名并存。重新渲染：
> `java -jar plantuml.jar -charset UTF-8 -tsvg docs/需求与优化方案/images/22/*.puml`
> 两条实测坑：①**`-charset UTF-8` 必带**（漏了 Windows 按 GBK 解码，含中文的组件行报 `Syntax Error?`，报错行号指向组件行、极具误导性）；②**不要用 `skinparam backgroundColor transparent`**——透明底在深色渲染下会让黑色消息文字完全不可见（时序图尤其明显），统一用 `#FFFFFF`。
>
> **本文档怎么用**：§2–§4 是"是什么"（架构 / 数据 / 契约，客户端与服务端**共用同一份契约**）；§5 是服务端实现依据（含存储后端切换与 OBS 迁移）；§6–§9 是客户端实现依据；**§10 是执行顺序**——Agent 按 S0→S14 顺序实施，每步都有「改动文件 / 产出 / 验证命令 / DoD」，未达 DoD 不进下一步。

---

## 0. 背景与事实基线

### 0.1 为什么自建服务端

- **代码侧**：仓库只有插件客户端，无服务端；已有可复用的 `fetch` 客户端范式（`features/taskManager/taskApiClient.ts:416-489`）、JSON 信封 + 原子写（`services/stores/jsonEnvelopeStore.ts`、`atomicWrite.ts`）、`globalStorage` 全局落点（21 方案 / v5.4.0）。
- **网络侧**：skill 是开放规范——一个 skill = 一个含 `SKILL.md` 的目录（`name` 必须等于目录名，可选 `scripts/` `references/` `assets/`），各家客户端目录不同（`~/.workbuddy/skills/` 本机实测 15 个、`~/.claude/skills/`、`~/.agents/skills/`）。Claude 官方只做单向下发、VS Code Settings Sync 只做三选一手动裁决且不覆盖扩展 globalStorage / 远程窗口——官方能力无法直接满足跨端备份。
- **结论**：自建 HTTP 服务端（Python 3.11 + FastAPI + zip/JSON 文件存储，单进程），设计见 §5。

### 0.2 vscode-server 的关键约束

扩展宿主**在哪一侧运行，就只能读写哪一侧文件系统**：本地 Windows VS Code 的 `~` 是 `C:\Users\<user>`；Remote-SSH / Dev Container / WSL 的 vscode-server 的 `~` 是**远端家目录**，读不到本地 Windows 文件。因此"备份不同环境" = 每个环境各装插件、各把本侧 skills 推到同一个服务端（用工号标记同一个用户）。

"恢复优先原路径"要跨环境理解：包内 `sourcePath` 存的是**平台无关的 `~/` 规范形式**（§3.1），恢复时按**当前宿主**的 `os.homedir()` 展开——Windows 备份的 `~/.workbuddy/skills/x` 在 Linux 远端自动落到 `/home/u/.workbuddy/skills/x`，既满足"优先原路径、缺失自动创建"，又天然落在 `allowedRestoreRoots` 白名单内，**跨端恢复不需要降级到指定目录**。

### 0.3 复用清单与边界

| 能力         | 现成实现                                                          | 用法                                               |
| ------------ | ----------------------------------------------------------------- | -------------------------------------------------- |
| HTTP 调用    | `HttpTaskApiClient`（`fetch` + `AbortSignal.timeout` + 契约校验） | `SkillsSyncApiClient` 同构；改传二进制 body        |
| 本地落盘     | `atomicWrite.ts:12-35`（临时文件 → 读回比对 → rename）            | 恢复时先写临时目录再整目录 rename                  |
| **zip 读写** | **`scripts/checks/vsixIntegrity.ts` 已有零依赖解析经验**（手写 CRC32 表 + 中央目录 + `node:zlib.inflateRawSync`，并明确处理流式 zip 的 flag bit 3） | 客户端 zip 读写**参考该实现口径自研**，不引新依赖（§8.1） |
| 配置三处闭合 | `constants.ts` ↔ `package.json` ↔ `commands/`（门禁第 ⑥ 步校验）  | 新增 3 个命令 + 4 个配置项同步三处                 |
| 模态确认     | 宿主侧 `showWarningMessage` / `showQuickPick` / `showInputBox`    | 发现列表、覆盖确认（webview 侧禁用模态）           |
| 密钥存储     | `SecretStorage`（测试桩 `src/test/unit/stubs/vscode.ts` 的 `secrets` 目前是**空对象**） | token 存 `SecretStorage`；**实施时须增量扩展该桩** |

**本方案不引入**：revision、版本号、增量游标、冲突归档、回收站、后台文件监听、定时器、数据库、**新 npm 运行时依赖**（仓库当前 `dependencies` 为空，zip 用 Node 内置 `zlib` 自研）。服务端只用标准库 `zipfile`（OBS 后端 P2 才引入 SDK）。"自动"仅指**发现**自动化（§6.1）；上报/恢复仍需用户确认。备份时的 hash 比对**只为跳过未变更项**，不构成版本/增量语义，仍是"有变更即整包覆盖"。

### 0.4 仓库划分

| 部分           | 位置                                    | 说明                                                                                     |
| -------------- | --------------------------------------- | ---------------------------------------------------------------------------------------- |
| 插件客户端     | **本仓库** `src/extension/features/skillsSync/` | 走 `npm run gate` 门禁                                                                    |
| 服务端         | **独立仓库** `skills-sync-server`       | Python 项目，不进本仓库；**设计、契约、目录、测试矩阵、部署与迁移口径全部在本文档 §4/§5**，Agent 可据此从零建仓 |
| 契约           | 本文档 §4（唯一来源）                   | 客户端与服务端实现者都只认这一份；任何字段变更先改文档再改两侧                              |

> 是否改为本仓库 `server/` 子目录（monorepo）列为 §16 待评审项 1；本文档所有设计在两种布局下都成立。

---

## 1. 目标 / 非目标 / 反目标

**目标**

1. 用户触发一次命令 → 自动发现本机所有含 `SKILL.md` 的 skill 目录并列出 → 提醒可备份 → 用户确认后**打成 zip 压缩包一键上传**，服务端同名直接覆盖（未变更项按 hash 跳过）；
2. 包内记录每个 skill 的**备份时客户端路径**（`~/` 平台无关规范形式 + `platform`）；恢复时按**当前宿主**展开该路径优先写回，**目标不存在则自动创建**；
3. 恢复也支持统一写到用户指定目录（忽略原路径）；
4. **工号由单一函数 `getEmployeeId()` 提供**——P1 内部写死常量，后续换实现时调用方零改动；服务端按工号隔离命名空间，多端同工号即同一用户；
5. 服务端把压缩包**原样写入本地指定目录**（`STORAGE_DIR`），业务层只依赖 `StorageBackend` 抽象，**后续切换 OBS 时业务代码零改动**；
6. 覆盖前弹出风险确认；现阶段只处理 skills，`SyncDomain` 接口预留 MCP 接入位（不实现）；
7. **一份方案同时覆盖客户端与服务端**，并给出可执行的分步实施计划（§10）。

**非目标**

- 后台自动备份、启动同步、定时同步、目录监听（用户触发才动作）;
- 冲突检测 / 合并 / 版本历史 / 回滚 / 删除传播（一律覆盖）;
- MCP、rules、prompts、扩展设置的同步;
- 服务端多租户控制台、跨对侧文件系统访问、工号的发号/审批流程;
- P1 的访问控制（token↔工号归属校验推到 P2，见 §4.4）;
- **P1 不实现 OBS 后端**（只把抽象与切换路径设计好，P2 落地，见 §5.11）。

**反目标（出现即失败）**

- 未经用户确认就上报或恢复;
- 恢复时把包内 `sourcePath` 写到家目录 / 允许根之外（防不可信路径）;
- **解压时信任压缩包内的路径**（zip slip）或**信任压缩包声明的大小**（zip bomb）;
- 用工号冒充认证（工号是弱标识，仅作标记与命名空间，**不能替代 token 认证**）;
- 服务端不可达时清空或破坏本地文件;
- 把工号常量散落在多处（**必须只有 `getEmployeeId()` 一个出口**）;
- 业务层直接 `open()` 本地文件（**必须只经 `StorageBackend`**，否则切 OBS 时要改业务代码）。

---

## 2. 整体架构

![整体架构：多客户端 → 自建服务端（按工号隔离）](images/22/01-architecture.svg)

> 源文件：[`images/22/01-architecture.puml`](images/22/01-architecture.puml)

```
[备份] 用户触发 backupSkills
  → getEmployeeId() 校验（P1 写死常量）→ 自动扫描候选根 → 发现 N 个含 SKILL.md 的目录
  → QuickPick 列出「name — 路径」+ 提醒「可备份」
  → 确认（有同名再叠覆盖风险确认）→ 打包 zip（manifest.json 写 ~/ 规范 sourcePath + platform）
  → 与清单 hash 比对：相同跳过，有变更才 PUT（body = zip 字节，头带 X-Employee-Id + Bearer + X-Skill-Hash）
  → 服务端校验归档 → 原样写入 STORAGE_DIR/users/<工号>/skills/<name>.zip + <name>.meta.json

[恢复] 用户触发 restoreSkills
  → GET /v1/skills（按工号，读 meta.json 索引）→ 逐包决定落点：
      指定目录模式？→ <指定根>/<name>
      否则 → manifest.sourcePath 的 ~/ 按当前宿主 homedir 展开；缺失 → 自动 mkdir；越界 → 提示改用指定目录
  → 已存在目标则弹覆盖确认 → GET /v1/skills/:name 拿 zip → 校验 → 解压到临时目录 → rename 落盘
```

**职责边界**

| 层                | 负责                                                                 | 不负责                                       |
| ----------------- | -------------------------------------------------------------------- | -------------------------------------------- |
| 插件客户端        | 发现、打包 zip、hash 比对、落点判定、解压落盘、用户确认与提示       | 不做服务端定序、不缓存状态、不做鉴权         |
| 服务端            | 认证、工号格式校验、**归档安全校验**、按工号隔离、经 `StorageBackend` 落盘 | 不解析 skill 语义、不做合并、不重压缩   |
| 存储后端          | `put/get/exists/delete/list` 五件事；本地目录（P1）/ OBS（P2）      | 不含业务规则                                 |
| 契约（本文档 §4） | 端点、请求头、字段、错误码、错误体                                   | 两侧实现细节各自决定                         |

客户端 A（本地 Windows）与客户端 B（vscode-server 远端）装的是**同款插件**，各自把本侧 skills 推到同一个服务端，用**同一个 10 位工号**标记同一用户；服务端按工号分目录/分 key 前缀存储，token 只做认证、不承载归属。

---

## 3. 数据模型

![数据模型与模块分层（客户端纯函数 + 服务端 key-value）](images/22/04-data-model.svg)

> 源文件：[`images/22/04-data-model.puml`](images/22/04-data-model.puml)

### 3.1 备份包 = ZIP 压缩包（二进制原样，不再 base64）

补充要求 5 明确"**本地 skill 压缩后上传**"，故备份体从 JSON 信封改为 zip：

```
superpowers.zip
├─ manifest.json            # 包元数据（UTF-8 JSON，见下）
├─ SKILL.md
├─ scripts/run.sh
├─ references/01-workflow.md
└─ assets/icon.png          # 二进制原样，不转 base64
```

```jsonc
// manifest.json
{
  "schemaVersion": 3,
  "name": "superpowers", // = SKILL.md frontmatter.name = 目录名
  "sourcePath": "~/.workbuddy/skills/superpowers", // 平台无关的规范路径（POSIX 分隔符，以 ~ 开头）
  "platform": "win32", // 备份端平台，仅作提示：win32 | linux | darwin
  "files": [
    { "path": "SKILL.md", "size": 1234, "sha256": "..." },
    { "path": "assets/icon.png", "size": 20480, "sha256": "..." },
  ],
}
```

**打包规则（客户端）**

| 项           | 规则                                                                                     |
| ------------ | ---------------------------------------------------------------------------------------- |
| 条目集合     | `manifest.json` + 全部业务文件；**不写目录条目**、不写符号链接                            |
| 条目顺序     | `manifest.json` 在最前，其余按 `path` 升序（确定性输出）                                  |
| 压缩方法     | 默认 `deflate`（level 9）；已是压缩格式（png/jpg/gif/zip/gz/pdf…）用 `store` 省 CPU       |
| 时间戳       | 统一写 DOS 最小时间 `1980-01-01 00:00:00` ⇒ **相同内容产出逐字节相同的 zip**（幂等、可复核） |
| 本地头       | 先算 CRC32 与大小再写本地头 ⇒ **不使用 data descriptor**（flag bit 3 = 0）                |
| zip64        | 不使用（单包 ≤ 20 MB / ≤ 500 文件远未触及）；**读端遇到 zip64 显式拒绝**                  |
| 加密         | 不加密（传输靠 HTTPS）；**读端遇到加密条目显式拒绝**                                      |

- **`sourcePath` 是平台无关的 `~/` 规范形式**：打包时把备份端绝对路径规范化为以 `~` 开头的 POSIX 路径；**恢复时按当前宿主 `os.homedir()` 展开**，跨端恢复既能"优先原路径、缺失自动创建"，又必然落在 `allowedRestoreRoots`（默认 `["~/"]`）内；
- `platform` 只作提示（同端恢复时可用于校验），**不参与落点计算**；
- 若备份路径不在家目录下（自定义盘符目录），`sourcePath` 无法表达为 `~/` → 原样写**绝对路径**；此类包恢复到异端时按"路径非法"处理，提示改用指定目录模式（§6.2）；
- `schemaVersion: 3` 为当前版本；**老格式（v1/v2 JSON 信封）不再支持上传**，服务端 `GET` 若遇到历史信封文件则返回 `422 LEGACY_PACKAGE`，提示重新备份（§16 待评审 6：是否保留一次性兼容转换）；
- **工号不进包内**：作请求头 `X-Employee-Id` 传输，服务端据此隔离命名空间。理由：工号是**传输/归属元数据**而非 skill 内容，避免换用户恢复时包内标记与服务端归属冲突；
- **不可信输入**：`sourcePath`、文件路径、声明大小都来自客户端，服务端/客户端**双向独立校验**（§5.4 / §9）。

**打包时的文件硬校验（客户端）**：`path` 必须 POSIX 相对路径，拒绝 `..`、绝对、盘符、反斜杠、NUL、空段、重复；跳过符号链接、`.git/`、`node_modules/`、隐藏临时文件、`.corrupt-*.bak`；单文件 ≤ 2 MB、单 skill ≤ 20 MB（**解压后**）、文件数 ≤ 500、扫描深度 ≤ 4 层，超限跳过并告警；`SKILL.md` 必须有 `name`（= 目录名）与 `description`，不合规跳过并告警。

### 3.2 两个 hash（用途不同，别混）

| 名称        | 定义                                                                  | 用途                                       |
| ----------- | --------------------------------------------------------------------- | ------------------------------------------ |
| `hash`      | `sha256( 按 path 升序依次拼接 "path\n" + "sha256\n" )`（**内容 hash**） | 未变更跳过（客户端比对 / 服务端短路）；**与压缩参数、时间戳、平台无关** |
| `zipSha256` | 上传字节流本身的 sha256                                                | 存储完整性复核、迁移校验、下载后一致性检查 |

- `hash` 不含 `sourcePath` / `platform`（路径或平台变化不应触发重新上传）；
- 因为打包是确定性的，**内容不变 ⇒ `zipSha256` 也不变**，所以服务端可安全地"同 hash 即短路不写盘"（§5.7）；
- 清单端点同时返回两者，客户端只用 `hash` 判断"要不要传"，用 `zipSha256` 复核"传得对不对"。

### 3.3 服务端存储布局（本地指定目录 + 每包一份索引）

```
$STORAGE_DIR/users/<employeeId>/skills/<name>.zip          # 客户端上传的字节，原样存储（不重压缩）
$STORAGE_DIR/users/<employeeId>/skills/<name>.meta.json    # 索引条目（清单端点只读它）
```

```jsonc
// <name>.meta.json
{
  "name": "superpowers",
  "hash": "<内容 hash>",
  "zipSha256": "<字节流 sha256>",
  "size": 123456, // zip 字节数
  "uncompressedSize": 456789,
  "fileCount": 12,
  "sourcePath": "~/.workbuddy/skills/superpowers",
  "platform": "win32",
  "schemaVersion": 3,
  "firstWriteAt": "2026-12-12T09:00:00Z",
  "updatedAt": "2026-12-12T09:30:00Z",
  "writeCount": 3,
}
```

- 命名空间是 **10 位工号**；**同一工号的多客户端共享一份数据**（各端可持不同 token），不同工号互不可见；
- **zip 与 meta 必须成对**：写入顺序固定为「zip（原子）→ meta（原子）」；读清单时若发现只有 meta 没有 zip（或反之），**忽略该条目并记 warning**，不自动修复；
- **每包一份 meta** 而非全局 `index.json`：避免并发 PUT 时重写同一索引文件的竞争，也避免大索引整体重写；
- **不做"首次上报即绑定 token"**（§17.1 矛盾 1）：P1 只校验「token 有效（401）+ 工号格式合法（400）」；工号归属登记留 P2 独立端点。

**Key 规范（本地路径与 OBS 对象 key 同构，P2 迁移零改业务层）**

```
users/<employeeId>/skills/<name>.zip
users/<employeeId>/skills/<name>.meta.json
```

### 3.4 客户端本地状态

**无状态**：不写 `state.json`、不生成 clientId、不记 hash。发现结果只在内存；配置走 `Configuration`（发现根、恢复根、允许根、serverUrl），token 走 `SecretStorage`，**工号不进配置**（§3.5）。多窗口并发由进程内 `Promise` 队列串行化。

### 3.5 工号获取：单函数封装（P1 写死）

> 补充要求 4 明确：**封装一个函数用于获取，当前阶段写死指定工号，后续补充**。

**唯一出口**：`getEmployeeId()`。全工程**只有这一处**出现工号字面量；`ApiClient`、命令、UI 展示、日志全部调用它，不允许各自持有常量或读配置。

```ts
// src/extension/features/skillsSync/employeeId.ts
export const EMPLOYEE_ID_PATTERN = /^\d{10}$/;

/**
 * P1：写死工号。
 * 后续替换为 env / 配置 / 向导 / 企业接口时，只需改 getEmployeeId 内部实现，调用方零改动。
 */
export const HARDCODED_EMPLOYEE_ID = '1234567890'; // TODO(22): 换成真实工号

export function validateEmployeeId(value: unknown): value is string {
  return typeof value === 'string' && EMPLOYEE_ID_PATTERN.test(value.trim());
}

/** 唯一入口：返回 10 位工号；内置值非法时抛错（开发期即可暴露，不静默降级）。 */
export function getEmployeeId(): string {
  const id = HARDCODED_EMPLOYEE_ID.trim();
  if (!validateEmployeeId(id)) {
    throw new Error(`[skillsSync] 内置工号非法：${id}`);
  }
  return id;
}
```

**约定**

- P1 **不暴露** `employeeId` / `employeeIdSource` 配置项、不做 `showInputBox` 引导——避免用户改出与团队不一致的命名空间，也省掉配置三处闭合成本；
- UI 只读展示：`getEmployeeId()` 的返回值显示在 QuickPick / 确认弹窗顶部（"当前工号：1234567890"），**不提供修改入口**；
- 日志可打印工号（用于定位），遵守既有 `logger` 脱敏口径；token 永不入日志；
- 后续扩展位（**P2，本次不实现**）：把实现替换为 `resolveEmployeeId(): Promise<string>`（`env(EMPLOYEE_ID)` → `config` → `showInputBox` → 企业接口），并在 `getEmployeeId()` 内部改为"同步缓存 + 首次异步解析"。**为避免 P2 改动扩散，P1 起所有调用点一律写成 `const employeeId = getEmployeeId();` 且不缓存到模块级变量**。

---

## 4. REST 契约（客户端与服务端共同依据）

Base URL 由 `extStarter.skillsSync.serverUrl` 提供（**含 `/v1` 前缀**），强制 HTTPS（`http://localhost` / `http://127.0.0.1` 仅开发例外）。

### 4.1 端点总表

| 方法 | 路径                       | 请求体                | 成功响应                                                       | 认证 |
| ---- | -------------------------- | --------------------- | -------------------------------------------------------------- | ---- |
| GET  | `/healthz`                 | —                     | `{ status: "ok" }`（**不带 `/v1`**，供反代/探针）              | 否   |
| GET  | `/v1/health`               | —                     | `{ protocolVersion: 2 }`（**2 = zip 协议**）                   | 是   |
| GET  | `/v1/skills`               | —                     | `{ skills: [SkillIndex] }`（见下）                             | 是   |
| GET  | `/v1/skills/:name`         | —                     | **zip 字节流**（`application/zip`）                            | 是   |
| PUT  | `/v1/skills/:name`         | **zip 字节流**        | `{ ok, name, hash, zipSha256, size, unchanged }`               | 是   |
| POST | `/v1/employees/bind`（P2） | `{ employeeId }`      | `{ ok: true }`（登记工号归属到当前 token）                     | 是   |

`SkillIndex`（清单项，源自 `meta.json`）：

```jsonc
{ "name": "superpowers", "hash": "...", "zipSha256": "...", "size": 123456,
  "fileCount": 12, "sourcePath": "~/.workbuddy/skills/superpowers",
  "platform": "win32", "updatedAt": "2026-12-12T09:30:00Z" }
```

清单按 `name` 升序返回。

### 4.2 请求头

| 头                | 值                   | 适用            | 说明                                              |
| ----------------- | -------------------- | --------------- | ------------------------------------------------- |
| `Authorization`   | `Bearer <token>`     | 全部 `/v1/*`   | 认证；token 存 `SecretStorage`，服务端比对 `SYNC_TOKENS` |
| `X-Employee-Id`   | `<10 位数字>`        | 全部 `/v1/*`   | 用户标记 / 命名空间；格式非法 → `400`             |
| `Content-Type`    | `application/zip`    | `PUT`          | 二进制 body                                       |
| `X-Skill-Hash`    | `<内容 hash>`        | `PUT`          | 服务端据此做"未变更短路"（§5.7）                  |
| `X-Zip-Sha256`    | `<字节流 sha256>`    | `PUT`（可选）  | 服务端复核字节完整性（缺失则服务端自行计算）      |

`GET /v1/skills/:name` 的响应头带 `Content-Length`、`X-Skill-Hash`、`X-Zip-Sha256`，便于客户端在解压前先核对。

### 4.3 错误码与错误体

统一错误体（**客户端按 `code` 分支，不解析 `message`**）：

```json
{ "error": { "code": "INVALID_ARCHIVE", "message": "压缩包包含越界路径条目：../evil" } }
```

| HTTP | `code`                 | 触发条件                                                                 | 客户端处理                     |
| ---- | ---------------------- | ------------------------------------------------------------------------ | ------------------------------ |
| 400  | `INVALID_EMPLOYEE_ID`  | `X-Employee-Id` 缺失或非 `^\d{10}$`                                      | 整批中止，提示"工号配置异常"   |
| 401  | `UNAUTHORIZED`         | `Authorization` 缺失 / token 不在 `SYNC_TOKENS`                          | 整批中止，引导重新配置 token   |
| 403  | `EMPLOYEE_NOT_BOUND`   | **P2 才有**：工号未登记在该 token 名下                                   | 整批中止，提示联系管理员登记   |
| 404  | `SKILL_NOT_FOUND`      | `GET /v1/skills/:name` 不存在                                             | 该项失败，其余继续             |
| 413  | `PAYLOAD_TOO_LARGE`    | 请求体 > `MAX_BODY_BYTES`，或包解压后 > `MAX_PACKAGE_BYTES`               | 该项失败，提示体积超限         |
| 422  | `INVALID_SKILL_NAME`   | `:name` 不符合 `^[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?$`                     | 该项失败                       |
| 422  | `INVALID_ARCHIVE`      | 非合法 zip / zip64 / 加密条目 / 路径穿越条目 / 符号链接 / 条目数超限 / 压缩比异常 / 缺 `manifest.json` / manifest 与 `:name` 不一致 / manifest 文件清单与实际条目不一致 / 缺 `SKILL.md` 或 frontmatter 不符 | 该项失败（服务端拒收，不落盘） |
| 422  | `CHECKSUM_MISMATCH`    | 某文件实际 sha256 与 manifest 记录不符，或 `X-Zip-Sha256` 与实际字节不符   | 该项失败（传输损坏或被篡改）   |
| 422  | `LEGACY_PACKAGE`       | 服务端存在历史 JSON 信封包（非 zip）                                      | 提示"请重新备份以升级格式"     |
| 500  | `STORAGE_CORRUPT`      | 服务端读 meta/zip 失败或 JSON 解析失败                                    | 该项失败，提示联系运维         |
| 500  | `INTERNAL_ERROR`       | 其他未预期异常                                                           | 整批中止                       |

**批量语义**：客户端逐项处理；单项 4xx（除 401/403）只标记该项失败并继续；`401` / `403` / `5xx` / 网络不可达 → **整批中止**，保留已成功部分，输出通道逐条列明。

### 4.4 认证与归属（P1 / P2）

- **P1**：token 只做认证，不承载归属——任何有效 token 都能操作任意**格式合法**的工号命名空间。这是**已知残留风险**（§13），换取"多端同工号共享"这一核心诉求成立。
- **P2**：`POST /v1/employees/bind` 把工号归属登记到 token（需企业侧凭据或人工审批），之后 `403 EMPLOYEE_NOT_BOUND` 生效；**客户端绝不隐式绑定**。
- 若企业侧要求 P1 即具备访问控制，须先提供工号↔token 的发放/登记通道（§16 待评审 2）。

### 4.5 交互时序

![备份时序：发现 → 确认 → hash 比对 → 压缩上传](images/22/05-sequence-backup.svg)

> 源文件：[`images/22/05-sequence-backup.puml`](images/22/05-sequence-backup.puml)

![恢复时序：清单 → 落点判定 → 覆盖确认 → 解压落盘](images/22/06-sequence-restore.svg)

> 源文件：[`images/22/06-sequence-restore.puml`](images/22/06-sequence-restore.puml)

---

## 5. 服务端设计（`skills-sync-server`）

![skills-sync-server 模块分层](images/22/07-server-architecture.svg)

> 源文件：[`images/22/07-server-architecture.puml`](images/22/07-server-architecture.puml)

![服务端存储后端抽象：P1 本地指定目录 → P2 切换 OBS](images/22/08-storage-backend.svg)

> 源文件：[`images/22/08-storage-backend.puml`](images/22/08-storage-backend.puml)

### 5.1 技术栈与运行形态

| 项       | 选型                                   | 理由                                                     |
| -------- | -------------------------------------- | -------------------------------------------------------- |
| 语言     | Python 3.11+                           | 与团队既有后端栈一致                                     |
| 框架     | FastAPI ≥ 0.115 + pydantic v2          | 响应模型即契约，校验报错自动结构化                       |
| 归档     | **标准库 `zipfile`**（只读校验，不落盘） | 零依赖；OBS 侧无需解压                                   |
| 运行     | uvicorn（**`--workers 1`**）           | 单进程 + 进程内锁即可保证写安全                          |
| 存储     | **P1 本地指定目录**；P2 OBS            | 业务层只依赖 `StorageBackend`（§5.6）                    |
| 测试     | pytest + `fastapi.testclient`（httpx） | 不起真实端口，`tmp_path` 做存储目录                      |
| 依赖清单 | `fastapi`、`uvicorn[standard]`、`pydantic`；dev：`pytest`、`httpx`；**P2**：`esdk-obs-python` | 无 ORM / 无迁移工具 |

> **单进程是硬约束**：多 worker / 多副本会让"进程内锁"失效。若将来要横向扩展，必须先让 `StorageBackend` 换成对象存储（天然支持并发写）并复核锁策略。

### 5.2 目录结构与模块职责

```
skills-sync-server/
├─ app/
│  ├─ __init__.py
│  ├─ main.py             # FastAPI 实例、路由挂载、异常处理器、启动时读 config + 装配 backend
│  ├─ config.py           # 环境变量读取与校验（缺必填/非法 → 启动即失败）
│  ├─ models.py           # pydantic：Manifest / ManifestFile / SkillIndex / ErrorBody
│  ├─ archive.py          # zip 校验：安全检查 + manifest 解析 + sha256 复核（纯逻辑，不落盘）
│  ├─ validators.py       # 纯函数：skill name、safe_relative_path、frontmatter 解析
│  ├─ security.py         # Bearer 校验（compare_digest）、X-Employee-Id 校验、依赖注入
│  ├─ errors.py           # ApiError 异常类 + code↔HTTP 映射
│  ├─ logging_setup.py    # 结构化日志；禁止记录 token 与包正文
│  ├─ storage/
│  │  ├─ __init__.py      # get_backend(settings) 工厂
│  │  ├─ base.py          # StorageBackend Protocol + StorageError + Key 工具
│  │  ├─ local.py         # LocalDirStorage（STORAGE_DIR，原子写）—— P1
│  │  ├─ obs.py           # ObsStorage（esdk-obs-python）—— P2
│  │  └─ fake.py          # InMemoryStorage（仅测试）
│  ├─ migrate.py          # 本地 → OBS 迁移与对账（P2）
│  └─ routes/
│     ├─ health.py        # GET /healthz、GET /v1/health
│     ├─ skills.py        # GET /v1/skills、GET|PUT /v1/skills/:name
│     └─ employees.py     # POST /v1/employees/bind（P2，flag 默认关闭）
├─ tests/
│  ├─ conftest.py         # tmp_path 存储目录 + fake backend + TestClient fixture
│  ├─ test_health.py
│  ├─ test_auth.py
│  ├─ test_skills_crud.py
│  ├─ test_archive_safety.py   # zip bomb / 穿越 / 符号链接 / 加密 / zip64
│  ├─ test_storage_local.py
│  ├─ test_storage_obs.py      # P2（用 fake SDK 或替身）
│  └─ test_concurrency.py
├─ pyproject.toml
├─ Dockerfile
├─ .env.example
└─ README.md
```

**分层纪律**：`routes` 只做"解析入参 → 调 archive/storage → 组装响应"；`archive` / `validators` 是**纯逻辑**（优先单测）；`storage/*` 是唯一碰介质的模块，**业务层禁止直接 `open()`**；`security` 通过 `Depends` 注入。

### 5.3 配置（环境变量）

| 变量                   | 必填            | 默认        | 说明                                                       |
| ---------------------- | --------------- | ----------- | ---------------------------------------------------------- |
| `SYNC_TOKENS`          | ✅              | —           | 逗号分隔的多个 Bearer token（**支持多端持不同 token**），至少 1 个 |
| `STORAGE_BACKEND`      | ❌              | `local`     | `local` \| `obs`                                           |
| `STORAGE_DIR`          | local 时必填   | `./data`    | **本地指定目录**（绝对路径）；启动时 `mkdir -p`，权限建议 `0700` |
| `MAX_BODY_BYTES`       | ❌              | `33554432`  | 请求体上限（32 MB），超限 `413`                             |
| `MAX_PACKAGE_BYTES`    | ❌              | `20971520`  | 单包**解压后**上限（20 MB），超限 `413`                     |
| `MAX_FILE_BYTES`       | ❌              | `2097152`   | 单文件（解压后）上限 2 MB                                   |
| `MAX_FILES`            | ❌              | `500`       | 单包业务文件数上限（不含 `manifest.json`）                  |
| `MAX_COMPRESSION_RATIO`| ❌              | `200`       | 解压后/压缩后 超过该比值视为 zip bomb → `422`               |
| `HOST` / `PORT`        | ❌              | `127.0.0.1` / `8080` | 生产建议只监听回环，由反代对外                    |
| `LOG_LEVEL`            | ❌              | `INFO`      |                                                            |
| `ENABLE_EMPLOYEE_BIND` | ❌              | `false`     | P2 登记端点开关；关闭时该路由返回 `404`                     |
| `OBS_ENDPOINT` / `OBS_REGION` / `OBS_BUCKET` / `OBS_PREFIX` | obs 时必填 | — | OBS 连接与 key 前缀（`OBS_PREFIX` 可为空）              |
| `OBS_ACCESS_KEY_ID` / `OBS_SECRET_ACCESS_KEY` | obs 时必填 | — | **只走环境变量/密钥管理**，不入库、不进日志、不进镜像 |
| `OBS_SSE`              | ❌              | `kms`       | 服务端加密（`kms` / `sse-c` / `none`）                      |

**启动即校验**：`SYNC_TOKENS` 缺失或全空 → 进程立即退出（非 0）；`STORAGE_BACKEND=obs` 但缺 OBS 必填项 → 同样退出。**不允许"无鉴权裸跑"或"存储未就绪"启动**。

### 5.4 归档校验规则（服务端独立实现，不信任客户端）

`archive.py` 用 `zipfile.ZipFile(io.BytesIO(data))` **只在内存中遍历**，绝不落盘解压。

| # | 规则 | 判定 | 失败 |
| --- | --- | --- | --- |
| 1 | 请求体大小 | ≤ `MAX_BODY_BYTES`（读流时累加计数，超限即停） | `413 PAYLOAD_TOO_LARGE` |
| 2 | 合法 zip | `zipfile.BadZipFile` / 截断 / 无 EOCD | `422 INVALID_ARCHIVE` |
| 3 | 拒绝 zip64 | 出现 zip64 标记 | `422 INVALID_ARCHIVE` |
| 4 | 拒绝加密 | 条目 flag bit 0 置位 | `422 INVALID_ARCHIVE` |
| 5 | 压缩方法 | 仅 `ZIP_STORED` / `ZIP_DEFLATED` | `422 INVALID_ARCHIVE` |
| 6 | 条目数 | 业务条目 ≤ `MAX_FILES`（`manifest.json` 不计） | `422 INVALID_ARCHIVE` |
| 7 | 条目路径 | POSIX 相对；拒绝 `..`、绝对、盘符、反斜杠、NUL、空段、重复、目录条目 | `422 INVALID_ARCHIVE` |
| 8 | 符号链接 | `external_attr >> 16` 含 `S_IFLNK` | `422 INVALID_ARCHIVE` |
| 9 | **声明大小** | `infolist()` 的 `file_size` 累加 ≤ `MAX_PACKAGE_BYTES`、单条 ≤ `MAX_FILE_BYTES`（**先判声明值，防 zip bomb**） | `413` / `422` |
| 10 | 压缩比 | 总解压 / 总压缩 ≤ `MAX_COMPRESSION_RATIO` | `422 INVALID_ARCHIVE` |
| 11 | **实际大小** | 流式读取时按实际字节再计数，超限立即中止（防伪造声明） | `413` / `422` |
| 12 | `manifest.json` | 必须存在、可解析、`schemaVersion == 3`、`name == 路径 :name` | `422 INVALID_ARCHIVE` |
| 13 | 清单一致性 | manifest 的 `files[].path` 集合 == zip 业务条目集合（去重后完全相等） | `422 INVALID_ARCHIVE` |
| 14 | 逐文件 sha256 | 实际内容 sha256 == manifest 记录 | `422 CHECKSUM_MISMATCH` |
| 15 | 字节完整性 | 若带 `X-Zip-Sha256`，须等于实际字节 sha256 | `422 CHECKSUM_MISMATCH` |
| 16 | `SKILL.md` | 必须存在；frontmatter `name` == 包 `name`、`description` 非空 | `422 INVALID_ARCHIVE` |
| 17 | `sourcePath` | 以 `~/` 开头或绝对路径；不含 `..`；长度 ≤ 4096 | `422 INVALID_ARCHIVE` |

**frontmatter 解析**：极简实现——取文件开头 `---` 与下一个 `---` 之间的行，按 `key: value` 解析 `name` / `description`（**不引入 YAML 依赖**，避免锚点/多行带来的攻击面；多行值取首行）。

**校验顺序**：1 → 2/3/4/5（结构）→ 6/7/8（条目）→ 9/10/11（体积）→ 12/13（manifest）→ 14/15（完整性）→ 16/17（语义）。**任何一步失败都不落盘**。

### 5.5 认证与工号校验

```python
# app/security.py（要点）
def require_token(authorization: str | None = Header(default=None)) -> str:
    if not authorization or not authorization.startswith("Bearer "):
        raise ApiError(401, "UNAUTHORIZED", "缺少 Bearer token")
    token = authorization[7:].strip()
    if not any(secrets.compare_digest(token, t) for t in settings.tokens):
        raise ApiError(401, "UNAUTHORIZED", "token 无效")
    return token

def require_employee_id(x_employee_id: str | None = Header(default=None)) -> str:
    if not x_employee_id or not re.fullmatch(r"\d{10}", x_employee_id.strip()):
        raise ApiError(400, "INVALID_EMPLOYEE_ID", "X-Employee-Id 必须为 10 位数字")
    return x_employee_id.strip()
```

- 用 `secrets.compare_digest` 逐个比对，**防时序侧信道**；
- P1 **不做** token↔工号归属校验；P2 启用后在此加"工号是否登记在该 token 名下"，不一致 `403 EMPLOYEE_NOT_BOUND`；
- `/healthz` 不挂这两个依赖。

### 5.6 存储层（`StorageBackend` 抽象 + 本地实现）

```python
# app/storage/base.py
class StorageError(Exception): ...

class StorageBackend(Protocol):
    def put_bytes(self, key: str, data: bytes, content_type: str = "application/octet-stream") -> None: ...
    def get_bytes(self, key: str) -> bytes: ...
    def exists(self, key: str) -> bool: ...
    def delete(self, key: str) -> None: ...
    def list_keys(self, prefix: str) -> list[str]: ...

def zip_key(employee_id: str, name: str) -> str:  return f"users/{employee_id}/skills/{name}.zip"
def meta_key(employee_id: str, name: str) -> str: return f"users/{employee_id}/skills/{name}.meta.json"
```

```python
# app/storage/local.py（要点）
class LocalDirStorage:
    def __init__(self, root: Path): self.root = root.resolve(); self.root.mkdir(parents=True, exist_ok=True)

    def _path(self, key: str) -> Path:
        p = (self.root / key).resolve()
        if not str(p).startswith(str(self.root) + os.sep):   # 双重保险：key 已由正则校验
            raise StorageError(f"key 越界：{key}")
        return p

    def put_bytes(self, key, data, content_type="application/octet-stream"):
        target = self._path(key)
        target.parent.mkdir(parents=True, exist_ok=True)
        tmp = target.with_name(f".{target.name}.tmp-{uuid4().hex}")
        try:
            with open(tmp, "wb") as f:
                f.write(data); f.flush(); os.fsync(f.fileno())
            os.replace(tmp, target)          # 原子替换
            _fsync_dir(target.parent)        # 目录项落盘
        except Exception:
            tmp.unlink(missing_ok=True)      # 失败不留半截
            raise
```

**要点**

- **原子写**：临时文件（与目标同目录，保证同文件系统）→ `flush` + `fsync` → `os.replace` → 目录 `fsync`；异常清理临时文件；
- **并发**：进程内 `dict[(employee_id, name)] -> asyncio.Lock` 保护"读 meta → 校验 → 写 zip → 写 meta"整段；用完不删锁对象；
- **读**：`meta.json` 解析失败 → `500 STORAGE_CORRUPT`，**绝不静默删除或覆盖**（保留现场给运维）；
- **清单**：列 `users/<工号>/skills/*.meta.json` → 解析 → 按 `name` 升序；**不读 zip**（索引化后清单端点是 O(文件数) 小 JSON 读，不再解压/算 hash）；
- **zip 原样存储**：服务端不重压缩、不改字节，保证 `zipSha256` 与客户端一致、运维可直接 `unzip` 查看；
- **meta 与 zip 成对**：写顺序 zip → meta；清理时 meta → zip（避免清单出现悬空条目）。

### 5.7 端点实现要点

**`GET /healthz`**（无认证）：`{"status": "ok"}`；**`GET /v1/health`**（需认证）：`{"protocolVersion": 2}`。

**`GET /v1/skills`**：认证 + 工号 → `list_keys(f"users/{eid}/skills/")` 过滤 `*.meta.json` → 解析 → 升序 → `{"skills": [...]}`。

**`GET /v1/skills/:name`**：校验 `:name` → 读 meta（不存在 → `404 SKILL_NOT_FOUND`）→ `get_bytes(zip_key)` → 返回 `Response(content=zip, media_type="application/zip")` + `X-Skill-Hash` / `X-Zip-Sha256` / `Content-Length`；meta 声明的 `zipSha256` 与实际字节不符 → `500 STORAGE_CORRUPT`。

**`PUT /v1/skills/:name`**：

1. 认证 + 工号 + `:name` 校验；
2. 读 body（**流式累加，超 `MAX_BODY_BYTES` 立即 `413`**，不整包读进内存）；
3. **`archive.validate(data, expected_name)` 跑完 §5.4 全部 17 条**（先校验再短路，安全优先）;
4. 读现有 meta：若存在且 `meta.hash == X-Skill-Hash` **且** `meta.zipSha256 == 实际字节 sha256` → **不写盘**，直接返回 `{ ok: true, unchanged: true, ...现有 meta 字段 }`;
5. 否则在锁内：`put_bytes(zip_key, data)` → 写 `meta.json`（原子；`firstWriteAt` 保留、`writeCount + 1`、`updatedAt = now`）;
6. 返回 `{ ok: true, name, hash, zipSha256, size, unchanged: false }`。

> **为什么先校验再短路**：攻击者可以伪造 `X-Skill-Hash` 让服务端跳过校验。校验是纯内存遍历（≤ 20 MB），成本可接受，**安全优先于省 CPU**。

**`POST /v1/employees/bind`（P2）**：`ENABLE_EMPLOYEE_BIND=false` 时直接 `404`；启用后需企业侧凭据，落 `users/<工号>/meta.json`（工号级 meta，非 skill 级）的 `tokenFingerprints`。

### 5.8 错误体与日志

- 统一异常处理器：`ApiError` → `JSONResponse(status_code, {"error": {"code", "message"}})`；`RequestValidationError` → `422 INVALID_ARCHIVE`；未捕获异常 → `500 INTERNAL_ERROR`（**不回显堆栈**）;
- 日志为结构化 JSON：`ts` / `level` / `method` / `path` / `status` / `employeeId` / `skillName` / `bytes` / `uncompressedBytes` / `fileCount` / `durationMs` / `backend`;
- **禁止记录**：`Authorization` 头、token、OBS 凭据、zip 字节与文件内容；只记大小与 hash。

### 5.9 服务端测试矩阵（pytest）

| 用例                                 | 断言                                                     |
| ------------------------------------ | -------------------------------------------------------- |
| `/healthz` 无 token                  | 200                                                       |
| `/v1/health` 无 token / 错 token     | 401 `UNAUTHORIZED`                                       |
| `X-Employee-Id` 缺失 / 9 位 / 含字母 | 400 `INVALID_EMPLOYEE_ID`                                |
| PUT 合法 zip                         | 200；`<name>.zip` 与上传字节**逐字节相同**；meta 正确；GET 回来一致 |
| PUT 同名两次（内容不同）             | 后者覆盖；目录内只有 1 个 zip + 1 个 meta；无 `.tmp-*` 残留 |
| PUT 同名两次（内容相同）             | 200 `unchanged: true`；**文件 mtime 不变**（未写盘）      |
| PUT `manifest.name` 与路径不一致     | 422 `INVALID_ARCHIVE`；零落盘                            |
| PUT 含 `../evil` 条目                | 422；`STORAGE_DIR` 内**零新增文件**                      |
| PUT 含符号链接条目 / 加密条目 / zip64 | 422 `INVALID_ARCHIVE`                                    |
| PUT zip bomb（声明 10 GB / 高压缩比） | 422 或 413；**服务端内存不暴涨**（先判声明值）            |
| PUT 某文件 sha256 与 manifest 不符   | 422 `CHECKSUM_MISMATCH`                                  |
| PUT 缺 `manifest.json` / 缺 `SKILL.md` | 422 `INVALID_ARCHIVE`                                   |
| PUT 超过 `MAX_BODY_BYTES`            | 413 `PAYLOAD_TOO_LARGE`                                  |
| `:name` 非法（大写 / 下划线 / 超长） | 422 `INVALID_SKILL_NAME`                                 |
| 工号 A 与 B 隔离                     | A 写入的包在 B 的清单与详情里都不可见                    |
| 两个不同 token + 同一工号            | 均 200（P1 不做归属校验）                                |
| 并发 10 个 PUT 同名                  | 全部 200；最终 zip 与某个请求**逐字节相同**（无撕裂）；meta 与 zip 匹配；无临时文件 |
| zip 存在但 meta 缺失（人为构造）      | 清单不出现该条目 + warning；不自动修复                   |
| meta 存在但 zip 缺失                 | 清单忽略该条目 + warning；GET 返回 `404`                 |
| meta.json 被手工写坏                 | GET → 500 `STORAGE_CORRUPT`；文件**未被删除**            |
| 写盘失败（目录只读）                 | 500；无 `.tmp-*` 残留；原 zip 不变                       |
| 存储目录可指定                       | `STORAGE_DIR=/tmp/xxx` 时数据落在该目录，不落默认目录    |
| （P2）OBS 后端                       | 用 fake SDK：put/get/list/delete 行为与本地一致；key 与本地同构 |

### 5.10 部署与运维

```bash
# 开发
export SYNC_TOKENS="dev-token-1,dev-token-2"
export STORAGE_BACKEND=local STORAGE_DIR=./data
uvicorn app.main:app --reload --port 8080

# 生产（systemd 或 Docker；只监听回环，由 nginx/caddy 做 TLS）
export STORAGE_BACKEND=local STORAGE_DIR=/var/lib/skills-sync
uvicorn app.main:app --host 127.0.0.1 --port 8080 --workers 1
```

- **Docker**：`VOLUME ["/data"]`，`ENV STORAGE_BACKEND=local STORAGE_DIR=/data`，`CMD ["uvicorn","app.main:app","--host","0.0.0.0","--port","8080","--workers","1"]`；**`STORAGE_DIR` 必须挂持久卷**（容器重建不丢数据）;
- **TLS**：必须 HTTPS；反代需放行 `Authorization` / `X-Employee-Id` / `X-Skill-Hash` / `X-Zip-Sha256` 头，并把 `client_max_body_size` 设为 ≥ `MAX_BODY_BYTES`;
- **备份**：`STORAGE_DIR` 定期 `tar`（cron 每日）保留 N 份；zip + meta 即全部数据，恢复只需解包;
- **容量**：zip 通常比原 JSON 信封小得多（无 base64 膨胀 + deflate）；按 `du -sh $STORAGE_DIR/users/*` 监控;
- **排障**：`unzip -l <name>.zip` 直接看内容、`cat <name>.meta.json` 看索引、`journalctl` 看结构化日志。

### 5.11 存储后端切换到 OBS（P2）

**目标**：业务层零改动，只换 `STORAGE_BACKEND`。

**ObsStorage 要点**

- SDK：`esdk-obs-python`（华为云 OBS 官方）；若走 S3 兼容接口可用 `boto3`（§16 待评审 3）;
- Key 与本地**完全同构**：`{OBS_PREFIX}/users/<工号>/skills/<name>.zip`（`OBS_PREFIX` 可为空）;
- `put_bytes`：设置 `Content-Type: application/zip`，并把 `hash` / `zipSha256` 写入**对象自定义元数据**（**不要用 ETag 判断内容**——多段上传/服务端加密下 ETag ≠ MD5）;
- `get_bytes`：取对象字节；`list_keys(prefix)`：分页列举（`marker` / `is_truncated`）;
- 安全：私有桶 + 桶策略最小权限（`GetObject`/`PutObject`/`DeleteObject`/`ListBucket`）+ `OBS_SSE` 服务端加密；**AK/SK 只从环境变量/密钥管理注入，不入库、不进日志、不进镜像**;
- 原子性：对象存储单次 PUT 天然原子，**无需临时文件**；`meta` 与 `zip` 仍是两次 PUT，保持"先 zip 后 meta"的顺序即可。

**迁移步骤（本地 → OBS）**

1. **只读窗口**：迁移期间建议暂停写入（或接受迁移后按 `updatedAt` 对账）;
2. **迁移脚本** `python -m app.migrate --from local --to obs`：遍历本地 `list_keys("")` → 逐 key `put_bytes` → 回读校验 `zipSha256`（zip 与 meta 都校验）→ 输出报告（成功数 / 失败清单 / 字节数）;
3. **切换**：`STORAGE_BACKEND=obs`（写入只写 OBS，读只读 OBS，避免双写不一致）;
4. **回滚**：改回 `local`（OBS 数据保留），或执行反向迁移 `python -m app.migrate --from obs --to local`;
5. **对账**：迁移后跑一次 `python -m app.migrate --verify`，比对两侧 key 集合与 `zipSha256`。

**已知注意点**

- 迁移窗口内的客户端写入会落到"当前后端"，切换前后各写一次会丢一边 → **必须停写或切换后对账**;
- OBS 列举是分页的，迁移脚本必须处理 `is_truncated`;
- 对象存储有请求费用与流量费用，清单端点应只读 meta（不 `HEAD` 每个 zip），避免额外请求数。

### 5.12 契约自检清单（两侧实现者各自核对）

- [ ] 路径前缀：客户端 `serverUrl` 已含 `/v1`，服务端路由也挂在 `/v1`
- [ ] `PUT` body 是**二进制 zip**，`Content-Type: application/zip`，**不是 JSON**
- [ ] 两个请求头在**所有** `/v1/*` 请求上都带（含 `GET /v1/health`）
- [ ] `manifest.name` 与路径 `:name` 一致；`manifest.files[].path` 与 zip 条目集合一致
- [ ] `hash` 算法两侧一致（§3.2：按 `path` 升序拼 `path\nsha256\n`）
- [ ] `zipSha256` = 上传字节流 sha256，两侧一致
- [ ] 打包是**确定性**的（条目顺序、固定时间戳、无 data descriptor），相同内容 ⇒ 相同字节
- [ ] 错误体结构一致（`error.code` / `error.message`），客户端按 `code` 分支
- [ ] 上限两侧一致（单文件 2 MB / 单包解压后 20 MB / 文件数 500）
- [ ] 名称正则两侧一致（§5.4）
- [ ] 服务端**未重压缩**、未改字节（`zipSha256` 可复核）

---

## 6. 客户端流程与交互

### 6.1 发现式备份（命令 `extStarter.backupSkills`）

![备份流程：触发 → 自动发现 → 确认 → 压缩上报（同名覆盖）](images/22/02-backup-flow.svg)

> 源文件：[`images/22/02-backup-flow.puml`](images/22/02-backup-flow.puml)

0. **前置**：`const employeeId = getEmployeeId()`（P1 写死，非法直接抛错 → 提示"工号配置异常"并结束）;
1. **自动发现**：扫描 `discoveryRoots`（§7 默认四个常见根 + 工作区级 `.workbuddy/skills` / `.claude/skills`），每个根的直接子目录只要含合法 `SKILL.md` 即识别为 skill；排除 `synced/`、`node_modules/`、`.git/`；同名按根顺序取第一个并告警;
2. **加载并提醒**：`showQuickPick` 顶部显示"当前工号：…"，列出 `name — 识别到的路径`，默认全选（即"一键备份"入口）；一个都没发现则提示"未发现可备份的 skill"并结束;
3. **用户确认**：确认后 `GET /v1/skills` 取服务端清单（`name` + `hash`）；求同名交集，有交集叠加覆盖风险确认（§6.3），无交集直接执行;
4. **一键上报**：对每个选中项**打包 zip**（`manifest.json` 写 `~/` 规范 `sourcePath` + `platform` + 每文件 `size`/`sha256`）→ 算内容 `hash` 与清单比对：**相同则跳过上传（记为"未变更"）**；不同或不存在 → `PUT` 上传 zip 字节（头带 `X-Skill-Hash` / `X-Zip-Sha256`）→ 输出通道逐条记录成功/跳过/失败；取消则零上报。
   - 跳过只是省流量与服务端写入，**不改变覆盖语义**：一旦内容有变即整包覆盖，不做增量合并;
   - 服务端返回 `unchanged: true` 时客户端记为"未变更"（双端一致）。

### 6.2 原路径优先恢复（命令 `extStarter.restoreSkills`）

![恢复流程：原路径优先 → 缺失自动创建 → 指定目录兜底](images/22/03-restore-flow.svg)

> 源文件：[`images/22/03-restore-flow.puml`](images/22/03-restore-flow.puml)

0. **前置**：同 §6.1 取工号;
1. `GET /v1/skills`（按工号）列出服务端 skill，`showQuickPick` 让用户选择（默认全选），顶部显示当前工号；**列表底部额外提供「恢复到指定目录…」入口**（即使未配置 `restoreRoot` 也可临时选目录）;
2. **决定落点**（每个 skill 独立判定）：
   - **指定目录模式**：用户选了"恢复到指定目录"（或配置了 `restoreRoot`）→ 落点 = `<指定根>/<name>`，忽略 `sourcePath`;
   - **原路径模式（默认）**：落点 = `manifest.sourcePath` **按当前宿主 `os.homedir()` 展开**（`~/.workbuddy/skills/x` → Windows `C:\Users\u\.workbuddy\skills\x` / Linux `/home/u/.workbuddy/skills/x`）；
     - 展开后须落在 `allowedRestoreRoots` 内（`~/` 规范形式天然满足）;
     - 路径存在 → 标记"需覆盖确认"；路径不存在 → `createDirectory` **自动创建**（跨端恢复的主路径）;
     - 路径非法 / 越界 / `sourcePath` 为非 `~` 开头的绝对路径且异端不可用 → **不自动创建**，该项提示改用指定目录模式;
3. **覆盖风险确认**：对已存在落点目录弹确认（§6.3）；全是新目录则不弹;
4. 逐项 `GET /v1/skills/:name` 拿 zip → 校验（`X-Zip-Sha256` 复核、条目路径 `safeRelativePath`、单文件/总量上限、每文件 sha256 与 manifest 一致）→ 解压到临时目录 `.<name>.tmp-<uuid>` → 整目录 rename 落盘；写失败清理临时目录、保留原目录。
   - **解压时逐条目重新校验路径**（`join(tmp, entry.path)` 必须仍在 `tmp` 下），**不信任服务端已校验**（纵深防御）。

### 6.3 风险提醒文案

- **上报有同名**：`即将以工号 <10位> 备份 N 个 skill，其中 M 个在该工号下已存在，将被直接覆盖，原有服务端版本不会保留且无法恢复。清单：<name1>… 是否仍然覆盖？`
- **恢复有同名**：`即将恢复 N 个 skill，其中 M 个在本地目标路径已存在，将被直接覆盖，原有内容不会保留且无法恢复。清单：<name1>… 是否仍然覆盖？`
- **确认按钮**用"仍然覆盖"，取消按钮用"取消"；无覆盖风险时不弹窗。

### 6.4 提示与错误文案（输出通道）

| 场景                     | 文案要点                                                     |
| ------------------------ | ------------------------------------------------------------ |
| 未发现 skill             | `未发现可备份的 skill（已扫描 N 个目录）`                    |
| 未配置 serverUrl / token | `尚未配置同步服务，请先运行「配置 Skills 同步」`             |
| 401                      | `认证失败，请重新配置 token`                                 |
| 400 工号                 | `工号配置异常（应为 10 位数字），请联系维护者`               |
| 422 `INVALID_ARCHIVE`    | `<name> 被服务端拒收：<message>`（提示可能是 skill 内容不合规） |
| 422 `LEGACY_PACKAGE`     | `<name> 为旧格式，请重新备份以升级为压缩包格式`              |
| 单项其他 4xx             | `<name> 失败：<code> <message>`，其余项继续                 |
| 整批中止                 | `已中止：<原因>。成功 N 项，未变更 K 项，失败 M 项`          |
| 备份完成                 | `备份完成：成功 N 项，未变更 K 项，失败 M 项`                |
| 恢复完成                 | `恢复完成：成功 N 项，失败 M 项`（失败项列出原因）           |

---

## 7. 配置与命令

```jsonc
"extStarter.skillsSync.serverUrl": "https://sync.example.com/v1", // 含 /v1 前缀；http://localhost 仅开发例外
"extStarter.skillsSync.discoveryRoots": [
  "~/.workbuddy/skills", "~/.claude/skills", "~/.agents/skills", "~/.cursor/skills"
],
"extStarter.skillsSync.restoreRoot": "",           // 空 = 按 sourcePath；非空 = 统一恢复到该目录/<name>
"extStarter.skillsSync.allowedRestoreRoots": ["~/"] // 自动创建允许范围
```

> **P1 不提供** `employeeId` / `employeeIdSource` 配置项（工号走 `getEmployeeId()` 写死，§3.5）；token 存 `SecretStorage`，无配置项。

- `configureSkillsSync` 向导：输入 `serverUrl`、输入 token（`InputBox(password: true)` → `SecretStorage`）、QuickPick 勾选发现根、设置 `restoreRoot`；**不涉及工号**;
- `~` 用 `os.homedir()` 展开；Windows 自定义目录支持盘符绝对路径；包内路径统一 `path.posix`;
- `allowedRestoreRoots` 默认 `["~/"]` 即可覆盖全部常见场景（`sourcePath` 规范化后绝大多数以 `~/` 开头）；只有备份端用了家目录之外的绝对路径时才需要用户自行扩白名单。

**命令清单（三处闭合）**

| 命令 ID                          | 标题               | 行为                             |
| -------------------------------- | ------------------ | -------------------------------- |
| `extStarter.backupSkills`        | 备份 Skills        | 发现 + 确认 + 压缩一键上报       |
| `extStarter.restoreSkills`       | 恢复 Skills        | 原路径优先恢复 / 指定目录        |
| `extStarter.configureSkillsSync` | 配置 Skills 同步   | serverUrl / token / 发现根 / 恢复根 |

三者必须同时进入 `src/extension/constants.ts`（`COMMAND`）、`package.json contributes.commands`（含 `package.nls*.json` 的 `%...%` 文案）、`src/extension/commands/` 注册，**缺一门禁第 ⑥ 步红**。

---

## 8. 客户端模块设计

### 8.1 文件清单与职责

| 文件（`src/extension/features/skillsSync/`） | 职责                                                     | 类型 |
| -------------------------------------------- | -------------------------------------------------------- | ---- |
| `types.ts`                                    | `Manifest` / `ManifestFile` / `SkillIndex` / `DiscoveredSkill` / `RestoreTarget` / `BackupReport` | 类型 |
| `employeeId.ts`                               | 工号常量 + 校验 + `getEmployeeId()`（**唯一出口**）      | 纯   |
| `zip/crc32.ts`                                | 表驱动 CRC-32（参考 `scripts/checks/vsixIntegrity.ts`）  | 纯   |
| `zip/writer.ts`                               | `createZip(entries): Buffer`——确定性、无 data descriptor、无 zip64 | 纯   |
| `zip/reader.ts`                               | `readZip(buf): ZipEntry[]`——仅 store/deflate、拒加密/zip64、CRC 校验 | 纯   |
| `paths.ts`                                   | `expandHome` / `normalizeSourcePath` / `safeRelativePath` / `isWithinAllowedRoots` / `toPosix` | 纯   |
| `discoverSkills.ts`                           | 扫描候选根、识别 skill、去重                             | 纯（注入 fs） |
| `packSkill.ts`                               | 打包 zip + 生成 manifest + 算 `hash` / `zipSha256`       | 纯（注入 fs） |
| `validateArchive.ts`                         | 下载 zip 的校验（结构 / 路径 / 体积 / sha256 / SKILL.md） | 纯   |
| `resolveRestoreTarget.ts`                    | 落点判定（指定目录 / 原路径展开 / 越界）                | 纯   |
| `planOverwrite.ts`                           | 求交集、生成风险清单                                     | 纯   |
| `apiClient.ts`                               | `SkillsSyncApiClient`（health / list / get / put 二进制） | 有状态（HTTP） |
| `restoreWriter.ts`                           | 解压到临时目录 + 整目录 rename + 失败清理                | 有状态（FS） |
| `service.ts`                                 | `SkillsSyncService`：`backup()` / `restore()` / `configure()` 编排与交互 | 有状态 |

命令层：`src/extension/commands/skillsSyncCommands.ts`（只做 `registerCommand` → 调 Service，**不写业务逻辑**）。

**zip 为什么自研（不引 npm 依赖）**

- 仓库当前 `dependencies` 为空，引入 `yazl`/`yauzl` 会让 vsix 首次带运行时依赖（体积 + 供应链审查 + 离线构建风险）;
- 门禁脚本 `scripts/checks/vsixIntegrity.ts` **已经**用同一套思路（手写 CRC32 表 + 中央目录解析 + `zlib.inflateRawSync`）稳定运行，**实现口径现成**;
- 我们的场景比 vsix 校验简单得多：**只写不加密、只用 store/deflate、已知 CRC 与大小（不用 data descriptor）、不用 zip64、条目 ≤ 501**——writer 约 120 行、reader 约 150 行;
- **实现时在 `skillsSync/zip/` 内独立实现，不改动门禁脚本**（避免门禁回归风险），但必须与 `vsixIntegrity.ts` 的解析口径对齐（尤其 flag bit 3、仅 method 0/8、拒绝 zip64）。
- 备选方案（§16 待评审 4）：`yazl` + `yauzl`（MIT、纯 JS、无原生模块），代价是首个运行时依赖。

### 8.2 关键类型与函数签名

```ts
// types.ts
export interface ManifestFile { path: string; size: number; sha256: string }
export interface Manifest { schemaVersion: 3; name: string; sourcePath: string; platform: NodeJS.Platform; files: ManifestFile[] }
export interface SkillIndex { name: string; hash: string; zipSha256: string; size: number; fileCount: number; sourcePath: string | null; platform: string | null; updatedAt: string }
export interface DiscoveredSkill { name: string; dir: string; root: string; description: string }
export interface PackedSkill { name: string; zip: Buffer; manifest: Manifest; hash: string; zipSha256: string }
export interface RestoreTarget { name: string; dir: string; mode: 'specified' | 'sourcePath'; exists: boolean; needsCreate: boolean; rejected?: string }
export interface BackupReport { ok: number; skipped: number; failed: { name: string; code: string; message: string }[] }

// zip/writer.ts
export interface ZipInput { path: string; data: Buffer; store?: boolean }
export function createZip(entries: ZipInput[]): Buffer;   // 条目按 path 升序（manifest 置首）、固定时间戳、CRC 预计算

// zip/reader.ts
export interface ZipEntry { path: string; data: Buffer }
export function readZip(buf: Buffer, limits: { maxFiles: number; maxFileBytes: number; maxTotalBytes: number }): ZipEntry[];

// employeeId.ts —— 见 §3.5

// paths.ts
export function toPosix(p: string): string;
export function expandHome(p: string, home?: string): string;
export function normalizeSourcePath(absDir: string, home?: string): string;
export function safeRelativePath(p: string): boolean;
export function isWithinAllowedRoots(target: string, roots: string[], home?: string): boolean;

// discoverSkills.ts
export function discoverSkills(roots: string[], fs: FileSystemLike, home?: string): DiscoveredSkill[];

// packSkill.ts
export function packSkill(dir: string, fs: FileSystemLike, home?: string): PackedSkill;
export function computeContentHash(files: ManifestFile[]): string;   // §3.2

// validateArchive.ts
export function validateArchive(zip: Buffer, expectedName: string, limits?: ArchiveLimits): { ok: true; manifest: Manifest; entries: ZipEntry[] } | { ok: false; code: string; message: string };

// resolveRestoreTarget.ts
export function resolveRestoreTarget(manifest: Manifest, host: { home: string; platform: NodeJS.Platform; restoreRoot?: string; allowedRoots: string[] }, exists: (dir: string) => boolean): RestoreTarget;

// planOverwrite.ts
export function planOverwrite(localNames: string[], remoteNames: string[]): string[];

// apiClient.ts
export class SkillsSyncApiClient {
  constructor(private readonly opts: { baseUrl: string; getToken: () => Promise<string>; employeeId: string; timeoutMs?: number });
  health(): Promise<{ protocolVersion: number }>;
  list(): Promise<SkillIndex[]>;
  get(name: string): Promise<{ zip: Buffer; hash: string; zipSha256: string }>;
  put(name: string, packed: PackedSkill): Promise<{ ok: true; unchanged: boolean; hash: string; zipSha256: string; size: number }>;
}
```

**实现约定**

- 纯函数层一律**依赖注入**（`fs` / `home` / `exists` 作参数），便于单测不经真实 FS;
- `createZip` **必须确定性**：条目排序、固定 DOS 时间、CRC/大小先算后写（无 data descriptor）；单测断言"同输入两次输出 `Buffer.equals`";
- `readZip` **只支持 method 0/8**，遇加密标志或 zip64 **抛错而非降级**；逐条目校验 CRC32 与声明大小;
- `ApiClient` 的 `employeeId` 由构造方传入（Service 里来自 `getEmployeeId()`），**类内不读常量**；`put` 用 `body: packed.zip`（Buffer）+ `Content-Type: application/zip`，**不要 JSON.stringify**;
- 所有请求统一走一个 `request()` 私有方法：拼 URL（`baseUrl` 已含 `/v1`）、加头、`AbortSignal.timeout(timeoutMs ?? 60000)`（上传 zip 放宽到 60s）、按 §4.3 映射为 `SkillsSyncError(code, message, status)`;
- `restoreWriter` 顺序：创建临时目录 → 逐条目写（**先 `safeRelativePath` 再 `join`，并断言 `resolve` 结果仍在临时目录下**）→ `fs.rename(tmp, target)`；`target` 已存在时先 rename 到 `.<name>.old-<uuid>`，新目录就位后删旧目录，任一步失败回滚。

### 8.3 与既有基础设施的衔接

- `FileSystemLike` 优先用 `vscode.workspace.fs`（远端/虚拟 FS 兼容），单测用内存实现或 `node:fs/promises`;
- token：`context.secrets.get/store`；**测试桩 `src/test/unit/stubs/vscode.ts` 的 `secrets` 目前是空对象，需增量补 `get/store/delete`**;
- 并发：Service 内用模块级 `Promise` 链串行化 `backup()` / `restore()`，避免同一窗口重复触发;
- 日志：复用既有 `logger`；**不打印 token、zip 字节与文件 content**。

---

## 9. 安全措施

| 风险                   | 缓解                                                                             |
| ---------------------- | -------------------------------------------------------------------------------- |
| **zip slip（路径穿越）** | 客户端打包时拒 `..`/绝对/盘符/反斜杠；**服务端条目路径独立校验**；**客户端解压时再校验 `join` 结果仍在临时目录下**（三道） |
| **zip bomb**           | 服务端先判 `infolist()` **声明大小**与压缩比，再按**实际读取字节**二次计数；超限立即中止；客户端 `readZip` 同样带上限 |
| 加密/zip64/非常规方法  | 服务端与客户端 reader **显式拒绝**（不降级、不尝试解析）                          |
| 符号链接条目           | 打包时跳过；服务端按 `external_attr` 拒绝；解压时按普通文件处理                   |
| 工号被冒用             | 工号仅标记/隔离，认证靠 Bearer token；**P1 不做隐式绑定**，P2 由登记端点纳入校验  |
| 工号格式非法           | `^\d{10}$` 严格校验；客户端 `getEmployeeId()` 启动即校验，服务端独立再校验        |
| 不可信 `sourcePath`    | 恢复前 `resolve` 校验须落在 `allowedRestoreRoots` 内；越界拒绝自动创建            |
| 误覆盖                 | 发现确认 + 覆盖风险确认双层；按钮"仍然覆盖"；文案明确"不保留、无法恢复"          |
| 传输损坏 / 篡改        | `X-Zip-Sha256` 复核字节；每文件 `sha256` 打包时算、服务端重算、恢复落盘前再复核  |
| 敏感信息上云           | 备份前展示待传清单；默认排除 `.env*`、`*secret*`、`*.key`；HTTPS + token 隔离    |
| 服务端不可用           | 整批失败退出，本地零改动；错误可诊断，不阻塞插件激活                             |
| 覆盖写半截             | 服务端原子 `os.replace`；客户端临时目录 + 整目录 rename；任一包校验失败整批中止   |
| **伪造 `X-Skill-Hash` 绕过校验** | **服务端先完整校验归档，再做 unchanged 短路**（§5.7）                    |
| token / OBS 凭据泄露   | 客户端 token 存 `SecretStorage`、不入日志；服务端 `compare_digest`、日志禁记 token 与凭据；AK/SK 只走环境变量/密钥管理 |
| OBS 越权               | 私有桶 + 最小权限策略 + SSE 加密；key 前缀隔离；凭据不落盘                       |
| hash 碰撞导致漏传      | `hash` 仅用于"未变更跳过"；sha256 碰撞概率可忽略；且服务端比对 `zipSha256` 双保险 |
| 与 Claude 原生同步冲突 | 发现时排除 `synced/`；文档说明两套机制不要重叠                                   |

---

## 10. 实施计划（Agent 可执行）

### 10.1 步骤总览

| 步骤 | 范围             | 产出                                   | 依赖 |
| ---- | ---------------- | -------------------------------------- | ---- |
| S0   | 基线确认         | 干净工作区 + 门禁现状记录              | —    |
| S1   | 常量与配置骨架   | 3 命令 + 4 配置项三处闭合              | S0   |
| S2   | zip 模块         | `zip/{crc32,writer,reader}.ts` + 往返单测 | S1   |
| S3   | 客户端纯函数层   | 8 个模块 + 单测                        | S2   |
| S4   | ApiClient        | HTTP 层（二进制 body）+ fetch stub 单测 | S3   |
| S5   | Service + 命令   | backup/restore/configure 编排 + 交互   | S4   |
| S6   | 解压落盘         | restoreWriter + 原子替换               | S5   |
| S7   | 客户端门禁       | `npm run gate` 全绿 + 覆盖率达标       | S6   |
| S8   | 服务端骨架       | 仓库 + config + models + errors + storage 抽象 | — |
| S9   | 归档校验 + 本地存储 | `archive.py` + `storage/local.py` + 单测 | S8 |
| S10  | 服务端端点       | health / skills（+ employees 占位）    | S9   |
| S11  | 服务端测试与交付 | pytest 全绿 + Dockerfile / README / .env.example | S10 |
| S12  | 联调与验收       | A1–A22 逐条走通                       | S7 + S11 |
| S13  | 文档与发布       | 文档四件套 + CHANGELOG + v5.5.0        | S12  |
| S14  | **OBS 后端与迁移（P2）** | `storage/obs.py` + `migrate.py` + 切换演练 | S11 |

**客户端（S1–S7）与服务端（S8–S11）可并行**（两个 Agent / 两条分支），契约以 §4 为准，任何一方要改字段先改本文档。

### 10.2 客户端步骤

**S0 · 基线确认**

- 动作：`git status --short` + `git log --oneline -3` 确认无并发会话；记录 `npm run gate` 当前各步状态（**已知基线问题**：第 7 步覆盖率 branches 89.76% < 89.8% 差 0.04pt、`draftBoxService.spec.ts:122` 偶发 5s 超时——**与本需求无关，先记录不修**）
- DoD：工作区干净（除本文档与 `images/22/`）；基线问题写入任务记录

**S1 · 常量与配置骨架**

- 改动文件：`src/extension/constants.ts`（3 命令 + 4 配置键）、`package.json`（`contributes.commands` / `contributes.configuration`）、`package.nls.json` + `package.nls.zh-cn.json`、`src/extension/commands/skillsSyncCommands.ts`（先注册空实现）
- 验证：`npm run gate` 第 ⑥ 步（清单闭合）必须绿
- DoD：三条命令在命令面板可见且不报错；配置项在设置里可见

**S2 · zip 模块**

- 改动文件：`features/skillsSync/zip/{crc32,writer,reader}.ts` + `zip/*.spec.ts`
- 关键单测：①**往返**（write → read → 内容与顺序一致）；②**确定性**（同输入两次 `Buffer.equals`）；③**CRC 正确**（reader 逐条目校验）；④**拒绝**：加密标志 / zip64 / method≠0,8 / 截断；⑤**上限**：条目数、单文件、总量超限抛错；⑥**交叉验证**：用 Python 生成的 zip 夹具能被 reader 读；writer 产物在 S12 用 `python -m zipfile -l` 验证可解析
- DoD：上述全绿；**不新增 `dependencies`**（`package.json` 的 `dependencies` 仍为空）

**S3 · 客户端纯函数层**

- 改动文件：`features/skillsSync/{types,employeeId,paths,discoverSkills,packSkill,validateArchive,resolveRestoreTarget,planOverwrite}.ts` + 单测
- 验证：`npm run test:unit -- skillsSync`
- DoD：§11 列出的纯函数用例全绿；`grep -rn "1234567890" src/` 只命中 `employeeId.ts`

**S4 · ApiClient**

- 改动文件：`features/skillsSync/apiClient.ts` + `apiClient.spec.ts`（`vi.stubGlobal('fetch', …)`）
- 验证：`npm run test:unit -- apiClient`
- DoD：§4.3 全部状态码 + 超时覆盖；断言双请求头 + `X-Skill-Hash`；断言 `PUT` body 是 Buffer 且 `Content-Type: application/zip`；断言 `baseUrl` 含 `/v1` 时不出现 `/v1/v1`

**S5 · Service + 命令**

- 改动文件：`features/skillsSync/service.ts`、`commands/skillsSyncCommands.ts`、**`src/test/unit/stubs/vscode.ts`（补 `secrets.get/store/delete`）**
- 验证：`npm run test:unit -- skillsSync`；手动在 Extension Host 里跑三条命令
- DoD：取消路径零副作用；文案与 §6.3/§6.4 一致；`unchanged: true` 记为"未变更"

**S6 · 解压落盘**

- 改动文件：`features/skillsSync/restoreWriter.ts` + 单测
- 验证：单测覆盖"目标存在→覆盖""目标缺失→自动创建""写失败→原目录不变 + 无临时残留""含 `../evil` 条目→零文件落盘""超限→中止并清理"
- DoD：临时目录与 rename 逻辑可用；失败回滚正确

**S7 · 客户端门禁**

- 动作：`npm run gate`（Windows 需 `env -u ELECTRON_RUN_AS_NODE`；清理产物加 `CODEBUDDY_SAFE_DELETE_ENABLED=0`）
- DoD：十步全绿；`src/extension/features/skillsSync/**` 进入 coverage `include` 且达阈值

### 10.3 服务端步骤

**S8 · 骨架**：`pyproject.toml`、`app/{config,models,errors,logging_setup}.py`、`app/storage/{base,__init__,fake}.py`、`tests/conftest.py` → DoD：`uvicorn app.main:app` 可起；缺 `SYNC_TOKENS` 或 `STORAGE_DIR`（local 模式）时**启动失败**；`get_backend()` 返回 fake/local 均可。

**S9 · 归档校验 + 本地存储**：`app/archive.py`、`app/validators.py`、`app/storage/local.py` + 单测 → DoD：§5.4 十七条规则逐条有单测（尤其 zip bomb、穿越、符号链接、加密、zip64、sha256 不符）；原子写、锁、meta 成对、损坏处理各有单测。

**S10 · 端点**：`app/security.py`、`app/routes/{health,skills,employees}.py`、`app/main.py`（异常处理器 + body 限长） → DoD：§4.1 端点行为与 §4.3 错误码完全一致；`unchanged` 短路不写盘。

**S11 · 测试与交付**：`tests/test_*.py` 覆盖 §5.9 全表；`Dockerfile`、`.env.example`、`README.md`（起停 / 配置 / 备份 / 排障 / 存储目录） → DoD：`pytest -q` 全绿；按 README 从零起服务成功。

### 10.4 联调与验收（S12）

1. 本地起服务端：`SYNC_TOKENS=t1,t2 STORAGE_BACKEND=local STORAGE_DIR=/tmp/skills-sync uvicorn app.main:app --port 8080`
2. 客户端设置 `extStarter.skillsSync.serverUrl = http://localhost:8080/v1`，`configureSkillsSync` 写入 token `t1`
3. 逐条走 §12 的 A1–A22，记录实际结果
4. **交叉验证 zip**：把 `STORAGE_DIR` 里的 `<name>.zip` 用 `unzip -l` / `python -m zipfile -l` 打开，确认可正常解析（证明自研 writer 产出标准 zip）
5. **跨端验证**：在 WSL / 远端容器里装同款插件，用同一工号执行恢复，确认 `~/` 展开到远端家目录并自动创建

DoD：A1–A22 全部符合预期；失败项有明确原因与修复项。

### 10.5 文档与发布（S13）

- 同步 `docs/` 四件套（功能介绍 / 开发指南 / 公开接口总表 / 根 README）、`CHANGELOG.md`、`package.json` 版本 `5.4.0 → 5.5.0`
- 在 [`设计架构/02-设计决策索引.md`](../设计架构/02-设计决策索引.md) 加索引行（服务端选型、`~/` 规范化、解除 token 绑定、**zip 备份体 + 存储后端抽象**四项决策）
- 提交（中文 conventional commits）并推送远端

### 10.6 OBS 后端与迁移（S14，P2）

- 改动：`app/storage/obs.py`、`app/migrate.py`、`tests/test_storage_obs.py`、`tests/test_migrate.py`
- 验证：用 fake SDK 跑通 put/get/list/delete 与本地行为一致；迁移脚本在临时目录 + fake OBS 之间往返，`--verify` 全绿
- DoD：`STORAGE_BACKEND=obs` 起服务读写正常；迁移报告与对账结果一致；回滚（改回 `local`）后数据仍可读
- **真实 OBS 联调**需云上环境与凭据，属 §16 待评审 3 的前置条件

### 10.7 实施纪律

- **先方案后代码**：本文档评审通过前不动实现;
- **测试先行**：S2/S3/S4/S6/S9/S11 的单测与实现同批提交，不允许"先实现后补测";
- **契约唯一**：字段/状态码/错误码变更先改 §4，再改两侧实现;
- **存储抽象不可绕过**：业务层只调 `StorageBackend`，禁止 `open()` 本地文件（否则 S14 要返工）;
- **每步验证**：未达 DoD 不进下一步；门禁红不提交;
- **不擅自扩范围**：P2 项（登记端点、DELETE、prev 副本、MCP、OBS）本次不实现（S14 除外，属 P2 独立批次）。

---

## 11. 测试与门禁

**客户端单测（Vitest）**

- **zip**：`createZip` 确定性（两次输出 `Buffer.equals`）、往返一致、CRC 校验、拒绝加密/zip64/非常规方法/截断、上限（条目数/单文件/总量）、`manifest.json` 置首且其余按 `path` 升序;
- **纯函数**：`getEmployeeId`（常量合法/非法）、`validateEmployeeId`（9/10/11 位、含字母、空白、非字符串）、`normalizeSourcePath`（家目录内 → `~/`、家目录外 → 绝对路径）、`expandHome`（Windows/Linux 两种 home）、`safeRelativePath`（`..`/绝对/盘符/反斜杠/NUL/空段/重复）、`discoverSkills`（多根、同名去重、排除 `synced/`、坏 frontmatter、符号链接）、`packSkill`（跳过项、超限、manifest 内容、两种 hash）、`computeContentHash`（顺序无关、与 `sourcePath`/`platform` 无关）、`validateArchive`（结构/路径/体积/sha256/SKILL.md）、`resolveRestoreTarget`（指定目录 / 原路径展开 / 缺失 / 越界 / 异端绝对路径）、`planOverwrite`（交集）;
- **HTTP 层**：`vi.stubGlobal('fetch', …)` 模拟 §4.3 全部状态码 + 超时；断言双请求头 + `X-Skill-Hash`、URL 拼接、二进制 body、错误分类、**hash 相同则不发 PUT**、`unchanged: true` 记为未变更;
- **交互流程**：mock `showQuickPick` / `showWarningMessage`，断言"取消 → 零写入""确认 → 覆盖""发现为空 → 提示结束""单项失败 → 其余继续""401 → 整批中止";
- **落盘**：临时目录 + rename、失败回滚、无残留、穿越条目零落盘。

**服务端测试**：见 §5.9。

**门禁**：`npm run gate` 十步全绿；命令/配置三处闭合由第 ⑥ 步强校验；新模块进入 coverage `include` 的 `src/extension/features/**`，须达阈值；**`dependencies` 保持为空**（可作为 S2 的 DoD 断言）。

---

## 12. 验收标准

| #   | 场景                                                 | 期望                                                        |
| --- | ---------------------------------------------------- | ----------------------------------------------------------- |
| A1  | `getEmployeeId()` 返回值                             | 10 位数字；全工程仅 `employeeId.ts` 出现工号字面量           |
| A2  | 内置工号常量被改成非法值                             | `getEmployeeId()` 抛错，命令提示"工号配置异常"，零网络请求   |
| A3  | 触发备份：本机多目录含 skill                         | 自动发现并列出全部，默认全选，提示"可备份"                  |
| A4  | 用户确认一键备份，服务端有同名                       | 先弹覆盖风险确认（含工号）；确认后上传 zip，manifest 记 `~/` 规范 sourcePath |
| A5  | 用户取消发现列表 / 覆盖确认                         | 零上报                                                      |
| A6  | 两个客户端用工号 A 备份，客户端用工号 B 恢复         | B 看不到 A 的数据（命名空间隔离）；token 无效返回 401        |
| A7  | 恢复到原客户端，原路径仍存在                         | 优先写回原路径，已存在则弹覆盖确认                          |
| A8  | 恢复到新客户端（Windows 备份 → Linux 远端），原路径不存在 | 按当前宿主展开 `~/` 规范路径并**自动创建**后落盘，无需用户手建，也无需降级 |
| A9  | 恢复时 `sourcePath` 为非 `~` 开头的绝对路径且异端不可用 / 越界 | 不创建畸形目录，提示改用指定目录模式                        |
| A10 | 用户选择恢复到指定目录                               | 全部 skill 写到 `<指定目录>/<name>/`，忽略 sourcePath       |
| A11 | 包内含 `../../evil`（manifest 或 zip 条目）          | 客户端打包即拒；服务端 `422 INVALID_ARCHIVE` 且零落盘；恢复端解压前再拒 |
| A12 | 服务端不可达 / 401 / 413                            | 整批失败，本地零改动，激活不受影响                          |
| A13 | 历史 JSON 信封包（非 zip）                           | 服务端 `422 LEGACY_PACKAGE`，提示重新备份                   |
| A14 | `npm run gate` 十步 + 服务端 `pytest`                | 全绿；`package.json` 的 `dependencies` 仍为空               |
| A15 | 同一 skill 内容未变更时重复备份                       | 客户端比对清单 hash 相同 → 不发 PUT，输出"未变更 N 项"；若强制上传，服务端返回 `unchanged: true` 且**文件 mtime 不变** |
| A16 | 两个客户端持**不同 token**、用**同一工号**            | P1 下均可读写同一命名空间（不因 token 不同而 403）          |
| A17 | 传输中包被改动（`X-Zip-Sha256` 或文件 sha256 不符）   | 服务端 `422 CHECKSUM_MISMATCH` 拒收；客户端恢复时复核同样拒收落盘 |
| A18 | **zip 往返一致性**                                   | 客户端打包 → 服务端落盘 → `GET` 回来 → 解压，文件内容与打包前**逐字节一致**；服务端存储的 zip 与上传字节**逐字节相同**（未重压缩） |
| A19 | **zip 攻击面**                                       | zip bomb（声明超大 / 高压缩比）、加密条目、zip64、符号链接条目 → 服务端 `422/413` 且**内存不暴涨、零落盘** |
| A20 | **zip 标准兼容**                                     | 服务端目录里的 `<name>.zip` 能被 `unzip -l` 与 `python -m zipfile -l` 正常解析 |
| A21 | **存储目录可指定**                                   | `STORAGE_DIR=/tmp/xxx` 时数据全部落在该目录；`unzip` 出来的文件树与原 skill 目录一致（除 manifest.json） |
| A22 | （P2）**切换 OBS**                                   | `STORAGE_BACKEND=obs` 后读写正常、key 与本地同构；迁移后 `--verify` 全绿；改回 `local` 可回滚 |

---

## 13. 风险与缓解

| 风险                     | 影响                         | 缓解                                                               |
| ------------------------ | ---------------------------- | ------------------------------------------------------------------ |
| **自研 zip writer/reader 缺陷** | 产出不可解析的包 / 误读数据 | 只用 store/deflate、CRC 预计算、无 data descriptor、无 zip64；往返 + 确定性 + CRC 单测；A20 用 `unzip`/`python -m zipfile` 交叉验证；与门禁 `vsixIntegrity.ts` 解析口径对齐 |
| **zip bomb / zip slip**  | 服务端 OOM、写到任意路径     | 先判声明大小与压缩比 + 实际字节二次计数；条目路径三道校验；超限立即中止 |
| 工号弱标识被冒用         | 越权访问他人数据             | P1：工号仅标记/隔离，认证靠 token（**无归属校验，属已知残留风险**）；P2：登记端点纳入校验 |
| 工号写死导致换人困难     | 换用户需改代码发版           | 已收敛到 `getEmployeeId()` 单点；P2 换实现不改调用方                |
| 覆盖不可恢复             | 用户误点确认后旧版本丢失     | 双层确认 + "仍然覆盖"按钮 + 文案明确"不保留、无法恢复"             |
| 原路径在新环境不可用     | 恢复落点异常                 | `sourcePath` 存 `~/` 规范形式，跨端按当前宿主展开；非 `~` 绝对路径包才需指定目录兜底 |
| 不可信 sourcePath 越界   | 写到系统目录                 | `allowedRestoreRoots` 白名单 + 落盘前二次校验                      |
| 无冲突判定               | 交叉覆盖，以最后一次操作为准 | 设计如此；用户自行协调多端顺序                                     |
| 服务端单点               | 全客户端无法同步             | 本地零改动降级；zip + meta 可 tar 备份；单进程部署简单             |
| 服务端多 worker 误部署   | 并发写撕裂                   | 文档与 Dockerfile 固定 `--workers 1`；切 OBS 后并发由对象存储保证    |
| **OBS 迁移丢数据**       | 切换窗口内写入落到单侧       | 迁移期间停写或迁移后按 `updatedAt` 对账；`--verify` 双向校验 `zipSha256`；保留回滚路径 |
| **OBS 凭据泄露**         | 数据被拖走                   | AK/SK 只走环境变量/密钥管理；私有桶 + 最小权限 + SSE；日志禁记凭据  |
| OBS 请求/流量费用        | 成本上升                     | 清单端点只读 meta（不 `HEAD` 每个 zip）；迁移一次性完成             |
| 敏感脚本上云             | 隐私风险                     | 待传清单 + 敏感名排除 + HTTPS + token 隔离                         |
| 与 agent 热加载冲突      | 覆盖瞬间 agent 读到半截目录  | 临时目录 + 整目录 rename；热加载行为实施前实测                     |

---

## 14. 版本口径

新增命令、配置项与公开能力 ⇒ 按 `agent.md` 属 **minor**：P1 落地定 **v5.5.0**（`5.4.0` → `5.5.0`），P2 视范围定 minor；同一提交内同步 `package.json` 与 `CHANGELOG.md`（仅文档提交豁免升版）。服务端独立仓库从 `0.1.0` 起；**协议版本 `protocolVersion: 2`**（1 = JSON 信封，2 = zip）。

---

## 15. 与既有方案的关系

- 推翻 21 方案 §2 非目标"跨机器同步"——当时受限于 Settings Sync 不覆盖扩展 globalStorage，本次用自建服务端绕开；21 方案的原子写口径继续有效。
- 相对首轮设计的简化：删除 revision / archive / tombstone / restore 历史 / watcher / 定时同步，改由"自动发现 + 用户确认 + 覆盖"承担数据保护；`sourcePath` 让恢复回归原位；工号替代 tokenHash 成为服务端命名空间，token 退为纯认证。
- 备份体从 JSON 信封（base64）改为 **zip 压缩包**：去掉 33% base64 膨胀、二进制不再转文本、运维可直接 `unzip` 查看；代价是需要 zip 读写（客户端自研、服务端标准库）。
- 新增架构决策需在 [`设计架构/02-设计决策索引.md`](../设计架构/02-设计决策索引.md) 加索引行；评审通过后按 `docs/README.md` 约定同步功能介绍 / 开发指南 / 公开接口总表 / 根 README / CHANGELOG。

---

## 16. 待评审细节（不阻塞开工）

> 2026-12-12 已定：token↔工号是否强制绑定 → **P1 不绑定、P2 独立登记端点**；`allowedRestoreRoots` 是否过窄 → **随 `~/` 规范化解决**；跨环境家目录映射 → **已被 `~/` 规范形式覆盖**；工号来源 → **P1 写死单函数**；备份体 → **zip 压缩包**；服务端落点 → **本地指定目录 `STORAGE_DIR`**。以下为仍待确认项。

1. **服务端仓库布局**：独立仓库 `skills-sync-server`（当前设计）还是本仓库 `server/` 子目录（monorepo）？影响 CI 与门禁组织，不影响本文档设计；
2. **P1 无归属校验是否可接受**：任何有效 token 可操作任意格式合法的工号；P2 登记端点的凭据来源由谁定？
3. **OBS 厂商与 SDK**：华为云 OBS 官方 `esdk-obs-python`（当前设计）还是走 S3 兼容接口用 `boto3`？是否有现成桶、区域、加密策略与 IAM 角色可用？
4. **zip 实现方式**：自研（当前设计，零新依赖，复用门禁已有的解析口径）还是引入 `yazl` + `yauzl`（少写代码，但仓库首次出现运行时依赖）？
5. **是否需要预签名直传**（P2）：客户端先向服务端申请预签名 URL 再直传 OBS，省服务端带宽；代价是校验时机后移、客户端需处理 OBS 错误；
6. **历史 JSON 信封包兼容**：当前设计遇到即 `422 LEGACY_PACKAGE` 提示重新备份；是否需要一次性服务端转换脚本？
7. **写死的工号具体值**：`HARDCODED_EMPLOYEE_ID` 当前为占位 `1234567890`；
8. 发现根默认值：是否纳入 `~/.cursor/skills` 与工作区级 `.claude/skills`（当前默认纳入）;
9. 原路径恢复时若路径存在但内容与备份不同，是否仍弹覆盖确认（当前：弹）;
10. 覆盖瞬间 agent 是否热加载新目录——实施前实测;
11. **服务端只增不减**：是否补 `DELETE /v1/skills/:name`（仅手动命令调用），还是文档明确"本地删除后需手动处理服务端副本，否则其他端恢复会复活";
12. **包体积上限**：解压后 20 MB 是否合适（zip 后通常远小于此）？是否需要更保守值;
13. **误覆盖兜底**：是否在服务端保留一份被覆盖的最近副本（`<name>.prev.zip`，不暴露恢复入口、仅运维可取）;
14. **清单索引形态**：每包一份 `meta.json`（当前设计）还是全局 `index.json`（并发写竞争 vs 单文件读）？

---

## 17. 方案自审（2026-12-12，决策记录）

> 严格自审发现 **2 处会否决核心需求的自相矛盾**（必须改）、**4 处低成本可优化点**、3 处属"设计取舍"需确认而非缺陷的点。
> **评审结论**：§17.1 两处矛盾与 §17.2 O1 全部采纳并已落到正文；**O2 / O3 / O4 转为 §16 待评审 11–13**。本节保留原始分析作为决策记录。

### 17.1 必修：两处自相矛盾（**已采纳修复**）

**矛盾 1 —— `token ↔ 工号` 强制绑定，与"多端同工号共享数据"直接冲突**

- 原设计写"首次上报记录 `token 指纹 ↔ 工号`，后续须一致，403"，并把它当既定防护;
- 但同时要求"同一工号的多客户端共享一份数据"——而两台机器（Windows 本地 + vscode-server）通常各自拿 token;
- 结果：**第二台客户端用另一 token 上报同一工号时被 403 拒绝**，跨端备份这个核心诉求直接落空；除非强制所有客户端共用同一 token，那绑定校验又形同虚设;
- 更糟的是"首次上报即绑定"给了**抢注攻击面**：任何人拿到任一有效 token，即可抢先绑定他人尚未使用的工号。
- **采纳的修法**：放弃"一工号一 token"强绑定。P1 只做「token 有效（401）+ 工号格式合法（400）」；工号归属由 P2 独立端点 `POST /v1/employees/bind` 登记，客户端**绝不隐式绑定**；服务端 `SYNC_TOKENS` 支持多 token 以适配多端。

**矛盾 2 —— 恢复"原路径优先"与"跨端路径校验"互斥，`sourcePath` 存绝对路径是根因**

- 原设计恢复默认落点 = 包内 `sourcePath`（备份时写入的**绝对路径**，如 `C:/Users/u/.workbuddy/skills/x`），同时要求 `sourcePath` 必须落在 `allowedRestoreRoots`（默认 `["~/"]`）内;
- 跨端场景（Windows 备份 → Linux vscode-server 恢复）里，`C:/…` 既跨平台非法、也必然不在远端 `~/` 下 → **永远走降级分支**，"自动创建原路径"在真实跨端场景下无法成立，"原路径优先"在最关键的多环境场景失效。
- **采纳的修法**：`sourcePath` 改为**平台无关的 `~/` 规范形式** + `platform` 标记；恢复时按**当前宿主**的 `os.homedir()` 展开——Windows 备份的 `~/.workbuddy/skills/x` 在 Linux 远端自动落到 `/home/u/.workbuddy/skills/x`，既满足"优先原路径、缺失自动创建"，又天然落在白名单内。绝对路径仅在家目录之外的目录时保留，并按"异端不可用"降级。

### 17.2 建议优化

| #   | 问题                             | 现状代价                                                                                      | 结论                                                                                                                                         |
| --- | -------------------------------- | --------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| O1  | 备份无幂等/增量                  | 每次全量上传所有 skill（本机 15 个）                                                          | **已采纳**：清单返回内容 `hash`，客户端打包后比对，相同则跳过上传；服务端再按 `hash` + `zipSha256` 做 `unchanged` 短路（双端一致）             |
| O2  | 服务端只增不减                   | 本地删掉 skill 后，服务端永久保留并会在其他客户端恢复时"复活"                                  | 转 §16 待评审 11：补 `DELETE`（仅手动命令）或文档明确后果                                                                                     |
| O3  | ~~base64 膨胀 33%~~              | ~~单 skill 20 MB 上限叠加 base64 后约 27 MB JSON~~                                            | **已被补充要求 5 解决**：改 zip 压缩包后不再 base64，体积问题自然消失；仅保留"解压后上限"口径（§16 待评审 12）                                |
| O4  | 误覆盖后无任何找回手段           | 用户误点"仍然覆盖"后，被覆盖的服务端版本永久丢失                                              | 转 §16 待评审 13：服务端保留被覆盖的最近副本（`<name>.prev.zip`，不暴露恢复入口、仅运维可取）                                                |

### 17.3 属设计取舍（需确认，非缺陷）

1. **覆盖式、无冲突/无历史**是需求方明确要求，代价是误操作不可恢复——已由双层确认 + "仍然覆盖"按钮缓解，O4 可作为可选兜底;
2. **客户端无状态**（不写 `state.json`）简化了实现，代价是无法做断点续传——与 O1 的 hash 比对不冲突;
3. **工号仅标记不认证**是正确取舍（弱标识不承载认证），但 P1 无归属校验是**已知残留风险**，需 §16 第 2 项确认。

### 17.4 已采纳的最小改动清单（**已全部落到正文**）

- §3.1：`sourcePath` 改 `~/` 规范形式 + `platform`；`schemaVersion` 升至 3;
- §3.5：工号收敛为 `getEmployeeId()` 单函数，P1 写死常量，移除 `employeeId` / `employeeIdSource` 配置项;
- §4.3 / §4.4：删除"首次上报即绑定 token"，`403` 语义改为"工号未登记在该 token 名下"（P2）;
- §5：新增服务端完整设计（技术栈 / 目录 / 配置 / 校验 / 存储 / 端点 / 测试 / 部署）;
- §6.1：新增"与清单 hash 比对、相同则跳过上传";
- §6.2：落点判定改为按当前宿主展开 `~/` 规范路径;
- §7：`allowedRestoreRoots` 默认保持 `["~/"]`;
- §10：新增可执行实施计划（S0–S14，含验证命令与 DoD）;
- §12：A8/A9 改写，新增 A15（未变更跳过）、A16（多端不同 token 同工号）、A17（完整性不符拒收）。

### 17.5 补充要求 5 带来的变更（zip + 本地目录 + OBS 预留）

| 变更点       | 变更前                                   | 变更后                                                                                     |
| ------------ | ---------------------------------------- | ------------------------------------------------------------------------------------------ |
| 备份体       | JSON 信封，`files[].content` 文本/base64 | **zip 压缩包**：`manifest.json` + 二进制原样文件树（§3.1）                                  |
| 上传         | `PUT` JSON body                          | `PUT` **二进制 body**（`application/zip`）+ `X-Skill-Hash` / `X-Zip-Sha256`（§4.2）        |
| 哈希         | 单一内容 hash                            | **两个**：内容 `hash`（跳过判断）+ `zipSha256`（完整性/迁移复核）（§3.2）                  |
| 服务端存储   | `DATA_DIR/users/<工号>/skills/<name>.json` | `STORAGE_DIR/users/<工号>/skills/<name>.zip` + `<name>.meta.json`（**每包一份索引**，§3.3） |
| 清单端点     | 读全部包文件算 hash                      | **只读 `meta.json`**（小 JSON，不再解压/算 hash）                                           |
| 存储耦合     | 业务层直接读写本地文件                   | **`StorageBackend` 抽象**（put/get/exists/delete/list），本地实现 P1、OBS 实现 P2（§5.6）  |
| OBS 迁移     | 未设计                                   | key 与本地同构 + 迁移脚本 + `--verify` 对账 + 回滚路径（§5.11，S14）                       |
| 客户端依赖   | 零新依赖                                 | **仍零新依赖**（zip 用 Node 内置 `zlib` 自研，复用门禁已有解析口径；备选 `yazl`/`yauzl`，§8.1/§16-4） |
| 协议版本     | `protocolVersion: 1`                     | `protocolVersion: 2`（1 = JSON 信封，2 = zip）；老包 `422 LEGACY_PACKAGE`（§4.1/§16-6）    |
| 安全面       | 路径穿越                                | **新增 zip slip / zip bomb / 加密条目 / zip64 / 符号链接** 五类，客户端与服务端各自独立校验（§5.4/§9） |
| 验收         | A1–A17                                  | 新增 **A18 往返一致、A19 zip 攻击面、A20 zip 标准兼容、A21 存储目录可指定、A22 OBS 切换** |
