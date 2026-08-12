import js from '@eslint/js'
import tseslint from 'typescript-eslint'
import reactHooks from 'eslint-plugin-react-hooks'
import reactRefresh from 'eslint-plugin-react-refresh'
import prettier from 'eslint-config-prettier'
import globals from 'globals'

export default tseslint.config(
  { ignores: ['out/**', 'dist/**', 'node_modules/**', 'drivers/**', 'backup/**'] },

  // 主进程 / preload / 共享层 / 构建配置：Node 环境
  {
    files: ['src/main/**/*.ts', 'src/preload/**/*.ts', 'src/shared/**/*.ts', 'electron.vite.config.mts', 'scripts/**/*.{mjs,js}'],
    languageOptions: { globals: globals.node }
  },

  // 渲染进程：浏览器环境
  {
    files: ['src/renderer/**/*.{ts,tsx}'],
    languageOptions: { globals: globals.browser }
  },

  js.configs.recommended,
  ...tseslint.configs.recommended,

  {
    files: ['**/*.{ts,tsx}'],
    plugins: {
      'react-hooks': reactHooks,
      'react-refresh': reactRefresh
    },
    rules: {
      ...reactHooks.configs.recommended.rules,
      // 零警告策略：effect 内同步初始化 UI 状态（如自动连接开始态、配置缺失提示）若触发
      // 该规则（react-hooks v6 新增，误报率较高）将直接失败，须显式处理而非降级容忍
      'react-hooks/set-state-in-effect': 'error',
      // 零警告策略：只允许导出组件与常量；Provider 同时导出 hook / 工具函数
      // （context 惯用模式，白名单内名称豁免）
      'react-refresh/only-export-components': [
        'error',
        {
          allowConstantExport: true,
          allowExportNames: ['useTheme', 'useSettings', 'getStoredSettings', 'useItem']
        }
      ]
    }
  },

  // 模块注册文件 / 弹窗渲染器：同时导出 meta 对象、公共入口函数与懒加载组件（lazy 变量），
  // 不可能「只导出组件」，fast refresh 对其无意义，豁免 only-export-components
  {
    files: [
      'src/renderer/src/features/*/index.tsx',
      'src/renderer/src/features/database/renderDialogs.tsx'
    ],
    rules: {
      'react-refresh/only-export-components': 'off'
    }
  },

  // Prettier 规则兜底，关闭与格式化冲突的 ESLint 规则
  prettier
)
