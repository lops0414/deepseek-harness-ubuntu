# DeepSeek Harness — Ubuntu arm64 桌面端构建

官方的 DeepSeek Harness 桌面端只发布了 **Windows x64** 安装包（`win32-x64`），没有
Linux 版本。本仓库把官方 Windows 构建「手术式」重打包成 **Ubuntu / arm64**
（目标版本默认 24.04，可配置，见[目标 Ubuntu 版本](#目标-ubuntu-版本)）
可安装的 `.deb` 和 `.AppImage`。

> 这不是 DeepSeek 官方发布物。详见文末[许可与分发](#许可与分发)。

---

## 产物

| 文件 | 大小 | 说明 |
| --- | --- | --- |
| `dist/deepseek-harness_0.2.0~rc.2_arm64.deb` | ~304 MiB | 主分发格式，安装到 `/opt/deepseek-harness` |
| `dist/DeepSeek-Harness-0.2.0-rc.2-arm64.AppImage` | ~316 MiB | 免安装单文件，`chmod +x` 后直接运行 |

### 安装（deb，推荐）

```bash
sudo apt install ./deepseek-harness_0.2.0~rc.2_arm64.deb
deepseek-harness            # 或从应用菜单启动 "DeepSeek Harness"
dsh --version               # 命令行入口（/usr/bin/dsh）
```

`postinst` 会自动完成两件 Ubuntu 上必需的事（首次在 24.04 上验证）：

1. `chown root:root` + `chmod 4755 /opt/deepseek-harness/chrome-sandbox`
   —— 否则 Chromium 沙箱在限制了非特权 user namespace 的内核上直接拒绝启动。
2. 安装 AppArmor 配置 `/etc/apparmor.d/deepseek-harness`（允许 `userns`）并重载。

### 安装（AppImage）

```bash
chmod +x DeepSeek-Harness-0.2.0-rc.2-arm64.AppImage
./DeepSeek-Harness-0.2.0-rc.2-arm64.AppImage
```

AppImage 里无法保留 SUID 位，`AppRun` 会在检测到
`kernel.apparmor_restrict_unprivileged_userns=1` 且没有 AppArmor 配置时，
自动加 `--no-sandbox` 并提示。想要完整沙箱请用 deb。

### 字体（Office 功能必需）

Linux 上 LibreOffice 走 **WASM** 引擎，转换时**必须有可用字体**，否则抛
`ConversionError("unavailable", "No usable fonts were found")`。deb 已 `Recommends`：

```bash
sudo apt install fonts-liberation fonts-dejavu-core \
                 fonts-crosextra-carlito fonts-crosextra-caladea fonts-noto-core fonts-noto-cjk
```

`fonts-crosextra-*` 提供与 Calibri/Cambria 度量兼容的字体，`fonts-noto-cjk` 提供中日韩字体。

---

## 构建

构建脚本会在两种宿主上自动切换：

* **Linux**（CI 的 `ubuntu-24.04` runner，随目标版本变化）——原生执行 `dpkg-deb` / `7z` / `pip`
* **Windows** ——通过 WSL2（发行版 `Ubuntu-22.04`，可用 `DSH_WSL_DISTRO` 覆盖）执行同样的 POSIX 命令

> 这是**交叉打包**：不需要 arm64 机器。arm64 的 Electron / Node / CPython 二进制和
> manylinux aarch64 wheels 都是下载来的，`dpkg-deb` 在 x86_64 上照样能产出
> `Architecture: arm64` 的包。

### 目标 Ubuntu 版本

目标发行版是一个**参数**，默认 `24.04`，不需要改代码。定义在
[`scripts/lib/target.mjs`](scripts/lib/target.mjs)，通过环境变量 `DSH_UBUNTU_VERSION` 覆盖：

```bash
DSH_UBUNTU_VERSION=26.04 node build.mjs          # 本地构建
```

CI 里的解析顺序是 **工作流输入 `ubuntu_version` > 仓库变量 `UBUNTU_VERSION` > `24.04`**，
同一个值同时决定 runner 标签（`runs-on`）和 deb 的 `Description` 字段。

这个值只影响文档与包描述这类人眼可见的标签，**不参与任何二进制选择**——Electron、
Node、CPython 版本全部从官方 payload 推导，与宿主发行版无关。所以改成别的版本号并不会
让产物「变成」对应发行版的构建；真要换目标系统，还需自行验证 glibc 下限与依赖包名。

### 前置条件

* Node.js ≥ 22（构建脚本本身）
* `dpkg-deb` + `tar`（Linux 自带；Windows 用 WSL）
* `7zz`（`apt install 7zip`）用于解官方 NSIS 安装包。**不要用 p7zip 16.02**，
  它读不了 electron-builder 产出的 NSIS-3 Unicode 包（会在卸载程序存根上报
  `Data Error`）。安装包是双层结构，脚本会自动再解开内层的 `$PLUGINSDIR/app-64.7z`。
* `python3` + `pip`（交叉下载 arm64 wheels）
* 一份官方 Windows 构建：可直接给 URL 让脚本下载，或用本机已安装的目录

---

## GitHub Actions

工作流：[`.github/workflows/build-ubuntu-arm64.yml`](.github/workflows/build-ubuntu-arm64.yml)
（`ubuntu-24.04` runner，**手动触发**；目标版本可用输入项 `ubuntu_version` 或仓库变量
`UBUNTU_VERSION` 覆盖）。

### 用法

仓库 → **Actions** → 左侧 **Ubuntu arm64 desktop build** → **Run workflow**：

| 输入 | 默认 | 说明 |
| --- | --- | --- |
| `version` | 空 | 要重打包的版本。留空 = 官方 feed 上的最新 nightly（当前 `0.2.1-rc.2`） |
| `installer_url` | 空 | 直接指定安装包 URL（留空则从官方 feed 解析） |
| `build_appimage` | `true` | 是否同时产出 AppImage |

推 `v*` tag 也会触发，并自动把产物挂到 GitHub Release。

### 流水线做什么

```
resolve-feed   → 解析官方 nightly.yml，拿到 installers URL + sha512
校验 sha512    → 与官方清单比对，失败即中止
extract        → 7z 解 NSIS 安装包 → work/payload
fetch          → 下载 arm64 Electron / Node / CPython / npm 平台包（带缓存）
stage          → 替换平台包、写 POSIX 启动器
finalize       → Linux 平台门补丁 + 重建 runtime.json / desktop-runtime.json
python         → CPython aarch64 + cp312 aarch64 wheels → site-packages
pack           → dpkg-deb → .deb（+ appimagetool → .AppImage）
```

产物：`deepseek-harness-<version>-arm64` artifact（保留 14 天），tag 触发时另挂 Release。

### 版本自动跟踪

构建**不硬编码**任何业务版本：Electron 版本取自安装根目录的 `version` 文件，
Node/CPython 取自 payload 的 `runtime.json`，各平台 npm 包版本取自 payload 自己的
`package.json` / `optionalDependencies`。官方发新版时，流水线无需改代码。

### 首次运行可能需要的调整

* 若 runner 上没有 `7zip` 包（会回退到 `p7zip-full`），而 16.02 解包失败，
  把 `installer_url` 指向官网手动下载的安装包，或改用 `--app-dir` 本地路径。
* 缓存目录 `work/cache` 约 300 MB，会随版本累积；需要时在 Actions 页面清理缓存。

---

## 本地构建

### 一键构建

```powershell
# 1) 从已安装的官方版本提取 payload（shell 是 MIT 但源码未公开，
#    只能从官方二进制中提取其 JavaScript）
node build\steps\extract.mjs --app-dir "C:\Users\<you>\AppData\Local\Programs\DeepSeek Harness"

# 2) 下载 Electron / Node / CPython / npm 平台包
node build\steps\fetch.mjs

# 3) 组装 → 打补丁 → Python → 打包
node build.mjs stage finalize python pack
```

或分步执行：`node build.mjs` 会依次跑 `fetch stage finalize python pack`。

### 目录结构

```
build.mjs                 编排器（stage / finalize / python / pack）
build/steps/
  extract.mjs             官方 Win 构建 → work/payload
  fetch.mjs               上游产物 → work/cache，写 work/deps.lock.json
  stage.mjs               Electron + payload → dist/stage（平台替换、启动器）
  finalize.mjs            Linux 补丁 + runtime.json / desktop-runtime.json
  python.mjs              CPython aarch64 + cp312 wheels → site-packages
  pack.mjs                dist/stage → deb / AppImage
scripts/
  extract-asar.mjs        asar 解包器
  lib/archive.mjs         零依赖 tar/tgz/zip 读写（保留 Unix 权限位）
```

---

## 为什么是「替换」而不是「重装」

`@deepseek-ai/dsh` 在 npm 上公开发布，但 Electron shell
（`@deepseek-ai/dsh-desktop` / `dsh-desktop-runtime`）**没有发布**。同时官方
payload 没有 lockfile，从 npm 重装会导致依赖漂移。

因此策略是：**完整保留官方文件树，只替换平台相关的二进制包**，并重建校验清单。
这样能保证与官方构建逐字节一致（除平台包外），不需要重新解析 295 个
`@deepseek-ai/*` 依赖。

### 平台包替换表

**替换**（官方构建里带的是 Windows 版，换成对应的 linux-arm64 版）：

| 移除（win32-x64） | 替换为（linux-arm64） | 版本 |
| --- | --- | --- |
| `@img/sharp-win32-x64` | `@img/sharp-linux-arm64` | 0.35.5 |
| ——（Windows 包自带 libvips） | `@img/sharp-libvips-linux-arm64` | 1.3.4 |
| `@koromix/koffi-win32-x64` | `@koromix/koffi-linux-arm64` | 3.1.1 |
| `sherpa-onnx-win-x64` | `sherpa-onnx-linux-arm64` | 1.13.8 |
| `@vscode/ripgrep-win32-x64` | `@vscode/ripgrep-linux-arm64` | 1.18.0 |
| `node-addon-require-builtin-win32-x64-msvc` | `node-addon-require-builtin-linux-arm64-gnu` | 0.1.6 |
| `@deepseek-ai/libreoffice-kit-win32-x64` | `@deepseek-ai/libreoffice-kit-wasm` | 0.1.1 |
| `node-pty/prebuilds/win32-x64`（conpty） | `node-pty/prebuilds/linux-arm64` | 1.2.0-beta.15 |

**补充**（Windows 构建里**根本没有**，但 Linux 一运行就会 `require`）：

| 包 | 版本 | 为什么 |
| --- | --- | --- |
| `@deepseek-ai/node-addon-system-linux-arm64` | 0.1.2 | Landlock 沙箱启动器 + POSIX `flock`。主包只支持 Linux/macOS，所以在 Windows 上装的是**零个**平台包 |

补漏了它，症状是界面正常、但每轮对话都失败：

```
本轮运行失败  Cannot find module '@deepseek-ai/node-addon-system-linux-arm64/package.json'
Require stack: .../node_modules/@deepseek-ai/node-addon-system/lib/flock.js
```

**这三类都不靠手工维护**。`fetch.mjs` 会遍历 payload 里所有 `package.json` 的
`optionalDependencies`，凡声明了 `*-linux-arm64` 却在 payload 里缺失的，自动拉取
（`~0.1.2` 这类范围会取精确版本）。官方新版加入新的原生包时，流水线不需要改代码。

`koffi` 在 `dsh-desktop-host/node_modules` 下还有一份嵌套副本，两处都已替换。

### 原生引擎：LibreOffice 走 WASM

官方 Windows 版带一个 178 MB 的 `libreoffice-kit-win32-x64` 原生引擎；
Linux 上 `libreoffice-kit` 的设计是**优先用 WASM**：

```js
// libreoffice-kit/lib/index.js:1261
// "macOS and Windows require their native engine.
//  Linux uses WASM when no compatible development native engine is installed."
```

所以只需要补上缺失的 `@deepseek-ai/libreoffice-kit-wasm@0.1.1`，不需要编译
LibreOffice。代价见[已知限制](#已知限制)。

### 源码补丁（`finalize.mjs`）

| 位置 | 改动 | 原因 |
| --- | --- | --- |
| `lib/main.js` | 平台白名单 `["win32","darwin"]` → 追加 `"linux"` | 原代码在 Linux 上直接 `throw new Error("desktop policy: unsupported platform")` |
| `package.json` | 删除 `dshMandatoryUpdatePolicy` | 强制更新策略会再次触发上面的平台校验 |
| `package.json` | `productName: "DeepSeek Harness"` | 窗口标题 / WM_CLASS |
| `resources/app-update.yml` | 不打包 | 没有 Linux 更新源；`existsSync` 判断会干净地禁用 electron-updater |
| `runtime/primary-runtime/runtime.json` | 重写为 linux/arm64 + 新 `payloadDigest` | 否则 `load_workspace_dependencies` 拒绝加载 |
| `runtime/desktop-runtime.json` | 重建为 linux/arm64，重算 sha256 | 内容完整性清单 |
| `runtime/cli/bin/dsh` | 新增 POSIX 启动器（替换 `dsh.cmd`） | CLI 入口 |
| `runtime/bin/node` | 保留官方已有的 POSIX sh 脚本，去掉 `node.cmd` | `PATH` 里的 `node` 代理到 Electron |

### 运行时布局要点

* `resources/app/` 以**解包目录**形式分发（不是 `app.asar`）。这样
  `app.getAppPath()` 就是 `resources/app`，`dsh` 位于 `resources/app/dsh`，
  子进程读取的都是普通文件；`desktop-host` 里那段依赖父目录名为 `app.asar`
  的 `installOfficeEngineResolution` 会正确地 no-op。
* `dependencies/node/bin/node` 必须是**独立 Node**（不是 Electron 的 shim）：
  `dsh-skill-office` 启动时会检查它，`command-manager.js` 也用它做子进程宿主。
* `dependencies/python/bin/python3` + `lib/python3.12/site-packages` 是 Linux 侧的
  固定路径（Windows 侧是 `python/python.exe` + `Lib/site-packages`）。
* `node_modules/` 必须是目录（`validatePayloadEntries` 会 `stat` 它）。

---

## 已知限制

| 项目 | 现状 | 说明 |
| --- | --- | --- |
| **无托盘图标** | 关闭窗口 = 隐藏 | 托盘只在 `win32` 分支创建；`close` 会 `hide()`，但没有恢复入口。重新点击图标可再次唤起（触发 `second-instance` → focus） |
| **安装 dsh 命令菜单** | 不可用 | `main.js` 的菜单项仅 `darwin \| win32`；`command-manager.js` 对 Linux 抛 `EUNSUPPORTED`。deb 已通过 `/usr/bin/dsh` 符号链接提供该命令 |
| **自动更新** | 关闭 | 没有 Linux 更新 feed |
| **平台上报** | 不准确 | `x-client-platform` 仍上报 `desktop-mac`，`DesktopPlatformView` 的 profile 退化为 `"darwin"`。仅影响遥测/特性判定 |
| **Office 转换** | WASM，无进程隔离 | 每次转换重新加载引擎，大文档更慢；无 `SIGXFSZ` 输出保护；字体替换结果与原生引擎可能不同 |
| **`dsh` 协议注册** | 需手动确认 | `.desktop` 已声明 `MimeType=x-scheme-handler/dsh` |

修复「无托盘」和「命令安装」需要改 `lib/main.js` 与 `runtime/cli/command-manager.js`；
本次构建优先保证**能启动、能对话、Office 可用**，未改动这两处 UI 逻辑。

---

## 验证

### 构建期自动校验

* npm 平台包：比对 registry 的 `dist.integrity`（sha512），不一致即失败
* Electron / Node / CPython：sha256 记录到 `work/deps.lock.json`
* Python：检查 `docx / pptx / openpyxl / lxml / PIL / pandas / numpy` 均已落盘
* `runtime.json`：`payloadDigest` 对 `dependencies/**` 排序后重算
* `main.js` / `dsh-desktop-host/lib/cli.js`：`node --check` 语法校验（确认平台门补丁没破坏代码）
* deb：`dpkg-deb --build --root-owner-group`，Unix 权限位经 tar 传递（Windows 卷无法保存）

### 实测结果（qemu-user 执行真实 arm64 二进制）

在本机 WSL 里用 `qemu-aarch64-static` + 手工 arm64 sysroot（`libc6`/`libstdc++6`/`libgcc-s1`/`zlib1g`）
直接执行 deb 内的二进制：

```
$ dpkg-deb -x deepseek-harness_0.2.0~rc.2_arm64.deb /tmp/dshverify
$ qemu-aarch64-static -L sysroot .../dependencies/node/bin/node --version
v24.21.0

$ qemu-aarch64-static -L sysroot .../dependencies/python/bin/python3 -c 'import sys; print(sys.version, sys.platform)'
3.12.14 linux          # sys.prefix 指向 payload 内部，完全可重定位

$ ... -c 'import docx, pptx, openpyxl, lxml, PIL, pandas, numpy; ...'
modules ok: pandas 3.0.1 numpy 2.3.5 lxml 6.1.3

$ ... .../office-skills/scripts/check_office.py --help
usage: check_office.py [-h] [--out OUT] [--contains TEXT] [--count COUNT] input
```

静态检查：

* 解包后 **21,032 个文件**，与 `dist/stage` 完全一致
* `deepseek-harness` / `chrome-sandbox` / `node` / `python3` 均为 `ELF 64-bit LSB, ARM aarch64`
* `chrome-sandbox` 0755（`postinst` 提升为 4755）、各启动器 0755、`/usr/bin/*` 为符号链接
* Electron 的 33 个 `DT_NEEDED` 全部由 `Depends` 覆盖（`libcups2`/`libudev1`/`libxkbcommon0`
  不在 GTK 传递依赖内，已显式声明）

Electron 主进程本身未在 qemu 下验证——它需要完整 GTK/X11 才能初始化，
而 qemu 里搭这套 GUI 栈意义不大。它依赖 33 个系统库，均已在 `Depends` 中声明。

### 手工检查

```bash
dpkg-deb -I deepseek-harness_*.deb         # Depends / Recommends / Installed-Size
dpkg-deb -c deepseek-harness_*.deb | grep chrome-sandbox
# 安装后
ls -l /opt/deepseek-harness/chrome-sandbox
/opt/deepseek-harness/resources/runtime/primary-runtime/dependencies/python/bin/python3 \
    -c "import docx, pptx, openpyxl, pandas"
```

---

## 许可与分发

* DeepSeek Harness 的 Electron shell 与 `dsh` runtime 是 DeepSeek 的**专有**软件
  （shell 的 `package.json` 标注 MIT，但源码未公开）。本仓库**不包含**任何
  DeepSeek 源码，只做格式转换与平台适配，产物仍受 DeepSeek 原始许可约束。
  **对外分发前请确认你已获得再分发授权。**
* LibreOffice Kit：MPL-2.0。
* Electron、Node.js、CPython、pnpm 及所有 npm 包保留各自原始许可。
* 本仓库的构建脚本（`build/`、`scripts/`）不含任何 DeepSeek 代码。
