import { useEffect, useState } from 'react';
import type { ModuleItem, ModuleKey } from '@shared/types';
import type { ModuleMeta } from '@/features';

interface ModuleItemsState {
  key: ModuleKey;
  items: ModuleItem[];
}

function snapshotOf(module: ModuleMeta): ModuleItemsState {
  return { key: module.key, items: module.getDynamicItems?.() ?? module.items };
}

/**
 * 获取模块的条目列表：优先动态条目源（保存的请求 / 连接），
 * 否则回退静态 items。订阅变更事件保持侧栏实时刷新。
 */
export function useModuleItems(module: ModuleMeta): ModuleItem[] {
  const [state, setState] = useState<ModuleItemsState>(() => snapshotOf(module));

  // 模块切换时同步重置（render 中更新，React 官方推荐的派生状态模式）
  if (state.key !== module.key) {
    setState(snapshotOf(module));
  }

  useEffect(() => {
    // 订阅条目变更（事件回调内 setState，不影响 fast refresh）
    return module.subscribeItems?.(() => {
      setState((prev) => ({ ...prev, items: module.getDynamicItems?.() ?? module.items }));
    });
  }, [module]);

  return state.items;
}
