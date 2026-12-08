# Ineffable Codex 子智能体插件

把当前会话中的一项任务委派给所选 Sandbox 上的原生 Codex，并将回答返回给主 Agent。每次委派使用独立的临时线程，通过 `subagent_codex` 接收任务和工作目录，以 `workspace-write` 模式执行，可以修改指定工作目录中的项目文件、运行测试。没有额外授予可写目录，不为 Codex 的沙箱命令开启网络权限，也不自动批准越权请求。权限仍受 Codex 沙箱及宿主执行环境约束；`cwd` 应指向具体项目，勿选主目录或多个项目的共同父目录。升级后，即使委派内容只是检查，该工具仍具备工作区写权限。

## 安装与使用

1. 更新到支持链接安装插件的 Ineffable Gateway 和 Sandbox daemon。
2. 在目标 Unix Sandbox 的执行账号下准备 Node.js 22 或以上版本，并确保 `codex` 在 `PATH` 中、已登录且有可用模型。
3. 打开 Ineffable 的「插件 → 添加插件」，粘贴 `https://github.com/mofanh/ineffable-plugin-subagent-codex`，检查版本，选择在线的 Sandbox 并安装启用。[查看发布版本](https://github.com/mofanh/ineffable-plugin-subagent-codex/releases)
4. 在会话中选择同一个 Sandbox，例如发送「请让 Codex 检查当前项目的目录结构并做简短总结」。任务遵循会话的工具审批设置，可从会话活动中查看结果。

仓库链接安装最新正式版。需要固定版本时，粘贴对应的 Release 页面链接。插件可在安装列表启停，停用后停止接收新任务，已开始的任务继续结算。

Codex 优先使用 Sandbox daemon 提供的代理变量。macOS 上，插件默认读取系统手动配置的 HTTP 和 HTTPS 代理，并为回环地址以及指定的域名、IP 和网段保留直连。

## 开发与打包

```sh
node --test runner.test.cjs
node package.cjs /tmp/ineffable-plugin-releases 1.0.2
```

推送 `v1.0.2` 这样的版本标签会触发 GitHub Actions：先跑测试并打包，再将 `ineffable-plugin.json` 和 `ineffable-plugin-runner` 上传为同名 Release 的附件。若已有标签未触发构建，可将默认分支上的工作流推送到同名发布分支（例如 `git push origin HEAD:refs/heads/release/v1.0.2`）；打包仍使用已有标签对应的源码，不移动标签。手动发布时，也可将本地 `subagent-codex-1.0.2/release/` 中的两个文件原样上传。安装器使用清单中的 SHA-256 校验运行文件。

在 Sandbox 的执行账号下运行 `node runner.cjs --diagnose` 可检查原生 Codex 的登录类型和可用模型。部署者需要手动登记时，可使用打包目录里的 `gateway/` 和 `sandbox/` 文件。
