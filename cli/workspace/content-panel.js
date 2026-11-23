import { computed, h, ref, shallowReactive } from '/vue.js';
import { CustomSelect } from './custom-select.js';

const types = { all: '全部类型', article: '文章', weitoutiao: '微头条', video: '视频' };
const statuses = { published: '已发布', reviewing: '审核中', rejected: '审核未通过' };
const limit = 20;
const timestamp = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const publicWork = /^https:\/\/www\.toutiao\.com\/(?:[ia](\d+)|(?:item|article|video|w|group)\/(\d+))\/$/;

const shapes = {
  eye: [
    ['path', { d: 'M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z' }],
    ['circle', { cx: 12, cy: 12, r: 3 }],
  ],
  comment: [
    ['path', { d: 'M7.9 20A9 9 0 1 0 4 16.1L2 22Z' }],
  ],
  like: [
    ['path', { d: 'M7 10v12' }],
    ['path', { d: 'M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h3' }],
  ],
  sync: [
    ['path', { d: 'M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8' }],
    ['path', { d: 'M21 3v5h-5' }],
    ['path', { d: 'M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16' }],
    ['path', { d: 'M8 16H3v5' }],
  ],
};

function icon(name, extraClass) {
  return h('svg', {
    class: ['icon', extraClass], viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
    'stroke-width': 1.7, 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
    'aria-hidden': 'true', focusable: 'false',
  }, (shapes[name] || []).map(([tag, attrs]) => h(tag, attrs)));
}

function formatCount(val) {
  if (val == null || val === '') return '—';
  const num = Number(String(val).replace(/,/g, ''));
  if (!Number.isNaN(num) && num >= 10000) {
    return (num / 10000).toFixed(1).replace(/\.0$/, '') + '万';
  }
  return String(val);
}

export const ContentPanel = {
  props: ['account', 'request', 'snapshots', 'onDetail'],
  setup(props) {
    const type = ref('all');
    const status = ref('published');
    const page = ref(1);
    const busy = ref(false);
    const error = ref('');
    const snapshotUsable = ref(true);
    const snapshots = shallowReactive(props.snapshots);
    const scope = computed(() => [props.account.account, props.account.binding, type.value, status.value]);
    const key = computed(() => JSON.stringify([...scope.value, page.value]));
    const current = computed(() => {
      if (!props.account.ego_profile_bound || !snapshotUsable.value) return null;
      const live = snapshots.get(key.value);
      if (live) return live;
      const snapshot = props.account.publications;
      const offset = (page.value - 1) * limit;
      if (status.value !== 'published' || !['all', 'article'].includes(type.value) ||
        !snapshot?.articles?.length || !snapshot.synced_at || offset >= snapshot.articles.length) return null;
      return { total: snapshot.articles.length, synced_at: snapshot.synced_at, historical: true,
        items: snapshot.articles.slice(offset, offset + limit).map(article => {
          const link = publicWork.exec(article.url || '');
          return { ...article, id: link?.[1] || link?.[2] || null, type: 'article', status: 'published' };
        }) };
    });
    const pages = computed(() => {
      if (!props.account.ego_profile_bound || !snapshotUsable.value) return 1;
      const latest = [...snapshots].findLast(([entry]) => {
        const cachedScope = JSON.parse(entry);
        return scope.value.every((value, index) => value === cachedScope[index]);
      })?.[1];
      return Math.max(1, Math.ceil((latest?.total ?? current.value?.total ?? 0) / limit));
    });

    async function refresh() {
      if (busy.value || !props.account.ego_profile_bound) return;
      const { account, binding } = props.account;
      const snapshotKey = key.value;
      busy.value = true;
      error.value = '';
      try {
        const result = await props.request('/api/content/list', { account, binding, type: type.value, status: status.value, page: page.value, limit });
        snapshotUsable.value = true;
        if (result.total > 0 && page.value > Math.ceil(result.total / limit)) {
          page.value = 1;
          error.value = '作品总数已变化，请重新读取第一页。';
          snapshots.delete(snapshotKey);
        } else {
          snapshots.delete(snapshotKey);
          snapshots.set(snapshotKey, result);
          if (snapshots.size > 40) snapshots.delete(snapshots.keys().next().value);
        }
      } catch (failure) {
        if (['ACCOUNT_BINDING_CHANGED', 'ACCOUNT_MISMATCH', 'EGO_ACCOUNT_UNBOUND'].includes(failure.code)) {
          snapshotUsable.value = false;
          for (const entry of snapshots.keys()) {
            if (JSON.parse(entry)[0] === account) snapshots.delete(entry);
          }
        }
        error.value = failure.message;
      } finally { busy.value = false; }
    }

    function filter(label, selected, options) {
      return h(CustomSelect, {
        label,
        options,
        modelValue: selected.value,
        disabled: busy.value || !props.account.ego_profile_bound,
        onChange: val => {
          selected.value = val;
          page.value = 1;
          error.value = '';
        },
      });
    }

    function jump(number) {
      page.value = number;
      error.value = '';
    }

    function row(item, index) {
      const link = publicWork.test(item.url || '') ? item.url : null;
      const typeLabel = types[item.type] || '作品';
      const statusLabel = statuses[item.status] || '已发布';
      const readsVal = item.reads != null ? String(item.reads) : null;
      const commentsVal = item.comments != null ? String(item.comments) : null;
      const likesVal = item.likes != null ? String(item.likes) : null;

      return h('li', { class: 'record content-record', key: `${item.type}:${item.id || index}` }, [
        h('div', { class: 'record-body' }, [
          h('div', { class: 'record-title-wrap' }, [
            link ? h('a', { class: 'record-title', href: link, target: '_blank', rel: 'noreferrer' }, item.title)
                 : h('span', { class: 'record-title' }, item.title),
          ]),
          h('div', { class: 'record-meta' }, [
            h('span', { class: 'chip' }, typeLabel),
            h('span', { class: ['chip', { ok: item.status === 'published' }] }, statusLabel),
            item.date && h('span', { class: 'meta-time' }, item.date),
          ].filter(Boolean)),
        ]),
        h('div', { class: 'content-stats' }, [
          h('div', {
            class: ['content-stat-badge', { highlight: Number(readsVal) > 0 }],
            title: readsVal ? `阅读或播放量: ${readsVal}` : '点击上方「刷新实时数据」获取最新阅读量',
          }, [
            icon('eye'),
            h('span', { class: 'stat-label' }, '阅读'),
            h('strong', { class: 'stat-num' }, formatCount(readsVal)),
          ]),
          h('div', {
            class: ['content-stat-badge', { highlight: Number(commentsVal) > 0 }],
            title: commentsVal ? `评论数: ${commentsVal}` : '点击上方「刷新实时数据」获取最新评论数',
          }, [
            icon('comment'),
            h('span', { class: 'stat-label' }, '评论'),
            h('strong', { class: 'stat-num' }, formatCount(commentsVal)),
          ]),
          likesVal != null && h('div', {
            class: ['content-stat-badge', { highlight: Number(likesVal) > 0 }],
            title: `点赞数: ${likesVal}`,
          }, [
            icon('like'),
            h('span', { class: 'stat-label' }, '点赞'),
            h('strong', { class: 'stat-num' }, formatCount(likesVal)),
          ]),
        ].filter(Boolean)),
        item.id && ['article', 'video', 'weitoutiao'].includes(item.type) &&
          h('button', {
            type: 'button',
            class: 'action secondary small',
            title: '查看该作品深度表现与互动率',
            onClick: () => props.onDetail(item),
          }, '数据详情'),
      ]);
    }

    return () => h('section', { class: 'card content-panel', 'aria-labelledby': 'content-heading', 'aria-busy': busy.value }, [
      h('div', { class: 'content-tools' }, [
        h('h2', { id: 'content-heading' }, '作品列表'),
        h('div', { class: 'content-controls' }, [
          filter('类型', type, types), filter('状态', status, statuses),
          h('button', {
            type: 'button',
            class: 'action primary',
            disabled: busy.value || !props.account.ego_profile_bound,
            onClick: refresh,
          }, [
            icon('sync', busy.value ? 'spinning' : ''),
            busy.value ? '正在同步…' : current.value?.historical ? '刷新实时数据' : '刷新作品',
          ]),
        ]),
        current.value && h('p', { class: 'sync-meta', role: 'status' },
          current.value.historical
            ? `已发布文章快照 · ${current.value.total} 篇 · 同步于 ${timestamp.format(new Date(current.value.synced_at))}${busy.value ? ' · 正在刷新' : ''}`
            : `共 ${current.value.total} 条 · 上次读取 ${timestamp.format(new Date(current.value.synced_at))}${busy.value ? ' · 正在刷新' : ''}`),
        error.value && h('p', { class: 'sync-error content-error', role: 'alert' },
          current.value ? `${error.value} 正在显示上次读取结果。` : error.value),
      ]),
      current.value?.items.length ? h('ul', { class: 'records' }, current.value.items.map(row)) : h('p', { class: 'content-empty' },
        !props.account.ego_profile_bound ? '绑定 Ego Profile 后可查看这个头条号的作品。'
          : current.value ? '这个筛选下没有作品。' : busy.value ? '正在从头条创作后台读取作品。' : '点击「读取作品」查询当前筛选和页码。'),
      (pages.value > 1 || page.value > 1) && h('nav', { class: 'content-pager', 'aria-label': '作品分页' }, [
        h('button', { type: 'button', class: 'action secondary', disabled: busy.value || page.value <= 1, onClick: () => jump(page.value - 1) }, '上一页'),
        h('span', `第 ${page.value} / ${Math.max(page.value, pages.value)} 页`),
        h('button', { type: 'button', class: 'action secondary', disabled: busy.value || page.value >= pages.value, onClick: () => jump(page.value + 1) }, '下一页'),
      ]),
    ]);
  },
};
