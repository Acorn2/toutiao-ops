import { computed, createApp, h, onMounted, onUnmounted, reactive, ref, watch } from '/vue.js';

import { ImportPanel } from '/import-panel.js';
import { AccountBindPanel, AccountSession } from '/account-panel.js';
import { ContentPanel } from '/content-panel.js';
import { ReportPanel } from '/report-panel.js';

const tabs = [
  { id: 'queue', name: '本地发稿队列' },
  { id: 'drafts', name: '头条草稿箱' },
];
const errors = {
  INVALID_TITLE: '请在稿件开头用一级标题（# 标题）写 2 至 30 个字符，再重新选择稿件。',
  PREVIEW_TOO_LARGE: '正文图片引用合计超过 20 MiB，请压缩配图后重新选择。',
  ACCOUNT_BUSY: '账号正在处理其他任务，请稍后重试。',
  ACCOUNT_MISMATCH: 'Ego 当前登录的头条号与账号绑定不一致。',
  AUTH_REQUIRED: '请在该账号绑定的 Ego Profile 重新登录。',
  IDENTITY_UNAVAILABLE: '暂时无法确认登录身份，请检查 Ego。',
  EGO_ACCOUNT_UNBOUND: '这个账号还没有绑定 Ego Profile。',
  ACCOUNT_BINDING_CHANGED: '账号绑定已变化，请重新打开工作台。',
  EGO_NOT_INSTALLED: '请打开 Ego Lite 并检查本机 ego-browser。',
  MANUAL_VERIFICATION_REQUIRED: '请在 Ego 完成头条的安全验证后重试。',
  LIST_VIEW_UNVERIFIED: '头条草稿列表尚未完成加载，请重试。',
  DRAFT_LIST_CHANGED: '草稿列表已变化，请同步后再打开。',
  PUBLISHED_LIST_UNAVAILABLE: '暂时无法读取头条已发布文章。',
};
const stages = { pending: '待保存', running: '处理中', verified: '已核对', blocked: '保存受阻', unverified: '待核对' };
const clock = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
});
const PAGE_SIZE = 15;

const shapes = {
  copy: [
    ['rect', { x: 9, y: 9, width: 11, height: 11, rx: 2.5 }],
    ['path', { d: 'M5 15H4.5A2.5 2.5 0 0 1 2 12.5v-8A2.5 2.5 0 0 1 4.5 2h8A2.5 2.5 0 0 1 15 4.5V5' }],
  ],
  check: [['path', { d: 'M20 6 9 17l-5-5' }]],
  external: [
    ['path', { d: 'M15 3h6v6' }],
    ['path', { d: 'M10 14 21 3' }],
    ['path', { d: 'M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6' }],
  ],
  sync: [
    ['path', { d: 'M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8' }],
    ['path', { d: 'M21 3v5h-5' }],
    ['path', { d: 'M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16' }],
    ['path', { d: 'M8 16H3v5' }],
  ],
  search: [
    ['circle', { cx: 11, cy: 11, r: 6.5 }],
    ['path', { d: 'm16 16 4.5 4.5' }],
  ],
  draft: [
    ['path', { d: 'M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z' }],
    ['path', { d: 'M14 2v4a2 2 0 0 0 2 2h4' }],
    ['path', { d: 'M9 13h6' }],
    ['path', { d: 'M9 17h4' }],
  ],
  published: [
    ['path', { d: 'M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z' }],
    ['path', { d: 'M14 2v4a2 2 0 0 0 2 2h4' }],
    ['path', { d: 'm9 15 2 2 4-4' }],
  ],
  queue: [
    ['circle', { cx: 12, cy: 12, r: 8.5 }],
    ['path', { d: 'M12 7.5V12l3 2' }],
  ],
  inbox: [
    ['path', { d: 'M22 12h-6l-2 3h-4l-2-3H2' }],
    ['path', { d: 'M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z' }],
  ],
  alert: [
    ['circle', { cx: 12, cy: 12, r: 9 }],
    ['path', { d: 'M12 8v4' }],
    ['path', { d: 'M12 16.2v.1' }],
  ],
  clock: [
    ['circle', { cx: 12, cy: 12, r: 8.5 }],
    ['path', { d: 'M12 7.5V12l3 2' }],
  ],
  lock: [
    ['rect', { x: 3.5, y: 10.5, width: 17, height: 10, rx: 2.5 }],
    ['path', { d: 'M7.5 10.5V7a4.5 4.5 0 0 1 9 0v3.5' }],
  ],
  chevronLeft: [['path', { d: 'm14.5 6-6 6 6 6' }]],
  chevronRight: [['path', { d: 'm9.5 6 6 6-6 6' }]],
  chevronDown: [['path', { d: 'm6 9 6 6 6-6' }]],
  user: [
    ['circle', { cx: 12, cy: 8, r: 4 }],
    ['path', { d: 'M4.5 20.5a7.5 7.5 0 0 1 15 0' }],
  ],
  chart: [
    ['path', { d: 'M3 3v18h18' }],
    ['path', { d: 'm19 9-5 5-4-4-3 3' }],
  ],
  sparkles: [
    ['path', { d: 'm12 3 1.9 4.8L18.7 9l-3.8 3.5 1.1 5.2-4-2.6-4 2.6 1.1-5.2L5.3 9l4.8-1.2z' }],
  ],
  plus: [
    ['path', { d: 'M5 12h14' }],
    ['path', { d: 'M12 5v14' }],
  ],
};

function icon(name, extraClass) {
  return h('svg', {
    class: ['icon', extraClass], viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
    'stroke-width': 1.7, 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
    'aria-hidden': 'true', focusable: 'false',
  }, (shapes[name] || []).map(([tag, attrs]) => h(tag, attrs)));
}

function formatTime(value) {
  const date = new Date(value || NaN);
  return Number.isNaN(date.valueOf()) ? '—' : clock.format(date);
}

function button(content, attrs = {}) {
  return h('button', { type: 'button', ...attrs }, content);
}

function accountName(account) {
  return account.display_name || account.account;
}

function safeLink(value, pattern) {
  return pattern.test(value || '') ? value : null;
}

const profileLink = value => safeLink(value, /^https:\/\/www\.toutiao\.com\/c\/user\/\d+\/$/);
const articleLink = value => safeLink(value, /^https:\/\/www\.toutiao\.com\/(?:item|article)\/\d+\/$/);

async function request(path, payload) {
  const response = await fetch(path, payload === undefined ? undefined : {
    method: 'POST', ...(payload instanceof FormData ? { body: payload }
      : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }),
  });
  const data = await response.json();
  if (!response.ok || data.success === false) {
    const error = new Error(errors[data.error_code] || data.message || '请求未完成，请稍后重试。');
    error.code = data.error_code;
    throw error;
  }
  return data;
}

const Sidebar = {
  props: {
    accounts: { type: Array, required: true },
    account: { type: Object, default: null },
    selected: { type: String, required: true },
    section: { type: String, required: true },
    queueCount: { type: Number, default: 0 },
    publishedCount: { type: Number, default: 0 },
  },
  emits: ['select', 'selectSection', 'showBinding'],
  setup(props, { emit }) {
    const switcherOpen = ref(false);

    return () => {
      const bound = props.account?.ego_profile_bound;
      const currentName = props.account ? accountName(props.account) : '选择账号';
      const avatarLetter = props.account?.display_name?.trim().at(0) || props.account?.account?.at(0) || '号';
      const profile = profileLink(props.account?.profile_url);

      const navItems = [
        { id: 'drafts', label: '稿件工坊', iconName: 'draft', badge: props.queueCount },
        { id: 'content', label: '作品资产', iconName: 'published', badge: props.publishedCount },
        { id: 'analytics', label: '数据分析', iconName: 'chart' },
        { id: 'inspiration', label: '选题灵感', iconName: 'sparkles' },
      ];

      return h('aside', { class: 'sidebar' }, [
        h('div', { class: 'brand' }, [
          h('img', { class: 'brand-mark', src: '/logo.svg', width: 34, height: 34, alt: '' }),
          h('div', { class: 'brand-copy' }, [
            h('strong', '发稿工作台'),
            h('small', 'TOUTIAO OPS'),
          ]),
        ]),

        h('div', { class: 'account-switcher-wrap' }, [
          h('button', {
            type: 'button',
            class: ['account-switcher', { open: switcherOpen.value }],
            'aria-label': '切换头条号',
            'aria-expanded': switcherOpen.value ? 'true' : 'false',
            onClick: () => { switcherOpen.value = !switcherOpen.value; },
          }, [
            h('span', { class: 'avatar', 'aria-hidden': 'true' }, avatarLetter),
            h('div', { class: 'switcher-meta' }, [
              h('span', { class: 'switcher-name' }, currentName),
              h('span', { class: 'switcher-status' }, [
                h('span', { class: ['dot', { connected: bound }] }),
                bound ? 'Ego 已绑定' : 'Ego 未绑定',
              ]),
            ]),
            icon('chevronDown', 'switcher-arrow'),
          ]),

          switcherOpen.value && h('div', { class: 'switcher-popover card' }, [
            h('div', { class: 'switcher-popover-head' }, [
              h('span', '我的头条号'),
              h('span', { class: 'side-count' }, String(props.accounts.length)),
            ]),
            h('div', { class: 'switcher-accounts' }, props.accounts.map(acc => h('button', {
              key: acc.account,
              type: 'button',
              class: ['switcher-account-row', { active: acc.account === props.selected }],
              onClick: () => {
                emit('select', acc.account);
                switcherOpen.value = false;
              },
            }, [
              h('span', { class: 'avatar small' }, acc.display_name?.trim().at(0) || '号'),
              h('div', { class: 'switcher-row-meta' }, [
                h('strong', { class: 'switcher-row-name' }, accountName(acc)),
                h('small', { class: 'switcher-row-id' }, acc.user_id ? `ID: ${acc.user_id}` : acc.account),
              ]),
              h('span', { class: ['dot', { connected: acc.ego_profile_bound }] }),
            ]))),
            button([icon('plus'), '绑定新账号'], {
              class: 'action secondary bind-account-button',
              onClick: () => {
                switcherOpen.value = false;
                emit('showBinding');
              },
            }),
          ]),
        ]),

        h('nav', { class: 'side-nav', 'aria-label': '主功能导航' }, navItems.map(item => h('button', {
          key: item.id,
          type: 'button',
          class: ['side-nav-item', { active: props.section === item.id }],
          'aria-current': props.section === item.id ? 'page' : undefined,
          onClick: () => emit('selectSection', item.id),
        }, [
          icon(item.iconName),
          h('span', { class: 'side-nav-text' }, item.label),
          item.badge > 0 && h('span', { class: 'side-nav-badge' }, String(item.badge)),
        ]))),

        h('div', { class: 'side-foot' }, [
          h('div', { class: 'side-foot-info' }, [
            h('div', { class: 'side-foot-status' }, [
              h('span', { class: ['dot', { connected: bound }] }),
              h('span', bound ? 'Ego 连接就绪' : 'Ego 未连接'),
            ]),
            props.account?.user_id && h('span', { class: 'side-foot-id' }, `ID: ${props.account.user_id}`),
          ]),
          profile && h('a', {
            class: 'side-foot-link',
            href: profile,
            target: '_blank',
            rel: 'noreferrer',
            title: '访问头条号主页',
          }, [icon('external')]),
        ]),
      ]);
    };
  },
};

function copyButton(value, label, key, copied, copy) {
  const done = copied === key;
  return h('button', {
    type: 'button',
    class: ['icon-button', { copied: done }],
    title: done ? '已复制' : label,
    'aria-label': done ? '已复制' : label,
    onClick: () => copy(value, `已复制${label.replace(/^复制/, '')}`, key),
  }, done ? [icon('check'), h('span', { class: 'copy-label' }, '已复制')] : [icon('copy')]);
}

const CodexInstruction = {
  props: ['account', 'copy', 'copied'],
  setup(props) {
    const path = ref('');
    const done = computed(() => props.copied === 'codex');

    function copyInstruction() {
      const contentFile = path.value.trim();
      const prompt = [
        '请使用 toutiao-ops 将这篇 Markdown 文稿保存到头条草稿箱。',
        `账号别名：${props.account}`,
        `文稿路径：${contentFile || '/请替换为完整路径/头条版.md'}`,
        '',
        '请先校验 Markdown 和文中引用的配图，使用 Ego 保存草稿，重开核对正文、图片、外链和封面后，把草稿入口发给我。正式发布由我手动完成。',
      ].join('\n');
      void props.copy(prompt, contentFile ? '已复制 Codex 存稿指令' : '已复制模板，粘贴后替换文稿路径', 'codex');
    }

    return () => h('section', { class: 'codex-help', 'aria-labelledby': 'codex-heading' }, [
      h('h3', { id: 'codex-heading' }, '存稿指令'),
      h('p', { class: 'panel-desc' }, '把文稿路径写进指令，交给 Codex 走存稿流程。'),
      h('label', { class: 'path-field' }, [
        h('span', { class: 'meta-label' }, '文稿路径（可选）'),
        h('input', {
          type: 'text', value: path.value, placeholder: '/完整路径/头条版.md', autocomplete: 'off', spellcheck: 'false',
          onInput: event => { path.value = event.target.value; },
        }),
      ]),
      button([icon(done.value ? 'check' : 'copy'), done.value ? '已复制指令' : '复制 Codex 指令'], {
        class: ['action', 'secondary', 'block', { copied: done.value }], onClick: copyInstruction,
      }),
    ]);
  },
};

function WorkspaceHeading({ section, account, syncing, sync, showImport }) {
  const sectionMeta = {
    drafts: {
      title: '稿件工坊',
      desc: '管理本地发稿任务队列与头条草稿箱同步',
    },
    content: {
      title: '作品资产',
      desc: '浏览已同步作品、历史发文及在线发布状态',
    },
    analytics: {
      title: '数据分析',
      desc: '查看近期内容展现、阅读互动与粉丝收益表现',
    },
    inspiration: {
      title: '选题灵感',
      desc: '基于权威官方信源的办事选题与创作大纲库',
    },
  };
  const current = sectionMeta[section] || sectionMeta.drafts;
  const bound = !!account?.ego_profile_bound;

  return h('header', { class: 'page-head' }, [
    h('div', { class: 'head-titles' }, [
      h('div', { class: 'head-title-line' }, [
        h('h1', current.title),
        account && h('span', { class: 'account-tag' }, [
          h('span', { class: ['dot', { connected: bound }] }),
          accountName(account),
        ]),
      ]),
      h('p', { class: 'head-meta' }, current.desc),
    ]),
    section === 'drafts' && h('div', { class: 'head-actions' }, [
      button([icon('sync', syncing ? 'spinning' : ''), syncing ? '正在同步…' : '同步草稿箱'], {
        class: 'action secondary',
        disabled: syncing || !bound,
        title: bound ? undefined : '请先绑定 Ego Profile',
        onClick: () => sync(account.account),
      }),
      button([icon('plus'), '导入新文稿'], { class: 'action primary', disabled: !bound, onClick: showImport }),
    ]),
  ]);
}

function AccountRail({ account, copy, copied, showDraftActions }) {
  const bound = account.ego_profile_bound;
  const profile = profileLink(account.profile_url);
  const metaItem = (label, value, key, action) => h('div', { class: 'meta-item' }, [
    h('div', { class: 'meta-text' }, [h('span', { class: 'meta-label' }, label), h('code', value || '—')]),
    value && copyButton(value, action, key, copied, copy),
  ]);
  return h('aside', { class: 'rail' }, [
    h('details', { class: 'card panel' }, [
      h('summary', '账号信息'),
      metaItem('账号别名', account.account, 'alias', '复制账号别名'),
      metaItem('数字 ID', account.user_id, 'uid', '复制数字 ID'),
      h('div', { class: 'meta-item' }, [
        h('div', { class: 'meta-text' }, [h('span', { class: 'meta-label' }, '绑定状态')]),
        h('span', { class: 'meta-value' }, [
          h('span', { class: ['dot', { connected: bound }] }),
          bound ? 'Ego 已绑定' : 'Ego 未绑定',
        ]),
      ]),
      button([icon(copied === 'account' ? 'check' : 'copy'), copied === 'account' ? '已复制账号信息' : '复制账号信息'], {
        class: 'action secondary',
        onClick: () => copy([
          `昵称：${accountName(account)}`, `账号别名：${account.account}`,
          account.user_id && `头条号数字 ID：${account.user_id}`, profile && `账号主页：${profile}`,
        ].filter(Boolean).join('\n'), '已复制账号信息', 'account'),
      }),
      profile && h('a', { class: 'panel-link', href: profile, target: '_blank', rel: 'noreferrer' }, [
        '打开头条号主页', icon('external'),
      ]),
      bound && h(AccountSession, { key: `${account.account}:${account.binding}`, account, request }),
    ]),
    showDraftActions && h('details', { class: 'card panel' }, [
      h('summary', '通过 Codex 存稿'),
      h(CodexInstruction, { account: account.account, copy, copied }),
    ]),
    showDraftActions && h('p', { class: 'rail-note' }, [icon('lock'), h('span', '同步只读取草稿与已发布列表，写入止于草稿箱。')]),
  ]);
}

createApp({
  setup() {
    const accounts = ref([]);
    const selected = ref('');
    const section = ref('drafts');
    const selectedWork = ref(null);
    const bindingForm = ref(false);
    const contentSnapshots = new Map();
    const reportSnapshots = new Map();
    const topicNotices = new Map();
    const pendingReads = new Map();
    const view = ref('queue');
    const query = ref('');
    const page = ref(1);
    const loading = ref(true);
    const loadError = ref('');
    const notice = ref('');
    const noticeTone = ref('ok');
    const copied = ref('');
    const syncing = reactive(new Set());
    const syncErrors = reactive(new Map());
    const opening = ref('');
    const importing = ref(false);
    const reconciling = ref('');
    let toastTimer;
    let copiedTimer;

    const account = computed(() => accounts.value.find(item => item.account === selected.value));
    const list = computed(() => {
      const data = account.value;
      if (!data) return [];
      if (view.value === 'drafts') return data.drafts?.rows || [];
      return data.tasks || [];
    });
    const filtered = computed(() => list.value.filter(row => row.title.toLocaleLowerCase('zh-CN')
      .includes(query.value.trim().toLocaleLowerCase('zh-CN'))));
    const pages = computed(() => Math.max(1, Math.ceil(filtered.value.length / PAGE_SIZE)));
    const visible = computed(() => filtered.value.slice((page.value - 1) * PAGE_SIZE, page.value * PAGE_SIZE));
    const activeSync = computed(() => view.value === 'drafts' ? account.value?.drafts : null);

    function requestRead(path, payload) {
      const alias = payload.account;
      const queue = pendingReads.get(alias) || new Map();
      const key = JSON.stringify([path, payload]);
      if (queue.has(key)) return queue.get(key);
      const tail = [...queue.values()].at(-1) || Promise.resolve();
      const result = tail.catch(() => {}).then(() => request(path, payload)).finally(() => {
        queue.delete(key);
        if (!queue.size) pendingReads.delete(alias);
      });
      queue.set(key, result);
      pendingReads.set(alias, queue);
      return result;
    }

    function inform(message, tone = 'ok') {
      notice.value = message;
      noticeTone.value = tone;
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => { notice.value = ''; }, 3600);
    }

    async function copy(value, message, key = '') {
      try {
        await navigator.clipboard.writeText(value);
        inform(message);
        copied.value = key;
        clearTimeout(copiedTimer);
        copiedTimer = setTimeout(() => { copied.value = ''; }, 1800);
      } catch {
        inform('复制权限不可用，请选中账号信息后手动复制。', 'warn');
      }
    }

    async function sync(alias) {
      if (syncing.has(alias) || !accounts.value.find(item => item.account === alias)?.ego_profile_bound) return;
      syncing.add(alias);
      syncErrors.delete(alias);
      try {
        const updated = await request('/api/sync', { account: alias });
        accounts.value = accounts.value.map(item => item.account === alias ? updated : item);
      } catch (error) { syncErrors.set(alias, error.message); }
      finally { syncing.delete(alias); }
    }

    function select(alias) {
      if (selected.value === alias) return;
      importing.value = false;
      selected.value = alias;
      selectedWork.value = null;
      query.value = '';
      view.value = accounts.value.find(item => item.account === alias)?.tasks?.length ? 'queue' : 'drafts';
      page.value = 1;
      copied.value = '';
      clearTimeout(copiedTimer);
    }

    async function load(preferred) {
      loading.value = true;
      loadError.value = '';
      try {
        const data = await request('/api/workspace');
        accounts.value = data.accounts;
        const first = data.accounts.find(item => item.account === preferred) || data.accounts.find(item => item.ego_profile_bound) || data.accounts[0];
        if (first) select(first.account);
      } catch { loadError.value = '无法读取工作台数据。请检查本机服务后重试。'; }
      finally { loading.value = false; }
    }

    async function openDraft(row) {
      const alias = selected.value;
      opening.value = `${alias}:${row.key}`;
      try {
        await request('/api/open-draft', { account: alias, key: row.key });
        inform(`已在 ${alias} 对应的 Ego Profile 打开`);
      } catch (error) { inform(error.message, 'warn'); }
      finally { opening.value = ''; }
    }

    function updateTask(row) {
      const group = accounts.value.find(item => item.account === row.account);
      if (group) group.tasks = [row, ...group.tasks.filter(item => item.id !== row.id)];
    }

    function openTask(task) {
      if (!opening.value) return openDraft({ key: 'task:' + task.id });
    }

    async function reconcile(row) {
      if (reconciling.value) return;
      reconciling.value = row.id;
      try {
        const task = await request('/api/run-task', { account: row.account, id: row.id, binding: account.value.binding, reconcileOnly: true });
        updateTask(task);
        inform(task.verified ? '已有草稿核对通过' : task.message || '草稿仍待核对', task.verified ? 'ok' : 'warn');
      } catch (error) { inform(error.message, 'warn'); }
      finally { reconciling.value = ''; }
    }

    onMounted(load);
    onUnmounted(() => { clearTimeout(toastTimer); clearTimeout(copiedTimer); });
    watch([view, query], () => { page.value = 1; });
    watch(pages, count => { if (page.value > count) page.value = count; });

    function count(id) {
      if (id === 'drafts') return account.value?.drafts?.rows?.length;
      if (id === 'queue') return account.value?.tasks?.length;
      return null;
    }

    function rowMeta(row) {
      if (view.value === 'drafts') return row.id ? `草稿 ID ${row.id}` : '草稿';
      return [row.source_name, row.updated_at && formatTime(row.updated_at)].filter(Boolean).join(' · ') || '本地任务';
    }

    function chipTone(row) {
      if (row.status === 'verified') return 'ok';
      if (row.status === 'blocked' || row.needs_attention) return 'warn';
      if (row.status === 'running') return 'busy';
      return '';
    }

    function rowView(row, index) {
      const isDraft = view.value === 'drafts';
      const rowKey = `${selected.value}:${row.key}`;
      return h('li', { key: isDraft ? (row.can_open ? row.key : `${row.key}:${index}`) : row.id || index, class: 'record' }, [
        h('span', { class: ['record-icon', `tone-${view.value}`], 'aria-hidden': 'true' },
          icon(isDraft ? 'draft' : 'queue')),
        h('div', { class: 'record-body' }, [
          h('strong', { class: 'record-title' }, row.title),
          h('small', { class: 'record-meta' }, rowMeta(row)),
          !isDraft && row.needs_attention && h('small', { class: 'record-meta' },
            [row.error_code, row.message || row.next].filter(Boolean).join(' · ')),
        ]),
        !isDraft && h('span', { class: ['chip', chipTone(row)], title: row.needs_attention ? '需要人工处理' : undefined },
          stages[row.status] || row.status),
        view.value === 'queue' && row.verified && button('打开已核对的草稿', {
          class: 'row-action', disabled: !!opening.value, onClick: () => openTask(row),
        }),
        view.value === 'queue' && row.status === 'unverified' && button(reconciling.value === row.id ? '正在核对…' : '核对已有草稿', {
          class: 'row-action', disabled: !!reconciling.value, onClick: () => reconcile(row),
        }),
        isDraft && button(opening.value === rowKey ? '正在打开…' : ['在 Ego 打开', icon('external')], {
          class: 'row-action',
          disabled: !row.can_open || !!opening.value || syncing.has(selected.value),
          title: row.can_open ? undefined : '列表有同名草稿，无法唯一定位',
          onClick: () => openDraft(row),
        }),
      ]);
    }

    function skeletonRows() {
      return h('div', { class: 'skeleton', 'aria-hidden': 'true' }, [0, 1, 2].map(index => h('div', { key: index, class: 'skeleton-row' }, [
        h('span', { class: 'skeleton-icon' }),
        h('span', { class: 'skeleton-lines' }, [
          h('span', { class: 'skeleton-bar w1' }),
          h('span', { class: 'skeleton-bar w2' }),
        ]),
      ])));
    }

    function emptyState() {
      const isQueue = view.value === 'queue';
      const bound = !!account.value?.ego_profile_bound;
      const keyword = query.value.trim();
      let title;
      let desc;
      let action = null;
      if (keyword) {
        title = `没有匹配的${isQueue ? '任务' : '草稿'}`;
        desc = `标题中没有「${keyword}」，换个关键词试试。`;
        action = button('清除搜索', { class: 'action secondary', onClick: () => { query.value = ''; } });
      } else if (isQueue) {
        title = '发稿队列里还没有任务';
        desc = '导入 Markdown 文稿即可预览排版并加入发稿队列。';
        action = button([icon('draft'), '导入稿件'], { class: 'action primary', disabled: !bound, onClick: () => { importing.value = true; } });
      } else if (!bound) {
        title = '这个账号还没有绑定 Ego';
        desc = '在左侧为账号绑定 Ego Profile 后，即可同步头条草稿箱。';
      } else if (!activeSync.value?.synced_at) {
        title = '草稿箱尚未同步';
        desc = '点击「立即同步」，从 Ego 读取这个账号的头条草稿箱。';
        action = button([icon('sync'), '立即同步'], { class: 'action primary', onClick: () => sync(selected.value) });
      } else {
        title = '草稿箱是空的';
        desc = '从本地导入第一篇文稿，即可自动保存至头条草稿箱。';
        action = button([icon('sync'), '重新同步'], { class: 'action secondary', onClick: () => sync(selected.value) });
      }
      return h('div', { class: 'empty-state' }, [
        h('span', { class: 'empty-icon', 'aria-hidden': 'true' }, icon(keyword ? 'search' : isQueue ? 'queue' : 'draft')),
        h('p', { class: 'empty-title' }, title),
        h('p', { class: 'empty-desc' }, desc),
        action && h('div', { class: 'empty-action' }, action),
      ]);
    }

    function records() {
      const isSyncing = syncing.has(selected.value);
      const why = syncErrors.get(selected.value) || errors[activeSync.value?.sync_error] ||
        (activeSync.value?.sync_error ? '同步失败，请稍后重试。' : '');
      const metaText = view.value === 'queue' ? '本地任务队列'
        : isSyncing ? '正在从 Ego 同步…'
          : activeSync.value?.synced_at ? `上次同步 ${formatTime(activeSync.value.synced_at)}` : '尚未同步';
      const total = filtered.value.length;
      const showSkeleton = isSyncing && !list.value.length && view.value !== 'queue';
      return h('section', { class: 'card list-card', 'aria-labelledby': 'view-heading' }, [
        h('div', { class: 'list-toolbar' }, [
          h('div', { class: 'segmented', role: 'group', 'aria-label': '稿件来源' }, tabs.map(tab => button([
            h('span', tab.name),
            count(tab.id) != null ? h('span', { class: 'seg-count' }, String(count(tab.id))) : null,
          ], {
            key: tab.id, class: ['seg-tab', { selected: view.value === tab.id }],
            'aria-pressed': view.value === tab.id ? 'true' : 'false',
            onClick: () => { view.value = tab.id; },
          }))),
          h('label', { class: 'search' }, [
            icon('search'),
            h('input', {
              type: 'search', placeholder: '搜索标题', 'aria-label': '搜索稿件标题', value: query.value,
              onInput: event => { query.value = event.target.value; },
            }),
          ]),
        ]),
        h('div', { class: 'list-meta' }, [
          h('h2', { id: 'view-heading', class: 'sr-only' }, tabs.find(tab => tab.id === view.value).name),
          h('p', { class: 'sync-meta', role: 'status' }, [icon('clock'), metaText]),
          total ? h('span', { class: 'list-count' }, `共 ${total} 条`) : null,
        ]),
        why && view.value !== 'queue' && h('p', { class: 'sync-error', role: 'alert' }, [
          icon('alert'),
          h('span', activeSync.value?.synced_at ? `${why} 正在显示上次同步结果。` : why),
        ]),
        showSkeleton ? skeletonRows()
          : visible.value.length ? h('ul', { class: 'records' }, visible.value.map(rowView)) : emptyState(),
        pages.value > 1 && h('div', { class: 'pagination' }, [
          h('span', `第 ${page.value} / ${pages.value} 页`),
          h('div', { class: 'page-actions' }, [
            button([icon('chevronLeft'), '上一页'], {
              class: 'action small secondary', disabled: page.value === 1, onClick: () => page.value--,
            }),
            button(['下一页', icon('chevronRight')], {
              class: 'action small secondary', disabled: page.value === pages.value, onClick: () => page.value++,
            }),
          ]),
        ]),
      ]);
    }

    return () => h('div', { class: 'layout' }, [
      h(Sidebar, {
        accounts: accounts.value,
        account: account.value,
        selected: selected.value,
        section: section.value,
        queueCount: account.value?.draft_queue?.queue?.length || 0,
        publishedCount: account.value?.publications?.articles?.length || 0,
        onSelect: select,
        onSelectSection: id => {
          if (id === 'analytics' && section.value !== id) selectedWork.value = null;
          section.value = id;
        },
        onShowBinding: () => { bindingForm.value = true; },
      }),
      h('main', { class: 'workspace' }, [
        bindingForm.value && h(AccountBindPanel, { request, onClose: () => { bindingForm.value = false; }, onBound: async alias => {
          bindingForm.value = false;
          await load(alias);
          if (!loadError.value) inform('头条号已绑定。');
        } }),
        loading.value ? h('div', { class: 'boot', role: 'status' }, [h('span', { class: 'spinner' }), '正在读取本机账号…'])
          : loadError.value ? h('div', { class: 'card' }, [
            h('div', { class: 'empty-state standalone' }, [
              h('span', { class: 'empty-icon', 'aria-hidden': 'true' }, icon('alert')),
              h('p', { class: 'empty-title' }, '工作台没有打开'),
              h('p', { class: 'empty-desc', role: 'alert' }, loadError.value),
              h('div', { class: 'empty-action' }, button('重试', { class: 'action primary', onClick: load })),
            ]),
          ]) : account.value ? [
            h(WorkspaceHeading, {
              section: section.value,
              account: account.value,
              syncing: syncing.has(selected.value),
              sync,
              showImport: () => { importing.value = true; },
            }),
            section.value === 'drafts' && importing.value && h(ImportPanel, { key: selected.value + account.value.binding, account: account.value, request, opening: opening.value,
              onUpdateTask: updateTask, onOpenTask: openTask, onClose: task => {
                importing.value = false;
                if (task) { view.value = 'queue'; query.value = ''; page.value = 1; }
              } }),
            h('div', { class: ['content-grid', { 'single-column': section.value !== 'drafts' }] }, [
              section.value === 'drafts' ? records() : section.value === 'content'
                ? h(ContentPanel, { key: `${selected.value}:${account.value.binding}`, account: account.value, request: requestRead, snapshots: contentSnapshots,
                  onDetail: work => {
                    selectedWork.value = { binding: account.value.binding, item: work };
                    section.value = 'analytics';
                  } })
                : h(ReportPanel, { key: `${section.value}:${selected.value}:${account.value.binding}`,
                  account: account.value, request: requestRead, mode: section.value, snapshots: reportSnapshots, notices: topicNotices,
                  work: section.value === 'analytics' && selectedWork.value?.binding === account.value.binding ? selectedWork.value.item : null,
                  copy,
                  onDraftTopic: topic => {
                    section.value = 'drafts';
                    importing.value = true;
                    inform(`已复制选题「${topic.title}」大纲，请选择文稿文件。`);
                  } }),
              section.value === 'drafts' && h(AccountRail, { account: account.value, copy, copied: copied.value, showDraftActions: true }),
            ]),
          ] : h('div', { class: 'card' }, [
            h('div', { class: 'empty-state standalone' }, [
              h('span', { class: 'empty-icon', 'aria-hidden': 'true' }, icon('user')),
              h('p', { class: 'empty-title' }, '还没有头条号账号'),
              h('p', { class: 'empty-desc' }, '绑定头条号后，可以同步稿件和查看作品。'),
              !bindingForm.value && button('绑定账号', { class: 'action primary', onClick: () => { bindingForm.value = true; } }),
            ]),
          ]),
      ]),
      h('div', { class: ['toast', noticeTone.value, { shown: notice.value }], role: 'status' }, [
        notice.value ? icon(noticeTone.value === 'warn' ? 'alert' : 'check') : null,
        h('span', notice.value),
      ]),
    ]);
  },
}).mount('#app');
