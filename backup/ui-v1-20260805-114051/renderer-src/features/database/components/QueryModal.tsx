import { useState } from 'react';
import type { DbKind, DbQueryResult } from '@shared/types';
import { Modal } from '@/components/ui/Modal';
import { ResultTable } from './ResultTable';
import { tableRef } from './sql';

interface Props {
  connectionId: string;
  database: string;
  /** PostgreSQL 的 schema（MySQL 为空） */
  schema?: string;
  table: string;
  kind: DbKind;
  onClose: () => void;
}

/** SQL 查询工作台：输入 SQL 执行并查看结果（复用结果表格） */
export function QueryModal({ connectionId, database, schema = '', table, kind, onClose }: Props) {
  const [sql, setSql] = useState(
    `SELECT * FROM ${tableRef(kind, database, table, schema)} LIMIT 100;`
  );
  const [result, setResult] = useState<DbQueryResult | null>(null);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = async () => {
    const statement = sql.trim();
    if (!statement) return;
    setRunning(true);
    setError(null);
    try {
      const res = await window.yolen.queryDb(connectionId, statement);
      setResult(res);
    } catch (e) {
      setError(String(e));
    } finally {
      setRunning(false);
    }
  };

  return (
    <Modal open title="SQL 查询" width={880} onClose={onClose}>
      <div className="query-workspace">
        <textarea
          className="query-editor"
          value={sql}
          spellCheck={false}
          placeholder="输入 SQL 语句…"
          onChange={(e) => setSql(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
              void run();
            }
          }}
        />
        <div className="query-toolbar">
          <span className="query-hint">Ctrl+Enter 执行</span>
          <button
            className="btn-send"
            disabled={running || !sql.trim()}
            onClick={() => void run()}
          >
            {running ? '执行中…' : '执行'}
          </button>
        </div>

        {error && <div className="modal-error">{error}</div>}

        {result && (
          <div className="query-result">
            <ResultTable result={result} />
          </div>
        )}
        {!result && !error && (
          <div className="response-placeholder">执行 SQL 后结果将显示在这里</div>
        )}
      </div>
    </Modal>
  );
}
