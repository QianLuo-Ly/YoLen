import { useEffect, useState } from 'react';
import { messageOf } from '@shared/utils';
import type { DbFieldInfo } from '@shared/types';
import { loadConnection } from '../../store';
import { DdlModal } from './DdlModal';

interface Props {
  connectionId: string;
  database: string;
  table: string;
  schema?: string;
  onClose: () => void;
}

/**
 * 按「连接 / 库 / 表」自取 DDL 与注释的弹窗（侧栏表节点右键、表数据页工具栏共用）。
 * 弹窗先开、内容后到：DDL 拉取期间由 DdlModal 的 loading 占位承接；表/字段注释并行拉取，
 * 失败静默忽略（不影响建表语句展示）；卸载后丢弃迟到的结果。
 */
export function TableDdlModal({ connectionId, database, table, schema, onClose }: Props) {
  const [ddl, setDdl] = useState<{ sql: string; error?: string } | null>(null);
  const [loading, setLoading] = useState(true);
  const [tableComment, setTableComment] = useState('');
  const [fields, setFields] = useState<DbFieldInfo[]>([]);
  const kind = loadConnection(connectionId)?.kind;

  useEffect(() => {
    let cancelled = false;
    window.yolen
      .getDbDdl(connectionId, database, table, schema)
      .then((res) => {
        if (!cancelled) setDdl({ sql: res.sql, error: res.error });
      })
      .catch((e) => {
        if (!cancelled) setDdl({ sql: '', error: messageOf(e) });
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    // 表注释（无注释或查询失败都只是不展示描述条）
    window.yolen
      .getDbTableComment(connectionId, database, table, schema)
      .then((res) => {
        if (!cancelled && res.ok) setTableComment(res.comment.trim());
      })
      .catch(() => {});

    // 字段元数据（含字段注释；用于按方言拼进 DDL，失败则不拼接）
    window.yolen
      .listDbFields(connectionId, database, table, schema)
      .then((res) => {
        if (!cancelled && res.ok) setFields(res.fields);
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [connectionId, database, table, schema]);

  return (
    <DdlModal
      table={table}
      sql={ddl?.sql ?? ''}
      error={ddl?.error}
      loading={loading}
      tableComment={tableComment}
      fields={fields}
      kind={kind}
      database={database}
      schema={schema}
      onClose={onClose}
    />
  );
}
