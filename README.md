# Antigravity Keepalive for Windows

给 Google Antigravity 的 Cloud Code 模型请求增加 HTTP/2 空闲心跳。等待响应时，若连接连续 35 秒没有收到响应数据，中继会在同一条 HTTP/2 连接上发送 PING。这适合排查长任务中的 `stream reading error: unexpected EOF`。

## 启动

需要 Windows、[Node.js 24](https://nodejs.org/)、安装在默认用户目录的 Google Antigravity，以及正在运行的 v2rayN。v2rayN 的本地 HTTP 或混合代理需监听 `127.0.0.1:10808`。

1. 把仓库文件下载至同一个文件夹。
2. 完全退出 Antigravity。
3. 双击 `Start-Antigravity-Keepalive.cmd`。使用期间保持启动窗口打开。

要停用中继，退出 Antigravity 后从原有快捷方式启动即可。

## 检查连接

在仓库目录打开终端并运行以下命令。

```powershell
node .\relay.mjs check
```

这个检查发送一条不带登录信息的请求。Google 返回 HTTP 401 并确认 HTTP/2 PING，说明 v2rayN 隧道、TLS 证书校验和 HTTP/2 已连通。启动窗口显示 `Google HTTP/2 PING acknowledged.` 时，表示 Google 确认了运行中的心跳。

## 数据流与隐私

```text
Antigravity → 本机临时端口 → v2rayN → Google Cloud Code
```

- 中继只监听 `127.0.0.1`，每次启动生成随机端口和访问路径。上游固定为 `daily-cloudcode-pa.googleapis.com`，经 v2rayN 的 HTTP CONNECT 建立受证书验证的 TLS 连接。
- Antigravity 发送的请求正文和登录令牌在本机中继的内存中转发给 Google。中继通过标准输出记录 HTTP 状态码和心跳确认，令牌、请求正文和响应正文均不写入日志。请把运行环境和应用自身的诊断日志视为本机私有数据。
- `CLOUD_CODE_URL`、`HTTP_PROXY` 和 `HTTPS_PROXY` 通过启动进程的环境传递。证书校验使用 Node.js 的信任设置。

## 适用范围

已在 Windows 上使用 Antigravity 2.38.0 完成一次较长的 SVG／HTML 生成。模拟 SSE 响应的空闲间隔时，同一连接收到 PING 确认，随后继续交付响应。该机制可能缓解连接空闲超时。模型限流、服务器主动终止响应和独立的应用层超时需要各自排查。Antigravity 更新后若改变 Cloud Code 启动参数，应重新验证。
