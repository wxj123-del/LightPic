# 微信云托管消息接收

> 旧平台部署记录：当前后端实现已改为[自有服务器](self-hosted-safety.md)。原微信云托管消息绑定尚未迁出或删除；待新域名、HTTPS 与回调配置就绪后切换，不能把本文件的历史绑定状态当作新后端已接通的证据。

## 范围

微信云托管承接微信消息推送；审核 API、任务数据库、用户每日额度和临时图片仍由现有 `imgSecCheckV2` 云函数处理。客户端环境 ID 和函数名保持一致，不需要切换到 `wx.cloud.callContainer`。

链路：微信图片审核事件 -> 云托管 `/content-safety/callback` -> 加密签名转发 -> 原云函数持久化结果 -> 客户端查询。只有真实审核 `pass` 才可交付图片。

官方文档说明，云托管消息推送走微信内网，无需在公众平台配置公网 URL、Token 或 AES 来验证云托管入口。本项目继续使用原密钥，仅用于云托管到已有云函数的加密转发。

- [微信云托管消息推送](https://developers.weixin.qq.com/miniprogram/dev/wxcloudservice/wxcloudrun/src/guide/weixin/push.html)
- [容器内微信信息](https://developers.weixin.qq.com/miniprogram/dev/wxcloudservice/wxcloudrun/src/development/weixin/)
- [全局设置入口](https://cloud.weixin.qq.com/cloudrun/settings/other)

## 服务部署

| 项目 | 值 |
| --- | --- |
| 云托管环境 | `lightpic-backup-d0f9bc5xbb2ea955` |
| 服务 | `lightpic-safety` |
| 代码目录 | `cloudrun/content-safety/` |
| 容器 | `node:24-bookworm-slim`，非 root 用户，无第三方依赖 |
| 端口 | `8080` |
| Dockerfile / 目标目录 | `Dockerfile` / 留空（代码包根目录） |
| CPU / 内存 | `0.25` 核 / `0.5` GB |
| 实例最小 / 最大 | `0` / `1` |
| 默认公网、内网域名访问 | 均关闭，不添加自定义域名 |
| 公网出口 | 开启，用于访问原云函数 HTTPS 入口 |

配置 `LIGHTPIC_APPID`、`LIGHTPIC_CALLBACK_TOKEN` 和 `LIGHTPIC_CALLBACK_AES_KEY` 三项环境变量，必须与原函数相同。不要把密钥写进部署包、代码、日志或文档。修改规格会触发新版本发布，完成后核实线上版本和实际配置。

在项目根目录生成部署包：

```sh
zip -j artifacts/deploy/lightpic-cloudrun-3.0.5-r2.zip \
  cloudrun/content-safety/Dockerfile cloudrun/content-safety/server.js \
  cloudrun/content-safety/package.json cloudrun/content-safety/.dockerignore
```

源码变更后必须重新打包。旧 `lightpic-cloudrun-3.0.5.zip` 错把来源标记设为 `wx_trigger`，不能再次发布。

## 消息推送绑定与验证

在全局设置添加推送，选择当前小程序、上述环境和服务，Path 填 `/content-safety/callback`，模式选 `JSON`。平台发送 `{"action":"CheckContainerPath"}`；接收器只有在原云函数签名 GET 校验也通过后才返回 `200 success`。若平台要求管理员扫码，由小程序管理员完成。

2026-09-14 实际路径检测日志显示 `x-wx-source: other`。它与云函数的 `context.SOURCE: wx_trigger` 不同。接收器要求此来源，拒绝携带用户 OpenID 请求头的调用、错误 AppID、错误版本或无效消息。真实图片事件的来源仍需在最终联调中验证。

当前服务已关闭公网访问。微信云托管文档说明，未开启公网访问时可以信任内网消息推送，因此服务允许图片回调不携带 `x-wx-source`；若以后开启公网访问，在环境变量中设置 `LIGHTPIC_CLOUDRUN_PUBLIC=true` 后会强制校验 `x-wx-source: other`。`/healthz` 成功仅表示容器进程正常，不代表消息推送已经绑定或图片已获审核通过。每条有效图片回调须在原函数持久化成功后才返回 `success`；上游错误返回 `503`，不伪造通过。日志只保留动作、状态和被拒绝的来源标记。

2026-09-14 已完成绑定，控制台列表显示当前小程序、环境、服务、Path 和 JSON 模式；路径检测日志为 `check / 200`。真实文字审核已返回 `pass`。一张真实示例图片已完成上传和审核提交，但在本次约 1 分钟观察窗口内仍为 `pending`，云托管尚未收到 `wxa_media_check` 回调，因此还不能把图片链路标记为完成。官方回调可能延迟到达，后续应按任务 ID 查询并在回调到达后核对 `pass` 和文件清理。

绑定后仍必须完成：良性图片真实回调与 `pass`、临时文件删除及真机交付验证。本地测试使用真实加解密代码和模拟微信响应，不替代以上验收。

## 免费额度边界

2026-09-14 部署前，控制台显示 CPU 720 核时、内存 1440 GiB 时、构建 600 分钟、流量 5 GB，尚未使用；资源包表头标注有效期三个月，存储免费截止 `2026-12-13 23:59:59`。以控制台后续实际余额和有效期为准，不能称为永久免费。

每用户每日 20 次图片、50 次文字审核，以及全局 1 QPS、150,000 次入口调用保护线，继续由原云函数执行。它们不是云托管账单计量，也不会暂停后台容器。实例限制降低资源消耗，但不会自动阻止免费包到期后的计费。未购买套餐、充值、开启自动续费或创建 MySQL。

故障时保留未通过即阻断的逻辑。停用内网推送后，旧公众平台服务器地址不会自动恢复；若回退，须按官方文档重新启用并校验原回调，不能直接把审核开关当成恢复完成。
