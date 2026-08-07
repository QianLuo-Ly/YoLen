import { useEffect, useState } from 'react';
import type { DbConnectionConfig, DbQueryResult } from '@shared/types';
import { ResultTable } from './ResultTable';
import { PickDatabaseModal } from './PickDatabaseModal';
import {
  getCurrentConnectionId,
  setCurrentConnectionId,
  subscribeDbState
} from '../store';

interface Props {
  connection: DbConnectionConfig;
}

const KIND_LABEL: Record<string, string> = {
  mysql: 'MySQL',
  postgres: 'PostgreSQL'
};

/** 数据库连接面板：连接栏 + SQL 编辑器 + 结果表格 */
export function DatabasePanel({ connection }: Props) {
  const [connected, setConnected] = useState(
    () => getCurrentConnectionId() === connection.id
  );
  const [connecting, setConnecting] = useState(false);
  const [sql, setSql] = useState('');
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<DbQueryResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  // 连接成功后未选库 → 自动弹出多选选库弹窗
  const [pickOpen, setPickOpen] = useState(false);

  // 跟随运行时连接状态（侧栏状态点联动）
  useEffect(() => {
    const unsubscribe = subscribeDbState(() => {
      setConnected(getCurrentConnectionId() === connection.id);
    });
    return unsubscribe;
  }, [connection.id]);

  const handleConnect = async () => {
    setConnecting(true);
    setError(null);
    try {
      const res = await window.yolen.connectDb(connection);
      if (res.ok) {
        setCurrentConnectionId(connection.id);
        setError(null);
        // 未选库 → 自动弹出多选选库弹窗
        if (connection.databases.length === 0) {
          setPickOpen(true);
        }
      } else {
        setError(res.error ?? '连接失败');
      }
    } catch (e) {
      setError(String(e));
    } finally {
      setConnecting(false);
    }
  };

  const handleDisconnect = async () => {
    await window.yolen.disconnectDb(connection.id);
    setCurrentConnectionId(null);
    setResult(null);
    setPickOpen(false);
  };

  const handleRun = async () => {
    if (!connected || !sql.trim()) return;
    setRunning(true);
    setError(null);
    try {
      const res = await window.yolen.queryDb(connection.id, sql.trim());
      setResult(res);
    } catch (e) {
      setError(String(e));
    } finally {
      setRunning(false);
    }
  };

  return (
    <div className="db-panel">
      <div className="db-bar">
        <span className="db-connection">
          {connection.name}
          <span className="db-kind">{KIND_LABEL[connection.kind]}</span>
          <span className="db-host">
            {connection.host}:{connection.port}
          </span>
        </span>
        <span className={`db-state${connected ? ' connected' : ''}`}>
          {connected ? '已连接' : '未连接'}
        </span>
        {connected ? (
          <button className="btn-save" onClick={handleDisconnect}>
            断开
          </button>
        ) : (
          <button className="btn-send" disabled={connecting} onClick={handleConnect}>
            {connecting ? '连接中…' : '连接'}
          </button>
        )}
      </div>

      {error && <div className="modal-error">{error}</div>}

      {/* 已选库信息：提示用侧栏按钮可随时调整 */}
      {connected && (
        <div className="db-pick">
          <span className="db-pick-label">
            {connection.databases.length > 0 ? (
              <>
                已加载 <b>{connection.databases.length}</b> 个数据库：{connection.databases.join('、')}
              </>
            ) : (
              '未选择数据库'
            )}
          </span>
          <button
            className="btn-save"
            onClick={() => setPickOpen(true)}
            title="打开选库弹窗（可多选）"
          >
            选择库
          </button>
        </div>
      )}

      {pickOpen && (
        <PickDatabaseModal connId={connection.id} onClose={() => setPickOpen(false)} />
      )}

      <div className="db-sql-area">
        <textarea
          className="sql-textarea"
          value={sql}
          placeholder={'输入 SQL，如：\nSELECT * FROM users LIMIT 100\n\n快捷键 Ctrl+Enter 执行'}
          spellCheck={false}
          disabled={!connected}
          onChange={(e) => setSql(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) handleRun();
          }}
        />
        <div className="db-sql-toolbar">
          <span className="db-sql-hint">
            {connected ? 'Ctrl+Enter 执行' : '连接后即可执行 SQL'}
          </span>
          <button className="btn-send" disabled={!connected || running || !sql.trim()} onClick={handleRun}>
            {running ? '执行中…' : '执行'}
          </button>
        </div>
      </div>

      <div className="db-result-area">
        {result ? (
          <ResultTable result={result} />
        ) : (
          <div className="response-placeholder">执行 SQL 后结果将显示在这里</div>
        )}
      </div>
    </div>
  );
}
