# CI 工作流补丁（待应用）

`ci-workflow.patch` 是对 `.github/workflows/ci.yml` 的四处改动：

1. `php-version: '8.2'` → `'8.4'`（与安装器硬门槛 / 运行环境一致）
2. 新增 `Model fillable audit` 步骤（`scripts/harness/model_fillable_audit.js`）
3. 新增 `Contract tests` 步骤（`tests/contract/run_all.js`，28 套）
4. `dependency-audit` 从 echo 占位改为真实的 `deps_check.js` 台账漂移门禁

## 为什么是补丁而不是直接提交

GitHub 拒绝任何**缺少 `workflow` scope** 的 Personal Access Token 更新
`.github/workflows/*`：

```
! [remote rejected] main -> main (refusing to allow a Personal Access Token to
  create or update workflow `.github/workflows/ci.yml` without `workflow` scope)
```

当前推送凭据只有 `repo` 权限，所以本次修复的其余部分已正常提交，只有这个文件被拆出来。

## 应用方式（任选其一）

**A. 给 token 补 scope 后本地应用**

1. GitHub → Settings → Developer settings → Tokens，给 token 勾上 `workflow`。
2. 在仓库根执行：

```bash
git apply docs/ci/ci-workflow.patch
git add .github/workflows/ci.yml
git commit -m "ci: 接入契约测试与依赖台账门禁，PHP 对齐 8.4"
git push origin main
```

**B. 直接在 GitHub 网页改**

打开 `.github/workflows/ci.yml`，按 `ci-workflow.patch` 的 4 处改动手工编辑并提交。

## 应用后的预期效果

- PR / push 到 main 会跑：`php -l`（8.4）、AST 语法、未定义变量、fillable 一致性、
  跨文件引用、28 套契约测试、SDK 版本台账。
- 任何一项失败即 CI 变红。当前本地全部通过（见 `docs/audit/2026-11-29-deep-audit.md` 第 8 节）。
