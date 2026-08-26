/// <reference types="vite/client" />

import type { YolenApi } from '@shared/types';

declare global {
  /**
   * preload 通过 contextBridge 暴露的全局 API（window.yolen）。
   * 类型单一来源：shared/types/preload.ts 的 YolenApi；
   * preload/api.ts 的 api 对象以 `satisfies YolenApi` 双向校验
   * （缺方法 / 多方法 / 签名不符均编译报错），此处不再手写方法清单，杜绝双份漂移。
   */
  interface Window {
    yolen: YolenApi;
  }
}

export {};
