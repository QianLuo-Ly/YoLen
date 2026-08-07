import { useEffect, useState } from 'react';
import { Modal } from '@/components/ui/Modal';
import { SystemIcon } from '@/components/icons';
import {
  getCurrentConnectionId,
  loadConnection,
  saveConnection,
  setCurrentConnectionId
} from '../store';

/** 数据库自带系统库（MySQL / PostgreSQL / MongoDB），区分展示并排在底部 */
const SYSTEM_DBS = new Set([
  // MySQL
  'information_schema',
  'mysql',
  'performance_schema',
  'sys',
  // PostgreSQL
  'postgres',
  'template0',
  'template1',
  // MongoDB
  'admin',
  'config',
  'local'
]);

interface Props {
  connId: string;
  onClose: () => void;
}

/**
 * 选库弹窗（多选）：从侧栏连接条目的「选择数据库」按钮打开，
 * 或连接成功后自动弹出。未连接时自动连接；勾选多个数据库后
 * 一起加载，侧栏展示所选库（各自展开显示表）。
 */
export function PickDatabaseModal({ connId, onClose }: Props) {
  const [dbs, setDbs] = useState<string[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(true);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const conn = loadConnection(connId);
      if (!conn) {
        if (!cancelled) {
          setError('连接配置不存在');
          setBusy(false);
        }
        return;
      }
      if (!cancelled) setSelected(conn.databases ?? []);
      try {
        // 未连接 → 自动连接
        if (getCurrentConnectionId() !== connId) {
          const res = await window.yolen.connectDb(conn);
          if (!res.ok) {
            if (!cancelled) {
              setError(res.error ?? '自动连接失败');
              setBusy(false);
            }
            return;
          }
          setCurrentConnectionId(connId);
        }
        const res = await window.yolen.listDbDatabases(connId);
        if (!cancelled) {
          if (res.ok) {
            setDbs(res.items);
          } else {
            setError(res.error ?? '获取数据库列表失败');
          }
        }
      } catch (e) {
        if (!cancelled) setError(String(e));
      } finally {
        if (!cancelled) setBusy(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [connId]);

  const toggle = (db: string) => {
    setSelected((prev) => (prev.includes(db) ? prev.filter((d) => d !== db) : [...prev, db]));
  };

  const handleApply = () => {
    const conn = loadConnection(connId);
    if (!conn) return;
    saveConnection({ ...conn, databases: selected });
    // 通知侧栏：重载并自动展开该连接节点（展示所选库）
    window.dispatchEvent(new CustomEvent('yolen:sidebar-reload', { detail: connId }));
    onClose();
  };

  // 分组：用户库在前，系统自带库排底部（各自保持服务器返回顺序）
  const userDbs = dbs.filter((db) => !SYSTEM_DBS.has(db));
  const systemDbs = dbs.filter((db) => SYSTEM_DBS.has(db));

  const allChecked = dbs.length > 0 && selected.length === dbs.length;

  return (
    <Modal open title="选择数据库（可多选）" width={440} onClose={onClose}>
      <div className="pick-db">
        {busy && <div className="response-placeholder">连接中，正在获取数据库列表…</div>}
        {error && !busy && <div className="modal-error">{error}</div>}
        {!busy && !error && (
          <>
            <ul className="pick-db-list">
              {userDbs.map((db) => (
                <li key={db}>
                  <button
                    className={`pick-db-item${selected.includes(db) ? ' checked' : ''}`}
                    onClick={() => toggle(db)}
                  >
                    <span className="pick-db-checkbox">{selected.includes(db) ? '✓' : ''}</span>
                    <span className="pick-db-name">{db}</span>
                  </button>
                </li>
              ))}
              {systemDbs.length > 0 && <li className="pick-db-section">系统自带数据库</li>}
              {systemDbs.map((db) => (
                <li key={db}>
                  <button
                    className={`pick-db-item${selected.includes(db) ? ' checked' : ''}`}
                    onClick={() => toggle(db)}
                  >
                    <span className="pick-db-checkbox">{selected.includes(db) ? '✓' : ''}</span>
                    <span className="pick-db-name">{db}</span>
                    <SystemIcon size={13} className="pick-db-system" />
                  </button>
                </li>
              ))}
              {dbs.length === 0 && <div className="response-placeholder">服务器上没有数据库</div>}
            </ul>
            <div className="pick-db-footer">
              <span className="pick-db-count">已选 {selected.length} 个</span>
              <button
                className="pick-db-select-all"
                onClick={() => setSelected(allChecked ? [] : [...dbs])}
              >
                {allChecked ? '清空' : '全选'}
              </button>
              <button className="btn-send" onClick={handleApply} disabled={selected.length === 0}>
                加载所选
              </button>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}
