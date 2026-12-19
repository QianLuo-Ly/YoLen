import type { DbKind } from '@shared/types';
import { dbKindCapabilities } from '@shared/types';
import type { ModuleItem } from '@shared/types';
import { encodeIdPart } from '@/features/types';
import { getTreeCache, isTreeCacheFresh, loadConnection, saveTreeCache } from './store';

/** 树形节点 id 编码：库 / schema / 表（名称段经 encodeIdPart 编码，兼容名称含 | / % 等特殊字符） */
export function dbNodeId(connId: string, database: string): string {
  return `db|${connId}|${encodeIdPart(database)}`;
}

export function schemaNodeId(connId: string, database: string, schema: string): string {
  return `schema|${connId}|${encodeIdPart(database)}|${encodeIdPart(schema)}`;
}

/** 表节点：MySQL 的 schema 段为空（table|connId|database||table） */
export function tableNodeId(
  connId: string,
  database: string,
  schema: string,
  table: string
): string {
  return `table|${connId}|${encodeIdPart(database)}|${encodeIdPart(schema)}|${encodeIdPart(table)}`;
}

/**
 * 树内提示节点（连接失败 / 未连接 / 列表截断等）。
 *
 * `expandable: false` 必须有：模块注册了 loadChildren 后，任何没有静态 children 的节点都会
 * 渲染出展开箭头——提示行会变成「看起来可以下钻」的假节点（点开还是它自己）。
 * `selectable: false`：提示行没有对应的右侧内容，单击不应把它当成选中项高亮。
 */
export function hintItem(id: string, name: string, subtitle = ''): ModuleItem {
  return { id, name, subtitle, description: '', expandable: false, selectable: false };
}

/**
 * 解析表列表条目（无 schema 层级的类型为纯名；PostgreSQL / SQL Server 返回 "schema|table"，
 * 兼容旧缓存纯表名回退到能力矩阵登记的默认 schema）。
 */
export function parseTableEntries(
  kind: DbKind,
  items: string[]
): { schema: string; table: string }[] {
  if (!dbKindCapabilities(kind).hasSchemas) {
    return items.map((t) => ({ schema: '', table: t }));
  }
  const defaultSchema = dbKindCapabilities(kind).defaultSchema ?? 'public';
  return items.map((t) => {
    const idx = t.indexOf('|');
    if (idx >= 0) {
      return { schema: t.slice(0, idx), table: t.slice(idx + 1) };
    }
    // 旧缓存纯表名（无 schema 前缀）：按类型回退默认 schema（PG→public，mssql→dbo），
    // 避免 mssql 旧缓存表回退 public 导致三段式引用打不开
    return { schema: defaultSchema, table: t };
  });
}

/**
 * 获取某连接的数据库列表。
 * 在线：拉取并写缓存；未连接：复用缓存。
 * 返回 { items: null, error } 表示获取失败（连接正常但列表查询报错，如权限不足）；
 * items 为空数组表示服务器上确实没有数据库。
 */
export async function listDatabasesOf(
  connId: string,
  connected: boolean
): Promise<{ items: string[] | null; error?: string }> {
  if (connected) {
    const result = await window.yolen.listDbDatabases(connId);
    if (!result.ok) return { items: null, error: result.error };
    saveTreeCache(connId, result.items, getTreeCache(connId)?.tables ?? {});
    return { items: result.items };
  }
  // 未连接：仅复用有效期内缓存（24h），过期视为无缓存，避免展示过期库列表误导
  const cache = getTreeCache(connId);
  return { items: cache !== null && isTreeCacheFresh(cache) ? cache.databases : [] };
}

/**
 * 加载指定库的表列表（在线：拉取并写缓存；未连接：复用缓存）。
 * 单 schema 平铺表节点；多 schema（PostgreSQL）返回 schema 分组节点（表为静态 children）。
 */
export async function loadTablesOf(
  connId: string,
  database: string,
  connected: boolean
): Promise<ModuleItem[]> {
  const hint = (name: string, subtitle: string): ModuleItem[] => [
    hintItem(`hint|${connId}|${database}`, name, subtitle)
  ];
  const conn = loadConnection(connId);
  const kind = conn?.kind ?? 'mysql';
  const toTableNode = (schema: string, table: string): ModuleItem => ({
    id: tableNodeId(connId, database, schema, table),
    name: table,
    description: table,
    // 数据表暂不支持下钻展开
    expandable: false,
    // 单击不选中（无查看内容），双击才打开数据
    selectable: false
  });

  let entries: { schema: string; table: string }[];
  // 截断提示（Redis 键较多时主进程返回 truncated 标记）：树末尾追加说明节点
  let truncatedHint: ModuleItem[] = [];
  if (connected) {
    const result = await window.yolen.listDbTables(connId, database);
    // 连接正常但查询报错（如权限不足）：展示具体原因，不误导为「未连接」
    if (!result.ok) return hint(result.error ?? '加载失败', '请检查服务器状态后重试');
    // 在线结果写缓存（增量更新，不丢其他库）
    const prev = getTreeCache(connId);
    if (prev) {
      saveTreeCache(connId, prev.databases, { ...prev.tables, [database]: result.items });
    } else {
      saveTreeCache(connId, [database], { [database]: result.items });
    }
    entries = parseTableEntries(kind, result.items);
    if (result.truncated) {
      // 截断提示按类型族给对应术语与后续浏览方式：
      // - redis：Key，用 SCAN 精确浏览
      // - influxdb(ts)：Measurement，用 Flux 的 schema.measurements 查看全部
      // - 关系型/mongo(doc)： caps.tableNodeName（表/集合），用 SQL/查询控制台自行过滤
      const caps = dbKindCapabilities(kind);
      const browseTip =
        caps.family === 'ts'
          ? `可在 Flux 控制台用 schema.measurements 查看全部`
          : caps.family === 'redis'
            ? '可在控制台用 SCAN 精确浏览'
            : '可在 SQL 控制台用查询条件缩小范围';
      truncatedHint = [
        hintItem(
          `hint|${connId}|${database}|list-truncated`,
          `仅显示前 ${result.items.length} 个${caps.tableNodeName}`,
          `${caps.tableNodeName}较多已截断，${browseTip}`
        )
      ];
    }
  } else {
    // 未连接：仅复用有效期内缓存（24h）；过期提示刷新，避免展示过期表误导
    const cache = getTreeCache(connId);
    if (!cache) return hint('连接未建立', '请先连接数据库');
    if (!isTreeCacheFresh(cache)) return hint('缓存已过期', '请连接数据库刷新缓存');
    const cached = cache.tables?.[database];
    if (!cached) return hint('连接未建立', '请先连接数据库');
    entries = parseTableEntries(kind, cached);
  }

  // 按 schema 分组
  const groups = new Map<string, string[]>();
  for (const e of entries) {
    const list = groups.get(e.schema) ?? [];
    list.push(e.table);
    groups.set(e.schema, list);
  }
  // 用户配置了选中的 schema（PG/mssql 的「选择 schema」按钮）：只展示选中的
  const chosen = conn?.schemas?.[database];
  if (chosen && chosen.length > 0) {
    for (const key of [...groups.keys()]) {
      if (!chosen.includes(key)) groups.delete(key);
    }
  }
  if (groups.size === 0) {
    // 确实是空的（服务器上没有任何表/Key，或选中的 schema 全被过滤掉）：返回空子节点，
    // 展开后什么都不显示。此前这里塞一条「该库下没有 Key」的提示节点，它带展开箭头、
    // 单击还会被选中，看起来像一个能继续下钻的空 Key，比空白更容易误导
    return [];
  }
  // 有 schema 层级概念的类型（PostgreSQL / SQL Server），即使只有一个 schema 也要展示；
  // 其余类型无 schema 概念，单 schema 时平铺表节点
  const hasSchemas = dbKindCapabilities(kind).hasSchemas;
  if (groups.size === 1 && !hasSchemas) {
    const [schema, tables] = [...groups.entries()][0];
    return [...tables.map((t) => toTableNode(schema, t)), ...truncatedHint];
  }
  // 多 schema / 有 schema 概念的类型：库节点下展示 schema 分组，表作为静态 children（展开无需再次请求）
  const schemaNodes: ModuleItem[] = [...groups.entries()].map(([schema, tables]) => ({
    id: schemaNodeId(connId, database, schema),
    name: schema,
    description: schema,
    children: tables.map((t) => toTableNode(schema, t))
  }));
  // 单 schema 但有层级概念（PG/mssql 只有 public）：schema 节点默认展开
  if (groups.size === 1 && hasSchemas) {
    schemaNodes[0].expandable = true;
  }
  return [...schemaNodes, ...truncatedHint];
}
