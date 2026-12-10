import { computed, h, ref } from '/vue.js';
import { makeTopicCards, topicSourceUrl } from './topic-rules.js';

const shortTime = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
export const TopicCards = {
  props: ['publications', 'platform', 'notices', 'onAdd', 'copy', 'onDraft'],
  setup(props) {
    const title = ref('');
    const url = ref('');
    const error = ref('');
    const expanded = ref(false);
    const cards = computed(() => makeTopicCards({ articles: props.publications?.articles, notices: props.notices, ...props.platform }));

    function draftFromTopic(card) {
      const template = [
        `# ${card.title}`,
        '',
        `> 选题领域：${card.category}`,
        `> 核心视角：${card.angle}`,
        '',
        '## 官方参考来源',
        ...card.sources.map(s => `- [${s.label}](${s.url})${s.date ? `（${s.date}）` : ''}`),
        '',
        '## 待核查事项',
        ...card.checks.map(c => `- [ ] ${c}`),
        '',
        '## 正文提纲',
        '### 一、核心政策背景与最新变化',
        '',
        '### 二、适用人群与申报条件',
        '',
        '### 三、具体流程与所需材料',
        '',
        '### 四、常见疑问与办理建议',
        '',
      ].join('\n');

      if (props.copy) {
        props.copy(template, '已复制起草大纲', `topic:${card.key}`);
      }
      if (props.onDraft) {
        props.onDraft(card);
      }
    }

    function add(event) {
      event.preventDefault();
      const clean = topicSourceUrl(url.value.trim());
      if (!clean || !title.value.trim()) { error.value = '请填入线索标题及有效的 HTTPS 来源链接。'; return; }
      if (props.notices.some(item => item.title === title.value.trim() && item.url === clean)) {
        error.value = '这条线索已添加。';
        return;
      }
      props.onAdd({ title: title.value.trim().slice(0, 180), url: clean });
      title.value = '';
      url.value = '';
      error.value = '';
    }
    function field(label, model, attrs) {
      return h('label', { class: 'content-filter' }, [h('span', label), h('input', { ...attrs, required: true,
        value: model.value, onInput: event => { model.value = event.target.value; error.value = ''; } })]);
    }
    return () => h('section', { class: 'topic-section', 'aria-labelledby': 'topic-heading' }, [
      h('h3', { id: 'topic-heading' }, '选题卡'),
      props.publications?.synced_at && h('p', { class: 'sync-meta' }, `历史稿件快照 · ${shortTime.format(new Date(props.publications.synced_at))}`),
      h('details', { class: 'topic-add' }, [
        h('summary', '添加官方通知线索'),
        h('form', { class: 'content-controls', onSubmit: add }, [
          field('通知标题', title, { maxlength: 180 }), field('来源链接', url, { type: 'url', placeholder: 'https://', maxlength: 500 }),
          h('button', { type: 'submit', class: 'action secondary' }, '加入选题卡'),
        ]),
        error.value && h('p', { role: 'alert', class: 'sync-error content-error' }, error.value),
      ]),
      cards.value.length ? h('ol', { class: 'topic-list' }, cards.value.slice(0, expanded.value ? cards.value.length : 6).map(card =>
        h('li', { key: card.key }, [
          h('article', { class: 'topic-card' }, [
            h('p', { class: 'record-meta' }, [card.category, card.fromPriorWork ? '旧稿复核' : '待核查线索'].join(' · ')),
            h('h4', card.title),
            h('p', card.angle),
            h('ul', { class: 'topic-sources', 'aria-label': '来源' }, card.sources.map(source => h('li', { key: source.kind + source.url }, [
              h('a', { href: source.url, target: '_blank', rel: 'noreferrer' }, source.label),
              source.date && h('span', { class: 'record-meta' }, source.date),
            ]))),
            h('h5', '待核查事项'),
            h('ul', { class: 'topic-checks' }, [...card.checks, card.fromPriorWork ? '对照旧稿和最新官方原文，确认哪些信息有新增或变化。' :
              '定位并核对官方原文及发布日期。'].map(check => h('li', { key: check }, check))),
            h('div', { class: 'topic-card-actions' }, [
              h('button', {
                type: 'button', class: 'action secondary small topic-draft-btn',
                onClick: () => draftFromTopic(card),
              }, '以此选题起草'),
            ]),
          ]),
        ]))) : h('p', { class: 'sync-meta' }, '读取平台线索或添加官方通知后，可生成选题卡。'),
      cards.value.length > 6 && h('button', { type: 'button', class: 'action secondary', 'aria-expanded': expanded.value,
        onClick: () => { expanded.value = !expanded.value; } }, expanded.value ? '收起选题卡' : `查看全部 ${cards.value.length} 张`),
    ]);
  },
};
