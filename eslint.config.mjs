import js from '@eslint/js'
import tseslint from 'typescript-eslint'
import reactHooks from 'eslint-plugin-react-hooks'
import reactRefresh from 'eslint-plugin-react-refresh'
import security from 'eslint-plugin-security'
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

  // electron-builder 钩子（scripts/*.cjs）：由 electron-builder 以 CommonJS require 加载，
  // 不能用 ESM，故放行 require。必须排在 recommended 之后，否则规则被重新开启。
  {
    files: ['scripts/**/*.cjs'],
    languageOptions: { globals: globals.node },
    rules: {
      '@typescript-eslint/no-require-imports': 'off'
    }
  },

  // 安全专项（eslint-plugin-security，选择性开启避免误报）：
  // - detect-eval-with-expression：eval 注入
  // - detect-bidi-characters：双向文本溢出字符（CVE-2021-42574 类）
  // 未启用 detect-unsafe-regex：静态启发式对合法正则（JSON tokenizer、包名校验等）误报率高，
  // 项目对用户输入正则已有运行时防护（tests.ts checkSafeRegexPattern：长度上限 + 嵌套量词检测）。
  // 其余规则（detect-child-process / detect-non-literal-fs-filename / detect-object-injection 等）
  // 在本项目（Electron 工具，主进程合法使用 child_process/动态路径）会产生大量误报，不启用。
  {
    files: ['**/*.{ts,tsx,mjs,js}'],
    plugins: { security },
    rules: {
      'security/detect-eval-with-expression': 'error',
      'security/detect-bidi-characters': 'error'
    }
  },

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
      'src/renderer/src/features/**/renderDialogs.tsx'
    ],
    rules: {
      'react-refresh/only-export-components': 'off'
    }
  },

  // Prettier 规则兜底，关闭与格式化冲突的 ESLint 规则
  prettier,

  // shared/ 纯净性兜底：主/渲染进程共享层禁止依赖 React / Electron / Node。
  // tsconfig.web 的 types 限制挡住类型面，这里挡 import 面（含全局引用），双保险。
  {
    files: ['src/shared/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            { group: ['electron', 'electron/*'], message: 'shared 禁止依赖 Electron' },
            { group: ['react', 'react-dom', 'react/*', 'react-dom/*'], message: 'shared 禁止依赖 React' },
            { group: ['node:*', 'fs', 'path', 'os', 'crypto', 'http', 'https', 'net'], message: 'shared 禁止依赖 Node 内建模块' }
          ]
        }
      ],
      'no-restricted-globals': [
        'error',
        { name: 'process', message: 'shared 禁止引用 Node 全局' },
        { name: 'Buffer', message: 'shared 禁止引用 Node 全局' },
        { name: 'global', message: 'shared 禁止引用 Node 全局' }
      ]
    }
  }
)
