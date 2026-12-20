import { useSyncExternalStore } from 'react';
import {
  getUpdateWaitSnapshot,
  subscribeUpdateWait,
  type UpdateWaitState
} from '@/utils/updateWaitStore';

/** 订阅全局更新等待态（App 根部遮罩用） */
export function useUpdateWait(): UpdateWaitState {
  return useSyncExternalStore(subscribeUpdateWait, getUpdateWaitSnapshot);
}
