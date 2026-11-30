# 🌾 金麦麦 · JinMaiMai

金麦麦是河北农信吉祥物，原型是一颗小麦种子：金黄圆润的身体、奶白圆脸、额前三粒麦穗，胸口一枚绿色行徽。这个项目把金麦麦做成一只常驻电脑桌面的打字小桌宠——你在键盘上敲，它坐在小键盘前，两只小手跟着按键起落；你动鼠标，它的视线会追过去。

基于 [Tauri v2](https://tauri.app/) + Rust 构建，安装包约 2 MB，运行时使用系统 WebView2。

## 它能做什么

- **跟着打字**：65% 紧凑键盘与 108 键全尺寸两套布局，按键时对应的小手抬起落下；支持“面向猫咪 / 面向观众”两种视角。
- **跟着鼠标**：视线跟随光标，左键、右键、滚轮分别有独立反馈。
- **有小情绪**：会眨眼、东张西望、伸懒腰；长时间不动会打瞌睡，被突然叫醒会有起床气，打字太猛会皱眉。
- **能捏自己的猫**：内置角色是金麦麦；想换口味，可以接 MCP 让 AI 现场捏一只自己的 pet，捏好就出现在菜单里。
- **常驻桌面**：无边框窗口，默认停在桌面右下角，置顶、不占任务栏；20%–150% 缩放，可开机自启。
- **摸头互动**：鼠标移到头上会眯眼，来回抚摸有呼噜声。
- **锁鼠标穿透**：开启后透明区域不挡桌面，按住 Alt 可临时解锁。
- **隐私模式**：检测到输入密码时，金麦麦会双手捂眼并隐藏按键气泡。
- **OBS 透明源**：内置浏览器源（默认 `127.0.0.1:27421/obs`），直播时免抠像叠加。
- **MCP 接口**：内置本地 MCP 服务（默认 `127.0.0.1:27420/mcp`），可接 AI 工具联动。

## 运行环境

| 系统 | 状态 |
| --- | --- |
| Windows 11 x64 | 已验证 |
| Windows 10 x64 | 理论可用，未逐台验证 |
| Windows 7 SP1 x64 | 已测试可用（提供免安装便携包，内置 WebView2 运行时） |
| macOS 10.15+ | 已测试可用 |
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

代码以 MIT License 发布，原始版权声明保留在 [LICENSE](LICENSE) 中。
