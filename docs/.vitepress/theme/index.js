// qiankun docs theme — extends the VitePress default theme with the
// 袖里乾坤 ("a universe in every sleeve") design language.
//
// Mermaid diagrams are rendered by vitepress-plugin-mermaid (wired in
// config.mjs via withMermaid). No manual mermaid bootstrapping is needed.
import { watch } from 'vue';
import { inBrowser, useData } from 'vitepress';
import DefaultTheme from 'vitepress/theme';
import './custom.css';

export default {
  extends: DefaultTheme,
  setup() {
    if (!inBrowser) return;

    const { lang } = useData();
    // Persist the user's explicit language choice only when they switch locales
    // in-app, so deep links in either language do not overwrite their preference.
    watch(lang, (nextLang) => {
      const value = nextLang.startsWith('zh') ? 'zh' : 'en';
      document.cookie = `qk_lang=${value};path=/;max-age=31536000;SameSite=Lax`;
    });
  },
};
