#!/usr/bin/env node
import { TuiReaderApp } from './ui/app.js';

const VERSION = '0.1.0';

function printHelp(): void {
  console.log(`tuireader v${VERSION} — 终端 EPUB / MOBI 电子书阅读器 (支持 Kitty 图片渲染与 BookOrbit 同步)

用法:
  tuireader [选项] [电子书文件路径]

选项:
  --catalog        启动后直接进入 BookOrbit 远端书单
  --sync-config    启动后打开 BookOrbit 同步设置界面
  --proxy <url>    临时指定代理地址 (http:// / https:// / socks5://)
  --no-images      禁用 Kitty Graphics Protocol 图片渲染（强制文本占位模式）
  -h, --help       显示帮助信息
  -v, --version    显示版本号

示例:
  tuireader                         打开本地书架
  tuireader ./sample.epub           直接阅读指定 EPUB 电子书
  tuireader ./sample.mobi           直接阅读指定 MOBI 电子书
  tuireader --catalog               浏览并下载 BookOrbit 书库电子书
`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let initialBookPath: string | undefined;
  let openCatalogOnStart = false;
  let openSettingsOnStart = false;
  let disableImages = false;
  let proxyUrl: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '-h' || arg === '--help') {
      printHelp();
      return;
    }
    if (arg === '-v' || arg === '--version') {
      console.log(`tuireader v${VERSION}`);
      return;
    }
    if (arg === '--catalog') {
      openCatalogOnStart = true;
      continue;
    }
    if (arg === '--sync-config') {
      openSettingsOnStart = true;
      continue;
    }
    if (arg === '--no-images') {
      disableImages = true;
      continue;
    }
    if (arg === '--proxy') {
      proxyUrl = args[++i];
      if (!proxyUrl) {
        console.error('--proxy 需要指定代理地址，例如 --proxy http://127.0.0.1:7890');
        process.exitCode = 1;
        return;
      }
      continue;
    }
    if (arg.startsWith('--proxy=')) {
      proxyUrl = arg.slice('--proxy='.length);
      continue;
    }
    if (arg.startsWith('-')) {
      console.error(`未知参数: ${arg}\n运行 tuireader --help 查看用法。`);
      process.exitCode = 1;
      return;
    }
    initialBookPath = arg;
  }

  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.error('tuireader 需要在交互式终端 (TTY) 中运行。');
    process.exitCode = 1;
    return;
  }

  const app = new TuiReaderApp();
  await app.run({
    initialBookPath,
    openCatalogOnStart,
    openSettingsOnStart,
    disableImages,
    proxyUrl,
  });
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
