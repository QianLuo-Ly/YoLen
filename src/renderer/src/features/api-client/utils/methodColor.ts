import type { HttpMethod } from '@shared/types';
import type { SelectOption } from '@/components/ui/Select';

/** HTTP 方法 → 颜色（与方法徽标 method-* 一致，用于下拉选项与选中值着色） */
export const METHOD_COLOR: Record<string, string> = {
  GET: '#22c55e',
  HEAD: '#94a3b8',
  POST: '#3b82f6',
  PUT: '#f59e0b',
  PATCH: '#a855f7',
  DELETE: '#ef4444',
  OPTIONS: '#94a3b8'
};

/** HTTP 方法下拉选项（RequestEditor / NewRequestModal 共用，单一来源） */
export const METHOD_OPTIONS: SelectOption[] = (
  ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS'] as HttpMethod[]
).map((m) => ({ value: m, label: m }));

/** 请求类型 → 徽标文字（HTTP 显示方法，其余协议缩写；侧栏/标签/历史共用） */
export function kindBadge(req: { kind: string; method?: string }): string {
  return req.kind === 'websocket'
    ? 'WS'
    : req.kind === 'sse'
      ? 'SSE'
      : req.kind === 'graphql'
        ? 'GQL'
        : req.kind === 'socketio'
          ? 'SIO'
          : (req.method ?? 'GET');
}
