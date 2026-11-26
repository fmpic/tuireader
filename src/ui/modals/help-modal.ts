import { ANSI, drawBoxOverlay, padRightWidth } from '../ansi.js';

export function renderHelpModal(context: 'library' | 'catalog' | 'reader', rows: number, cols: number): string {
  const sections: Record<typeof context, [string, string][]> = {
    library: [
      ['j / k / ↑ / ↓', '上下选择本地书籍'],
      ['Enter', '打开选中电子书'],
      ['b', '切换到 BookOrbit 远端书单浏览与下载'],
      ['s', '手动同步当前选中书籍的阅读进度'],
      ['/', '按书名/作者过滤本地书架'],
      ['r', '重新扫描本地书籍目录'],
      ['c', '打开 BookOrbit 服务器与凭据设置'],
      ['q', '退出程序'],
    ],
    catalog: [
      ['j / k / ↑ / ↓', '浏览 BookOrbit 远端书单'],
      ['n / p', '下一页 / 上一页'],
      ['/', '关键词搜索 BookOrbit 书库'],
      ['f', '切换格式筛选 (全部 / EPUB / MOBI)'],
      ['o', '切换排序 (最近添加 / 最近阅读 / 标题 / 作者)'],
      ['Enter', '打开已下载书籍，或下载选中书籍'],
      ['d', '下载当前书籍 (多格式时可选择格式)'],
      ['c', 'BookOrbit 设置'],
      ['Esc / b', '返回本地书架'],
    ],
    reader: [
      ['j / k / ↑ / ↓', '逐行滚动正文与内嵌图片'],
      ['Space / PgDn', '向下翻页'],
      ['b / PgUp', '向上翻页'],
      ['h / l 或 [ / ]', '上一章 / 下一章'],
      ['g / G', '跳至本章开头 / 末尾'],
      ['t', '打开目录 (TOC) 跳转'],
      ['i', '全屏查看当前章节图片 (Kitty 协议)'],
      ['I', '开关正文内嵌图片渲染'],
      ['s', '手动与 BookOrbit 同步阅读进度'],
      ['/', '书内全文关键词搜索 (n/N 切换结果)'],
      ['- / +', '缩小 / 加宽正文版心宽度'],
      ['q / Esc', '保存本地进度并返回书架'],
    ],
  };

  const titleMap = {
    library: '快捷键帮助 — 本地书架',
    catalog: '快捷键帮助 — BookOrbit 书单',
    reader: '快捷键帮助 — 正文阅读器',
  };

  const rowsList = sections[context];
  const boxW = Math.min(66, cols - 4);
  const innerW = boxW - 2;

  const lines = [''];
  for (const [k, desc] of rowsList) {
    lines.push(
      `  ${ANSI.bold}${ANSI.fgBrightCyan}${padRightWidth(k, 18)}${ANSI.reset} ${padRightWidth(desc, innerW - 22)}`,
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
