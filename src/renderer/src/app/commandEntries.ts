import type { ModuleKey } from '@shared/types';
import { MODULES } from '@/features';
import { getTreeCache, loadConnections } from '@/features/database/store';
import { parseTableEntries } from '@/features/database/dbTree';
import { LEAF_OPEN_EVENT, encodeIdPart, type TableTab } from '@/features/types';
import type { CommandEntry } from './CommandPalette';

/** 表节点 id：与侧栏叶子节点同一格式（各名称段编码后以 | 连接） */
function tableNodeId(connId: string, database: string, schema: string, table: string): string {
  return ['table', connId, encodeIdPart(database), encodeIdPart(schema), encodeIdPart(table)].join(
    '|'
  );
}

export interface CommandEntryContext {
  /** 当前激活模块（数据表条目判断「已在数据库模块则不再重置侧栏选中项」） */
  activeModule: ModuleKey;
  /** 跳转到模块（可附带要选中的条目；terminal 模块会同时打开对应会话标签） */
  onNavigate: (moduleKey: ModuleKey, itemId?: string) => void;
  /** 激活已打开的表/控制台标签（调用方负责切到数据库模块） */
  onActivateTableTab: (tabId: string) => void;
  /** 已打开的表与控制台标签 */
  tabs: TableTab[];
}

/**
 * 汇总命令面板条目（面板打开时同步取一次快照）。
 *
 * 数据源全部来自渲染层已有的内存 / 本地缓存，不为了搜索去拉起任何网络或数据库查询：
 * - 模块：导航切换；
 * - 模块条目：各模块 getDynamicItems（连接 / 已保存请求），与侧栏同一事实源；
 * - 数据表：数据库连接的树缓存——只覆盖展开过的连接，「已加载即可搜」符合直觉；
 * - 已打开的标签：补上模块条目之外的当前标签，便于快速切回。
 */
export function buildCommandEntries(ctx: CommandEntryContext): CommandEntry[] {
  const { activeModule, onNavigate, onActivateTableTab, tabs } = ctx;
  const entries: CommandEntry[] = [];

  // ── 模块 ──
  for (const module of MODULES) {
    entries.push({
      id: `module:${module.key}`,
      label: module.label,
      hint: '切换模块',
      group: '模块',
      icon: module.icon,
      keywords: module.key,
      run: () => onNavigate(module.key)
    });
  }

  // ── 模块条目（连接 / 已保存请求）──
  for (const module of MODULES) {
    const items = module.getDynamicItems?.() ?? module.items;
    for (const item of items) {
      entries.push({
        id: `item:${module.key}:${item.id}`,
        label: item.name,
        hint: item.subtitle ?? module.label,
        group: module.label,
        keywords: `${module.label} ${item.description ?? ''}`,
        run: () => onNavigate(module.key, item.id)
      });
    }
  }

  // ── 数据表（来自树缓存）──
  for (const conn of loadConnections()) {
    const cache = getTreeCache(conn.id);
    if (!cache) continue;
    for (const [database, rawTables] of Object.entries(cache.tables)) {
      for (const parsed of parseTableEntries(conn.kind, rawTables)) {
        entries.push({
          id: `table:${conn.id}:${database}:${parsed.schema}:${parsed.table}`,
          label: parsed.table,
          hint: `${conn.name} · ${database}${parsed.schema ? `.${parsed.schema}` : ''}`,
          group: '数据表',
          keywords: `${conn.kind} ${database} ${parsed.schema} ${conn.name}`,
          run: () => {
            // 先切到数据库模块再打开表：否则在其他模块下搜索回车时，
            // 标签被静默创建但 activeModule 不变，表现为「点了没反应」。
            // 已在数据库模块则跳过导航，避免把侧栏选中项重置成第一个连接。
            if (activeModule !== 'database') onNavigate('database');
            window.dispatchEvent(
              new CustomEvent(LEAF_OPEN_EVENT, {
                detail: tableNodeId(conn.id, database, parsed.schema, parsed.table)
              })
            );
          }
        });
      }
    }
  }

  // ── 已打开的标签（表 / SQL 控制台）──
  for (const tab of tabs) {
    entries.push({
      id: `tab:${tab.id}`,
      label: tab.label,
      hint:
        tab.type === 'console'
          ? 'SQL 控制台'
          : `${tab.database}${tab.schema ? `.${tab.schema}` : ''}`,
      group: '已打开的标签',
      keywords: `${tab.connId} ${tab.database} ${tab.schema}`,
      run: () => onActivateTableTab(tab.id)
    });
  }

  return entries;
}
