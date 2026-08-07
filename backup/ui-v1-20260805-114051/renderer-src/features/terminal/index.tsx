import type { ModuleMeta } from '../types';
import { TerminalIcon } from '@/components/icons';

/**
 * 终端模块注册。
 * 后续终端功能（xterm.js + node-pty 会话）在 ./components ./hooks 等子目录扩展。
 */
export const terminalModule: ModuleMeta = {
  key: 'terminal',
  label: '终端',
  description: '集成终端（xterm.js + node-pty，支持多会话、主题切换）',
  icon: <TerminalIcon />,
  items: [],
  todo: ['接入 node-pty 伪终端', '多标签会话管理', '主题与字体配置', '终端输出 → 数据库/API 联动']
};
