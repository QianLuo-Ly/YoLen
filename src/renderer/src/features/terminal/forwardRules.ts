/**
 * SSH 端口转发的表单解析与校验（纯函数，无 DOM / store 依赖，可在 node 环境直接单测）。
 *
 * 为什么从 `ForwardPanel.tsx` 搬出来：这 7 个函数原来内联在组件文件顶部（约 120 行），
 * 想测「remote 转发 bindPort=0 要被拒」只能靠 jsdom 渲染整个面板 + 打桩 IPC，
 * 而这本来是一条纯字符串判断。同模块的 `monitor.ts` / `parseLog.ts` 早已是这个形态。
 *
 * 与主进程 `ssh/forward.ts` 的 `validateForwardRule` 规则保持一致：
 * 这里只做「提交前的即时反馈」，权威校验仍在主进程（不软化、也不与之矛盾）。
 */

import type { SshForwardRule, SshForwardStatus, SshForwardType } from '@shared/types';

/** 表单状态（端口保存为字符串以保留「空」语义，提交时再解析） */
export interface ForwardFormState {
  name: string;
  type: SshForwardType;
  bindHost: string;
  bindPort: string;
  targetHost: string;
  targetPort: string;
}

/** 解析后的表单（端口为数值，非法输入为 NaN） */
export interface ParsedForwardForm {
  name: string;
  type: SshForwardType;
  bindHost: string;
  bindPort: number;
  targetHost: string;
  targetPort: number;
}

export function blankForm(): ForwardFormState {
  return {
    name: '',
    type: 'local',
    bindHost: '127.0.0.1',
    bindPort: '',
    targetHost: '',
    targetPort: ''
  };
}

function parsePort(raw: string): number {
  const s = raw.trim();
  if (!s) return NaN;
  const n = Number(s);
  return Number.isFinite(n) ? n : NaN;
}

export function parseForm(form: ForwardFormState): ParsedForwardForm {
  return {
    name: form.name,
    type: form.type,
    bindHost: form.bindHost,
    bindPort: parsePort(form.bindPort),
    targetHost: form.targetHost,
    targetPort: parsePort(form.targetPort)
  };
}

/**
 * 校验表单输入——镜像主进程 validateForwardRule 的规则给出即时反馈，
 * 不软化也不与之矛盾（bindPort 0 仅 local/dynamic 允许；remote 必须给端口）。
 */
export function validateForwardInput(input: ParsedForwardForm): string | null {
  const name = input.name.trim();
  if (!name) return '请填写规则名';
  if (name.length > 64) return '规则名不得超过 64 个字符';
  if (input.bindHost.length > 255) return '监听地址不得超过 255 个字符';
  if (!Number.isInteger(input.bindPort) || input.bindPort < 0 || input.bindPort > 65535) {
    return '监听端口须为 0-65535 的整数（0 表示由系统分配）';
  }
  if (input.type === 'remote' && input.bindPort === 0) return '远程转发必须指定监听端口';
  if (input.type === 'dynamic') return null;
  if (!input.targetHost.trim()) return '目标地址不能为空';
  if (input.targetHost.length > 255) return '目标地址不得超过 255 个字符';
  if (!Number.isInteger(input.targetPort) || input.targetPort < 1 || input.targetPort > 65535) {
    return '目标端口须为 1-65535 的整数';
  }
  return null;
}

/** 校验持久化数据形状（防脏数据导致渲染崩溃） */
export function isForwardRule(value: unknown): value is SshForwardRule {
  if (!value || typeof value !== 'object') return false;
  const r = value as Partial<SshForwardRule>;
  return (
    typeof r.id === 'string' &&
    r.id.length > 0 &&
    typeof r.name === 'string' &&
    (r.type === 'local' || r.type === 'remote' || r.type === 'dynamic') &&
    typeof r.bindHost === 'string' &&
    typeof r.bindPort === 'number' &&
    typeof r.targetHost === 'string' &&
    typeof r.targetPort === 'number'
  );
}

/** 合并「已保存规则」与「主进程活跃转发」：活跃规则也在列表展示，按 id 去重 */
export function mergeRules(
  persisted: SshForwardRule[],
  statuses: SshForwardStatus[]
): SshForwardRule[] {
  const seen = new Set(persisted.map((r) => r.id));
  const merged = [...persisted];
  for (const s of statuses) {
    if (!seen.has(s.rule.id)) {
      seen.add(s.rule.id);
      merged.push(s.rule);
    }
  }
  return merged;
}

/** 映射展示文案：bindPort 为 0 时展示主进程返回的真实监听端口，绝不显示 0 */
export function formatMapping(rule: SshForwardRule, status?: SshForwardStatus): string {
  const bindPort = status?.boundPort ?? (rule.bindPort === 0 ? '自动分配' : String(rule.bindPort));
  const bind = `${rule.bindHost || '127.0.0.1'}:${bindPort}`;
  if (rule.type === 'dynamic') return `SOCKS5 ${bind}`;
  return `${bind} → ${rule.targetHost}:${rule.targetPort}`;
}
