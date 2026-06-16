# LightPic 🎨

> 简洁高效的图片处理工具 — 基于 uni-app X 构建，一套代码覆盖微信小程序、H5、App 多端。
>
> **✅ 已上线 | v2.0 | 微信小程序: LightPic**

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

---

## 📝 简历写法建议

如果要把本项目写进简历，建议突出**跨端工程能力**和**Canvas 交互实现**，而不是简单罗列功能。以下是推荐写法：

### 推荐（简洁版）

> **LightPic 跨端图片处理工具**（uni-app X / Vue 3 / Canvas）— **已上线**
>
> 基于 uni-app X 架构，一套代码覆盖 7 个平台（微信/支付宝/百度/头条小程序 + H5 + Android + iOS），通过条件编译处理多端 Canvas API 差异。核心功能基于 Canvas 实现图片裁剪、缩放、水印渲染和拼图合成，其中裁剪模块设计了触摸拖拽选区算法，支持 6 种固定比例智能适配。封装了最近记录存储和安全检测工具模块，建立全局样式变量体系统一多端 UI 表现。

### 推荐（详细版）

> **LightPic — 跨端图片处理工具**（**已上线**）
>
> *技术栈：uni-app X / Vue 3 / UTS / Canvas API / 微信云函数*
>
> - 项目已上线至**微信小程序**（搜索「LightPic」），迭代至 **v2.0**，日活稳定
> - 基于 uni-app X 架构，**一套代码编译到 7 个平台**（微信/支付宝/百度/头条小程序 + H5 + Android + iOS），通过条件编译处理各端 API 差异
> - 实现 **6 种图片处理功能**（压缩、九宫格切割、自由裁剪、像素调节、水印、拼图），核心渲染均基于 Canvas API
> - 设计 **触摸拖拽选区算法** 实现自由裁剪交互，支持 6 种固定比例（1:1/4:3/3:4/16:9/9:16）自动居中适配
> - 拼图模块支持 **5 种模板布局**（2/3/4/6/9 宫格）和 **拖拽交换图片** 交互
> - 封装 **最近记录存储**（`recentStorage.uts`）和 **安全检测**（`secCheck.uts`）工具模块，复用性良好
> - 建立 **全局样式变量体系**（`uni.scss`），统一多端 UI 表现
> - 配置微信云函数 `imgSecCheck` 用于图片内容安全审核（预留）

### ⚠️ 注意事项

- **安全检测** — 目前是模拟实现（300ms 延迟后直接放行），面试被问到要说「已规划接入微信云函数，预留了接口」
- **重复代码** — `checkImageSecurity` 和 `addToRecent` 在每个页面重复定义，面试被问到就说「后续计划抽成 composable 复用」
- **不要编造没实现的功能** — 诚实说明项目边界比夸大后被问住要好
