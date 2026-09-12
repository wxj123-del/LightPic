# 内容安全部署说明

## 当前交付状态

2026-09-12 按用户确认，`3.0.4` 在已恢复的真实审核之外增加完整本地模式。五个业务页面统一使用 `miniprogram/utils/image-safety.js`，先验证本地文件，优先调用微信图片/文本审核。云服务到期或不可用时允许本地处理、保存和分享，并明确标注未完成内容合规检测；违规、需复核、取消和无效文件仍阻断。

客户端已绑定 `cloud1-d0g00axui0c1236a1` / `imgSecCheck`，App 初始化云服务。真实 `npm run check:cloud` 返回 `error / NOT_CONFIGURED`；函数仍为 Node.js 16.13、3 秒超时，回调、清理及部署前置条件未完成。云端定时触发器仍停用，本地 `config.json` 的触发器列表为空。2026-09-12 已按用户要求上传体验版 `3.0.4-beta.1`，未提审、未购买套餐，未声称真实审核已接通。

**下列部署与真实联调是本版本重新提审的前置条件。** 本地单元测试或模拟器中的审核替身通过，不代表微信接口通过。此前的纯本地版本已被实际审核驳回，不能继续以仅检查文件的方式申报已整改。

## 云端已有配置与阻塞

云环境为 `cloud1-d0g00axui0c1236a1`，小程序 AppID 为 `wx92141185bc34c7b2`。`imgSecCheck` 曾通过微信开发者工具 CLI 部署，上传的是本地 `npm ci --omit=dev --ignore-scripts --install-links` 安装后的完整依赖，压缩包为 7.4 MB。当时填写环境 ID 后，真实 `prepare` 云调用返回 `NOT_CONFIGURED`，没有上传测试图片或调用微信内容审核接口。

已在控制台配置 `LIGHTPIC_APPID`、`LIGHTPIC_ENV_ID`、`LIGHTPIC_SAFETY_READY=false`。每 5 分钟运行的 `contentSafetyCleanup` 触发器曾保存，后因零成本要求移除。已创建两个 `ADMINONLY` 集合；任务集合有 `expiresAt`、`traceId`、`status_cleaned`（`status`、`cleaned` 升序）普通索引，回执集合有 `expiresAt` 普通索引。触发器未完成真实清理验收；回调密钥未配置时，清理入口也保持阻断。

当前阻塞：环境使用“微信体验版”套餐，函数执行超时被锁定为 3 秒；选择自定义存储规则时，控制台要求升级到个人版或更高套餐。2026-09-11 控制台显示个人版 1 个月报价为 19.90 元（划线价 39.90 元），未下单或付费。报价、优惠期限和超额用量费用以购买页为准。小程序的“体验版分发”与云开发的“微信体验版套餐”是不同概念。

此外，微信 CLI 自动创建的函数运行环境为 `Nodejs16.13`，控制台明确不支持原地修改运行环境。它能返回当前的配置错误，但不符合本项目 Node.js >=18 的部署要求；后续应使用支持的运行时创建替代函数，并同步更新客户端函数名及部署步骤。不要仅因函数状态为 `Active` 就认定可以上线。

控制台“通过代码包创建 → 普通云函数”提供 Node.js 20.19，已准备 `artifacts/deploy/imgSecCheck-node20.zip`（包含本地安装的完整依赖，未提交到 Git），供确定费用方案后部署。使用该包时关闭自动安装依赖，执行方法为 `index.main`，再配置本文列出的变量、权限和触发器。创建页面未提交，尚未创建替代函数。

本轮整改已重新打包为 `artifacts/deploy/imgSecCheck-3.0.4-node20.zip`，包含当前服务端代码与完整本地依赖，并通过压缩包完整性检查；旧包仅保留作历史记录。新包尚未部署，不包含回调密钥或已启用的定时触发器。

停用前云存储为空，仍保留平台默认的“仅创建者及管理员可读写”规则；未应用本文的目录限制规则或生命周期策略。HTTP 网关默认域名已存在，但无回调路由，平台标注默认域名仅供开发测试。微信消息推送回调、密钥和真实审核未接通。服务端 `ready` 保持关闭；恢复云方案时不能把配置错误解释为审核通过。

云模块的本地测试验证状态流转、错误处理、验签和清理逻辑。模拟接口通过不等于微信真实接口通过。恢复云审核后必须完成本文最后的真实联调步骤。

## 检测流程与数据

### 到期后的本地处理

`miniprogram/config/content-safety.js` 的 `cloudExpiresAt` 接受控制台核实的到期时间（Unix 毫秒时间戳）；当前为 `0`，表示未知，不能按再次发布重新计算免费期。达到已配置时间后停止初始化和发起新审核请求；在途任务仍尽力清理。未核实日期时，服务实际不可用也会触发本地模式，不把网络或配置错误误报为确认到期。

- `localProcessingOnUnavailable: true` 对编辑器、批量工具、拼豆、人像、历史导出及公共保存/分享入口生效。`CLOUD_EXPIRED`、`UNAVAILABLE`、`TIMEOUT` 可进入本地模式；故障后 60 秒内减少重复云请求。`REJECTED`、`REVIEW`、取消、文件损坏与超限仍阻断。关闭该配置或单次传入 `allowLocalProcessing: false` 时恢复必须真实审核的行为。
- 本地仅验证文件可读性、尺寸、字节数与文字长度，不做色情、暴力或其他内容分类，不生成云端审核通过记录。页面和结果处显示“本地处理模式 · 未完成内容合规检测”，保存、分享、处理历史与拼豆草稿照常可用。
- 本地原图和水印的派生结果保留本地模式标识；公共导出入口仍验证实际本地文件检查记录，不能仅靠页面字段或未验证路径放行。原生预览仍禁用长按导出，分享卡片仍使用固定 Logo。
- 旧历史重新检查文件后可在云端不可用时本地保存或分享。服务恢复后，新检查会重新尝试云端；只有真实 `pass` 才变更为云审核通过，本地文件不会自动获得云端审核结论。

此功能按用户确认优先保持图片工具可用，不能替代真实审核，不满足此前“所有发布场景均需真实内容检测”的整改要求。客户端截止时间不是云平台计费开关，不能取消已有后台资源费用；本次未购买套餐、开启自动续费或部署新服务。

用户提供的完整官方计费截图说明：开发期免费环境在小程序发布后，到期时间变为上线后第 15 天，长期使用需转付费；活动截止 2026-12-31 不表示环境免费到年底。截图基础套餐为 19.9 元/月，实际权益和当前环境到期日仍以控制台为准。

### 云审核

图片检测使用微信 `security.mediaCheckAsync`，参数为 `version: 2`。提交响应 `errCode: 0` 只代表微信接受了任务；必须等验签与解密成功的消息回调返回 `errcode: 0` 且 `result.suggest: pass` 后才能放行。文本使用 `security.msgSecCheck` 的 `version: 2`。`review`、`risky`、错误、未知状态和超时均不视为通过。

所选原图、生成结果和水印文字分别经过检测。客户端会先说明上传用途并征求用户同意；检测图片在本地规范化为白底 JPEG，并限制在 8 MiB 内，再上传到私有云存储。实际处理及保存仍使用本地图片。历史页保存旧记录时也会先检测，不会因为旧文件已存在就跳过检查。微信官方图片接口要求单文件不超过 10 MB，`media_url` 可被其检测服务器下载，且用户 `openid` 对应的用户须在近两小时访问过小程序。

客户端每轮前台轮询约 45 秒。超时不会当作通过；尚未结束的任务会保留，重新检测可继续查询。官方回调可能在 30 分钟内到达，服务端任务有效期为 30 分钟。不要把前台等待超时解释为微信给出了不通过结论。

## 开通环境与部署函数

1. 使用该小程序的管理员或具有云开发权限的开发者账号，选择要承载此小程序的云环境，检查套餐、存储和调用额度。当前环境 ID 已在本文顶部核实；免费体验套餐不能提供本方案预定的全部配置，不要直接购买升级而未取得费用授权。
2. 在该环境创建 `lightpic_safety_tasks` 和 `lightpic_safety_callbacks` 集合，配置下节的数据库与存储规则。不要依赖客户端首次访问自动创建集合。
3. 部署 `cloudfunctions/imgSecCheck`，使用支持的运行时和安装器；当前建议上传本地完整安装的依赖。云函数需拥有 `security.mediaCheckAsync` 和 `security.msgSecCheck` 的云调用权限；核对同目录 `config.json` 中的 `permissions.openapi`。如果平台提示此 AppID 无调用资格或权限，先在微信后台解决资格与权限问题，不要回退到默认通过。
4. 在云函数环境变量中配置下表值。先保持服务就绪开关为 `false`；HTTP 回调配置和 GET 地址校验通过后设为 `true`，再进行真实联调。联调失败应设回 `false`，排除问题后再启用，不在失败状态发布小程序。
5. 客户端接入已完成。核对 `miniprogram/config/content-safety.js` 中的环境 ID 和实际部署函数名；如使用 Node.js 20 替代函数，必须同步修改函数名。重新编译，确认客户端、云函数和消息推送绑定的是同一环境，再做完整真实联调。

依赖修复要求完整上传函数目录中的 `vendor/`、`.npmrc`、`package.json` 和 `package-lock.json`。使用 Node.js 18 或更新运行时、npm 9 或更新安装器；`.npmrc` 开启 `install-links=true` 与 `engine-strict=true`，避免云端安装遗漏替换或留下本地符号链接。若云端安装器过旧，应先升级构建环境，或用支持的 Node/npm 执行 `npm ci --omit=dev --ignore-scripts --install-links` 后选择上传本地依赖。不要关闭版本检查或删除 overrides。详见 [服务端依赖替换说明](../cloudfunctions/imgSecCheck/vendor/README.md)。

| 环境变量 | 配置内容 |
| --- | --- |
| `LIGHTPIC_APPID` | `wx92141185bc34c7b2`，必须与小程序后台和云调用身份一致 |
| `LIGHTPIC_ENV_ID` | 实际云环境 ID |
| `LIGHTPIC_CALLBACK_TOKEN` | 微信消息推送 Token；仅存于微信后台与云函数服务端 |
| `LIGHTPIC_CALLBACK_AES_KEY` | 微信消息推送 EncodingAESKey；仅存于微信后台与云函数服务端 |
| `LIGHTPIC_SAFETY_READY` | 回调和依赖未准备好时为 `false`；HTTP 地址校验通过后设为字符串 `true` 进行真实联调，失败则设回 `false` |

Token 和 EncodingAESKey 不写入小程序代码、Git、日志、截图或聊天。云调用通过服务端 SDK 使用微信身份，不需要把 AppSecret 或 access_token 写入客户端。

云函数选择支持 `node:crypto` 的 Node.js 18 或更高版本运行时，超时配置为 60 秒，内存从 256 MB 起，根据真实调用监控调整。HTTP 回调不应等待图片审核完成；它只校验消息并持久化审核结果。

在微信后台“用户隐私保护指引”中如实声明选中照片、生成图片和水印文字会用于内容安全检测，并写明处理方、上传用途、临时保留与清理方式。小程序首次检测的用途说明弹窗不能替代微信平台要求的隐私声明和隐私授权。选图和保存调用微信隐私接口时使用官方自动授权弹窗，没有自建弹窗替代同意；接口未在后台声明会被平台禁用。相册权限恢复实现与真机验收表见 [相册授权验证](album-access.md)。

本地 CLI 可执行以下只读检查：

```sh
/Applications/wechatwebdevtools.app/Contents/MacOS/cli islogin --project /Users/von/wxj/WeChatProjects/LightPic
/Applications/wechatwebdevtools.app/Contents/MacOS/cli cloud env list --project /Users/von/wxj/WeChatProjects/LightPic
```

后续部署前先在控制台创建满足运行时要求的函数；微信 CLI 自动创建函数会使用 Node.js 16.13 和 3 秒超时。以下仅为代码上传模板，不会替你配置运行时、环境变量、触发器、数据库或回调。当前部署选择上传本地依赖，避免云端安装器版本不满足要求：

```sh
/Applications/wechatwebdevtools.app/Contents/MacOS/cli cloud functions deploy \
  --env '<实际环境ID>' \
  --names imgSecCheck \
  --project /Users/von/wxj/WeChatProjects/LightPic
```

## 私有存储与数据库规则

两个数据库集合均仅供云函数读写。分别设置自定义权限：

```json
{
  "read": false,
  "write": false
}
```

服务端 SDK 使用管理权限访问集合；小程序只通过 `imgSecCheck` 的受控动作创建任务和查询自己的结果。不要赋予客户端修改任务状态、审核结论或回调记录的权限。

为任务集合创建普通索引 `expiresAt`、`traceId`，以及 `status` + `cleaned` 复合索引；回执集合建立 `expiresAt` 普通索引。这里的 30 分钟有效期由应用 `expiresAt` 字段判断，不是数据库自动 TTL 删除。不要在任务集合配置自动 TTL 删除，否则可能先删掉任务，丢失待清理文件的指针。

检测上传路径为 `moderation/<OPENID>/<32位随机任务ID>.jpg`，由服务端 `prepare` 动作生成，客户端不能指定任意目标路径。云存储必须关闭公开读取；允许用户上传和清理自己创建的检测文件，审核服务通过云函数生成的短期下载地址访问。后端校验文件所属环境、用户目录和任务 ID，不接受客户端提供的任意公网 URL。

建议为本工具使用独立云环境或独立存储区域。下列规则仅适用于检测上传目录为 `moderation/` 的本项目，不要直接覆盖已有业务环境的所有规则：

```json
{
  "read": false,
  "write": "auth != null && resource.openid == auth.openid && /^moderation\\//.test(resource.path)"
}
```

CloudBase 存储规则中 `resource.openid` 为文件创建者，`auth.openid` 为当前小程序用户，`resource.path` 为文件相对路径。官方规则明确支持正则表达式 `.test()`；这里不是任意 JavaScript 执行，不能替换为不受支持的 `startsWith()`。服务端 SDK 不受客户端存储安全规则限制。发布规则后等待平台所需的生效时间，用两个不同微信用户测试隔离：用户 B 不能读取、覆盖或删除用户 A 的上传，也不能查询 A 的任务。

临时下载 URL 是可访问文件的凭据。不要记录完整 URL、图像内容、原始水印文字或完整回调密文。日志只保留定位错误必要的动作、匿名任务标识、状态及错误码。

后端通过 `getTempFileURL` 请求 `maxAge: 3600`，供异步审核下载使用；SDK 4.0.2 的参数定义支持此字段，但本次尚未在真实环境核验实际有效期。微信文档对私有文件的默认临时地址有效期为 10 分钟。部署联调需确认指定有效期生效，且微信在文件被清理前能成功下载，不能仅凭本地 mock 判断异步下载可用。

## HTTP 回调与微信消息推送

使用 CloudBase 的“HTTP 访问服务”将普通云函数 `imgSecCheck` 绑定到 `/content-safety/callback`，得到实际 HTTPS URL。此回调必须能被微信服务器访问，不能要求小程序登录态；请求可信性由云函数的签名与 AES 校验保障。仅开放回调路径，处理图片、文字与查询任务的客户端动作继续走带微信身份的云调用。

1. 在 CloudBase HTTP 访问服务中添加云函数路由，关联 `imgSecCheck`，路径 `/content-safety/callback`。使用平台提供的有效 HTTPS 域名或已配置证书的自定义域名。
2. 在微信公众平台的小程序后台“开发管理 → 开发设置 → 消息推送”填写该完整 URL、同一 Token 和 EncodingAESKey，消息加密方式选择安全模式，数据格式选择 JSON。
3. 保存配置时，微信会向 URL 发起校验请求。确认云函数正确处理 GET 验证并返回要求的明文回显值；未通过时先检查 HTTPS 路由、参数透传和 Token，不能跳过验签。
4. 图片结果通过 POST 到达。云函数按 CloudBase 事件字段 `httpMethod`、`queryStringParameters`、`body`、`isBase64Encoded` 解析请求，验证 `msg_signature`、解密消息、校验 AppID，并通过 `trace_id` 关联服务端任务。缺失签名、AppID 不一致或不认识的任务不能生成通过记录。
5. 微信可能重试或重复投递同一结果。回调处理须保持幂等；微信期望的成功响应在处理持久化后返回。通过“配置测试”或真实良性图片任务检查可达性，配置测试的 `debug_demo` 事件本身不代表图片审核通过。

微信官方“云函数接收消息推送”页面目前写明其专用配置仅支持客服消息，因此本方案使用 HTTP 访问服务，不把内容检测回调配到客服云函数消息推送入口。

如果该小程序已有消息推送服务器，不能直接替换现有 URL 使原有消息丢失。应由现有接收服务按事件类型路由内容检测结果，或将其他消息处理一并接入明确的分发层后再切换。

## 清理、运维与联调

客户端通过云函数 `action` 调用，业务结果在 `response.result` 中。客户端传入的身份不可信，服务端从 `getWXContext()` 获取 OpenID、AppID 与环境。

| 动作 | 请求字段 | 返回与处理 |
| --- | --- | --- |
| `prepare` | 无 | `ready`、`taskId`、`cloudPath`；不能当作检测通过 |
| `submit` | `taskId`、`fileID` | 提交审核或读取同一任务的现有状态，不重复提交 |
| `status` | `taskId` | `pending` 继续等待；仅 `pass` 放行 |
| `abandon` | `taskId`，上传完成时附 `fileID` | 取消任务并清理临时上传，返回 `error` / `CANCELLED` |
| `text` | `text` | 文本同步检测：`pass`、`reject`、`review` 或 `error` |

状态 `reject` 对应违规风险结果，`review` 对应需复核，`error` 对应检测或配置失败。可诊断的 `code` 包括 `NOT_CONFIGURED`、`UNAUTHORIZED`、`INVALID_INPUT`、`NOT_FOUND`、`INVALID_FILE`、`TOO_LARGE`、`INVALID_IMAGE`、`TIMEOUT`、`CANCELLED`、`DOWNLOAD_FAILED` 和 `SERVICE_ERROR`。错误不是通过；客户端对终态失败重新发起任务，对仍在审核中的前台超时继续使用原任务。

本版本上线前须恢复名为 `contentSafetyCleanup` 的定时触发器（`type: timer`，表达式 `0 */5 * * * * *`），每 5 分钟运行一次，并检查成功执行日志。此前零成本方案下已移除该触发器，当前仍未恢复，不能直接启用服务端 `ready`。函数收到终态结果后立即删除云文件；取消、过期、未能删除的终态文件和过期回执由清理任务处理。单次清理有限额，删除失败保留待重试状态。

另为云存储 `moderation/` 前缀配置 1 天后删除的生命周期规则，兜底处理“客户端上传成功但断线，服务端未收到 fileID”的孤儿文件。生命周期配置是实际部署步骤，代码本身不会自动替操作者创建存储规则。删除策略会清除用户为本次检测上传的临时副本，不应作用于其他目录。未启用定时清理与生命周期规则前，不应把客户端提示中的“自动清理”视为已完成部署能力。

存储费用、接口额度和云函数超时应设置告警。明确拒绝或需复核时保持阻断；服务故障或前台等待超时在当前配置下转为本地模式，界面明确显示未完成内容合规检测。排查需要看任务状态和错误码，不需要下载用户图片或查看密钥。

验证云审核完整链路时须先关闭 `localProcessingOnUnavailable`，避免本地处理被误当作云审核成功。真实联调请使用自有、明确合规的图片与普通水印文本，不需要发送违法素材：

| 检查项 | 通过证据 |
| --- | --- |
| 配置缺失 | `env` 为空或服务端未就绪时显示配置提示；没有默认通过、结果展示或相册保存 |
| 图片完整链路 | 已同意上传的真实微信用户选择良性图片；私有上传成功、取得 `trace_id`、收到可信回调，最终状态为通过 |
| 文字检查 | 普通水印真实调用 `msgSecCheck` version 2 成功；接口失败时阻断生成 |
| 成品检查 | 处理后的成品另有检测记录；成品未通过时不出现在结果或处理历史，不能保存到相册 |
| 异步等待 | 延迟回调期间显示待审核；前台超时后可重新检测，超时期间不能保存 |
| 身份隔离 | 两个微信用户的任务和文件互不可读写；伪造 `taskId`、`fileID` 或回调不能放行 |
| 清理 | 取消、通过、拒绝和过期路径的临时文件均按策略删除；定时触发有执行记录 |

本地 mock 覆盖 `review`、`risky`、异常、超时、重复回调、非法签名和跨用户访问等分支。真实上线记录应另记环境 ID、函数版本、良性样本的 `trace_id`、回调时间、最终状态和清理结果，并注明是否已在真机验证相册权限。不要将本地 mock 相册保存描述为真机保存通过。

`npm run check:cloud` 使用真实云调用创建并立即取消一个空任务，不上传图片；配置未就绪时以非零退出码报告错误。成功只代表任务准备与取消可用，不代表审核回调或相册已通过。运行前须启动微信自动化服务，并确保没有测试替身。

`npm run test:release` 验证真实文件检查和 Canvas 导出，审核、相册与历史写入使用测试替身，禁止真实联网审核。`npm run test:safety-ui` 验证编辑器、批量工具、拼豆、人像与历史页在拒绝状态下不能保存或分享。两者结束后恢复测试替身，脚本位于小程序包之外。真实微信联调使用独立 `check:cloud` 并拒绝带有测试替身的会话；通过空任务探针后，仍须验证良性图片的上传、回调与清理。

## 官方依据

- [微信图片音频异步内容安全检测](https://developers.weixin.qq.com/miniprogram/dev/server/API/sec-center/sec-check/api_mediacheckasync.html)：version 2、近两小时用户、10 MB 限制、异步回调和结果字段。
- [微信文本内容安全检测](https://developers.weixin.qq.com/miniprogram/dev/server/API/sec-center/sec-check/api_msgseccheck.html)：version 2 与文本审核结论。
- [微信消息推送](https://developers.weixin.qq.com/miniprogram/dev/framework/server-ability/message-push.html)：服务器校验、JSON、安全模式、AES 和专用云函数消息推送的适用范围。
- [CloudBase HTTP 访问云函数](https://docs.cloudbase.net/service/access-cloud-function)：路由配置、HTTP 请求事件与响应格式。
- [CloudBase 数据库安全规则](https://docs.cloudbase.net/database/security-rules)及[云存储安全规则](https://docs.cloudbase.net/storage/security-rules)：客户端权限隔离与服务端管理权限。

官方文档复核于 2026-09-11。用户已明确允许微信云函数，禁止使用自建或公司服务器，继续要求零成本。当前方案仅使用微信云开发及微信内容安全 API，不转向外部服务器。接口频次限制不等于云函数、数据库、存储或 HTTPS 服务免费；完整计费截图已确认上线后的免费期限限制，当前环境的实际到期日和具体免费权益尚未核实。不能把允许云函数理解为授权付费。AppSecret 和回调密钥不得放入小程序。
