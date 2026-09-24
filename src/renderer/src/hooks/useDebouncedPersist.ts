import { useEffect, useRef } from 'react';

/**
 * 防抖持久化：把高频更新（表格逐键编辑 / textarea 输入）合并为 500ms 后执行一次 onPersist，
 * 避免每次按键触发「全量读 + 加密写盘 + 事件广播」（请求多 / 内容大时卡顿）。
 * 组件卸载时自动 flush 未落盘内容，防抖窗口内切换不丢数据。
 */
export function useDebouncedPersist<T>(onPersist: (value: T) => void, delayMs = 500) {
  // 最新回调引用：每次渲染后经 effect 同步，定时器触发时永远调用最新 onPersist（避免闭包过期）
  const onPersistRef = useRef(onPersist);
  useEffect(() => {
    onPersistRef.current = onPersist;
  });
  const timerRef = useRef<number | null>(null);
  const latestRef = useRef<T | null>(null);

  /** 立即执行待持久化内容（并取消未到期的定时器） */
  const flush = () => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (latestRef.current !== null) {
      const value = latestRef.current;
      latestRef.current = null;
      onPersistRef.current(value);
    }
  };

  /** 记录最新值并重置防抖定时器 */
  const schedule = (value: T) => {
    latestRef.current = value;
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      flush();
    }, delayMs);
  };

  // 卸载时 flush：防抖窗口内切走不丢数据（重复写一次无害）
  useEffect(
    () => () => {
      flush();
    },
    []
  );

  return { schedule, flush };
}
