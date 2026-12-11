# 自有服务器内容安全服务

## 范围与决策

目标服务器为 `43.142.253.7`，Ubuntu 22.04、2 核、2 GB。审核业务运行在本机 Node.js 24 容器中，SQLite 保存任务、会话与额度；临时 JPEG 保存在服务器私有目录。运行时只调用微信官方 HTTPS API，不需要云函数、CloudBase 数据库、云存储或云托管服务。

复用既有 `service.js` 中的审核状态机、额度事务、回执暂存和失败关闭规则。新增 SQLite 存储适配器和本地文件适配器，避免重写已经验证的通过/拒绝判定。单节点与本机持久盘适合当前服务器；未引入 MySQL、Redis、队列或第三方 npm 运行依赖。SQLite 事务使用 WAL 和 FULL 同步，查询不能读取未提交的通过状态。

小程序默认配置为 `backend: 'server'`，`apiBaseUrl` 已设置为 `https://von1205.site`。审核服务未就绪时阻断处理。旧云分支仅保留作历史兼容，生产配置不再填写旧环境 ID。

## 接口契约

正式接口均需要 HTTPS。Nginx 覆盖代理协议头，Node 端口只绑定宿主机回环地址；外部不能靠伪造协议头使用明文上传。

| 方法与路径 | 输入 | 结果与权限 |
| --- | --- | --- |
| `POST /content-safety/v1/sessions` | JSON `code`，来自 `wx.login` | 微信 `code2Session` 验证成功后签发随机会话 Token，不返回 OpenID 或 session_key |
| `POST /content-safety/v1/tasks` | JSON `{}`，Bearer Token | 创建自己的图片审核任务，返回 `taskId` 和上传描述 |
| `POST /content-safety/v1/tasks/:taskId/file` | `wx.uploadFile`，单个 `file` 字段 | 私有 JPEG，最多 8 MiB；文件 ID 在收取数据前登记，防止退出后遗留文件 |
| `POST /content-safety/v1/tasks/:taskId/submissions` | JSON `fileID` | 提交微信 `media_check_async`，受全局调度保护 |
| `GET /content-safety/v1/tasks/:taskId` | Bearer Token | 查询自己的任务，只有真实回调可变成 `pass` |
| `DELETE /content-safety/v1/tasks/:taskId` | JSON，允许携带 `fileID` | 取消自己的任务并清理临时文件 |
| `POST /content-safety/v1/text-checks` | JSON `text`，Bearer Token | 微信 `msg_sec_check` v2，保留既有 100 字水印限制 |
| `GET /content-safety/media/:taskId.jpg` | 短期 HMAC 签名与到期时间 | 供微信下载审核样本；禁止目录浏览、任意路径与无签名读取 |
| `GET/POST /content-safety/callback` | 微信签名 GET / 加密 JSON POST | 校验签名、解密与 AppID，回执持久化完成后确认；允许平台支持的 HTTP 80 回调 |
| `GET /healthz`、`GET /readyz` | 无 | 分别报告进程状态与正式接口配置是否就绪，不返回任何密钥 |

响应沿用 `status`、`code`、`message`、`taskId`；登录和上传返回 `ready`，它们不代表图片获审核通过。身份错误为 `401`，其他用户的任务返回 `404`，限流/额度为 `429`。`review`、`risky`、未知结论、超时和服务错误均阻断。

会话有效期 90 分钟，只在小程序内存缓存；服务器仅持久化 Token 的 SHA256。微信访问凭据统一通过 `stable_token` 获取并缓存，正常请求不强制刷新。仅对微信明确返回的过期 Token 错误重试一次，不对未知网络超时重复提交审核。

## 持久化与资源限制

- `/etc/lightpic/standalone.env`：root 所有、权限 `600`，包含 AppSecret、回调签名密钥、AES 密钥与下载签名密钥。重新部署保留这些值。
- `/var/lib/lightpic-safety`：容器用户所有、目录权限 `700`；SQLite 和临时文件为 `600`。通过宿主机绑定卷保留，重建容器不丢失任务和会话。
- 默认每用户每日 200 次图片、500 次文字预留，原图与成品分别计数，支持 9 张原图与 54 张成品的一次完整流程；可通过受保护配置调整。
- 保留图片和文字共享的 1 QPS 保护，不再使用旧云函数累计 150,000 次调用的免费期截止线；仍受微信实际账号配额约束。
- 同时接收至多 2 个上传、16 个请求；私有文件限制约 512 MiB、最多 256 个文件，并检查磁盘余量。日志有界且不记录图片、文字、Bearer Token 或签名 URL。
- 每分钟清理终态、过期任务、过期会话和旧临时残片；上传后未提交、进程退出与取消过程中仍有可追踪的文件 ID。

## 部署与正式启用

代码包只包含明确列出的服务文件、纯状态机、测试和客户端适配文件，排除私有 `.env` 与凭据暂存文件。

```sh
sudo sh server/standalone/deploy.sh
```

该脚本启动独立容器，监听 `127.0.0.1:8081`。公网由 `server/standalone/nginx.conf` 对应的 Nginx 入口代理；保留源协议校验，HTTP 下只可做健康检查与微信加密消息回调，登录、上传和私有图片下载返回 `426`。

正式启用必须完成：

1. 将已备案域名解析到此服务器，配置受信任 HTTPS 证书及续期。
2. 在 `/etc/lightpic/standalone.env` 设置 HTTPS `LIGHTPIC_PUBLIC_ORIGIN`，验证 TLS；保持就绪开关关闭，直到回调绑定准备完成。
3. 将相同域名添加到微信后台 `request`、`uploadFile` 等实际需要的合法域名列表，再填写小程序 `apiBaseUrl`。
4. 新回调入口就绪后，停用原来的云托管消息绑定，在小程序后台启用自有服务器回调、安全模式、JSON。此操作是清理旧绑定，后端不再由云托管运行。
5. 回调绑定及 TLS 校验完成后，设置 `LIGHTPIC_SAFETY_READY=true` 并重建容器进行真实联调。用近两小时访问过小程序的真实用户审核良性样例，核对真实回调、终态和文件删除，再做真机保存、分享验证，验收后才发布客户端。

`node server/standalone/check.js` 在容器内验证本机服务、签名 GET、无副作用的 AES 配置探针与真实微信凭据。它不创建图片通过记录，也不替代真实图片审核。`npm run check:server` 从外部检查健康与正式就绪状态。

## 当前验证与限制

2026-11-13 已部署至 `/opt/lightpic/releases/standalone-79e823b6be69`，`/opt/lightpic/current` 指向该版本。发布包 SHA256 为 `79e823b6be69c350242682fb804ed7b4aa1521844ebf8d813fbe6f8ceae4489b`。容器为 `lightpic-safety-standalone`，通过 Nginx 对外服务，旧本机转发容器 `lightpic-content-safety` 已停止；原云端资源和微信托管绑定未删除或切换。

本地全量 324 项测试、4 项旧 SDK 兼容检查通过，服务器 Node.js 24 容器内的 24 项专项测试全部通过。真实微信应用凭据已验证，Nginx 入口的签名 GET 和 AES 自检亦已通过；公网健康检查报告 `mode: standalone`，即使携带伪造 HTTPS 头，公网 HTTP 登录仍返回 `426 HTTPS_REQUIRED`。只读容器、回环端口、384 MiB 内存上限及持久卷均已核实。

密钥未写入客户端、版本库或部署包。自动化图片/文字审核提供方使用替身；无副作用的生产配置探针不创建图片任务或通过回执，不宣称真实图片已经通过微信审核。

2026-11-17 用户提供 `von1205.site` 与 `www.von1205.site`，两个域名的 A 记录均已指向 `43.142.253.7`。已在腾讯云控制台核对对应 `von1205.site` 的备案订单：腾讯云审核已通过、工信部短信已核验，目前仍为管局审核中。公网 HTTP 请求跳转腾讯云备案提示页，两个域名的 HTTPS 握手均未成功，尚不能用于正式客户端请求。

2026-12-09 用户确认备案通过。服务器已通过现有站点的 TLS 证书为 `/content-safety/` 配置 HTTPS 路由，生产 Nginx 将 [路由片段](../server/standalone/nginx-https-location.conf) 引入域名的 TLS 站点。公网 `/content-safety/healthz` 返回服务正常，`/content-safety/readyz` 只缺 `SAFETY_READY`，无签名回调返回 403。容器内配置探针通过签名、AES 与微信凭据检查。

微信公众平台已将 `https://von1205.site` 加入 `request` 和 `uploadFile` 合法域名，客户端也已配置此源站。消息推送仍由原 LightPic 云托管服务接收。自有服务器回调地址为 `https://von1205.site/content-safety/callback`。完成推送切换和平台校验后，再开启就绪开关，验证真实图文审核和真机流程。

前台仍按既有 45 秒窗口查询，微信异步审核可能延迟至 30 分钟，超时不放行。生成页超时仍会清理本次未通过的成品，待审结果恢复属于后续页面处理改进，本次后端迁移不宣称已修复这一交互限制。

## 官方依据

- [小程序网络与域名要求](https://developers.weixin.qq.com/miniprogram/dev/framework/ability/network.html)
- [code2Session](https://developers.weixin.qq.com/miniprogram/dev/server/API/user-login/api_code2session.html)
- [stable_token](https://developers.weixin.qq.com/miniprogram/dev/server/API/mp-access-token/api_getstableaccesstoken.html)
- [图片异步审核](https://developers.weixin.qq.com/miniprogram/dev/server/API/sec-center/sec-check/api_mediacheckasync.html)
- [文字审核](https://developers.weixin.qq.com/miniprogram/dev/server/API/sec-center/sec-check/api_msgseccheck.html)
- [消息推送](https://developers.weixin.qq.com/miniprogram/dev/framework/server-ability/message-push.html)
