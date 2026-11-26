# 金麦麦 · JinMaiMai

一个住在 Windows 桌面上的透明打字小猫：你敲键盘，它跟着按键抬爪、摆尾、眨眼；你动鼠标，它的视线会追过去。基于 [Tauri v2](https://tauri.app/) + Rust 构建，安装包约 2 MB（运行时使用系统的 WebView2）。

![金麦麦](src/assets/jinmaimai/body.png)

## 它能做什么

- **跟着打字**：按键时对应的小爪子抬起落下，65% 紧凑键盘与 108 键全尺寸两套布局，支持“面向猫咪 / 面向观众”两种视角。
- **跟着鼠标**：视线跟随光标，左键、右键、滚轮分别有独立反馈。
- **有小情绪**：长时间不动会打瞌睡，被突然叫醒会有起床气，打字太猛会皱眉。
- **桌面常驻**：透明无边框、置顶、不占任务栏，可调 25%–150% 缩放，支持开机自启与系统托盘。
- **OBS 透明源**：内置浏览器源，直播时可以把小猫叠在画面上。
- **隐私模式**：输入密码时可让小猫捂眼。
- **MCP 接口**：内置本地 MCP 服务，方便接 AI 工具做联动（默认端口 27420）。

## 运行环境

| 系统 | 状态 |
| --- | --- |
| Windows 11 x64 | 已验证 |
| Windows 10 x64 | 理论可用，未逐台验证 |
| Windows 7 SP1 x64 | 暂未提供专用安装包 |
| macOS 10.15+ | 代码保留跨平台分支，尚未实机验证 |
| Linux | 代码保留，未验证 |

Windows 需要 [WebView2 运行时](https://developer.microsoft.com/microsoft-edge/webview2/)（Windows 11 已内置，Windows 10 多数已随 Edge 安装）。

## 安装

到 [Releases](https://github.com/SuperMgoo/jinmaimai/releases) 下载最新的 `JinMaiMai_*_x64-setup.exe`，双击安装即可。安装到当前用户目录，不需要管理员权限。

首次启动后，从托盘图标进入菜单，可以切换角色、缩放、键盘布局和开机自启。

## 从源码构建

需要：

- Node.js 18+
- Rust stable（Windows 使用 MSVC 工具链）
- Visual Studio Build Tools（C++ 桌面开发）

```bash
npm ci
npm run tauri:dev      # 开发调试
npm run tauri:build    # 生成安装包
```

产物在 `src-tauri/target/release/bundle/`。

## 目录

- `src/`：前端渲染（Canvas 画小猫、键盘、鼠标反馈）
- `src-tauri/src/`：Tauri/Rust 端（窗口、托盘、输入钩子、更新器、MCP）
- `src/assets/jinmaimai/`：金麦麦的立绘与表情素材

## 来源与许可

本项目基于 **KuroCat**（作者 Kevin Hao，MIT License）修改：保留了其桌面宠物框架、键盘/鼠标交互与跨平台窗口层，重做了金麦麦角色、配色与部分交互，并移除了原项目的其他角色。

金麦麦形象与“河北农信”标识由本项目所有者提供并授权在本项目中使用。

代码以 MIT License 发布，原始版权声明保留在 [LICENSE](LICENSE) 中。
