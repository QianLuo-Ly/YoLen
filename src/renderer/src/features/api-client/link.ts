import type { HttpMethod } from '@shared/types';
import {
  OPEN_API_REQUEST_EVENT,
  REPRODUCE_API_EVENT,
  type ReproduceApiPayload
} from '@/features/types';
import { createBlankRequest, saveRequest } from './store';

/**
 * 跨模块联动注册：监听终端日志「复现为 API 请求」事件，
 * 构造请求 → 保存 → 打开 API 模块并选中（应用壳挂载时调用一次）。
 * 终端模块只负责派发事件，消费逻辑收在 API 模块内，符合模块边界。
 */
export function registerApiModuleLinks(): () => void {
  const onReproduce = (e: Event) => {
    const payload = (e as CustomEvent<ReproduceApiPayload>).detail;
    if (!payload || !payload.url) return;
    const req = createBlankRequest('http', {
      name: payload.name ?? `${payload.method ?? 'GET'} ${payload.url}`,
      method: (payload.method ?? 'GET') as HttpMethod,
      url: payload.url
    });
    saveRequest(req);
    window.dispatchEvent(new CustomEvent(OPEN_API_REQUEST_EVENT, { detail: req.id }));
  };
  window.addEventListener(REPRODUCE_API_EVENT, onReproduce);
  return () => window.removeEventListener(REPRODUCE_API_EVENT, onReproduce);
}
