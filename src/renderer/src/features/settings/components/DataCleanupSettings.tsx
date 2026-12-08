import { useMemo, useState } from 'react';
import { Card } from '@/components/ui/Card';
import { ConfirmActionModal } from '@/components/ui/ConfirmActionModal';
import { removePersisted, removePersistedByPrefix } from '@/utils/persist';
import { secureGet, secureRemove } from '@/utils/secureStore';
import { loadDbConnections } from '@/features/database';
import { loadMqConnections } from '@/features/mq';
import { loadSshConnections } from '@/features/terminal';
import { showToast } from '@/utils/toast';

/** 清理项分组：连接数据 / 历史缓存 / 界面偏好 */
type CleanupGroup = 'connection' | 'cache' | 'pref';

/** 单个存储 key（secure: 加密存储，删除须走 secureRemove 同步清内存缓存与文件） */
interface CleanupEntry {
  key: string;
  secure?: boolean;
}

interface CleanupItem {
  id: string;
  label: string;
  description: string;
  group: CleanupGroup;
  entries: CleanupEntry[];
  /** 动态前缀 key（如列宽记忆 yolen.db.colwidths.<connId>），按 entries[0].key 前缀遍历删除 */
  prefix?: boolean;
  /** 清理前需断开的主进程连接类型 */
  connectKind?: 'db' | 'mq' | 'ssh';
  /** 当前数据量（条数 / key 数） */
  count: () => number;
}

/** 读取条目数量：数组取长度，对象/字符串存在即 1 */
function countStored(key: string, secure = false): number {
  const raw = secure ? secureGet(key) : localStorage.getItem(key);
  if (!raw) return 0;
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.length : v ? 1 : 0;
  } catch {
    return 1;
  }
}

/** localStorage 中匹配前缀的 key 数量 */
function countPrefix(prefix: string): number {
  let n = 0;
  for (const key of Object.keys(localStorage)) {
    if (key.startsWith(prefix)) n++;
  }
  return n;
}

const GROUPS: { key: CleanupGroup; title: string; description: string }[] = [
  {
    key: 'connection',
    title: '连接数据',
    description: '已保存的连接配置（含加密凭据），清除前会先断开对应连接'
  },
  { key: 'cache', title: '历史与缓存', description: '执行历史、树缓存、列宽记忆等非关键数据' },
  { key: 'pref', title: '界面偏好', description: '主题、字体、侧栏宽度等外观偏好，清除后恢复默认' }
];

/** 可清理项清单（localStorage key 与 persist.ts FILE_KEYS 映射对齐） */
const CLEANUP_ITEMS: CleanupItem[] = [
  // ── 连接数据 ──
  {
    id: 'db-conns',
    label: '数据库连接',
    description: 'MySQL / PostgreSQL / Redis / MongoDB / Elasticsearch / SQL Server',
    group: 'connection',
    entries: [{ key: 'yolen.db.connections' }],
    connectKind: 'db',
    count: () => loadDbConnections().length
  },
  {
    id: 'mq-conns',
    label: '消息队列连接',
    description: 'RabbitMQ / Kafka / ActiveMQ',
    group: 'connection',
    entries: [{ key: 'yolen.mq.connections' }],
    connectKind: 'mq',
    count: () => loadMqConnections().length
  },
  {
    id: 'ssh-conns',
    label: 'SSH 终端连接',
    description: '远程终端与 SFTP 会话配置',
    group: 'connection',
    entries: [{ key: 'yolen.ssh.connections' }],
    connectKind: 'ssh',
    count: () => loadSshConnections().length
  },
  {
    id: 'api-data',
    label: 'API 请求与集合',
    description: '保存的请求、集合与环境变量（含敏感数据）',
    group: 'connection',
    entries: [
      { key: 'yolen.api.requests', secure: true },
      { key: 'yolen.api.collections' },
      { key: 'yolen.api.environments', secure: true },
      { key: 'yolen.api.active-env' },
      { key: 'yolen.api.env', secure: true }
    ],
    count: () =>
      countStored('yolen.api.requests', true) +
      countStored('yolen.api.collections') +
      countStored('yolen.api.environments', true) +
      countStored('yolen.api.active-env') +
      countStored('yolen.api.env', true)
  },
  // ── 历史与缓存 ──
  {
    id: 'sql-history',
    label: 'SQL 执行历史',
    description: 'SQL 控制台执行过的语句记录',
    group: 'cache',
    entries: [{ key: 'yolen.sql.history' }],
    count: () => countStored('yolen.sql.history')
  },
  {
    id: 'api-history',
    label: 'API 请求历史',
    description: '发送过的请求记录',
    group: 'cache',
    entries: [{ key: 'yolen.api.history', secure: true }],
    count: () => countStored('yolen.api.history', true)
  },
  {
    id: 'db-tree-cache',
    label: '数据库树缓存',
    description: '库表结构缓存（下次展开时自动重建）',
    group: 'cache',
    entries: [{ key: 'yolen.db.treeCache' }],
    count: () => countStored('yolen.db.treeCache')
  },
  {
    id: 'colwidths',
    label: '列宽记忆',
    description: '数据表列宽调整记忆',
    group: 'cache',
    entries: [{ key: 'yolen.db.colwidths.' }],
    prefix: true,
    count: () => countPrefix('yolen.db.colwidths.')
  },
  // ── 界面偏好 ──
  {
    id: 'prefs',
    label: '外观与界面偏好',
    description: '主题模式、强调色、字体设置、代理配置、侧栏宽度',
    group: 'pref',
    entries: [
      { key: 'yolen.theme' },
      { key: 'yolen.accent' },
      { key: 'yolen.settings' },
      { key: 'yolen.sidebarWidth' }
    ],
    count: () =>
      ['yolen.theme', 'yolen.accent', 'yolen.settings', 'yolen.sidebarWidth'].filter(
        (k) => localStorage.getItem(k) !== null
      ).length
  }
];

/** 默认勾选：连接数据 + 历史缓存（界面偏好不默认勾选） */
const DEFAULT_SELECTED = new Set(CLEANUP_ITEMS.filter((i) => i.group !== 'pref').map((i) => i.id));

/** 设置面板：数据清理（清除本地连接 / 历史 / 缓存，清空后刷新界面） */
export function DataCleanupSettings() {
  const [selected, setSelected] = useState<Set<string>>(DEFAULT_SELECTED);
  const [confirmOpen, setConfirmOpen] = useState(false);

  const toggle = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const allSelected = selected.size === CLEANUP_ITEMS.length;
  const toggleAll = () =>
    setSelected(allSelected ? new Set() : new Set(CLEANUP_ITEMS.map((i) => i.id)));

  const selectedItems = useMemo(() => CLEANUP_ITEMS.filter((i) => selected.has(i.id)), [selected]);

  /** 执行清除：先断开主进程常驻连接（容错），再清 localStorage + 主进程文件 */
  const runCleanup = async () => {
    const kinds = new Set(selectedItems.flatMap((i) => (i.connectKind ? [i.connectKind] : [])));
    if (kinds.has('db')) {
      await Promise.allSettled(loadDbConnections().map((c) => window.yolen.disconnectDb(c.id)));
    }
    if (kinds.has('mq')) {
      await Promise.allSettled(loadMqConnections().map((c) => window.yolen.disconnectMq(c.id)));
    }
    if (kinds.has('ssh')) {
      await Promise.allSettled(loadSshConnections().map((c) => window.yolen.disconnectSsh(c.id)));
    }
    for (const item of selectedItems) {
      if (item.prefix) {
        removePersistedByPrefix(item.entries[0].key);
        continue;
      }
      for (const entry of item.entries) {
        if (entry.secure) secureRemove(entry.key);
        else removePersisted(entry.key);
      }
    }
  };

  return (
    <Card title="本地数据清理" className="cleanup-card">
      <div className="cleanup-columns">
        {GROUPS.map((group) => {
          const items = CLEANUP_ITEMS.filter((i) => i.group === group.key);
          return (
            <section key={group.key} className="cleanup-col">
              <h3 className="cleanup-col-title">{group.title}</h3>
              <p className="cleanup-col-desc">{group.description}</p>
              {items.map((item) => {
                const count = item.count();
                return (
                  <label key={item.id} className="cleanup-row">
                    <input
                      type="checkbox"
                      className="cleanup-check"
                      checked={selected.has(item.id)}
                      onChange={() => toggle(item.id)}
                    />
                    <span className="cleanup-row-text">
                      <span className="cleanup-row-title">{item.label}</span>
                      {/* 三列布局下卡片较窄，描述保留单行，完整文案挂 title */}
                      <span className="cleanup-row-desc" title={item.description}>
                        {item.description}
                      </span>
                    </span>
                    <span className={`cleanup-row-count${count > 0 ? '' : ' empty'}`}>
                      {count > 0 ? `${count} 项` : '空'}
                    </span>
                  </label>
                );
              })}
            </section>
          );
        })}
      </div>

      <div className="cleanup-actions">
        <button className="btn-cancel" onClick={toggleAll}>
          {allSelected ? '全不选' : '全选'}
        </button>
        <button
          className="btn-danger-text"
          disabled={selectedItems.length === 0}
          onClick={() => setConfirmOpen(true)}
        >
          清除选中数据（{selectedItems.length} 项）
        </button>
      </div>

      {confirmOpen && (
        <ConfirmActionModal
          title="清除选中数据"
          message={
            <>
              将永久删除选中的 <b>{selectedItems.length}</b> 项本地数据，并断开相关连接。 此操作
              <b>不可恢复</b>，清除后应用将自动刷新。
            </>
          }
          confirmLabel="清除数据"
          onConfirm={async () => {
            await runCleanup();
            setConfirmOpen(false);
            showToast(`已清除 ${selectedItems.length} 项数据`);
            // 刷新界面：同时清空各模块内存缓存与已打开的面板/标签
            window.setTimeout(() => location.reload(), 600);
          }}
          onClose={() => setConfirmOpen(false)}
        />
      )}
    </Card>
  );
}
