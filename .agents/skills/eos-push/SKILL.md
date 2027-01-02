---
name: eos-push
description: EOS 推送流程（唯一推送执行技能）。当用户说「推送」「push」「推一下」「提交并推送」时按本技能执行：先确认分支与待推送提交，再在本地复现 CI（前端 lint/build/test、后端 Release 构建与离线测试、ci.yml 里的全部静态门禁、待推送提交的提交信息）并确保全绿，普通推送后用 gh 等待本次提交的 GitHub Actions CI 绿灯。发布打标签走 eos-release。
---

# EOS 推送一个分支

> 本技能只处理**普通分支推送**；打版本标签、推送标签与 GitHub Release 走唯一发布技能 [`eos-release`](../eos-release/SKILL.md)。
> 推送是远端可见动作：仅用户**本次**明确要求时执行，不能因为刚提交过或上次推过就自动推。
> 权威 CI 配置见 [`.github/workflows/ci.yml`](../../../.github/workflows/ci.yml)。

## 铁律

1. **推送前本地 CI 必须全绿**：每次推送前都重新跑，不得以「刚才跑过」「只改文档」「只改测试」跳过。
   CI 等价检查 = 前端 `npm run lint` / `npm run build` / `npm test` + 后端
   `dotnet build EOS.slnx -c Release` 与离线测试 + `ci.yml` 里的全部静态门禁 +
   本次待推送提交的提交信息检查。任一失败就停在本地，修好、提交（另走 `eos-commit`）后重来。
2. **推送后远端 CI 也必须绿**：`git push` 成功不等于完成。必须用 `gh` 等到对应提交的
   GitHub Actions `CI` workflow 结束且结论为 `success`；失败、超时或查不到运行记录都必须如实报告，
   不得宣称推送完成或绿灯。
3. **只推当前分支、只做快进推送**：不做 `--force` / `--force-with-lease`，不删除远端分支；
   远端有本地没有的提交（non-fast-forward）立即停止，先向用户报告，不要擅自变基、合并或强推。
4. **不改写历史、不代提交**：推送技能不执行 `commit`、`amend`、`rebase`、`cherry-pick`，也不改标签；
   需要提交或改写走 `eos-commit`（且每次都要重新取得用户授权）。
5. **不碰他人改动**：工作区里未提交的改动（包括并行 Agent 的改动）不暂存、不提交、不修改；
   推送内容只是当前分支已有的已提交历史。推送前必须列出并核对 `git log` 的待推送提交范围。
6. **不改库、不重启服务**：本技能不发数据库写入、不启动/停止 `EOS.API` 或前端长驻服务。

## 执行流程

### 1. 盘点分支、远端与待推送提交

```powershell
git status --short
git branch --show-current
git fetch origin
git rev-list --left-right --count origin/main...HEAD   # 左=远端新提交，右=本地待推送
git log --oneline --decorate origin/main..HEAD
gh auth status
```

判断：

- **游离 HEAD / 无当前分支**：停止，先请用户确认分支。
- **远端有新提交**（左侧计数 > 0）：停止并报告；不要 `--force`，也不要自动 `rebase`/`merge`。
- **本地无待推送提交**（右侧计数 = 0）：报告「没有待推送提交」并结束，不必推送。
- **工作区有未提交改动**：只警告并原样保留；不要把它们带入推送（推送不包含未提交文件）。
- **`gh` 未安装或未登录**：推送后无法核验远端 CI，停止并请用户先 `gh auth login`。
- 若用户说的是某个分支/远端而非当前分支，以用户指定为准；没有明确说明就只推当前分支到 `origin`。

### 2. 推送前检查（必须全绿）

优先用推送守卫脚本一次完成「提交范围 → 提交信息 → 本地 CI」检查（不推送）：

```powershell
pwsh .agents/skills/eos-push/scripts/push-guard.ps1 -DryRun
```

`-DryRun` 会依次执行：

1. 提交信息门禁（只查本次待推送区间，例如 `origin/main..HEAD`）：
   `pwsh scripts/check-commit-msg.ps1 -Range <范围>`
   —— GitHub CI 只在 PR 上跑提交信息检查，直接 push main 时这条由本技能补上。
2. 本地复现 CI：`pwsh .agents/skills/eos-push/scripts/pre-push-ci.ps1`，内容与 `ci.yml` 三个 job 对齐：
   - **gates**：自动从 `.github/workflows/ci.yml` 读取全部 `run: ./scripts/...` 静态门禁并逐个执行；
   - **web**：在 `EOS.Web` 执行 `npm run lint`、`npm run build`、`npm test`
     （`node_modules` 不存在时先 `npm ci`；依赖文件有变更时请先手动 `npm ci`）；
   - **api**：根目录 `dotnet build EOS.slnx -c Release`，
     再执行 `dotnet test EOS.API.Tests\EOS.API.Tests.csproj -c Release --no-build --filter "Category!=Integration&Category!=Tool"`。

失败时：按脚本打印的日志尾部修复；需要新提交则走 `eos-commit`（重新取得用户授权），然后回到第 1 步。
**禁止**用跳过测试/跳过门禁/改过滤表达式的方式过检查。若因运行中的 `EOS.API` 锁住构建产物导致
`MSB3027`/`MSB3021`，不要跳过构建：按构建错误提示释放占用或改用独立输出目录，并如实说明。

单独复跑某类检查时：

```powershell
# 静态门禁（与 ci.yml 同源，逐个跑）
pwsh scripts/check-di-registrations.ps1   # 其余脚本见 .github/workflows/ci.yml gates job

# 前端
cd EOS.Web
npm run lint
npm run build
npm test

# 后端（从仓库根；指定 csproj）
dotnet build EOS.slnx -c Release
dotnet test EOS.API.Tests\EOS.API.Tests.csproj -c Release --no-build --filter "Category!=Integration&Category!=Tool"
```

> 不需要为普通推送跑真库回归或 E2E：CI 本身不连库；需要连库/真机验收时另走
> `scripts/regression.ps1`（前置：本机服务与库在线）。

### 3. 推送并等待远端 CI 绿灯

检查全绿后执行：

```powershell
pwsh .agents/skills/eos-push/scripts/push-guard.ps1
```

脚本会（在重新校验提交信息与本地 CI 全绿后）：

1. 普通 `git push --set-upstream origin <当前分支>`（含瞬时网络失败有限重试）；
2. 用 `git ls-remote` 核对远端分支指向就是本地 `HEAD`；
3. 用 `gh run list --workflow CI --commit <HEAD>` 找到本次提交的 CI run，轮询到 completed，
   仅当 `conclusion == success` 才退出 0 并打印 run URL。

如果远端 CI 红灯：

- 报告失败 run URL、失败结论与查看日志命令：
  `gh run view <run-id> --log-failed`；
- **不要** force push 或 amend 已推送提交；修复必须形成新提交（`eos-commit` 后再次走本技能）；
- 修复与再次推送都要按当前轮次重新获得用户授权。

如果超时仍未见 run 或 CI 未完成：报告实际状态（未完成/无记录）与 run URL（若有），不得当作通过。

### 4. 收尾核对与汇报

- `git ls-remote --heads origin <当前分支>` 等于本地 `git rev-parse HEAD`；
- `gh run view <run-id> --json status,conclusion,url` 为 `status=completed`、`conclusion=success`；
- `git status --short` 与推送前相比没有变化（未提交的他人改动仍原样在那里）；
- 向用户汇报：分支、推送的提交范围（短哈希 + 标题）、本地检查结果、远端 CI run URL 与结论；
  若有未提交/未推送的遗留项，单独列出，不混入推送结论。

## 常见问题与处理

| 现象 | 处理 |
|---|---|
| `git push` 被拒（non-fast-forward / fetch first） | 远端有新提交；停止并报告，先请用户决定如何同步，禁止强推 |
| `gh run list` 一直查不到本次提交的 run | 可能分支不是 `main` 且未关联 PR（`ci.yml` 只在 push main 与 pull_request 触发）；到超时后如实报告 |
| `gh auth status` 失败或 token 过期 | 不推送；请用户先 `gh auth login`，否则无法核验 CI 绿灯 |
| 工作区有并行 Agent 的未提交改动 | 不触碰、不暂存；推送只推已提交历史，汇报时注明仍有未提交改动 |
| 推送网络瞬断（EOF / SSL / connection closed） | 脚本会有限重试；仍失败则停止，保留本地提交，不要改用强制参数 |
| 用户要发版/打标签/建 Release | 不走本技能，改用 [`eos-release`](../eos-release/SKILL.md) |

## 辅助脚本

- `.agents/skills/eos-push/scripts/push-guard.ps1`
  - `-DryRun`：只做待推送范围、提交信息、本地 CI 检查，不推送；
  - 无参数：检查全绿 → 普通推送 → 等待远端 CI 绿灯（任一失败退出 1）。
- `.agents/skills/eos-push/scripts/pre-push-ci.ps1`
  - 单独运行本地 CI 等价检查（gates + web + api），日志落到系统临时目录 `eos-push-ci/`。
