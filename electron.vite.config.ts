import { defineConfig, externalizeDepsPlugin } from 'electron-vite';
import { resolve } from 'path';

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        // The Parakeet speech engine runs in its own utilityProcess
        // (src/main/parakeet.ts forks out/main/parakeet-worker.js).
        input: {
          index: resolve(__dirname, 'src/main/index.ts'),
          'parakeet-worker': resolve(__dirname, 'src/main/parakeet-worker.ts'),
        },
      },
    },
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
  },
  renderer: {
    build: {
      rollupOptions: {
        input: {
          main: resolve(__dirname, 'src/renderer/index.html'),
          settings: resolve(__dirname, 'src/renderer/settings.html'),
          onboarding: resolve(__dirname, 'src/renderer/onboarding.html'),
          logs: resolve(__dirname, 'src/renderer/logs.html'),
          'writing-card': resolve(__dirname, 'src/renderer/writing-card.html'),
          'writing-badge': resolve(__dirname, 'src/renderer/writing-badge.html'),
          'game-overlay': resolve(__dirname, 'src/renderer/game-overlay.html'),
        },
      },
    },
  },
});
