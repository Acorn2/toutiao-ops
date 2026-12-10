import { h, ref } from '/vue.js';

export const AccountSession = {
  props: ['account', 'request'],
  setup(props) {
    const busy = ref('');
    const message = ref('');
    const error = ref(false);
    async function run(action) {
      if (busy.value) return;
      const { account, binding } = props.account;
      busy.value = action;
      message.value = '';
      error.value = false;
      try { message.value = (await props.request(`/api/auth/${action}`, { account, binding })).message; }
      catch (failure) { message.value = failure.message; error.value = true; }
      finally { busy.value = ''; }
    }
    return () => h('div', { class: 'account-session' }, [
      h('div', { class: 'account-tools' }, [
        h('button', { type: 'button', class: 'action secondary', disabled: !!busy.value, onClick: () => run('check') },
          busy.value === 'check' ? '正在检查…' : '检查登录'),
        h('button', { type: 'button', class: 'action secondary', disabled: !!busy.value, onClick: () => run('login') },
          busy.value === 'login' ? '正在打开…' : '在 Ego 中登录'),
      ]),
      h('p', { class: ['account-feedback', { error: error.value }], role: error.value ? 'alert' : 'status' }, message.value),
    ]);
  },
};

export const AccountBindPanel = {
  props: ['request', 'onBound', 'onClose'],
  setup(props) {
    const account = ref('');
    const profileId = ref('');
    const userId = ref('');
    const busy = ref('');
    const message = ref('');
    const error = ref(false);
    async function run(action) {
      if (busy.value) return;
      const alias = account.value.trim();
      const profile = profileId.value.trim();
      const id = userId.value.trim();
      error.value = true;
      if (!alias || !profile) { message.value = '请填写账号别名和 Ego Profile ID。'; return; }
      if (action === 'bind' && !/^\d+$/.test(id)) { message.value = '请填写头条号主页链接中的数字 ID。'; return; }
      busy.value = action;
      message.value = '';
      error.value = false;
      try {
        const body = { account: alias, profileId: profile, ...(action === 'bind' ? { expectUserId: id } : {}) };
        const result = await props.request(`/api/auth/${action}`, body);
        message.value = result.message;
        if (action === 'bind') await props.onBound(alias);
      } catch (failure) { message.value = failure.message; error.value = true; }
      finally { busy.value = ''; }
    }
    const field = (label, value, attrs = {}) => h('label', { class: 'account-bind-field' }, [
      h('span', label),
      h('input', { type: 'text', value: value.value, disabled: !!busy.value, autocomplete: 'off', spellcheck: false,
        ...attrs, onInput: event => { value.value = event.target.value; } }),
    ]);
    return () => h('section', { class: 'card account-bind-panel', 'aria-labelledby': 'account-bind-heading' }, [
      h('div', { class: 'account-bind-heading' }, [
        h('h2', { id: 'account-bind-heading' }, '绑定头条号'),
        h('button', { type: 'button', class: 'action secondary', disabled: !!busy.value, onClick: props.onClose }, '关闭'),
      ]),
      h('p', { class: 'panel-desc' }, '每个头条号使用独立的 Ego Profile。登录后，用头条号主页链接里的数字 ID 核对身份。'),
      h('form', { onSubmit: event => { event.preventDefault(); void run('bind'); } }, [
        h('div', { class: 'account-bind-fields' }, [
          field('账号别名', account, { maxlength: 64, placeholder: 'product-news', required: true }),
          field('Ego Profile ID', profileId, { maxlength: 128, placeholder: 'Profile 2', required: true }),
          field('头条号数字 ID', userId, { inputmode: 'numeric', required: true }),
        ]),
        h('div', { class: 'account-tools' }, [
          h('button', { type: 'button', class: 'action secondary', disabled: !!busy.value, onClick: () => run('login') },
            busy.value === 'login' ? '正在打开…' : '在 Ego 中登录'),
          h('button', { type: 'submit', class: 'action primary', disabled: !!busy.value }, busy.value === 'bind' ? '正在核对…' : '核对并绑定'),
        ]),
        h('p', { class: ['account-feedback', { error: error.value }], role: error.value ? 'alert' : 'status' }, message.value),
      ]),
    ]);
  },
};
