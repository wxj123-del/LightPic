# 本地人像抠图

入口：**首页工具网格第三行 → 人像抠图**，路由为 `pages/portrait/index`。

人像编辑页支持自动抠图和手动修边。从首页「证件照排版」进入时，可用已有底色直接裁剪，或先抠图换底，再调整取景并生成一寸或二寸电子照，以及带裁切线的六寸打印版。自动抠图的手机兼容性和成片质量待真机验收。

## 当前能力

- 从相册选图或使用随包示例。`3.0.5` 的照片和成品先检查本地文件，再调用微信内容安全审核；只有真实 `pass` 才能继续处理、写入历史、保存或图片分享。云服务到期、不可用或超时时均阻断，不再以本地文件检查代替内容审核。人像分割与换底仍使用本地模型，详见 [部署说明](content-safety.md)。
- 在支持 `wx.createInferenceSession` 的手机微信上调用人像模型；失败、取消、不支持时保留原图和此前结果，不生成假蒙版。
- 透明、白、蓝、红背景；原图对比；擦除/恢复软边画笔；8 步撤销重做；单指移动、双指缩放，最高放大 8 倍。
- 生成 PNG，写入既有本地历史，预览、保存相册和分享给好友。分享无需先授权相册，由用户在微信菜单自行选择好友。
- 换图失败保留原图；编辑后旧导出失效；退出时取消推理并释放原生模型会话，保存或分享菜单未结束时延后清理文件引用。

最长边等比缩小至 **1280 px**，输出按页面显示尺寸生成，不承诺原图分辨率。蒙版按 256 × 256 模型结果恢复到处理尺寸，细发丝、复杂背景、遮挡或多人照片可能需要修补。本模型是人像分割，不是精细发丝抠图，也不验证证件照是否符合办证标准。

## 模型与打包

使用 [MediaPipe Selfie Segmentation ONNX](https://huggingface.co/onnx-community/mediapipe_selfie_segmentation)，Apache-2.0，固定 revision `be49485c8e027524be38591817fc5cd31bd9d00e`。原始 FP32 权重为 462,352 bytes，SHA256：

```text
3241ac4ad8aa35bdaf33946776db29f7c283a413aa0b0dacb9483594b4531aad
```

微信推理 API 支持 `.onnx`，但开发者工具上传文件白名单不包含这个后缀，`packOptions.include` 也不能绕过白名单。本项目以 `miniprogram/models/selfie-segmentation.json` 存储 Base64 权重和完整许可/来源，文件 630,109 bytes，模型目录明确包含在打包配置中。

首次需要模型时，通过文件系统读取 JSON，再还原到 `wx.env.USER_DATA_PATH/lightpic-selfie-segmentation.onnx`。每次启动只写入一次，后续复用；失败后允许重试，固定文件名不会随抠图次数增长。取消写入中的任务不会启动晚到的推理会话。模型文件不包含用户照片。

输入为 `pixel_values`，float32 `[1,3,256,256]`，RGB/NCHW，双线性缩放后除以 255，透明像素铺白。输出为 `alphas`，float32 `[1,1,256,256]`，校验数值有限且处于概率范围后再合成；原图透明度只应用一次。优先采用 FP32、不启用 NPU 的保守配置，20 秒超时。

官方依据：[推理 API](https://developers.weixin.qq.com/miniprogram/dev/api/ai/inference/wx.createInferenceSession.html)、[推理教程](https://developers.weixin.qq.com/miniprogram/dev/framework/open-ability/inference/tutorial.html)、[支持的模型算子](https://developers.weixin.qq.com/miniprogram/dev/framework/open-ability/inference/supports.html)、[允许上传的文件](https://developers.weixin.qq.com/miniprogram/dev/framework/structure.html#允许上传的文件)。API 从基础库 2.30.0 开始提供，但接口存在不等于具体机型能够运行本模型。

## 已验证与待验证

- 本机 ONNX Runtime 1.24.3 实际执行随包模型，样张前景/背景数值与透明/蓝底 PNG 验证通过。Apple M4 上模型加载约 44 ms，3 次推理约 3–5 ms。**这些不是手机耗时。** 报告与实际输出位于 `artifacts/portrait-model/`。
- 微信开发者工具实际读取随包 JSON 并还原模型，取回文件的 SHA256 与原始权重完全一致。
- 微信模拟器真实验证不支持提示、选图、画布、修边手势、透明/白/蓝/红 PNG、取消和旧结果失效。自动后处理使用电脑真实模型产生的蒙版作为测试输入；相册写入、历史持久化和分享菜单使用可恢复替身，不写真实相册、不发送消息。测试脚本不进入小程序包。
- 样张肩部有背景残留，当前自动结果需要手工修边。未把“模型成功运行”当作“所有照片效果达标”。
- **iOS/Android 的模型算子兼容、耗时、内存、相册落盘及实际好友接收尚未验收。** 已于 2026-09-11 包含在 `3.0.3-beta.1` 体验版中，可供成员完成这些验收，不等于正式发布。

## 复现

```sh
npm install
npm test
npm run test:portrait-model
/Applications/wechatwebdevtools.app/Contents/MacOS/cli auto --project /Users/von/wxj/WeChatProjects/LightPic --auto-port 9420
npm run test:portrait
```

`test:portrait` 依赖前一步生成的 `artifacts/portrait-model/demo-alpha.bin`。重新获取固定权重时执行 `node scripts/prepare-portrait-model.js`，下载完成后必须通过 SHA256 校验；平时开发不需要下载。`onnxruntime-node` 仅用于开发验证，不进入微信代码包。

真机验收：扫码预览进入人像抠图，先用示例，再用单人正面、头肩完整的照片；点击自动抠图，检查能否出结果、发丝与衣服边缘、换底色、修边、生成图片和分享。分别在 iOS、Android 记录机型与微信版本。开发者工具中可查看页面 `_metrics` 的加载/推理/总耗时，以及 `_lastInferenceError` 的原生诊断；不向用户显示调试字段，也不上传遥测。

临时成品文件的删除是尽力清理：微信只读 `http://tmp/` 缓存可能拒绝 `unlink`，页面解除旧引用，由平台回收。历史使用持久副本，不受临时文件清理影响。
