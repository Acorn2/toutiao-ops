import { computed, h, onMounted, onUnmounted, ref } from '/vue.js';

export const CustomSelect = {
  props: {
    label: { type: String, default: '' },
    modelValue: { type: [String, Number], default: '' },
    options: { type: [Object, Array], required: true },
    disabled: { type: Boolean, default: false },
    placeholder: { type: String, default: '请选择' },
  },
  emits: ['update:modelValue', 'change'],
  setup(props, { emit }) {
    const open = ref(false);
    const container = ref(null);

    const optionList = computed(() => {
      if (Array.isArray(props.options)) {
        return props.options.map(item => {
          if (typeof item === 'object' && item !== null) {
            return { value: item.value ?? item.id, label: item.label ?? item.title ?? item.name };
          }
          return { value: item, label: String(item) };
        });
      }
      return Object.entries(props.options || {}).map(([value, label]) => ({ value, label }));
    });

    const selectedLabel = computed(() => {
      const match = optionList.value.find(item => String(item.value) === String(props.modelValue));
      return match ? match.label : props.placeholder;
    });

    function toggle() {
      if (props.disabled) return;
      open.value = !open.value;
    }

    function choose(val) {
      open.value = false;
      emit('update:modelValue', val);
      emit('change', val);
    }

    function onOutsideClick(event) {
      if (container.value && !container.value.contains(event.target)) {
        open.value = false;
      }
    }

    onMounted(() => {
      window.addEventListener('click', onOutsideClick);
    });

    onUnmounted(() => {
      window.removeEventListener('click', onOutsideClick);
    });

    return () => h('div', { class: ['custom-select-wrap', { disabled: props.disabled, open: open.value }], ref: container }, [
      props.label && h('span', { class: 'custom-select-label' }, props.label),
      h('button', {
        type: 'button',
        class: ['custom-select-trigger', { open: open.value }],
        disabled: props.disabled,
        onClick: toggle,
        'aria-expanded': open.value ? 'true' : 'false',
        'aria-haspopup': 'listbox',
      }, [
        h('span', { class: 'custom-select-value' }, selectedLabel.value),
        h('svg', {
          class: ['icon', 'custom-select-arrow', { rotated: open.value }],
          viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
          'stroke-width': 2.2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
        }, [h('path', { d: 'm6 9 6 6 6-6' })]),
      ]),
      open.value && h('div', { class: 'custom-select-menu', role: 'listbox' },
        optionList.value.map(opt => {
          const isSelected = String(opt.value) === String(props.modelValue);
          return h('div', {
            key: String(opt.value),
            class: ['custom-select-item', { selected: isSelected }],
            role: 'option',
            'aria-selected': isSelected ? 'true' : 'false',
            onClick: () => choose(opt.value),
          }, [
            h('span', { class: 'custom-select-item-text' }, opt.label),
            isSelected && h('svg', {
              class: 'icon custom-select-check',
              viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
              'stroke-width': 2.5, 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
            }, [h('path', { d: 'M20 6 9 17l-5-5' })]),
          ]);
        })
      ),
    ]);
  },
};
