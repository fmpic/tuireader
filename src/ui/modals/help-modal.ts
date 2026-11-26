import { ANSI, drawBoxOverlay, padRightWidth } from '../ansi.js';
import { ICONS } from '../icons.js';

export function renderHelpModal(context: 'library' | 'catalog' | 'reader', rows: number, cols: number): string {
  const sections: Record<typeof context, [string, string][]> = {
    library: [
      ['j / k / ↑ / ↓', '上下选择本地书籍'],
      ['C-d / C-u', '向下 / 向上半页'],
      ['C-f / C-b', '向下 / 向上整页'],
      ['gg / G', '跳至列表顶部 / 底部'],
      ['l / Enter', '打开选中电子书'],
      ['b', '切换到 BookOrbit 远端书单浏览与下载'],
      ['s', '手动同步当前选中书籍的阅读进度'],
      ['/', '按书名/作者过滤本地书架 (Esc 清除)'],
      ['r / c', '重新扫描本地目录 / BookOrbit 设置'],
      [':', '命令模式 (:bo / :sync / :config / :q)'],
      ['q', '退出程序'],
    ],
    catalog: [
      ['j / k / ↑ / ↓', '上下浏览 BookOrbit 远端书单'],
      ['C-d / C-u', '向下 / 向上半页'],
      ['gg / G', '跳至本页顶部 / 底部'],
      ['L / H 或 ] / [', '下一页 / 上一页 (支持 C-f / C-b)'],
      ['l / Enter', '打开已下载书籍，或下载选中书籍'],
      ['d', '下载当前书籍 (多格式时可选择格式)'],
      ['/', '关键词搜索 BookOrbit 书库'],
      ['f / o / r', '格式筛选 / 切换排序 / 刷新'],
      ['c', 'BookOrbit 设置'],
      ['h / q / Esc', '返回本地书架 (C-o 返回)'],
    ],
    reader: [
      ['j / k / ↑ / ↓', '逐行滚动本章正文与内嵌图片'],
      ['C-d / C-u', '向下 / 向上滚动半页'],
      ['C-f / C-b / Space', '向下 / 向上翻整页 (PgDn / PgUp)'],
      ['gg / G', '跳至本章开头 / 末尾'],
      ['h / l', '上一章末尾 / 下一章开头'],
      ['v', '进入光标模式，再按 v 拉选区，Enter 划线 / d 删除'],
      ['K (Shift+K)', '光标停在划线上时弹出批注弹框，添加或编辑批注'],
      ['m / H', '打开划线列表弹窗（支持跳转、按 K 改批注、d 删除）'],
      ['t', '打开目录 (TOC) 跳转'],
      ['i / I', '全屏看图 (Kitty) / 开关正文内嵌图片'],
      ['s', '与 BookOrbit 双向同步阅读进度与划线批注'],
      ['/ / n / N', '书内全文搜索 / 下一个 / 上一个匹配'],
      ['- / +', '缩小 / 加宽正文版心宽度'],
      [':', '命令模式 (:50% 跳转进度 / :3 跳第3章 / :sync / :q)'],
      ['q / Esc / C-o', '保存本地进度并返回书架'],
    ],
  };

  const titleMap = {
    library: `${ICONS.help} 快捷键帮助 (Vim) — 本地书架`,
    catalog: `${ICONS.help} 快捷键帮助 (Vim) — BookOrbit 书单`,
    reader: `${ICONS.help} 快捷键帮助 (Vim) — 正文阅读器`,
  };

  const rowsList = sections[context];
  const boxW = Math.min(72, cols - 4);
  const innerW = boxW - 2;

  const lines = [''];
  for (const [k, desc] of rowsList) {
    lines.push(
      `  ${ANSI.bold}${ANSI.fgBrightCyan}${padRightWidth(k, 20)}${ANSI.reset} ${padRightWidth(desc, innerW - 24)}`,
    );
  }
  lines.push('');

  return drawBoxOverlay(
    rows,
    cols,
    boxW,
    lines.length + 3,
    titleMap[context],
    lines,
    '按任意键关闭帮助',
  );
}
