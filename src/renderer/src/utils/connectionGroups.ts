import type { ModuleItem } from '@shared/types';
import type { ContextMenuItem } from '@/features/types';
import { onStoreSynced, persistLocal } from './persist';

/**
 * 连接侧栏分组：db / mq / ssh 三个模块共用一套逻辑。
 *
 * 组成：分组本体（`[{ id, name }]`，各模块一个持久化键）+ 连接配置上的 `groupId`。
 * 未设置 `groupId`、或指向已删分组的连接，一律归入「未分组」——旧数据因此零迁移。
 */

export interface ConnectionGroup {
  id: string;
  name: string;
}

/** 「未分组」固定节点 id：系统分组，不落库、不可重命名/删除 */
export const UNGROUPED_GROUP_ID = '__ungrouped__';

/** 分组节点 id 前缀（与连接 id 前缀 db_/mq_/ssh_ 天然不冲突） */
const GROUP_ID_PREFIX = 'grp_';

/** 是否为分组节点（含「未分组」） */
export function isGroupNodeId(id: string): boolean {
  return id === UNGROUPED_GROUP_ID || id.startsWith(GROUP_ID_PREFIX);
}

/** 分组相关右键菜单的 dialogKey 集合（各模块据此把弹窗交给 ConnectionGroupDialog） */
export const GROUP_DIALOG_KEYS = new Set(['group-rename', 'group-delete', 'move-group']);

/** 连接节点的「移动到分组」菜单项 */
export const MOVE_TO_GROUP_MENU: ContextMenuItem = {
  label: '移动到分组',
  kind: 'dialog',
  dialogKey: 'move-group'
};

/** 分组节点的右键菜单；「未分组」是系统分组，无操作 */
export function groupMenuItems(id: string): ContextMenuItem[] | null {
  if (id === UNGROUPED_GROUP_ID) return null;
  return [
    { label: '重命名分组', kind: 'dialog', dialogKey: 'group-rename' },
    { label: '删除分组', danger: true, kind: 'dialog', dialogKey: 'group-delete' }
  ];
}

/** UI 层需要的能力（弹窗/工具区只依赖这些，不关心连接类型） */
export interface GroupController {
  loadAll(): ConnectionGroup[];
  loadById(id: string): ConnectionGroup | undefined;
  save(group: ConnectionGroup): void;
  /** 删除分组：组内连接先置回「未分组」，连接本身不丢 */
  remove(id: string): void;
  /** 把连接移入分组（null = 未分组） */
  move(connId: string, groupId: string | null): void;
  /** 连接当前所在分组（null = 未分组/指向已删分组） */
  groupIdOf(connId: string): string | null;
  /** 某分组下的成员（未分组传 UNGROUPED_GROUP_ID）：UI 只用来计数量 */
  connectionsOf(groupId: string): { id: string }[];
  createId(): string;
  /** 订阅分组增删改（侧栏 subscribeItems 必须一并订阅，否则新建/改名/删组后列表不刷新） */
  subscribe(listener: () => void): () => void;
  /** 侧栏默认展开的分组节点 id（全部分组 + 未分组） */
  nodeIds(): string[];
  /**
   * 首个连接 id（按「分组顺序 → 未分组」；无连接返回 null）。
   * 供 App 切换模块时默认选中：分组节点是容器（selectable:false），不能当选中项，
   * 终端模块还会拿它去开会话标签，会开出一个 id 不存在的空会话。
   */
  firstConnectionId(): string | null;
}

export interface ConnectionGroupStore<
  T extends { id: string; groupId?: string }
> extends GroupController {
  /** 按分组构建侧栏树：分组按创建顺序 → 未分组固定垫底；空分组也展示 */
  buildTree(toItem: (conn: T) => ModuleItem): ModuleItem[];
}

interface Options<T extends { id: string; groupId?: string }> {
  /** 分组本体的 localStorage 键（需同步登记到 persist.ts 的 FILE_KEYS 与主进程白名单） */
  storageKey: string;
  /** 分组变更事件：侧栏 subscribeItems 需一并订阅，否则新建/改名分组后列表不刷新 */
  changeEvent: string;
  /** 连接读写适配（各模块自己的 store） */
  connections: { loadAll(): T[]; save(conn: T): void };
}

/** 创建分组 store（模块级单例使用） */
export function createConnectionGroupStore<T extends { id: string; groupId?: string }>(
  options: Options<T>
): ConnectionGroupStore<T> {
  const { storageKey, changeEvent, connections } = options;

  // 内存缓存：侧栏每次渲染都会读分组，避免反复 localStorage + JSON.parse
  let cache: ConnectionGroup[] | null = null;

  const readAll = (): ConnectionGroup[] => {
    if (cache) return cache;
    cache = [];
    try {
      const raw = typeof localStorage === 'undefined' ? null : localStorage.getItem(storageKey);
      if (raw) {
        const parsed = JSON.parse(raw) as unknown;
        if (Array.isArray(parsed)) {
          // 与 configTransfer 的 isConnectionGroup 同口径：缺 name 的脏条目会让侧栏出现无名行
          cache = parsed.filter(
            (g): g is ConnectionGroup =>
              typeof g === 'object' &&
              g !== null &&
              typeof (g as ConnectionGroup).id === 'string' &&
              typeof (g as ConnectionGroup).name === 'string'
          );
        }
      }
    } catch {
      // 解析失败回退空列表（分组丢失不影响连接本身，最坏情况全归未分组）
    }
    return cache;
  };

  const persist = (groups: ConnectionGroup[]): void => {
    cache = groups;
    persistLocal(storageKey, JSON.stringify(groups));
    if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(changeEvent));
  };

  // 后台同步完成（首帧后从磁盘恢复）：失效缓存并广播，避免首次读到的空分组被永久缓存
  onStoreSynced(() => {
    cache = null;
    if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(changeEvent));
  });

  /** 改连接的 groupId（不改其它字段，groupId 置空时直接删除该字段保持配置干净） */
  const assign = (conn: T, groupId: string | null): T => {
    const next = { ...conn };
    if (groupId) next.groupId = groupId;
    else delete next.groupId;
    return next;
  };

  const knownGroupIds = (): Set<string> => new Set(readAll().map((g) => g.id));

  return {
    loadAll: () => [...readAll()],
    loadById: (id) => readAll().find((g) => g.id === id),

    save: (group) => {
      const groups = readAll();
      const index = groups.findIndex((g) => g.id === group.id);
      if (index >= 0) groups[index] = group;
      else groups.push(group);
      persist([...groups]);
    },

    remove: (id) => {
      // 先归位成员再删分组：中途失败最多留下「空分组」，不会出现连接指向不存在的分组
      for (const conn of connections.loadAll().filter((c) => c.groupId === id)) {
        connections.save(assign(conn, null));
      }
      persist(readAll().filter((g) => g.id !== id));
    },

    move: (connId, groupId) => {
      const conn = connections.loadAll().find((c) => c.id === connId);
      if (!conn) return;
      const target = groupId && knownGroupIds().has(groupId) ? groupId : null;
      if ((conn.groupId ?? null) === target) return;
      connections.save(assign(conn, target));
    },

    groupIdOf: (connId) => {
      const conn = connections.loadAll().find((c) => c.id === connId);
      const groupId = conn?.groupId;
      return groupId && knownGroupIds().has(groupId) ? groupId : null;
    },

    createId: () => `${GROUP_ID_PREFIX}${crypto.randomUUID?.() ?? String(Date.now())}`,

    subscribe: (listener) => {
      if (typeof window === 'undefined') return () => undefined;
      window.addEventListener(changeEvent, listener);
      return () => window.removeEventListener(changeEvent, listener);
    },

    nodeIds: () => [...readAll().map((g) => g.id), UNGROUPED_GROUP_ID],

    firstConnectionId: () => {
      const all = connections.loadAll();
      if (all.length === 0) return null;
      const groups = readAll();
      for (const group of groups) {
        const hit = all.find((c) => c.groupId === group.id);
        if (hit) return hit.id;
      }
      const known = new Set(groups.map((g) => g.id));
      return all.find((c) => !c.groupId || !known.has(c.groupId))?.id ?? null;
    },

    connectionsOf: (groupId) => {
      const all = connections.loadAll();
      if (groupId === UNGROUPED_GROUP_ID) {
        const known = knownGroupIds();
        return all.filter((c) => !c.groupId || !known.has(c.groupId));
      }
      return all.filter((c) => c.groupId === groupId);
    },

    buildTree: (toItem) => {
      const groups = readAll();
      const known = new Set(groups.map((g) => g.id));
      const all = connections.loadAll();
      // 一条连接、一个分组都没有：返回空列表，保留模块的「暂无 xxx」空状态，
      // 而不是甩一个空的「未分组」上去
      if (all.length === 0 && groups.length === 0) return [];
      const nodes: ModuleItem[] = groups.map((group) => ({
        id: group.id,
        name: group.name,
        description: '',
        expandable: true,
        // 分组只是容器：不可选中，避免右侧内容区跟着空转
        selectable: false,
        children: all.filter((c) => c.groupId === group.id).map(toItem)
      }));
      nodes.push({
        id: UNGROUPED_GROUP_ID,
        name: '未分组',
        description: '',
        expandable: true,
        selectable: false,
        // 旧数据（无 groupId）与指向已删分组的连接都在这里兜住
        children: all.filter((c) => !c.groupId || !known.has(c.groupId)).map(toItem)
      });
      return nodes;
    }
  };
}
