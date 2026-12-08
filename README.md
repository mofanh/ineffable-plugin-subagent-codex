# Ineffable Codex 子智能体插件

把当前会话中的编码任务委派给所选 Sandbox 上的原生 Codex，并将最终答案返回给主 Agent。每次委派使用独立的临时线程。Codex 可以读写工作目录、运行本地测试，并按调用参数写入附加目录。

## 安装与使用

1. 更新到支持委派协议 2 的 Ineffable Gateway 和 Sandbox daemon。
2. 在目标 Unix Sandbox 的执行账号下准备 Node.js 22 或以上版本，以及已登录并配置可用模型的 Codex CLI。本版用 Codex CLI 0.173.0 验证。
3. 打开 Ineffable 的「插件 → 添加插件」，粘贴 `https://github.com/mofanh/ineffable-plugin-subagent-codex/releases/tag/v1.1.0`，检查版本后选择在线的 Sandbox 并安装启用。
4. 在会话中选择同一个 Sandbox，委派修改项目和运行测试。任务沿用会话的工具审批设置，可从会话活动中查看结果。

`cwd` 是 Sandbox 机器上可读写的工作目录。`writable_roots` 可追加本次需要的绝对目录。主 Agent 调整目录时，发起一次新的调用。

```json
{
  "prompt": "修复接口校验，更新共享夹具，并运行相关测试。",
  "cwd": "/work/backend",
  "writable_roots": ["/work/test-fixtures"]
}
```

Codex 使用本次沙箱策略执行命令，每次任务有独立的临时目录。命令的网络访问关闭，宿主文件权限和原生沙箱的保护路径同时生效。插件可在安装列表启停，停用后停止接收新任务，已开始的任务继续结算。

Codex 优先使用 Sandbox daemon 提供的代理变量。macOS 上，插件默认读取系统手动配置的 HTTP 和 HTTPS 代理，并为回环地址以及指定的域名、IP 和网段保留直连。

## 开发与打包

```sh
node --test runner.test.cjs
node package.cjs /tmp/ineffable-plugin-releases 1.1.0
```

推送版本标签会触发 GitHub Actions，测试并上传 `ineffable-plugin.json` 和 `ineffable-plugin-runner`。若待发布的已有标签缺少构建，可推送同名发布分支，例如 `git push origin HEAD:refs/heads/release/v1.0.2`。工作流使用标签对应的源码。也可将本地 `subagent-codex-1.1.0/release/` 中的两个文件原样上传到对应版本。安装器使用清单中的 SHA-256 校验运行文件。

在 Sandbox 的执行账号下运行 `node runner.cjs --diagnose` 可检查原生 Codex 的登录类型和可用模型。部署者需要手动登记时，可使用打包目录里的 `gateway/` 和 `sandbox/` 文件。
