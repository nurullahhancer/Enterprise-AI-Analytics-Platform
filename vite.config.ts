import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import {defineConfig} from 'vite';

export default defineConfig(() => {
  return {
    plugins: [react(), tailwindcss()],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {
        /*
         * `.env` IZLEMEDEN CIKARILDI.
         *
         * Vite, .env dosyalari degisince dev sunucusunu bastan baslatir. Bu depo
         * OneDrive altinda duruyor (OneDrive\Masaustu\DEMO\...) ve senkronizasyon
         * dosyanin degisiklik zamanina dokundugunda icerik ayni olsa bile Vite
         * bunu gercek bir degisiklik sayiyor. Olculdu (2026-09-03 14:53:54):
         * kimse .env'i duzenlemedigi halde "[vite] .env changed, restarting
         * server..." ile sunucu dustu ve calisan istekler koptu.
         *
         * .env zaten yalnizca sureç baslarken okunuyor; degisiklikte otomatik
         * yeniden baslatma bir kolaylik, dogruluk sarti degil. Degistirirseniz
         * sunucuyu elle yeniden baslatmaniz gerekir.
         */
        ignored: ['**/node_modules/**', '**/.git/**', '**/.env', '**/.env.*'],
      },
    },
  };
});
