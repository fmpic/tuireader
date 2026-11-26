# TUIReader

终端电子书阅读器，支持 **EPUB** 与 **MOBI** 格式、**Kitty Graphics Protocol** 图片渲染（章节内嵌 + 全屏预览 + 封面展示）以及基于 **BookOrbit** 的远端书单下载与手动阅读进度同步。

## 主要特性

- **格式支持**：EPUB 2 / EPUB 3（OPF、NAV / NCX 目录、内嵌与封面图片）与 MOBI（PalmDB、PalmDOC LZ77 / HUFF-CDIC 解压、EXTH 元数据、分章与内嵌图片）。
- **Kitty Graphics Protocol 图片渲染**：
  - 阅读正文时直接内嵌渲染图片，支持随滚动自动垂直裁剪（不溢出顶栏/底栏）。
  - 按 `i` 进入全屏高清图片预览，支持 `h`/`l` 切换本章图片。
  - 在本地书架和 BookOrbit 远端书单中渲染书籍封面。
  - 支持 `tmux` DCS passthrough；在不支持 Kitty 协议的终端下自动降级为文本占位。
- **BookOrbit 集成**（兼容 BookOrbit KOReader 插件协议）：
  - 使用 BookOrbit 网页端 _Settings → KOReader_ 生成的凭据登录并测试连通性。
  - 分页浏览、关键词搜索、格式筛选（EPUB/MOBI）远端书单，一键选择下载到本地书库。
  - 基于与 KOReader 一致的 Partial MD5 哈希匹配书籍，按 `s` 手动触发双向阅读进度同步（存在差异时弹窗选择跳转远端或推送本地），并按 BookOrbit 插件协议双向同步划线与批注。

## 安装与运行

```bash
npm install
npm run build
```

本项目使用 `sharp` 处理图片，实际的图像处理由其底层原生库 `libvips` 完成。如果检测到符合版本要求的系统 `libvips`，它默认会在本机编译 `sharp`，可以强制安装预编译库

```bash
SHARP_IGNORE_GLOBAL_LIBVIPS=1 npm install
npm run build
```

### 启动方式

```bash
# 打开本地书架
node dist/cli.js

# 直接阅读指定电子书
node dist/cli.js ./path/to/book.epub
node dist/cli.js ./path/to/book.mobi

# 启动时直接进入 BookOrbit 书单或设置
node dist/cli.js --catalog
node dist/cli.js --sync-config

# 临时指定公司/本地代理（也可在设置界面的「代理地址」中持久化，或留空自动读取 HTTPS_PROXY/HTTP_PROXY/ALL_PROXY）
node dist/cli.js --proxy http://127.0.0.1:7890
node dist/cli.js --proxy socks5://127.0.0.1:1080

# 禁用 Kitty 图片渲染
node dist/cli.js --no-images ./path/to/book.epub
```

## 常用快捷键（Vim 风格）

> 界面使用 **Nerd Font** 图标，建议在终端中配置任意 Nerd Font 字体（如 JetBrainsMono Nerd Font）。

- **本地书架**：`j/k` 移动、`C-d/C-u` 半页、`C-f/C-b` 整页、`gg/G` 首尾、`l/Enter` 阅读、`b` BookOrbit 书单、`s` 手动同步、`c` 设置、`/` 过滤、`r` 扫描下载目录、`:` 命令模式、`q` 退出
- **BookOrbit 书单**：`j/k` 移动、`C-d/C-u` 半页、`gg/G` 首尾、`H/L`（或 `[/]`、`C-b/C-f`）翻页、`/` 搜索、`f` 筛选格式、`o` 切换排序、`l/Enter` 打开或下载、`d` 下载、`h/q/Esc` 返回书架
- **正文阅读**：`j/k`（或 `C-e/C-y`）滚行、`C-d/C-u` 半页、`C-f/C-b/Space` 翻整页、`gg/G` 本章首尾、`h/l` 切换上下章节、`v` 光标/选区划线（`Enter` 确认、划线上按 `K` 弹出批注弹框、`d` 删除）、`m`/`H` 划线列表弹窗、`t` 目录、`i` 全屏看图、`I` 开关内嵌图、`s` 手动同步进度与划线批注、`/` 书内搜索（`n/N` 切换匹配）、`- / +` 调整版心宽度、`:` 命令模式（`:50%` 跳进度、`:3` 跳第 3 章、`:marks` 划线列表、`:sync`、`:toc`、`:q`、`:qa`）、`q/Esc/C-o` 返回书架

## 开发与测试

```bash
npm run typecheck
npm run build
npm test
```
