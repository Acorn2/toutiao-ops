import { computed, h, ref, shallowRef } from '/vue.js';

const isArticle = file => /\.md$/i.test(file.name);
const isImage = file => /\.(png|webp|jpe?g)$/i.test(file.name);
const action = (label, onClick, disabled, primary = false) => h('button', {
  type: 'button', class: ['action', primary ? 'primary' : 'secondary'], disabled, onClick,
}, label);

export const ImportPanel = {
  props: ['account', 'request', 'onUpdateTask', 'onOpenTask', 'onClose', 'opening'],
  setup(props) {
    const article = shallowRef(null);
    const images = shallowRef([]);
    const folder = shallowRef([]);
    const preview = ref(null);
    const task = ref(null);
    const busy = ref('');
    const error = ref('');
    const name = computed(() => props.account.display_name || props.account.account);
    const manuscripts = computed(() => folder.value.filter(isArticle));
    const assets = computed(() => {
      if (!folder.value.length || !article.value) return images.value.map(file => ({ file, path: file.name }));
      const path = article.value.webkitRelativePath;
      const directory = path.slice(0, path.lastIndexOf('/') + 1);
      return folder.value.filter(file => isImage(file) && file.webkitRelativePath.startsWith(directory))
        .map(file => ({ file, path: file.webkitRelativePath.slice(directory.length) }));
    });

    function reset() {
      preview.value = null;
      task.value = null;
      error.value = '';
    }

    function pick(label, attrs, change) {
      return h('label', { class: ['file-picker', { disabled: !!busy.value }] }, [
        h('span', label),
        h('input', { type: 'file', ...attrs, disabled: !!busy.value, 'aria-label': label, onChange: event => {
          const files = Array.from(event.target.files);
          event.target.value = '';
          if (!files.length) return;
          reset();
          change(files);
        } }),
      ]);
    }

    async function makePreview() {
      if (!article.value || busy.value) return;
      reset();
      busy.value = '正在检查稿件和配图…';
      try {
        const form = new FormData();
        form.append('account', props.account.account);
        form.append('binding', props.account.binding);
        form.append('mode', folder.value.length ? 'folder' : 'files');
        form.append('article', article.value, article.value.name);
        let selected = assets.value;
        if (folder.value.length) {
          const { paths } = await props.request('/api/image-paths', form);
          const referenced = new Set(paths);
          selected = selected.filter(item => referenced.has(item.path.normalize('NFC')));
        }
        for (const { file, path } of selected) {
          form.append('image', file, file.name);
          form.append('path', path);
        }
        preview.value = await props.request('/api/preview', form);
      } catch (e) { error.value = e.message; }
      finally { busy.value = ''; }
    }

    function update(row) {
      task.value = row;
      props.onUpdateTask(row);
    }

    async function save(reconcileOnly = false) {
      if (!preview.value || busy.value) return;
      busy.value = reconcileOnly ? '正在核对已有草稿…' : '正在存入草稿箱并重开核对…';
      error.value = '';
      const account = props.account.account;
      let registered;
      try {
        if (!task.value) update(await props.request('/api/register', { account, id: preview.value.id }));
        registered = task.value;
        update({ ...registered, status: 'running', verified: false });
        update(await props.request('/api/run-task', { account, id: registered.id, previewId: preview.value.id,
          binding: props.account.binding, reconcileOnly }));
      } catch (e) {
        if (registered) {
          const stopped = ['DRAFT_QUEUE_BUSY', 'DRAFT_BINDING_CHANGED', 'PREVIEW_EXPIRED'].includes(e.code);
          // Transport errors may follow an autosave. Keep the job ID and offer only a lookup.
          update(stopped ? registered : { ...registered, verified: false, status: 'unverified', needs_attention: true });
          if (stopped) { preview.value = null; task.value = null; }
        } else if (e.code === 'PREVIEW_EXPIRED') {
          preview.value = null;
        }
        error.value = e.message;
      }
      finally { busy.value = ''; }
    }

    return () => h('section', { class: 'card import-panel', 'aria-label': '导入稿件' }, [
      h('div', { class: 'import-head' }, [
        h('h2', '导入稿件'),
        action('收起', () => props.onClose(task.value), !!busy.value),
      ]),
      h('p', { class: 'panel-desc' }, '选择 Markdown 和配图，或选择保留原目录结构的稿件文件夹。'),
      h('div', { class: 'import-actions' }, [
        pick('选择稿件', { accept: '.md' }, files => { folder.value = []; article.value = files[0]; images.value = []; }),
        !folder.value.length && pick('选择配图', { multiple: true, accept: '.png,.jpg,.jpeg,.webp' }, files => {
          const next = new Map(images.value.map(file => [file.name, file]));
          if (new Set(files.map(file => file.name)).size !== files.length) {
            error.value = '选中了同名配图，请选择稿件文件夹以保留目录。';
            return;
          }
          files.forEach(file => next.set(file.name, file));
          images.value = [...next.values()];
        }),
        pick('选择文件夹', { webkitdirectory: '', multiple: true }, files => {
          folder.value = files;
          images.value = [];
          article.value = files.find(isArticle) || null;
          if (!article.value) error.value = '文件夹中没有 Markdown 稿件，请重新选择。';
        }),
      ]),
      manuscripts.value.length > 1 && h('label', { class: 'source-select' }, ['文件夹中的稿件',
        h('select', { value: article.value?.webkitRelativePath, disabled: !!busy.value, onChange: event => {
          reset();
          article.value = manuscripts.value.find(file => file.webkitRelativePath === event.target.value);
        } }, manuscripts.value.map(file => h('option', { value: file.webkitRelativePath }, file.webkitRelativePath))),
      ]),
      article.value && h('p', { class: 'source-summary' }, article.value.webkitRelativePath || article.value.name),
      !folder.value.length && images.value.length > 0 && h('div', { class: 'selected-images' }, [
        h('p', { class: 'panel-desc' }, '正文已引用的图片保留原位置，其余所选图片按下列顺序放在文末。'),
        ...images.value.map(file => h('button', { type: 'button', class: 'asset-chip', disabled: !!busy.value,
          'aria-label': '移除配图 ' + file.name, onClick: () => {
            reset();
            images.value = images.value.filter(item => item !== file);
          } }, file.name + ' ×')),
      ]),
      !preview.value && action('预览稿件', makePreview, !!busy.value || !article.value, true),
      preview.value && h('div', { class: 'proof' }, [
        h('h3', preview.value.title),
        h('p', { class: 'panel-desc' }, `正文配图 ${preview.value.images} 张 · ${preview.value.cover ? '首张配图作封面' : '无封面'}`),
        h('iframe', { key: preview.value.id, src: '/preview/' + preview.value.id, sandbox: '', title: '稿件排版和图注预览' }),
      ]),
      busy.value && h('p', { class: 'import-status', role: 'status' }, busy.value),
      error.value && h('p', { class: 'import-error', role: 'alert' }, error.value),
      preview.value && !busy.value && h('div', { class: 'import-result' }, [
        !task.value && action('刷新预览', makePreview, false),
        !task.value && action(`存入「${name.value}」的草稿箱`, () => save(), false, true),
        task.value?.verified && [
          h('strong', { class: 'verified-note', role: 'status' }, `已存入「${name.value}」并核对`),
          action(props.opening ? '正在打开…' : '打开已核对的草稿', () => props.onOpenTask(task.value), !!props.opening, true),
        ],
        task.value && !task.value.verified && [
          h('p', { role: 'status' }, [task.value.status === 'blocked' ? '存稿受阻。' : '保存结果待核对。',
            task.value.message || task.value.next || '可以核对这条任务的草稿箱记录。'].join(' ')),
          task.value.status === 'blocked'
            ? action('重新预览稿件', makePreview, false)
            : action('核对已有草稿', () => save(true), false),
        ],
      ]),
    ]);
  },
};
