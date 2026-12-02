import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import { defineConfig, loadEnv } from 'vite';

function escapeHtml(val: string): string {
  return val
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), 'VITE_');
  const appTitle = (env.VITE_APP_TITLE || '').trim();
  const defaultLang = (env.VITE_DEFAULT_LANG || '').trim().toLowerCase();

  return {
    plugins: [
      react(),
      tailwindcss(),
      {
        name: 'localize-index-html',
        transformIndexHtml(html) {
          let out = html;
          if (defaultLang === 'zh') {
            out = out.replace(/<html\s+lang="[^"]*"/i, '<html lang="zh-CN"');
          } else if (defaultLang) {
            out = out.replace(/<html\s+lang="[^"]*"/i, `<html lang="${escapeHtml(defaultLang)}"`);
          }
          if (appTitle) {
            const safe = escapeHtml(appTitle);
            out = out
              .replace(/<title>[\s\S]*?<\/title>/i, `<title>${safe}</title>`)
              .replace(/(<meta\s+property=["']og:title["']\s+content=["'])[^"']*(["'][^>]*>)/i, `$1${safe}$2`);
          }
          return out;
        },
      },
    ],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      hmr: process.env.DISABLE_HMR !== 'true',
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
