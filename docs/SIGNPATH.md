# SignPath 免费代码签名接入指南（EXE SmartScreen）

目标：给 CI 构建出的 `Gamehub_v<版本>.exe` 做 Authenticode 签名，使 Windows 显示已验证的发布者名称。注意：**即使签名成功，新应用在积累足够下载信誉前，SmartScreen 仍可能提示**；签名解决的是“未知发布者/无发布者名称”和来源不可验证问题，不是立刻零警告。

SignPath Foundation 为符合条件的开源项目提供免费签名，但有审核条件，且**只能签由受信 CI 从项目源码构建的产物**，不能签本地手工打包的 EXE。

## 一、申请条件（本项目当前状态）

| 条件 | 状态 |
| --- | --- |
| 使用 OSI 认可的开源协议（无商业双授权） | 已满足：根目录 `LICENSE` 为 MIT |
| 源码公开、可访问 | 已满足：Gitee `tot130/oh`，壳源码在 `shell/`；建议同时镜像到 GitHub 供 Actions 构建 |
| 项目处于活跃维护、已发布 | 已满足：已有 GitHub Release 与下载页 |
| 只签自己源码构建的产物 | 需由本仓 CI 构建，第三方 Node 运行时作为系统库不冒充本项目签名 |
| 有自动化/受信构建系统 | 已提供 `.github/workflows/shell-build.yml`（GitHub Actions） |

> SignPath 条款：https://signpath.org/terms.html
> GitHub Actions 集成文档：https://docs.signpath.io/trusted-build-systems/github

## 二、需要你在网页上完成的部分（涉及账号与审核）

1. 准备一个 GitHub 账号（当前发布账号为 `Summy-hm`），开启两步验证（MFA）。
2. 打开 https://signpath.io/ 注册/登录（建议用 GitHub SSO），创建组织（Organization），例如 `tot130` 或 `summy-hm`。
3. 申请 **SignPath Foundation / 开源项目免费计划**，按表单填写：
   - 项目名：`GameHub`
   - 源码地址：`https://gitee.com/tot130/oh`（若已建 GitHub 镜像，一并填写）
   - 下载/发布页：GitHub Release 或 `https://summy-hm.github.io/gamehub-download/`
   - 许可证：MIT
   - 简介：自托管的游戏库/上传与本地运行平台，提供 Windows 与 Android 壳。
4. 在 SignPath 中连接 GitHub 仓库作为 **Trusted Build System**，并创建：
   - 一个 **Project**（slug 例如 `gamehub`）；
   - 一个 Release 签名策略（signing policy，slug 例如 `release`）；
   - 一个 **Artifact Configuration**：对 PE 文件做 Authenticode 签名（匹配 `Gamehub_v*.exe`）。APK 签名是另一套体系，可后续单独配置，先不纳入。
5. 审核通过后，在 SignPath 后台拿到：
   - Organization ID
   - Project slug
   - Signing policy slug
   - API Token（只在 GitHub Secrets 配置，不要发给我、不要写进仓库）

## 三、配置到 GitHub Actions

在 GitHub 镜像仓的 **Settings → Secrets and variables → Actions**：

- Secrets：
  - `SIGNPATH_API_TOKEN`：SignPath 颁发的 API Token。
- Variables（非机密）：
  - `SIGNPATH_ORG_ID`
  - `SIGNPATH_PROJECT_SLUG`
  - `SIGNPATH_POLICY_SLUG`
  - `SIGNPATH_ENABLED` 设为 `true`

随后把 `.github/workflows/shell-build.yml` 中 “SignPath 接入位置” 的注释段替换为正式步骤（SignPath action 需要先 `upload-artifact`，再提交签名请求，最后使用签名后的目录计算哈希与发布）。审核通过、参数齐备后，我可以直接把这段 workflow 改好并推送给你。

官方 action 形态（参数以 SignPath 后台为准）：

```yaml
- name: 上传未签名 EXE 供签名
  id: upload-unsigned
  uses: actions/upload-artifact@v4
  with:
    name: gamehub-exe-unsigned
    path: out/Gamehub_v*.exe

- name: 提交 SignPath 签名请求
  uses: signpath/github-action-submit-signing-request@v3
  with:
    api-token: ${{ secrets.SIGNPATH_API_TOKEN }}
    organization-id: ${{ vars.SIGNPATH_ORG_ID }}
    project-slug: ${{ vars.SIGNPATH_PROJECT_SLUG }}
    signing-policy-slug: ${{ vars.SIGNPATH_POLICY_SLUG }}
    github-artifact-id: ${{ steps.upload-unsigned.outputs.artifact-id }}
    wait-for-completion: true
    output-artifact-directory: signed/

- name: 用签名产物替换并重新计算哈希
  run: |
    cp signed/Gamehub_v*.exe out/
    (cd out && sha256sum Gamehub_v*.exe > SHA256SUMS.txt)
```

## 四、注意事项

- SignPath 只对 **CI 构建**负责；本地 `build-exe.sh` 产出的 EXE 不会被签名，也不应把本地 EXE 上传到正式 Release 冒充签名版。
- 签名证书主体名称由 SignPath Foundation/证书决定，不一定是 `tot130`；审核时可确认显示的 Publisher。
- 签名后 EXE 字节会变化，`SHA256SUMS.txt` 必须在签名完成后重新生成（CI 已在 release 汇总阶段处理；接入签名时注意顺序）。
- Android APK 若要消除“debug 签名”警告并支持稳定升级，需要生成固定 release keystore 并放到 GitHub Actions Secrets；keystore 与密码绝不入库。这是独立于 EXE 签名的后续事项。
- 若 SignPath 审核未通过（例如要求更完整的项目文档或 CI 记录），可退回备选：OV 代码签名证书（约 \$150–300/年，需身份验证）。
