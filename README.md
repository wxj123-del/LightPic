# LightPic 🎨

> 简洁高效的图片处理工具 — 基于 uni-app X 构建，一套代码覆盖微信小程序、H5、App 多端。

---

## 📱 功能一览

| 功能 | 说明 | 核心技术 |
|------|------|---------|
| **🗜️ 图片压缩** | 调节质量参数压缩图片，展示压缩前后大小对比 | `uni.compressImage` / Canvas |
| **⊞ 九宫格切割** | 将图片均匀切割为 3×3 九宫格，支持一键保存全部 | Canvas 逐格裁剪 |
| **✂️ 自由裁剪** | 自定义比例裁剪（自由/1:1/4:3/3:4/16:9/9:16），触摸拖拽选区 | Canvas + 触摸事件 |
| **📐 像素调节** | 调整图片尺寸，支持锁定宽高比、预设尺寸模板 | Canvas 重绘缩放 |
| **📝 加水印** | 添加文字水印，可调字体/颜色/透明度/旋转/位置 | Canvas 文字渲染 |
| **🧩 拼图** | 多图拼贴，支持 2/3/4/6/9 宫格模板，拖拽交换图片 | Canvas 合成 |

---

## 🛠️ 技术栈

| 技术 | 用途 |
|------|------|
| **uni-app X** | 跨端应用框架 |
| **Vue 3** | 响应式 UI 组件 |
| **UTS** | uni-app TypeScript 方言，类型安全 |
| **Canvas API** | 图片裁剪/缩放/水印/拼图等核心渲染 |
| **uni.scss** | 全局样式变量体系 |
| **微信云函数** | 图片内容安全检测（预留） |

---

## 📁 项目结构

```
LightPic_Tool/
├── App.uvue                  # 应用入口（生命周期 + 全局样式）
├── main.uts                  # SSR 应用创建
├── manifest.json             # 应用配置（平台、AppID、权限等）
├── pages.json                # 页面路由配置
├── uni.scss                  # 全局样式变量（颜色、圆角、间距、字体）
├── index.html                # H5 入口
│
├── pages/
│   ├── index/                # 首页 — 功能导航网格 + 最近处理记录
│   │   └── index.uvue
│   ├── compress/             # 图片压缩
│   │   └── compress.uvue
│   ├── grid9/                # 九宫格切割
│   │   └── grid9.uvue
│   ├── crop/                 # 自由裁剪
│   │   └── crop.uvue
│   ├── resize/               # 像素调节
│   │   └── resize.uvue
│   ├── watermark/            # 加水印
│   │   └── watermark.uvue
│   └── collage/              # 拼图
│       └── collage.uvue
│
├── utils/
│   ├── recentStorage.uts     # 最近处理记录存储（最多10条）
│   └── secCheck.uts          # 图片安全检测工具
│
├── cloudfunctions/
│   └── imgSecCheck/          # 微信云函数 — 内容安全 API
│       ├── index.js
│       ├── config.json
│       └── package.json
│
├── static/
│   └── logo.png              # 应用 Logo
│
├── prototype.json            # 原型设计（JSON）
├── prototype.png             # 原型设计（图片）
├── prototype_mobile.json     # 原型设计（移动端）
└── platformConfig.json       # 平台配置
```

---

## 🚀 快速开始

### 前置要求

- [HBuilderX](https://www.dcloud.io/hbuilderx.html) 4.0+（uni-app X 开发工具）
- 微信开发者工具（调试小程序端）

### 开发运行

```bash
# 1. 用 HBuilderX 打开项目目录
# 2. 在工具栏选择运行平台
#    - 微信小程序: 运行 → 运行到小程序模拟器 → 微信开发者工具
#    - H5: 运行 → 运行到浏览器
#    - App: 运行 → 运行到手机或模拟器
# 3. 修改代码后自动热重载
```

### 构建发布

```bash
# HBuilderX 中：
# 发行 → 小程序-微信 → 填写 AppID → 发行
```

---

## 🔧 跨平台适配

每个功能页面通过条件编译区分平台实现：

| 平台 | Canvas 方案 | 图片选择 |
|------|-----------|---------|
| **微信/支付宝/百度/头条小程序** | `uni.createSelectorQuery` + `Canvas` 节点 | `uni.chooseImage` |
| **H5** | `document.createElement('canvas')` | `uni.chooseImage` |
| **App (Android/iOS)** | 原生 Canvas API | `uni.chooseImage` |

示例：
```typescript
// #ifdef MP-WEIXIN || MP-ALIPAY || MP-BAIDU || MP-TOUTIAO
// 小程序 Canvas 逻辑
// #endif

// #ifdef H5
// H5 Canvas 逻辑
// #endif
```

---

## 🎨 设计规范

配色方案定义在 `uni.scss` 中：

| 角色 | 色值 | 用途 |
|------|------|------|
| 主色 | `#0D9488` | 按钮、图标背景、品牌色 |
| 主色亮 | `#14B8A6` | 悬停/高亮 |
| 主色暗 | `#0F766E` | 按压态 |
| 背景 | `#F8FAFC` | 页面底色 |
| 文字主 | `#0F172A` | 正文 |
| 文字次 | `#64748B` | 辅助信息 |

---

## 📝 待完善 / 已知问题

- [ ] **图片安全检测** — `secCheck.uts` 中的检测目前为模拟实现（300ms 延迟后直接放行），微信云函数 `imgSecCheck` 已编写但未接入
- [ ] **裁剪页触摸拖拽** — 拖拽状态使用模块级普通变量（非 `ref`），当前不受模板响应式影响，扩展时需注意
- [ ] **各页面重复代码** — `checkImageSecurity` 和本地 `addToRecent` 包装函数在每个页面重复定义，后续可统一抽取

---

## 📄 License

MIT
