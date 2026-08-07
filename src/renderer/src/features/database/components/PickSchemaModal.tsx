import { useEffect, useState } from 'react';
import { Modal } from '@/components/ui/Modal';
import { SystemIcon } from '@/components/icons';
import {
  getCurrentConnectionId,
  loadConnection,
  saveConnection,
  setCurrentConnectionId
} from '../store';

/** PostgreSQL 自带的系统 schema，区分展示并排在底部 */
const SYSTEM_SCHEMAS = new Set([
  'pg_catalog',
  'information_schema',
  'pg_toast',
  'pg_temp_1',
  'pg_toast_temp_1'
]);

interface Props {
  connId: string;
  database: string;
  onClose: () => void;
}

/**
 * 选 schema 弹窗（多选）：从侧栏数据库节点（PG/mssql）的「选择 schema」按钮打开。
 * 勾选后保存到连接配置的 schemas[database]，侧栏该库只展示选中的 schema。
 * 未配置（空选择）时显示该库全部 schema。
 */
export function PickSchemaModal({ connId, database, onClose }: Props) {
  const [schemas, setSchemas] = useState<string[]>([]);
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
      // 已配置 → 回显选中项；未配置 → 默认全选
      const saved = conn.schemas?.[database];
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
        // schema 列表：复用 listDbTables 的 "schema|table" 条目，解析出去重的 schema
        const res = await window.yolen.listDbTables(connId, database);
        if (!cancelled) {
          if (res.ok) {
            const schemaSet = new Set<string>();
            res.items.forEach((t) => {
              const idx = t.indexOf('|');
              schemaSet.add(idx >= 0 ? t.slice(0, idx) : 'public');
            });
            const list = [...schemaSet].sort();
            setSchemas(list);
            setSelected(saved ?? list);
          } else {
            setError(res.error ?? '获取 schema 列表失败');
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
  }, [connId, database]);

  const toggle = (schema: string) => {
    setSelected((prev) =>
      prev.includes(schema) ? prev.filter((s) => s !== schema) : [...prev, schema]
    );
  };

  const handleApply = () => {
    const conn = loadConnection(connId);
    if (!conn) return;
    saveConnection({ ...conn, schemas: { ...(conn.schemas ?? {}), [database]: selected } });
    // 通知侧栏：重载该库节点（按选中 schema 展示）
    window.dispatchEvent(
      new CustomEvent('yolen:sidebar-reload', { detail: `db|${connId}|${database}` })
    );
    onClose();
  };

  // 分组：用户 schema 在前，系统 schema 排底部
  const userSchemas = schemas.filter((s) => !SYSTEM_SCHEMAS.has(s));
  const systemSchemas = schemas.filter((s) => SYSTEM_SCHEMAS.has(s));

  const allChecked = schemas.length > 0 && selected.length === schemas.length;

  return (
    <Modal open title={`选择 schema · ${database}`} width={440} onClose={onClose}>
      <div className="pick-db">
        {busy && <div className="response-placeholder">连接中，正在获取 schema 列表…</div>}
        {error && !busy && <div className="modal-error">{error}</div>}
        {!busy && !error && (
          <>
            <ul className="pick-db-list">
              {userSchemas.map((schema) => (
                <li key={schema}>
                  <button
                    className={`pick-db-item${selected.includes(schema) ? ' checked' : ''}`}
                    onClick={() => toggle(schema)}
                  >
                    <span className="pick-db-checkbox">{selected.includes(schema) ? '✓' : ''}</span>
                    <span className="pick-db-name">{schema}</span>
                  </button>
                </li>
              ))}
              {systemSchemas.length > 0 && <li className="pick-db-section">系统 schema</li>}
              {systemSchemas.map((schema) => (
                <li key={schema}>
                  <button
                    className={`pick-db-item${selected.includes(schema) ? ' checked' : ''}`}
                    onClick={() => toggle(schema)}
                  >
                    <span className="pick-db-checkbox">{selected.includes(schema) ? '✓' : ''}</span>
                    <span className="pick-db-name">{schema}</span>
                    <SystemIcon size={13} className="pick-db-system" />
                  </button>
                </li>
              ))}
              {schemas.length === 0 && (
                <div className="response-placeholder">该库下没有 schema</div>
              )}
            </ul>
            <div className="pick-db-footer">
              <span className="pick-db-count">已选 {selected.length} 个（不选 = 显示全部）</span>
              <button
                className="pick-db-select-all"
                onClick={() => setSelected(allChecked ? [] : [...schemas])}
              >
                {allChecked ? '清空' : '全选'}
              </button>
              <button className="btn-send" onClick={handleApply}>
                应用
              </button>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}
