import { useMemo, useState } from 'react';
import CodeMirror from '@uiw/react-codemirror';
import { sql, MySQL, PostgreSQL } from '@codemirror/lang-sql';
import { keymap } from '@codemirror/view';
import { Prec } from '@codemirror/state';
import { oneDark } from '@codemirror/theme-one-dark';
import type { DbKind, DbQueryResult } from '@shared/types';
import { ResultTable } from './ResultTable';
import { splitSqlStatements } from './sql';
import { getTreeCache, loadConnection, loadConnections } from '../store';
import { useTheme } from '@/providers/ThemeProvider';
import { Toolbar, ToolbarButton, ToolbarGroup, ToolbarSep } from '@/components/ui/Toolbar';
import { CloseIcon, SendIcon } from '@/components/icons';

interface Props {
  /** 打开控制台时选中的连接 id（可在工具栏切换） */
  connectionId: string;
}

interface ConsoleResult {
  sql: string;
  result: DbQueryResult | null;
  error?: string;
}

/**
 * SQL 控制台：对齐 DataGrip Console 的独立大窗口——
 * 大编辑区写复杂 SQL（连表查询等）+ 连接切换 + 多语句逐条执行调试。
 * Enter 正常换行，Ctrl+Enter 执行。
 */
export function SqlConsoleView({ connectionId }: Props) {
  const { resolved } = useTheme();
  const [connId, setConnId] = useState(connectionId);
  const [sqlDraft, setSqlDraft] = useState('');
  const [results, setResults] = useState<ConsoleResult[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const conn = loadConnection(connId);
  const kind: DbKind | undefined = conn?.kind;

  // 补全元数据：该连接所有库的表名（控制台无固定表，只提示表名，不提示列）
  const completionSchema = useMemo(() => {
    const schema: Record<string, Record<string, Record<string, never>>> = {};
    const cache = getTreeCache(connId);
    for (const db of cache?.databases ?? []) {
      for (const t of cache?.tables?.[db] ?? []) {
        // PostgreSQL 缓存表名为 "schema|table"，补全只取纯表名
        schema[t.includes('|') ? (t.split('|').pop() ?? t) : t] = {};
      }
    }
    return schema;
  }, [connId]);

  const run = async () => {
    if (loading) return;
    const statements = splitSqlStatements(sqlDraft);
    if (statements.length === 0) return;
    setLoading(true);
    setError(null);
    const next: ConsoleResult[] = [];
    for (const stmt of statements) {
      try {
        // Redis：默认执行在连接配置选中的 db（缺省 db0），避免控制台永远操作 db0 造成困惑；其余类型忽略 context
        const res = await window.yolen.queryDb(
          connId,
          stmt,
          kind === 'redis' ? (conn?.databases?.[0] ?? '0') : undefined
        );
        next.push({
          sql: stmt,
          result: res,
          error: res.ok ? undefined : (res.error ?? '执行失败')
        });
      } catch (e) {
        next.push({ sql: stmt, result: null, error: String(e) });
      }
    }
    setResults(next);
    setLoading(false);
  };

  const okCount = results.filter((r) => r.result?.ok ?? !r.error).length;

  return (
    <div className="sql-console">
      {/* 工具栏：连接切换 + 执行 / 清空（Toolbar 组件统一图标按钮风格） */}
      <Toolbar>
        <ToolbarGroup>
          <span className="setting-field-label">连接</span>
          <select
            className="text-input sql-console-conn"
            value={connId}
            onChange={(e) => {
              setConnId(e.target.value);
              setResults([]);
              setError(null);
            }}
          >
            {loadConnections().map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </ToolbarGroup>
        <span className="sql-console-hint">Ctrl+Enter 执行 · 回车换行 · 多条语句用分号分隔</span>
        <ToolbarSep />
        <ToolbarGroup>
          <ToolbarButton
            icon={SendIcon}
            variant="accent"
            title={loading ? '执行中…' : '执行（Ctrl+Enter）'}
            disabled={loading || !sqlDraft.trim()}
            onClick={() => void run()}
          />
          <ToolbarButton
            icon={CloseIcon}
            title="清空"
            disabled={!sqlDraft && results.length === 0}
            onClick={() => {
              setSqlDraft('');
              setResults([]);
              setError(null);
            }}
          />
        </ToolbarGroup>
      </Toolbar>

      {/* 大编辑区 */}
      <div className="sql-console-editor">
        <CodeMirror
          value={sqlDraft}
          height="100%"
          theme={resolved === 'dark' ? oneDark : 'light'}
          extensions={[
            sql({
              dialect:
                kind === 'mysql'
                  ? MySQL
                  : kind === 'postgres' || kind === 'mssql'
                    ? PostgreSQL
                    : undefined,
              schema: completionSchema
            }),
            Prec.high(
              keymap.of([
                {
                  key: 'Mod-Enter',
                  run: () => {
                    void run();
                    return true;
                  }
                }
              ])
            )
          ]}
          basicSetup={{
            lineNumbers: true,
            foldGutter: true,
            highlightActiveLine: true,
            bracketMatching: true,
            autocompletion: true
          }}
          placeholder={
            '在此编写 SQL，如：\nSELECT u.id, u.name, o.amount\nFROM users u\nJOIN orders o ON o.user_id = u.id\nWHERE o.amount > 100'
          }
          onChange={(value) => setSqlDraft(value)}
        />
      </div>

      {error && <div className="db-error">{error}</div>}

      {/* 结果区 */}
      {results.length > 0 && (
        <div className="sql-console-results">
          <div className="sql-result-meta">
            <span>
              共 {results.length} 条语句 · {okCount} 条成功
            </span>
          </div>
          {results.map((item, idx) => (
            <div key={idx} className={`sql-result-item${results.length === 1 ? ' fill' : ''}`}>
              {item.error ? (
                <div className="db-error">
                  <span className="sql-result-stmt">
                    语句 {idx + 1}：{item.sql.length > 80 ? `${item.sql.slice(0, 80)}…` : item.sql}
                  </span>
                  <br />
                  {item.error}
                </div>
              ) : item.result ? (
                <>
                  <div className="sql-result-item-meta">
                    <span className="sql-result-stmt">
                      语句 {idx + 1}：
                      {item.sql.length > 80 ? `${item.sql.slice(0, 80)}…` : item.sql}
                    </span>
                    <span>
                      {item.result.rowCount} 行（{item.result.durationMs} ms）
                    </span>
                  </div>
                  {item.result.hasMore && (
                    <div className="db-error info">
                      结果超过 1000 行，已截断显示前 {item.result.rowCount} 行（可在 SQL 中加 LIMIT 精确控制）
                    </div>
                  )}
                  <ResultTable result={item.result} widthKey={`console|${connId}|${idx}`} />
                </>
              ) : null}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
