import { useEffect, useState } from 'react';
import type { DbKind } from '@shared/types';
import { Modal } from '@/components/ui/Modal';
import { escapeSql, quoteIdent, tableRef } from './sql';

interface Props {
  connectionId: string;
  database: string;
  /** PostgreSQL 的 schema（MySQL 为空） */
  schema?: string;
  table: string;
  kind: DbKind;
  /** 表字段（列名，来自最近一次查询结果） */
  fields: string[];
  onClose: () => void;
  /** 新增成功后回调（刷新数据） */
  onCreated: () => void;
}

/** 新增数据弹窗：按表字段生成输入表单，构建 INSERT 语句执行 */
export function AddRowModal({ connectionId, database, schema = '', table, kind, fields, onClose, onCreated }: Props) {
  const [values, setValues] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // 字段变化时重置表单
  useEffect(() => {
    setValues({});
    setError(null);
  }, [fields]);

  const setValue = (field: string, value: string) => {
    setValues((prev) => ({ ...prev, [field]: value }));
  };

  const handleSubmit = async () => {
    const cols = fields.filter((f) => (values[f] ?? '').trim() !== '');
    if (cols.length === 0) {
      setError('请至少填写一个字段值');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const colList = cols.map((f) => quoteIdent(kind, f)).join(', ');
      const valList = cols.map((f) => `'${escapeSql(values[f].trim())}'`).join(', ');
      const sql = `INSERT INTO ${tableRef(kind, database, table, schema)} (${colList}) VALUES (${valList})`;
      const res = await window.yolen.queryDb(connectionId, sql);
      if (res.ok) {
        onCreated();
        onClose();
      } else {
        setError(res.error ?? '新增失败');
      }
    } catch (e) {
      setError(String(e));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal open title={`新增数据 · ${table}`} width={520} onClose={onClose}>
      <div className="modal-form">
        {fields.map((f) => (
          <label key={f} className="setting-field">
            <span className="setting-field-label">{f}</span>
            <input
              className="text-input"
              value={values[f] ?? ''}
              placeholder="留空则跳过该字段"
              spellCheck={false}
              onChange={(e) => setValue(f, e.target.value)}
            />
          </label>
        ))}
        {error && <div className="modal-error">{error}</div>}
      </div>
      <div className="modal-actions">
        <button className="btn-cancel" onClick={onClose}>
          取消
        </button>
        <button className="btn-send" disabled={submitting} onClick={() => void handleSubmit()}>
          {submitting ? '新增中…' : '新增'}
        </button>
      </div>
    </Modal>
  );
}
