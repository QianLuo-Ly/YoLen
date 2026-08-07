import { defineConfig } from 'electron-vite';
import react from '@vitejs/plugin-react';
import { resolve } from 'path';

// .mts 以 ESM 加载，__dirname 不可用，使用 import.meta.dirname
const rootDir = import.meta.dirname;
const sharedDir = resolve(rootDir, 'src/shared');
const rendererSrcDir = resolve(rootDir, 'src/renderer/src');

export default defineConfig({
  main: {
    resolve: {
      alias: {
        '@shared': sharedDir
      }
    },
    build: {
      outDir: 'out/main'
    }
  },
  preload: {
    resolve: {
      alias: {
        '@shared': sharedDir
      }
    },
    build: {
      outDir: 'out/preload'
    }
  },
  renderer: {
    root: 'src/renderer',
    server: {
      // 避开 5173/5174 等常见前端项目端口，不影响本地其他项目
      port: 5199,
      strictPort: false
    },
    resolve: {
      alias: {
        '@shared': sharedDir,
        '@': rendererSrcDir
      }
    },
    build: {
      outDir: 'out/renderer',
      rollupOptions: {
        input: {
          index: resolve(rootDir, 'src/renderer/index.html')
        }
      }
    },
    plugins: [react()]
  }
});
