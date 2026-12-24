import { useEffect, useMemo, useRef, useState } from 'react';
import type { DbFieldInfo, DbKind } from '@shared/types';
import { Modal } from '@/components/ui/Modal';
import { copyText } from '@/utils/clipboard';
import { ModalActions } from '@/components/ui/ModalActions';
import { DdlCodeView } from '../sql/DdlCodeView';
import { appendDdlComments } from '../sql/ddlComments';

interface Props {
  table: string;
  sql: string;
  error?: string;
  /** 正在向数据库拉取 DDL（弹窗先开、内容后到时的占位） */
  loading?: boolean;
  /** 表描述（表注释；为空不展示） */
  tableComment?: string;
  /** 字段元数据（带注释的字段按方言拼进 DDL 文本） */
  fields?: DbFieldInfo[];
  /** 数据库类型（决定字段注释的 SQL 语法：内联 COMMENT / COMMENT ON COLUMN / ...） */
  kind?: DbKind;
  database?: string;
  schema?: string;
  onClose: () => void;
}

/**
 * DDL 弹窗：展示数据表建表 SQL（格式化缩进 + 语法着色 + 行号），复制原始 DDL。
 * 表描述以顶部描述条展示；字段描述按数据库方言拼进 SQL（COMMENT / COMMENT ON COLUMN 等），
 * 不另起面板；展示与复制使用同一份拼接结果。
 */
export function DdlModal({
  table,
  sql,
  error,
  loading = false,
  tableComment = '',
  fields,
  kind,
  database,
  schema,
  onClose
}: Props) {
  const [copied, setCopied] = useState(false);
  const copiedTimerRef = useRef<number | null>(null);

  const desc = tableComment.trim();
  const displaySql = useMemo(() => {
    if (!kind || !sql) return sql;
    return appendDdlComments({
      sql,
      kind,
      database: database ?? '',
      table,
      schema,
      fields: fields ?? []
    });
  }, [sql, kind, database, table, schema, fields]);

  // 卸载时清理定时器，防弹窗关闭后 setState
  useEffect(
    () => () => {
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
    },
    []
  );

  const handleCopy = async () => {
    if (!(await copyText(displaySql))) return;
    setCopied(true);
    if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
    copiedTimerRef.current = window.setTimeout(() => setCopied(false), 1500);
  };

  return (
    <Modal open title={`建表语句 · ${table}`} width={880} onClose={onClose}>
      <div className="ddl-modal-body">
        {error && <div className="modal-error">{error}</div>}
        {desc && (
          <div className="ddl-table-desc">
            <span className="ddl-desc-label">表描述</span>
            <span className="ddl-desc-text">{desc}</span>
          </div>
        )}
        {loading ? (
          <div className="ddl-placeholder">正在获取建表语句…</div>
        ) : sql ? (
          <DdlCodeView sql={displaySql} />
        ) : (
          !error && <div className="ddl-placeholder">暂无建表语句</div>
        )}
      </div>
      <ModalActions
        onCancel={onClose}
        cancelLabel="关闭"
        onConfirm={() => void handleCopy()}
        confirmLabel={copied ? '已复制 ✓' : '复制 DDL'}
        confirmVariant="save"
        confirmDisabled={!sql || loading}
      />
    </Modal>
  );
}
