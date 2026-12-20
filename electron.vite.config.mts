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
      outDir: 'out/main',
      rollupOptions: {
        // 双入口：主进程 + SQLite worker 线程脚本。
        // sql.js 是同步 WASM，跑在主进程会把事件循环彻底占住（全表扫描 / 无限递归 CTE
        // 期间连取消指令都收不到），故单独起线程执行。worker 必须是**独立文件**：
        // new Worker(join(__dirname, 'sqlite-worker.js')) 按路径加载，不能用相对 require。
        input: {
          index: resolve(rootDir, 'src/main/index.ts'),
          'sqlite-worker': resolve(rootDir, 'src/main/ipc/handlers/db/sqlite/worker.ts')
        }
      }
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
          index: resolve(rootDir, 'src/renderer/index.html'),
          // 更新安装期覆盖窗口（独立进程的小窗页，见 src/main/updateOverlay.ts）
          overlay: resolve(rootDir, 'src/renderer/overlay.html')
        },
        output: {
          // 拆分大依赖为独立 chunk：并行加载 + 长期缓存，避免单文件 2.4MB 全量解析
          manualChunks(id) {
            if (!id.includes('node_modules')) return;
            if (
              id.includes('@codemirror') ||
              id.includes('@uiw/react-codemirror') ||
              id.includes('@lezer')
            ) {
              return 'codemirror';
            }
            if (id.includes('@xterm')) {
              return 'xterm';
            }
            if (id.includes('react') || id.includes('scheduler')) {
              return 'react-vendor';
            }
          }
        }
      }
    },
    plugins: [
      react(),
      {
        // 生产构建收紧 CSP：去掉 script-src 的 'unsafe-inline'。
        // dev 模式 vite/react-refresh 会注入内联模块脚本，必须保留；打包产物无内联脚本（已核验 out/renderer/index.html），
        // 去掉后 XSS 无法再借内联脚本执行，是「XSS 防线失效」的根因级修复。
        // 用正则 + 未命中即抛错：此前靠一次字符串精确替换，index.html 排版一变就会静默保留 unsafe-inline。
        name: 'strict-csp',
        apply: 'build',
        transformIndexHtml(html) {
          const next = html.replace(/script-src 'self' 'unsafe-inline'/, "script-src 'self'");
          if (!/script-src 'self'(?! 'unsafe-inline')/.test(next)) {
            throw new Error(
              'strict-csp: 生产 CSP 收紧未命中——src/renderer/index.html 的 script-src 指令内容已变更，请同步更新本插件'
            );
          }
          return next;
        }
      }
    ]
  }
});
