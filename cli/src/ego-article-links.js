import { fail } from './errors.js';

const BODY = '.ProseMirror[contenteditable="true"]';
const TOOL = '.syl-toolbar-tool.link.static button';
const DIALOG = '[role="dialog"]:has(.byte-tabs-header-title)';
const TAB = `${DIALOG} .byte-tabs-header-title:text-is("外部链接")`;
const FIELD = `${DIALOG} .byte-tabs-content-item-active input[placeholder="填写链接地址"]`;
const CONFIRM = `${DIALOG} button.byte-btn-primary`;

export function selectLinkPosition({ body, url, text, replace, unique, blockText }) {
  const editor = document.querySelector(body);
  if (!editor) return false;
  const address = new URL(url).href;
  const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
  let matches = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.parentElement.closest('a, pre, code, syl-inline, [contenteditable="false"], .syl-placeholder')) continue;
    const start = node.data.indexOf(text);
    if (start === -1) continue;
    const end = start + text.length;
    matches.push({ node, start, end, repeated: unique && node.data.indexOf(text, end) !== -1 });
    if (!unique) break;
  }
  if (matches.length > 1 && blockText) {
    const normalize = value => value.replace(/\s+/g, ' ').trim();
    const expectedBlock = normalize(blockText);
    matches = matches.filter(({ node }) => {
      let block = node.parentElement;
      while (block.parentElement && block.parentElement !== editor) block = block.parentElement;
      return normalize(block.textContent) === expectedBlock;
    });
  }
  if (matches.length !== 1 || matches[0].repeated) return false;
  const { node, start, end } = matches[0];
  if (replace && (end !== node.length ||
    node.nextSibling?.querySelector?.(':scope > mask > a.pgc-link[href]')?.href !== address)) return false;
  editor.focus();
  const range = document.createRange();
  range.setStart(node, replace ? start : end);
  range.setEnd(node, end);
  const selection = window.getSelection();
  selection.removeAllRanges();
  selection.addRange(range);
  return selection.anchorNode === node && selection.focusNode === node
    && selection.toString() === (replace ? text : '');
}

export async function insertEgoPlainCitation(page, { url, afterText, blockText }) {
  if (!await page.evaluate(selectLinkPosition, { body: BODY, url, text: afterText, unique: true, blockText })) {
    fail('EXTERNAL_LINK_POSITION_LOST', '无法定位官方来源网址在正文中的唯一位置');
  }
  await page.keyboard.paste(`（${url}）`);
}

export async function insertEgoExternalLinks(page, links) {
  // With shared prefixes, remove the longer raw address first.
  const ordered = links.map(link => typeof link === 'string' ? { url: link, text: link, unique: false }
    : { url: link.url, text: link.afterText, unique: true, blockText: link.blockText }).sort((a, b) => b.text.length - a.text.length);
  for (const link of ordered) {
    const { url } = link;
    const args = { body: BODY, ...link };
    if (!await page.evaluate(selectLinkPosition, args)) fail('EXTERNAL_LINK_POSITION_LOST', '无法定位正文中的外链位置');
    let action = '打开链接工具';
    try {
      await page.click(TOOL, { label: '打开正文链接工具' });
      action = '切换外部链接';
      await page.click(TAB, { label: '选择外部链接' });
      await page.waitForSelector(FIELD, { state: 'visible', timeout: 8000 });
      action = '填写链接地址';
      await page.fill(FIELD, url);
      const ready = await page.evaluate(({ dialog, field, url }) => {
        const input = document.querySelector(field);
        return input?.value === url && input.closest(dialog)?.querySelector('.byte-tabs-header-title.active')?.textContent.trim() === '外部链接';
      }, { dialog: DIALOG, field: FIELD, url });
      if (!ready) fail('EXTERNAL_LINK_ADDRESS_MISMATCH', '外部链接弹窗未接收正确地址');
      action = '确认插入链接';
      const confirm = await page.evaluate(selector => {
        const buttons = [...document.querySelectorAll(selector)];
        return buttons.length === 1 && buttons[0].getBoundingClientRect().height > 0
          && !buttons[0].disabled && buttons[0].textContent.trim() === '确定';
      }, CONFIRM);
      if (!confirm) fail('EXTERNAL_LINK_CONFIRM_UNAVAILABLE', '未确认外部链接弹窗的确定按钮');
      await page.click(CONFIRM, { label: '确认插入外部链接' });
      action = '等待头条返回链接';
      await page.waitForSelector(FIELD, { state: 'hidden', timeout: 26000 });
    } catch (error) {
      if (['EXTERNAL_LINK_ADDRESS_MISMATCH', 'EXTERNAL_LINK_CONFIRM_UNAVAILABLE'].includes(error.code)) throw error;
      fail('EXTERNAL_LINK_INSERT_FAILED', `外部链接处理失败（${action}）`);
    }
    if (link.unique) continue;
    if (!await page.evaluate(selectLinkPosition, { ...args, replace: true })) {
      fail('EXTERNAL_LINK_POSITION_LOST', '无法核对原网址和插入链接的位置，已保留原网址');
    }
    await page.keyboard.press('Backspace');
  }
}
