import assert from 'node:assert/strict';
import test from 'node:test';
import { selectLinkPosition } from '../src/ego-article-links.js';

test('外链标题与导语文字相同，仍只在来源段插入', t => {
  const label = '最高人民法院发布第二批涉物业纠纷典型案例';
  const citation = `最高人民法院官网刊发。${label}。`;
  let selected;
  const editor = { focus() {} };
  const nodes = [`12月4日，${label}。`, citation].map(data => ({
    data,
    parentElement: { parentElement: editor, textContent: data, closest: () => null }
  }));
  const mocks = {
    NodeFilter: { SHOW_TEXT: 4 },
    document: {
      querySelector: () => editor,
      createTreeWalker() {
        let i = 0;
        return { nextNode: () => nodes[i++] };
      },
      createRange: () => ({ setStart(node) { this.node = node; }, setEnd() {} })
    },
    window: {
      getSelection: () => ({
        removeAllRanges() {},
        addRange(range) { selected = this.anchorNode = this.focusNode = range.node; },
        toString: () => ''
      })
    }
  };
  for (const [name, value] of Object.entries(mocks)) {
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => { delete globalThis[name]; });
  }
  const target = { body: '.ProseMirror', url: 'https://www.court.gov.cn/zixun/xiangqing/519391.html', text: label, unique: true };
  assert.equal(selectLinkPosition(target), false);
  assert.equal(selectLinkPosition({ ...target, blockText: citation }), true);
  assert.equal(selected, nodes[1]);
  assert.equal(selectLinkPosition({ ...target, blockText: '另一篇引用' }), false);
});
