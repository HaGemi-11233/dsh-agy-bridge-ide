# DSH ⇄ AGY Bridge IDE

把后台的 **DeepSeek Harness（DSH）** 接进 **Antigravity IDE / VS Code**，让你在编辑器里既能用上顺手的红绿 Diff、诊断跳转和行内编辑，又不用拿昂贵的前台模型额度去硬扛编译报错和死循环。

---

## 它解决什么问题？

在 IDE 里重度使用 AI 写代码时，最耗钱也最磨心态的通常不是“想方案”，而是下面这四件事：

### 1. 修一堆红线报错，把前台额度烧穿了
改完一个接口，编辑器里冒出十几条类型错误或测试失败。直接把报错和日志贴给侧栏 Agent 修，模型来回读文件、改代码、跑测试、再吞一屏报错——修完几个小错，上下文已经膨胀到十几万 Token，5 小时额度也掉了一大截。

**现在怎么干**：扩展会在后台把当前工作区的语言服务诊断（Errors / Warnings）静默整理成一份不到 16 KB 的紧凑清单。**默认开启零配置自动分流**：首次打开项目就自动写好四阶分层与分诊规则，报错稳定后自动交给后台 DSH 修；本机桥离线时完全静默跳过，不弹任何警告。也可以按下命令手动派发，后台 DSH 直接在当前目录读取清单并把代码修好；编辑器里的红线自动消失，前台高阶模型的上下文一丁点都不会被报错日志污染。

当报错横跨多个目录（如 `src/`、`tests/`、`scripts/`），或单个目录的报错文件达到 4 个时，扩展会按**文件域自动分块**（最多 3 块）：先派发第 1 块把工作区底座注册好，再并发派发其余块；每块的 prompt 只列本块独占的 `ownedFiles`，严禁修改清单外的文件，遇到 Critical 立即停手写 `.agents/ide-bridge/escalation.md`。各块文件清单严格互不重叠，状态栏会显示 `DeepSeek 并发分块修 N 个报错 (K 块)`。

### 2. AI 在同一个文件里反复打转，发现时已经晚了
Agent 有时会陷入“越改越错”的泥潭：对着同一个文件反复读改三四轮、报错却没少；或者某一条测试命令突然往上下文里灌进几万 Token；甚至中途切模型把缓存打穿了。等你察觉不对劲，额度和时间已经烧没了。

**现在怎么干**：状态栏右下角默认只报一行数字：`AGY 5h 62% · 周 40% · 120k`（配额 / 上下文），不弹窗、不抢焦点。上下文到 120k、轮次偏多这类**纯阈值只写进悬停提示，不会把底栏染黄**；只有真的出现**同一文件反复改错**时才变红，并直接告诉你文件名。鼠标停在状态栏上就会在原位向上展开菜单（修错 / 看 Diff / 交接 / 导账单一键可点，不再弹屏幕中间的 QuickPick）；点状态栏本身则直接打开左侧 DSH Bridge 侧栏。

### 3. 切去外部终端省了钱，却丢了 IDE 最好用的体验
很多人为了省额度干脆切到外部终端跑 CLI Agent，但代码改完之后看不到直观的红绿行内 Diff，也没法点一下文件直接跳到报错行，审查起来非常割裂。

**现在怎么干**：左侧 Activity Bar 多出一个 **DSH Bridge** 侧栏，你可以直接在编辑器里查看和管理后台 DSH 会话。回放面板采用清爽阅读视图：顶栏明确标出「只读不计费」与「DSH 后台执行 · 免 Gemini 额度」归属，自动剥离系统信封壳、渲染助手回复 Markdown，并将同轮思考与工具调用折叠为带单轮 Token 增量的摘要条。DSH 改完磁盘上的文件后，一键打开 VS Code / Antigravity 原生的 **Git 红绿 Diff** 逐行审查，在面板里单击即可跳到对应源码行，最后用编辑器顺手微调收尾。

### 4. 对话聊长了既贵又跑偏，想重开怕丢背景，想复盘查不到账
长对话越往后每轮重放的成本越高，准确率反而下降。手动重开新会话得自己重新交代上下文，让小模型总结又容易漏掉关键细节；事后想搞清楚“到底是哪一步把额度烧光的”，面对二进制会话文件也无从查起。

**现在怎么干**：
- **一键换仓快照**：不调用任何模型改写、不做二次摘要，直接从当前会话原文里抽取关键信息生成一份极短的交接快照，并自动把续接口令复制到剪贴板。开一个新会话粘贴进去，几秒就能接着干。
- **导出会话账单**：直接读取本地明文会话日志，生成一份清晰的 Markdown 成本复盘——列出总消耗、缓存命中率，以及最烧 Token 的前 5 步分别是哪次工具调用或哪个文件。

---

## 日常使用节奏

装好之后，你不需要改变自己原本的编码习惯：

1. **平时正常在 IDE 里写代码**：用前台模型（Antigravity）做方案设计、写核心逻辑和审查代码，余光扫一眼右下角状态栏就行（默认绝不弹右下角通知打扰心流）。
2. **遇到一片编译/类型红线**：通常不用动手——自动分流（默认开启）会替你派发；也可以按 `Ctrl+Shift+P` 运行 **`DSH Bridge: 让 DeepSeek 修当前报错`**（或把鼠标移到右下角状态栏，在原位菜单里点「让 DeepSeek 修当前报错」），让后台 DeepSeek 就地修好。状态栏会显示 `DeepSeek 正在分诊/修 N 个报错`；跨多个目录时显示 `DeepSeek 并发分块修 N 个报错 (K 块)`。全程 0 AGY 额度。
3. **审查后台改动**：运行 **`DSH Bridge: 查看 DeepSeek 的代码改动`**，直接在编辑器里看原生红绿差异，有细节顺手改完。
4. **只有当状态栏变红时才需要立刻收口**：那代表同一文件反复改错，把鼠标移到右下角状态栏，在原位菜单里点 **`复制精简交接摘要`**；遇到 DeepSeek 停手升级（`DeepSeek 需你拍板`），先复制《升级摘要》，再决定方案。

---

## 安装指南

> **前置说明**  
> 即使本机暂时没启动 `dsh-agy-bridge`，本扩展的**状态栏监控、本地会话查看、换仓快照、账单导出**依然可以离线独立工作。  
> 如果需要**一键派给后台 DSH 修错**以及在侧栏控制后台会话，请先确保本机已安装并运行 `dsh-agy-bridge`（默认监听 `127.0.0.1:47821`，并自动生成 `~/.dsh/dsh-agy-bridge.json`）。

### 方式一：直接在 IDE 界面安装 `.vsix`（推荐，无需命令行）

在 Windows 上，Antigravity IDE 默认不会把 `code` 或命令行工具写入 `PATH`，直接从界面安装是最省心的做法：

1. 打开 **Antigravity IDE**（或 VS Code），按 `Ctrl+Shift+X` 打开 **Extensions（扩展）** 侧栏；
2. 点击扩展面板右上角的 `...`（Views and More Actions）→ 选择 **Install from VSIX...**；
3. 选中本仓库根目录下的 `dsh-agy-bridge-ide-0.2.2.vsix`，等待右下角提示安装完成即可。

> 小技巧：也可以直接按 `Ctrl+Shift+P` 搜索 **`Extensions: Install from VSIX...`**，或者把 `.vsix` 文件直接拖进 Extensions 侧栏空白处。

### 方式二：通过命令行安装

**Antigravity IDE（Windows）**  
Antigravity IDE 的命令行工具叫 `antigravity-ide`，不是 `code`。如果没有加入系统 `PATH`，可以直接使用默认安装路径执行：

- **PowerShell**：
  ```powershell
  & "$env:LOCALAPPDATA\Programs\Antigravity IDE\_\bin\antigravity-ide.cmd" --install-extension .\dsh-agy-bridge-ide-0.2.2.vsix
  ```
- **Git Bash**：
  ```bash
  "/c/Users/$USERNAME/AppData/Local/Programs/Antigravity IDE/_/bin/antigravity-ide" --install-extension ./dsh-agy-bridge-ide-0.2.2.vsix
  ```

**VS Code**  
如果你用的是 VS Code 且已将 `code` 加入 `PATH`：
```bash
code --install-extension dsh-agy-bridge-ide-0.2.2.vsix
```
（如果提示找不到 `code`，可在 VS Code 内按 `Ctrl+Shift+P` 运行 `Shell Command: Install 'code' command in PATH`，或直接使用上面的方式一。）

### 方式三：从源码自己构建打包

如果你修改了源码，或者想自己重新打包 `.vsix`：

```bash
npm install        # 仅安装构建工具（esbuild、@vscode/vsce）
npm run sync-ui    # 从平级 ../dsh-agy-bridge 同步侧栏界面（可选）
npm run build      # 编译生成 dist/extension.cjs
npm run package    # 生成离线 .vsix 安装包
```

---

## 常用命令与设置

### 命令面板（`Ctrl+Shift+P`）

鼠标停在右下角状态栏上，就会在原位向上展开快捷菜单（修错、交接、导账单、看 Diff 一键可点），不再弹屏幕中间的 QuickPick；点击状态栏本身则直接打开左侧 **DSH Bridge 侧栏**。命令面板里也保留同样的入口，可直接搜索触发：

| 命令 | 做什么用 |
| :--- | :--- |
| `DSH Bridge: 打开快捷菜单` | 命令面板入口：修错、交接、导账单、看 Diff、写规则都在这里；有待拍的升级摘要时置顶提醒（日常直接悬停右下角状态栏即可） |
| `DSH Bridge: 让 DeepSeek 修当前报错` | 刷新当前工作区报错快照并派给后台 DeepSeek：Trivial 直接修，Critical 停手写升级摘要（0 AGY 额度） |
| `DSH Bridge: 复制精简交接摘要（开新对话）` | 无模型改写地生成换仓交接文件，并把续接口令复制到剪贴板（不消耗模型） |
| `DSH Bridge: 导出本次消耗明细` | 生成包含 Top 5 高耗步骤与完整时间线的 Markdown 复盘并打开 |
| `DSH Bridge: 查看 DeepSeek 的代码改动` | 批量打开当前工作区变更文件的原生红绿 Diff（无 Git 时直接打开文件） |
| `DSH Bridge: 写入 DeepSeek 自动分工规则 (.agents/rules)` | 写入四阶分层 + Triage/Escalate 分工规则（若项目已有同名文件则跳过，不覆盖） |

### 设置项（在 Settings 中搜索 `dshBridge`）

所有设置项均支持修改后立即生效，无需重启 IDE：

| 设置项 | 默认值 | 说明 |
| :--- | :---: | :--- |
| `dshBridge.discoveryFile` | `""` | 自定义桥连接配置文件路径；留空时依次读取环境变量 `DSH_AGY_BRIDGE_FILE` 与 `~/.dsh/dsh-agy-bridge.json` |
| `dshBridge.diagnostics.enabled` | `true` | 是否自动将当前工作区的 LSP 错误/警告同步到 `.agents/ide-bridge/diagnostics.json` |
| `dshBridge.diagnostics.debounceMs` | `1200` | 诊断同步的防抖间隔（毫秒，范围 `300`–`5000`） |
| `dshBridge.autoFix.enabled` | `true` | 自动分流：诊断出现新的 Error 且稳定后，自动交给后台 DeepSeek 分诊修复（按错误指纹去重 + 30 秒冷却；桥离线时完全静默跳过）。报错跨多个目录或单目录报错文件 ≥4 个时按文件域自动分块并发（最多 3 块，各块 `ownedFiles` 互不重叠）；Critical 会停手写升级摘要 |
| `dshBridge.radar.enabled` | `true` | 是否开启状态栏的上下文膨胀与重复读写监测 |
| `dshBridge.radar.enableToast` | `false` | 预警升级时是否弹出右下角通知气泡（默认关闭，保持静默） |
| `dshBridge.radar.contextWarnTokens` | `120000` | 上下文 Token 警戒线；超过后只在提示里说明，不会把状态栏染黄 |

---

## 放心使用：文件、隐私与安全

- **不污染 Git 仓库**：诊断清单、换仓快照和导出账单统一放在 `<工作区>/.agents/ide-bridge/`，扩展首次写入时会自动把该目录追加到 `.git/info/exclude`，既不会改动你的 `.gitignore`，也不会让 `git status` 多出一堆未跟踪文件。
- **密钥不进界面**：本机桥接密钥只在扩展宿主进程内存中读取并用于请求鉴权，绝不会暴露给 Webview 页面、Tooltip 或日志。
- **严格限制在本地与当前工作区**：只允许连接本机回环地址（`127.0.0.1` / `::1` / `localhost`）；面板触发的跳转与打开文件操作会校验路径边界，拒绝越界路径、跨盘符路径和 UNC 路径。
- **轻量、合规、零运行时外部依赖**：运行时仅使用 Node.js 内置模块与官方 Extension API，不逆向 `.pb` 二进制文件，不需要开启额外调试端口。

---

## 本地开发与测试

```bash
node --check src/extension.mjs     # 静态语法检查
node --test                        # 运行零依赖离线单元测试
node esbuild.config.mjs --watch    # 开发期增量监听构建
```

## 许可证

MIT License，详见仓库根目录 `LICENSE` 文件。
