import { useEffect, useState } from 'react';
import type { DbFieldInfo } from '@shared/types';
import { KeyIcon } from '@/components/icons';
import {
  getCurrentConnectionId,
  loadConnection,
  setCurrentConnectionId
} from '../store';

interface Props {
  connectionId: string;
  database: string;
  table: string;
}

/**
 * 表结构视图：单击表节点时展示（不加载数据，懒加载只查字段元数据）。
 * 字段列表：名称 / 类型 / 主键 / 注释。
 */
export function TableSchemaView({ connectionId, database, table }: Props) {
  const [fields, setFields] = useState<DbFieldInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(true);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      // 未连接 → 自动连接（复用双击表的自动连接行为）
      if (getCurrentConnectionId() !== connectionId) {
        const config = loadConnection(connectionId);
        if (!config) {
          if (!cancelled) {
            setError('连接配置不存在');
            setBusy(false);
          }
          return;
        }
        const res = await window.yolen.connectDb(config);
        if (!res.ok) {
          if (!cancelled) {
            setError(res.error ?? '自动连接失败');
            setBusy(false);
          }
          return;
        }
        setCurrentConnectionId(connectionId);
      }
      const res = await window.yolen.listDbFields(connectionId, database, table);
      if (!cancelled) {
        if (res.ok) {
          setFields(res.fields);
        } else {
          setError(res.error ?? '获取表结构失败');
        }
      }
    })()
      .catch((e) => {
        if (!cancelled) setError(String(e));
      })
      .finally(() => {
        if (!cancelled) setBusy(false);
      });
    return () => {
      cancelled = true;
    };
  }, [connectionId, database, table]);

  const primaryCount = fields ? fields.filter((f) => f.isPrimary).length : 0;

  return (
    <div className="schema-view">
      <header className="schema-view-header">
        <span className="schema-view-title">表结构 · {table}</span>
        <span className="schema-view-meta">
          {database} · {primaryCount > 0 ? `${primaryCount} 列主键` : '无主键'}
        </span>
      </header>

      {busy && <div className="response-placeholder">加载表结构…</div>}
      {error && !busy && <div className="db-error">{error}</div>}

      {fields && !busy && (
        <div className="schema-table-wrap">
          <table className="schema-table">
            <thead>
              <tr>
                <th>字段名</th>
                <th>类型</th>
                <th>主键</th>
                <th>注释</th>
              </tr>
            </thead>
            <tbody>
              {fields.map((f) => (
                <tr key={f.name}>
                  <td className="schema-col-name">
                    {f.isPrimary && <KeyIcon size={13} className="result-key-icon" />}
                    {f.name}
                  </td>
                  <td className="schema-col-type">{f.type}</td>
                  <td className="schema-col-pk">
                    {f.isPrimary
                      ? primaryCount > 1
                        ? `PK ${f.primaryOrder ?? 1}`
                        : '✓'
                      : ''}
                  </td>
                  <td className="schema-col-comment">{f.comment || '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
