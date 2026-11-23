# 桌面 HTTP 插件兼容补丁

`@tauri-apps/plugin-http` 2.5.9 将 Rust 返回的响应头直接传给 JavaScript `Headers`。部分网关会返回含 Unicode 的头值，例如 `x-new-api-version: v1.6.8（20261112）`；其中全角括号超出 `Headers` 接受的字节字符范围，会使已经成功的 HTTP 请求抛出 `TypeError`。

补丁在构造响应头前，将超出字节字符范围的头值转换为 UTF-8 字节字符串，保留原始字节；正常 ASCII 和 Latin-1 头值保持原样。转换后的响应头同时用于原响应及 `clone()`，不修改正文流、请求头、代理或证书校验。

## 安装与验证

项目使用 `patch-package`，执行 `npm install` 或 `npm ci` 后会自动应用补丁。补丁应用失败时安装会报错，避免带着未修复的依赖继续构建。手动重试可执行 `npm run postinstall`。

回归测试使用真实插件和 Tauri 调用封装，仅模拟最终的桌面 IPC 响应：

```bash
npx vitest run src/lib/tauri-http-headers.integration.test.ts src/lib/tauri-fetch.test.ts src/lib/llm-client.test.ts
```

测试覆盖 ESM 和 CommonJS 入口，以及 Unicode 头值、正常头值、流式正文、响应克隆和 HTTP 鉴权错误。

## 升级维护

升级 HTTP 插件时，先检查上游是否已修复相同问题。若已修复，删除该补丁并保留回归测试；若尚未修复，按新版本重新生成补丁，确认上述测试通过。不要直接跳过补丁错误。源码修改需要重新构建桌面客户端才会在已安装的应用中生效。
