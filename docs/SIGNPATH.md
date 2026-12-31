# SignPath 免费代码签名接入（EXE + APK）

目标：由 GitHub Actions 从受信源码构建后，用 SignPath Foundation 证书签名
Windows EXE（Authenticode）与 Android APK，使发布者可验证，并在签名版稳定后
移除下载页的“未签名 / SmartScreen”提示。

## 0. 不能绕过的前提

- **只能签 CI 从源码构建的产物**：SignPath 私钥留在其 HSM，签名请求必须来自
  受信构建系统（GitHub Actions 集成最完整）。本机 `build-exe.sh` / `build-apk.sh`
  打出的包（包括已发布的 `v2.11.9`）**无法事后用 SignPath 补签**，签名版必须是
  接入后由 CI 重新构建的新 tag。
- **开源审核**：MIT、全部源码与构建脚本公开、无商业双授权/专有组件、项目活跃且
  已发布；团队成员（含仓库与 SignPath）需开启 MFA，并划分 Authors / Reviewers /
  Approvers（每个 release 签名请求需 Approver 批准）。
- **SmartScreen 信誉不会立刻满格**：签名解决“未知发布者名称/来源不可验证”，
  新证书仍需积累下载信誉，早期个别机器可能还有提示。
- 条款：<https://signpath.org/terms.html>
- GitHub 集成：<https://docs.signpath.io/trusted-build-systems/github>
- 产物格式：<https://docs.signpath.io/artifact-configuration/reference>

## 1. 仓库侧已完成的自动化

`.github/workflows/shell-build.yml` 已内置**条件签名步骤**：仅当
`vars.SIGNPATH_ENABLED == 'true'` 且对应密钥/变量齐备时，才在 EXE、APK 构建后
上传未签名产物 → 提交 SignPath 签名请求 → 等待完成 → 用签名产物替换 → 再计算
SHA256。未启用时行为与普通 CI 完全一致（产物为未签名 EXE / debug 签名 APK）。

触发方式：

- 手动：Actions → **Build GameHub shells** → Run workflow（测试签名策略）。
- 正式：推送 tag `shell-v<版本>`（release 签名策略，等待 Approver 审批）。

需要在 GitHub 镜像仓 **Settings → Secrets and variables → Actions** 配置：

| 类型 | 名称 | 说明 |
| --- | --- | --- |
| Secret | `SIGNPATH_API_TOKEN` | SignPath API Token；只存 GitHub，不进仓库/聊天/记忆 |
| Variable | `SIGNPATH_ENABLED` | `true` 时开启签名步骤 |
| Variable | `SIGNPATH_ORG_ID` | SignPath Organization ID |
| Variable | `SIGNPATH_PROJECT_SLUG` | 项目 slug，如 `gamehub` |
| Variable | `SIGNPATH_RELEASE_POLICY_SLUG` | release 签名策略 slug（tag 构建） |
| Variable | `SIGNPATH_TEST_POLICY_SLUG` | 测试签名策略 slug（手动构建） |
| Variable | `SIGNPATH_EXE_CONFIG_SLUG` | EXE Artifact Configuration slug |
| Variable | `SIGNPATH_APK_CONFIG_SLUG` | APK Artifact Configuration slug |

## 2. 需要在 SignPath 网页完成的申请

1. 用 GitHub 账号 SSO 登录 <https://signpath.io/>，给 `Summy-hm` 开启 MFA。
2. 创建 Organization（如 `tot130` / `summy-hm`），提交 **SignPath Foundation
   开源免费计划**，可发邮件至 `oss-support@signpath.org`，表单要点：
   - 项目：GameHub；许可证：MIT；
   - 源码：Gitee `https://gitee.com/tot130/oh`（同时给 GitHub 镜像地址）；
   - 下载页：`https://summy-hm.github.io/gamehub-download/`；
   - 简介：自托管游戏库 + 本地 Node 服务的 Windows/Android 壳。
3. 连接 GitHub 仓库为 Trusted Build System（按官方文档授权 SignPath GitHub App）。
4. 创建 Project `gamehub` 与两条 Signing Policy：`test-signing`、`release-signing`；
   在 release 策略里指定 Approver。
5. 创建两个 Artifact Configuration：
   - **EXE**：PE/Authenticode，匹配 `Gamehub_v*.exe`。概念片段（以 SignPath
     编辑器 schema 为准）：
     ```xml
     <artifact-configuration xmlns="http://schemas.signpath.io/ArtifactConfiguration/1.0">
       <pe-file path="Gamehub_v*.exe">
         <authenticode-sign />
       </pe-file>
     </artifact-configuration>
     ```
   - **APK**：使用 Android APK 配置（`<apk-file>` + `<create-apk-signature>`，
     即 APK v2/v3 签名；若启用 v4 旁车 `.idsig`，需按官方说明把 `apk-file`
     嵌套在 ZIP 容器中）。建议直接用后台的 Android 模板，避免手写 schema 差异。
6. 记录上述 org/project/policy/config slug 与 API Token，填入第 1 节。

## 3. GitHub 镜像（已建立）

- 公开镜像：<https://github.com/Summy-hm/oh>，`main` 已与 Gitee 同步，
  Actions 工作流 **Build GameHub shells** 为 active。
- 推送 `.github/workflows/` 需要 `workflow` scope（2026-12-31 已通过设备授权，
  token 仅存本机 `~/.config/gamehub/gh_token`，不写入仓库/记忆/对话）。
- 发版同步：`git push <github-url> main`，签名发版时再推 tag
  `shell-v<版本>`；不要把带 token 的 URL 写进 `.git/config`。
- 工作流仅在手动 `workflow_dispatch` 或推送 `shell-v*` tag 时构建，普通 push
  `main` 不会出包；未配置 `SIGNPATH_ENABLED=true` 时签名步骤自动跳过。

## 4. 发布第一个签名版本

1. 确认 GitHub Actions 在未签名模式下能跑通 EXE/APK 两个 job。
2. 配置第 1 节全部 secrets/vars，`SIGNPATH_ENABLED=true`。
3. 推送 `shell-v2.11.10`（或对应新版本）tag；SignPath release 请求出现后，由
   Approver 在 SignPath 后台批准。
4. CI 产出**签名后**的 APK/EXE、`SHA256SUMS.txt`、`BUILD-INFO.txt`（signing 段会
   标记为 SignPath），并创建 GitHub Release。
5. 用签名产物更新下载页版本、字节数、SHA256 与 Release 链接；验证：
   - Windows：右键 EXE → 属性 → 数字签名，或 `signtool verify /pa`；
   - Android：`apksigner verify --print-certs Gamehub_v*.apk`。

## 5. 下载页提示何时删除

`gamehub-site/index.html` 中“尚未商业签名 / SmartScreen / SignPath 申请中”的说明，
**只能在第 4 步签名 Release 实际发布后删除或改写为“由 SignPath Foundation 签名”**。
在那之前删除会让未签名的 `v2.11.9` 被误标为已验证发布者。签名版上线后，同步更新
下载页、Release notes 与 `BUILD-INFO.txt`，并把旧未签名包标记为历史版本。

## 6. 备选

若 SignPath 审核未通过或周期不可接受：OV 代码签名证书约 \$150–300/年（需主体身份
验证）；Android 固定 release keystore 可独立生成并放入 GitHub Secrets（keystore 与
密码绝不入库），但它只解决 APK 升级签名一致性，不消除 Windows SmartScreen。
