import { defineComponent, h } from 'vue-demi';

export default defineComponent({
  props: {
    error: {
      type: Error,
      default: undefined,
    },
  },
  render() {
    // non-null: internal ErrorBoundary is only rendered when MicroApp has an active error
    return h('div', this.error!.message);
  },
});
