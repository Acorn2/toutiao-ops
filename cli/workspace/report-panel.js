import { computed, h, ref, shallowReactive } from '/vue.js';
import { TopicCards } from './topic-cards.js';
import { CustomSelect } from './custom-select.js';

const reports = { works: '作品数据', 'content-detail': '单篇详情', fans: '粉丝画像', income: '收益' };
const workTypes = { all: '全部类型', article: '文章', weitoutiao: '微头条', video: '视频' };
const incomeTypes = { all: '总览', article: '图文收益', video: '视频收益' };
const ideas = { activity: '创作活动', hotspot: '热点推荐' };
const fanGroups = { gender: '性别分布', age: '年龄分布', region: '地域分布', devicePrice: '机型价格分布' };
const clock = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

function rows(values) {
  return h('dl', { class: 'report-metrics' }, values.map(item => {
    const percent = item.value.match(/^(\d+(?:\.\d+)?)%$/)?.[1];
    return h('div', { class: ['report-metric', { highlight: item.highlight }], key: item.label }, [
      h('dt', [
        item.label,
        item.tone ? h('span', { class: ['report-metric-tag', item.tone] }, item.tone === 'good' ? '良好' : '待提升') : null,
      ]),
      h('dd', item.value),
      percent !== undefined && Number(percent) <= 100 && h('meter', { min: 0, max: 100, value: Number(percent), 'aria-label': `${item.label}占比` }),
    ]);
  }));
}

function itemList(items) {
  return h('ul', { class: 'records report-list' }, items.map(item => {
    const url = /^https:\/\/(?:mp\.toutiao\.com|www\.toutiao\.com|toutiao\.com)\//.test(item.url || '') ? item.url : null;
    const details = [item.description, item.note, item.status, item.heat && `热度 ${item.heat}`, item.reward && `奖励 ${item.reward}`,
      item.deadline && `截止 ${item.deadline}`, item.reads && `阅读 ${item.reads}`, item.discussions && `讨论 ${item.discussions}`].filter(Boolean);
    return h('li', { class: 'record', key: item.title + (url || '') }, [
      h('div', { class: 'record-body' }, [
        url ? h('a', { class: 'record-title', href: url, target: '_blank', rel: 'noreferrer' }, item.title)
          : h('span', { class: 'record-title' }, item.title),
        details.length ? h('span', { class: 'record-meta' }, details.join(' · ')) : null,
      ]),
    ]);
  }));
}

export const ReportPanel = {
  props: ['account', 'request', 'mode', 'work', 'snapshots', 'notices', 'copy', 'onDraftTopic'],
  setup(props) {
    const kind = ref(props.mode === 'inspiration' ? 'inspiration' : props.work ? 'content-detail' : 'works');
    const workType = ref('all');
    const incomeType = ref('all');
    const inspirationType = ref('activity');
    const workPeriod = ref('7d');
    const incomePeriod = ref('7d');
    const contentId = ref(props.work?.id || '');
    const contentType = ref(props.work?.type === 'video' ? '3' : '2');
    const snapshots = shallowReactive(props.snapshots);
    const notices = shallowReactive(props.notices);
    const failure = ref('');
    const busy = ref(false);
    const query = computed(() => {
      const key = kind.value;
      if (key === 'works') return { kind: key, type: workType.value, period: workPeriod.value };
      if (key === 'income') return { kind: key, type: incomeType.value, period: incomePeriod.value };
      if (key === 'inspiration') return { kind: key, type: inspirationType.value };
      if (key === 'content-detail') return { kind: key, contentId: contentId.value.trim(), contentType: contentType.value };
      return { kind: key };
    });
    const bindingKey = computed(() => JSON.stringify([props.account.account, props.account.binding]));
    const keyFor = filters => JSON.stringify([props.account.account, props.account.binding, filters]);
    const queryKey = computed(() => keyFor(query.value));
    const current = computed(() => snapshots.get(queryKey.value) || null);
    const topicEnabled = computed(() => props.mode === 'inspiration' && props.account.ego_profile_bound);
    const platform = computed(() => Object.fromEntries(Object.keys(ideas).map(type =>
      [type, snapshots.get(keyFor({ kind: 'inspiration', type }))?.items || []])));
    const detail = computed(() => kind.value === 'content-detail');
    const disabled = computed(() => busy.value || !props.account.ego_profile_bound);
    const recentArticles = computed(() => {
      const list = props.account.publications?.articles || [];
      return list.map(a => {
        const m = (a.url || '').match(/\/(?:item|article|i|group)\/(\d+)\//);
        return { id: m?.[1] || '', title: a.title };
      }).filter(a => a.id);
    });

    async function refresh() {
      if (disabled.value) return;
      const filters = query.value;
      if (detail.value && !/^[1-9]\d{0,23}$/.test(filters.contentId)) {
        failure.value = '请输入数字作品 ID 或从上方下拉选择文章。';
        return;
      }
      const key = queryKey.value;
      failure.value = '';
      busy.value = true;
      try {
        const result = await props.request('/api/reports', { account: props.account.account, binding: props.account.binding, ...filters });
        snapshots.set(key, result);
        if (snapshots.size > 32) snapshots.delete(snapshots.keys().next().value);
      } catch (error) {
        if (error.code === 'REPORT_FORBIDDEN') snapshots.delete(key);
        if (['ACCOUNT_BINDING_CHANGED', 'ACCOUNT_MISMATCH', 'EGO_ACCOUNT_UNBOUND', 'AUTH_REQUIRED'].includes(error.code)) {
          for (const entry of snapshots.keys()) {
            if (JSON.parse(entry)[0] === props.account.account) snapshots.delete(entry);
          }
        }
        failure.value = error.message;
      } finally { busy.value = false; }
    }

    function select(label, model, options) {
      return h(CustomSelect, {
        label,
        options,
        modelValue: model.value,
        disabled: disabled.value,
        onChange: val => { model.value = val; failure.value = ''; },
      });
    }

    function computeDerivedMetrics(metrics) {
      if (!metrics || !Array.isArray(metrics)) return [];
      let impressions = 0;
      let clicks = 0;
      let likes = 0;
      let comments = 0;
      for (const m of metrics) {
        const val = parseFloat(String(m.value).replace(/[^\d.]/g, '')) || 0;
        if (/展现/i.test(m.label)) impressions = val;
        else if (/打开|阅读/i.test(m.label)) clicks = val;
        else if (/点赞/i.test(m.label)) likes = val;
        else if (/评论/i.test(m.label)) comments = val;
      }
      const derived = [...metrics];
      if (impressions > 0 && clicks > 0) {
        const ctr = (clicks / impressions) * 100;
        derived.push({
          label: '点击打开率 (CTR)',
          value: `${ctr.toFixed(2)}%`,
          highlight: true,
          tone: ctr >= 2 ? 'good' : 'warn',
        });
      }
      if (clicks > 0 && (likes > 0 || comments > 0)) {
        const rate = ((likes + comments) / clicks) * 100;
        derived.push({
          label: '互动率',
          value: `${rate.toFixed(2)}%`,
          highlight: true,
          tone: rate >= 1 ? 'good' : 'warn',
        });
      }
      return derived;
    }

    function renderResult(report) {
      if (report.state === 'empty') return h('p', { class: 'content-empty' }, '当前筛选暂无数据。');
      if (report.items) return itemList(report.items);
      const sections = [
        report.metrics?.length && rows(computeDerivedMetrics(report.metrics)),
        report.distributions && h('div', { class: 'report-distributions' },
          Object.entries(fanGroups).map(([key, title]) => h('section', { class: 'report-group', key }, [
            h('h3', title), report.distributions[key] ? rows(report.distributions[key]) : h('p', { class: 'sync-meta' }, '此项暂无可读取数据。'),
          ]))),
        report.preferences?.works.length && h('section', { class: 'report-group' }, [h('h3', '粉丝看过的作品'), itemList(report.preferences.works)]),
        report.preferences?.authors.length && h('section', { class: 'report-group' }, [h('h3', '粉丝关注的作者'), itemList(report.preferences.authors)]),
      ];
      return h('div', { class: 'report-results' }, sections);
    }

    return () => h('section', { class: 'card content-panel report-panel', 'aria-labelledby': 'report-heading', 'aria-busy': busy.value }, [
      h('div', { class: 'content-tools' }, [
        h('h2', { id: 'report-heading' }, kind.value === 'inspiration' ? '创作灵感' : reports[kind.value]),
        kind.value !== 'inspiration' && h('nav', { class: 'report-nav', 'aria-label': '数据查询' }, Object.entries(reports).map(([key, label]) =>
          h('button', { key, type: 'button', class: ['workspace-section', { selected: kind.value === key }], disabled: busy.value,
            'aria-pressed': kind.value === key, onClick: () => { kind.value = key; failure.value = ''; } }, label))),
        h('form', { class: 'content-controls', onSubmit: event => { event.preventDefault(); void refresh(); } }, [
          kind.value === 'works' && select('作品类型', workType, workTypes),
          kind.value === 'income' && select('收益类型', incomeType, incomeTypes),
          ['works', 'income'].includes(kind.value) && select('时间范围', kind.value === 'works' ? workPeriod : incomePeriod, { '7d': '近 7 天', '30d': '近 30 天' }),
          kind.value === 'inspiration' && select('灵感类型', inspirationType, ideas),
          detail.value && recentArticles.value.length > 0 && h(CustomSelect, {
            label: '选择文章',
            modelValue: contentId.value,
            placeholder: '— 从已发布文章中快捷选择 —',
            disabled: disabled.value,
            options: [
              { value: '', label: '— 从已发布文章中快捷选择 —' },
              ...recentArticles.value.map(a => ({ value: a.id, label: a.title.slice(0, 24) })),
            ],
            onChange: val => { contentId.value = val; failure.value = ''; },
          }),
          detail.value && h('label', { class: 'content-filter' }, [h('span', '作品 ID'), h('input', {
            value: contentId.value, maxlength: 24, inputmode: 'numeric', required: true, disabled: disabled.value,
            placeholder: recentArticles.value.length > 0 ? '选择上方文章或输入 ID' : '输入数字 ID',
            onInput: event => { contentId.value = event.target.value; failure.value = ''; },
          })]),
          detail.value && select('作品类型', contentType, { '2': '文章或微头条', '3': '视频' }),
          h('button', { type: 'submit', class: 'action primary', disabled: disabled.value },
            busy.value ? '正在读取…' : current.value ? '刷新数据' : '读取数据'),
        ]),
        detail.value && props.work?.id === contentId.value && h('p', { class: 'sync-meta' }, props.work.title),
        current.value && h('p', { class: 'sync-meta', role: 'status' }, [current.value.date_range, `上次读取 ${clock.format(new Date(current.value.synced_at))}`].filter(Boolean).join(' · ')),
        failure.value && h('p', { class: 'sync-error content-error', role: 'alert' }, current.value ? `${failure.value} 正在显示上次读取结果。` : failure.value),
      ]),
      topicEnabled.value && h(TopicCards, { publications: props.account.publications, platform: platform.value,
        notices: notices.get(bindingKey.value) || [], copy: props.copy, onDraft: props.onDraftTopic, onAdd: item => {
          const key = bindingKey.value;
          notices.set(key, [item, ...(notices.get(key) || [])].slice(0, 30));
        } }),
      current.value ? renderResult(current.value) : h('p', { class: 'content-empty' }, !props.account.ego_profile_bound
        ? '绑定 Ego Profile 后可以读取这个账号的数据。' : busy.value ? '正在从头条创作后台读取。'
          : failure.value ? '这次读取未取得可核对的数据。' : '点击「读取数据」查询当前筛选。'),
    ]);
  },
};
