# code-audit CLI UX 评审（2026-12-01）

> 范围：`src/cli.ts`、`src/runner.ts`、`src/report.ts`、`src/sarif.ts` 的命令行输出与报告交付。
> 方法：`ui-ux-pro-max`（反馈/错误/导航）、`redesign-existing-projects`（内容真实性与状态）。
> 边界：code-audit 无图形界面；本次评审对象为 CLI 的可发现性、进度反馈、错误可恢复性与机器可读性。未执行真实审计配置。

## 结论

code-audit 的 CLI 基础是健康的：有 `--help`、明确的退出码（0/1/2）、逐项 `[status] id (ms)`、汇总 `passed/total`、`required/optional failures`、`overall` 与报告路径；错误区分 `config error` 与普通 `error`。主要体验缺口是**长检查无进度、无机器可读输出、错误只有一行且细节藏在报告里**。它不需要视觉设计，需补齐“运行中可见、失败可定位、结果可集成”。

## 发现

| 编号 | 优先级 | 问题 | 证据 | 影响 | 建议 | 验收 |
|---|---|---|---|---|---|---|
| CA-01 | P2 | 长时间检查没有进度/当前项提示 | `src/cli.ts` 在 `runAudit` 完成后才逐项打印；`runner.ts` 执行期间无 stdout 进度 | 大型仓库多检查时终端长时间空白，用户以为卡死；CI 日志无法判断当前检查 | 增加 `--progress`：每个检查开始打印 `[running] id`，结束覆盖/追加；默认保持简洁 | 任一检查 >2s 时能看到当前项；结束后汇总不重复 |
| CA-02 | P2 | 无 `--json`/`--quiet`，不利于 CI 集成 | 输出为人类可读多行文本；`report.json` 落盘但 stdout 无 JSON | 上层流水线需解析文本或读文件；无法只取退出码静默运行 | 增加 `--json`（stdout 只输出 report 摘要）与 `--quiet`（仅错误/汇总）；保留现有默认 | `--json` 可被 `jq` 解析；`--quiet` 无逐项噪声 |
| CA-03 | P2 | 失败检查只显示一行 `error`，缺少定位提示 | `src/cli.ts` `check.error` 直接拼接；未提示 `report.json` 中的完整证据/日志路径 | 用户看到失败但不知道去哪看 stderr、证据文件 | 失败行追加 `evidence: <path>` 或汇总后打印“查看 report.json#checks[id]”；提供 `--verbose` 展开 | 每个失败检查都有可点击/可复制的证据路径 |
| CA-04 | P2 | `--profile` 无列表/校验命令 | `--help` 只说“run only checks in named profile”；无 `list-profiles`；未知 profile 由 config 层报错 | 用户需打开 `audit.config.json` 才知道有哪些 profile | 增加 `--list-profiles` 或 `--help` 中提示 profile 来源；未知 profile 错误列出可用值 | 不打开配置文件也能发现 profile 名称 |
| CA-05 | P2 | 无配置初始化/校验命令 | 用户需手写 `audit.config.json`；仅有运行时 `ConfigError` | 首次使用门槛高；配置错误要跑一次才暴露 | 增加 `code-audit init` 生成最小配置；`code-audit validate` 只校验不执行 | 新仓库 1 条命令生成可运行配置；validate 退出码 0/2 |
| CA-06 | P2 | 输出无颜色/无 TTY 感知 | 纯 `process.stdout.write`；无 `chalk`/ANSI；成功失败仅靠文字 | 长日志中失败项不醒目；CI 与本地体验相同但可读性一般 | 仅在 TTY 下用 ANSI 着色（绿/黄/红）；`NO_COLOR` 尊重；非 TTY 纯文本 | 本地失败项醒目；管道输出无 ANSI 转义 |

## 正面证据

- `HELP` 常量完整列出选项、默认值、退出码；`--help/-h` 正常退出 0。
- `parseArgs` 对缺值、未知参数报错；`ConfigError` 与普通错误分开输出。
- 逐检查输出包含状态、ID、耗时、错误；汇总包含 required/optional 失败数。
- 报告写入 `report.json`，并提供 SARIF 生成能力，利于 CI/代码扫描集成。
- 退出码语义清晰：0 全通过、1 有 required 失败、2 参数/配置错误。

## 建议实施顺序

1. **CA-01 进度**：长任务体验最直接。
2. **CA-02 JSON/quiet**：CI 集成优先。
3. **CA-03 证据定位**：失败恢复。
4. **CA-04–CA-06**：profile 发现、init/validate、颜色。

## 待确认

- code-audit 的主要消费者是本地开发者还是 CI？若 CI 为主，CA-02 应升为 P1；若本地为主，CA-01/CA-03 优先。
- 是否允许引入 ANSI 着色依赖？当前零依赖风格明显，建议手写 ANSI 或仅在 TTY 输出，不新增运行时依赖。

## 修复记录（2026-12-02）

状态：CA-01～CA-06 全部完成，保持原有默认输出与退出码（0/1/2）不变。

| 编号 | 状态 | 实现 | 验收证据 |
|---|---|---|---|
| CA-01 | 完成 | `runAudit` 增加 `onCheckStart/onCheckEnd` 回调；CLI `--progress` 在 stderr 输出 `[running] id (i/n)` 与 `[done] id status ms`，默认仍只在结束后打印 | 临时仓库 3 检查实测：`slow` 检查 1.2s 前先输出 `[running] slow (2/3)`，再输出 `[done]` |
| CA-02 | 完成 | `--json` 输出 `{generatedAt,repoPath,profile,git,overall,summary,checks,reportPath}`；`--quiet` 抑制元数据与通过项，只保留失败项和汇总 | JSON 可被 Python `json.load` 解析；quiet 输出无 `[passed]` 行；退出码不变 |
| CA-03 | 完成 | 每个失败项追加 `evidence: <outDir>/<stderrPath>`；`--verbose` 追加 stderr 最后 20 行 | 失败检查输出证据路径，`--verbose` 显示 `boom evidence` |
| CA-04 | 完成 | 新增 `--list-profiles` 输出 profile 与检查 ID；未知 profile 错误列出 `available: ...` | `--list-profiles` 输出 `fast: ok`、`full: ok, slow, fail`；`missing` 退出 2 并列出可用 profile |
| CA-05 | 完成 | 新增 `code-audit init` 与 `code-audit validate`；init 优先从 `package.json` 的 `typecheck/build/test/lint` 生成检查，缺失时生成非必需 `git status --short`；不覆盖已有配置 | 空仓库 init 生成配置、validate 退出 0；二次 init 退出 2 且不覆盖 |
| CA-06 | 完成 | 仅当 stdout 为 TTY 且未设置 `NO_COLOR` 时对 status/overall 着色；管道与 CI 保持纯文本 | PTY 输出含 ANSI；`--quiet` 管道输出 ANSI 计数 0 |

验证命令与结果：

- `npm run typecheck`：通过。
- `npm run build`：通过。
- `npm test`：21 个测试全部通过（含进度回调、profile 错误 listing 与实时输出用例）。
- `node dist/cli.js --help`：退出 0；`--version` 正常。
- 临时仓库：`--json --progress`、`--quiet`、`--verbose`、`init`、`validate`、`--list-profiles` 均实测通过。

保留项已关闭：`--progress` 现在除检查级 `[running]/[done]` 外，还会实时转发子进程 stdout/stderr 的完整行，每检查最多 200 行；超出后提示证据日志位置。`runner.ts` 的 `onCheckOutput` 按行回调，证据文件仍完整保留；`--json` 的 stdout 不受影响。

验证：`npm run typecheck` 通过；`npm test` 3 文件 21 测试通过；临时仓库 `--progress` 实测输出 `[live] alpha`、`[live] beta` 后才出现 `[done]`。
