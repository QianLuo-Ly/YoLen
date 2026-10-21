import { useCallback, useEffect, useMemo, useState } from 'react';
import CodeMirror from '@uiw/react-codemirror';
import { sql, MySQL, PostgreSQL, MSSQL, StandardSQL } from '@codemirror/lang-sql';
import { keymap } from '@codemirror/view';
import { Prec } from '@codemirror/state';
import { insertNewlineAndIndent } from '@codemirror/commands';
import { oneDark } from '@codemirror/theme-one-dark';
import { dbKindCapabilities, isMysqlFamily, type DbKind, type DbQueryResult } from '@shared/types';
import { quoteIdent } from '@shared/utils';
import { ResultTable } from '../table/ResultTable';
import { ExportModal } from '../modals/ExportModal';
import { splitSqlStatements } from '../sql/sql';
import { sqlFunctionCompletion } from '../sql/sqlCompletion';
import { consoleHighlight } from '../sql/sqlHighlight';
import { fluxLanguage } from '../sql/fluxLanguage';
import { parseTableEntries } from '../../dbTree';
import {
  getTreeCache,
  ensureConnected,
  isDbConnectedLocal,
  loadConnection,
  subscribeDbState
} from '../../store';
import { useTheme } from '@/providers/ThemeProvider';
import { Toolbar, ToolbarButton, ToolbarGroup, ToolbarSep } from '@/components/ui/Toolbar';
import { CloseIcon, DownloadIcon, SendIcon, StopIcon } from '@/components/icons/index';
import { useQueryCancel } from '../../hooks/useQueryCancel';
import { showToast } from '@/utils/toast';
import { messageOf } from '@shared/utils';

interface Props {
  /** 控制台固定服务的连接 id（创建后不可切换，库/schema 可在工具栏切换） */
  connectionId: string;
  /** 打开时绑定的库（右键库节点携带；缺省回退连接默认库，可在工具栏切换） */
  database?: string;
  /** 打开时绑定的 schema（右键 schema 节点携带；PostgreSQL / SQL Server） */
  schema?: string;
  /** 控制台标签 id：作为 ClickHouse 会话标识（同一标签内会话稳定，USE 切库在该会话内生效） */
  consoleId?: string;
  /** 创建时预填进编辑器的 SQL（如终端日志「用该值查库」联动带入）；仅 seed 一次 */
  initialSql?: string;
}

interface ConsoleResult {
  sql: string;
  result: DbQueryResult | null;
  error?: string;
  /** 该语句被用户中断：与执行失败区分开，用中性提示展示而非红色错误 */
  cancelled?: boolean;
}

/**
 * 同一连接的控制台执行串行队列：MySQL/PG 的会话状态（USE / search_path）在连接内共享，
 * 两个控制台并发执行会互相覆盖上下文（DataGrip 每控制台独立连接，这里以串行队列对齐语义）。
 * 表数据视图/DDL 一律全限定名、不依赖会话上下文，无需入队；redis/mongo/es 无会话状态，入队仅求无害。
 */
const connRunQueues = new Map<string, Promise<void>>();

function enqueueConnectionRun(connId: string, task: () => Promise<void>): Promise<void> {
  const prev = connRunQueues.get(connId) ?? Promise.resolve();
  // 前序任务失败不阻断后续（prev 恒为已 catch 的 promise，此处 .then(task) 即可）
  const run = prev.then(task);
  connRunQueues.set(
    connId,
    run.catch(() => undefined)
  );
  return run;
}

/**
 * 控制台执行的中断标记（按控制台维度）：串行队列内尚未派发的后续语句据此停止执行。
 *
 * 与 connRunQueues 同置于模块级而非组件 state：这是执行期控制标记，不是渲染状态——
 * 放进 state 会被闭包捕获，在串行队列的异步循环里读到旧值而失效。
 */
const consoleCancelFlags = new Map<string, boolean>();

/**
 * 语句内容短摘要（djb2，32 位无符号）：控制台结果表的列宽记忆 key 用语句哈希而非语句序号。
 * 用序号时「第 1 条语句」的列宽会套到下次执行的第 1 条（往往是完全不同的 SQL）上，跨语句串宽。
 */
function stmtHash(sql: string): string {
  let h = 5381;
  for (let i = 0; i < sql.length; i += 1) h = ((h << 5) + h + sql.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

/**
 * SQL 控制台：对齐 DataGrip Console 的独立大窗口——
 * 大编辑区写复杂 SQL（连表查询等）+ 连接/库/schema 切换 + 多语句逐条执行调试。
 * 右键库/schema 节点打开时自动绑定该库/schema，执行前自动切换会话上下文：
 * - MySQL / ClickHouse：USE 切库（ClickHouse 依赖标签级 session_id 会话）；
 * - SQL Server：USE 与语句同批发送（连接池逐请求换连接，独立 USE 会丢状态）；
 * - PostgreSQL：SET search_path 切 schema（连接固定单库，跨库仅提示）。
 * 回车执行，Ctrl+Enter / Shift+Enter 换行（补全弹窗打开时回车为接受补全）。
 */
export function SqlConsoleView({ connectionId, database, schema, consoleId, initialSql }: Props) {
  const { resolved } = useTheme();
  const [dbSel, setDbSel] = useState(
    () => database ?? loadConnection(connectionId)?.databases?.[0] ?? ''
  );
  const [schemaSel, setSchemaSel] = useState(() => schema ?? '');
  // initialSql 只在挂载时 seed 一次：ModuleContent 用 key={activeTab.id} 渲染控制台，
  // 每个标签独立挂载 → 惰性初始化恰好执行一次/标签。请勿改成 useEffect（会覆盖用户编辑内容）。
  const [sqlDraft, setSqlDraft] = useState(() => initialSql ?? '');
  const [results, setResults] = useState<ConsoleResult[]>([]);
  const [loading, setLoading] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** PG 跨库等不阻断提示（与执行错误区分） */
  const [warning, setWarning] = useState<string | null>(null);
  /** 待导出的结果集（逐条结果各自可导出，null = 弹窗关闭） */
  const [exportItem, setExportItem] = useState<{ result: DbQueryResult; index: number } | null>(
    null
  );

  const conn = loadConnection(connectionId);
  const kind: DbKind | undefined = conn?.kind;
  const isRelational = kind !== undefined && dbKindCapabilities(kind).canSqlConsole;

  // 查询中断（可中断性由连接类型决定：SQLite 同步执行 / Redis 无单命令撤销，不展示入口）。
  // owner 用控制台标识：同一连接可能同时跑着多个控制台或表视图的查询，取消必须对准自己发起的那条
  const queryOwner = `console:${consoleId ?? connectionId}`;
  const { canCancel, cancel: cancelQuery } = useQueryCancel(connectionId, kind, queryOwner);
  /** 本控制台的中断标记键（同连接多控制台互不干扰） */
  const consoleKey = `${connectionId}|${consoleId ?? ''}`;

  // 打开即自动连接（对齐 DataGrip：建控制台即连库；ensureConnected 统一处理已连/未连与 markConnected）；
  // 失败不阻断，执行时 run() 会再尝试
  useEffect(() => {
    let cancelled = false;
    const autoConnect = async () => {
      setConnecting(true);
      try {
        const res = await ensureConnected(connectionId);
        if (cancelled) return;
        if (!res.ok) {
          setError(res.error ?? '自动连接失败，请检查连接配置后重试');
        }
      } catch (e) {
        if (!cancelled) setError(messageOf(e));
      } finally {
        if (!cancelled) setConnecting(false);
      }
    };
    // 微任务调度：规避 effect 内同步 setState 级联渲染（set-state-in-effect）
    void Promise.resolve().then(() => {
      if (!cancelled) void autoConnect();
    });
    return () => {
      cancelled = true;
    };
  }, [connectionId]);

  // 断连时清理该连接的串行执行队列（connRunQueues 为模块级 Map，断连后残留 promise 链永不清理）
  useEffect(() => {
    return subscribeDbState((changedId) => {
      if (changedId !== connectionId) return;
      if (!isDbConnectedLocal(connectionId)) {
        connRunQueues.delete(connectionId);
        // 中断标记同属模块级执行态，随连接失效一并清理，避免被重建后的控制台继承
        consoleCancelFlags.delete(consoleKey);
      }
    });
  }, [connectionId, consoleKey]);

  // 库下拉：连接配置已选库 ∪ 树缓存库（右键打开未配置的库也能显示与执行）
  const dbOptions = useMemo(() => {
    const set = new Set<string>();
    for (const d of conn?.databases ?? []) {
      if (d) set.add(d);
    }
    for (const d of getTreeCache(connectionId)?.databases ?? []) {
      if (d) set.add(d);
    }
    if (dbSel && !set.has(dbSel)) set.add(dbSel);
    return [...set];
  }, [connectionId, dbSel, conn]);

  // schema 下拉（仅 PostgreSQL / SQL Server，能力矩阵 hasSchemas 判定）：树缓存表条目解析 + 连接配置已选 schema
  const schemaOptions = useMemo(() => {
    if (kind === undefined || !dbKindCapabilities(kind).hasSchemas) return [];
    if (!dbSel) return [];
    const set = new Set<string>();
    for (const t of getTreeCache(connectionId)?.tables?.[dbSel] ?? []) {
      const { schema: s } = parseTableEntries(kind, [t])[0];
      if (s) set.add(s);
    }
    for (const s of conn?.schemas?.[dbSel] ?? []) {
      if (s) set.add(s);
    }
    if (schemaSel && !set.has(schemaSel)) set.add(schemaSel);
    return [...set];
  }, [connectionId, kind, dbSel, schemaSel, conn]);

  // 补全元数据：只提示当前选中库（+schema）的表名（跨库连表查询用全限定名）
  const completionSchema = useMemo(() => {
    const map: Record<string, Record<string, Record<string, never>>> = {};
    if (!isRelational || !dbSel) return map;
    const s = schemaSel.trim();
    for (const t of getTreeCache(connectionId)?.tables?.[dbSel] ?? []) {
      const { schema: tSchema, table } = parseTableEntries(kind, [t])[0];
      // PG/mssql 缓存表名为 "schema|table"：绑定 schema 时只补该 schema 的表
      if (s && s !== tSchema) continue;
      map[table] = {};
    }
    return map;
  }, [connectionId, kind, dbSel, schemaSel, isRelational]);

  // SQL 方言：MySQL 协议族（MySQL / MariaDB / Doris）/ PostgreSQL / SQL Server（T-SQL）/ 其余回退标准 SQL（ClickHouse 无专属方言，SQLite 用标准 SQL）
  const dialect =
    kind !== undefined && isMysqlFamily(kind)
      ? MySQL
      : kind === 'postgres'
        ? PostgreSQL
        : kind === 'mssql'
          ? MSSQL
          : StandardSQL;

  /**
   * 计算本次执行的会话上下文切换语句：
   * 返回 { sql } 需要先切换；{ blockReason } 表示无法切换（提示不阻断）；两者皆无则无需切换。
   */
  const buildSwitch = useCallback((): { sql: string | null; blockReason?: string } => {
    if (!isRelational) return { sql: null };
    const db = dbSel.trim();
    const schema = schemaSel.trim();
    if (!db && !schema) return { sql: null };
    // SQLite 无跨库概念（文件即数据库），无需切库
    if (kind === 'sqlite') return { sql: null };
    // InfluxDB（Flux）：bucket 写在脚本 from(bucket:) 内，库选择器已隐藏，无会话上下文可切
    if (kind === 'influxdb') return { sql: null };
    if (kind === 'postgres') {
      // PG 连接固定单库：跨库无法切换（提示不阻断——可写全限定名执行）
      const bound = conn?.databases?.[0];
      if (db && bound && db !== bound) {
        return {
          sql: null,
          blockReason: `当前连接绑定数据库为「${bound}」，控制台选中的「${db}」无法直接切换（PostgreSQL 连接固定单库）；未限定库名的查询会落在 ${bound}，跨库请写 ${bound}.schema.table 全限定名或修改连接默认库。`
        };
      }
      // schema 用 search_path 切换：PG 单连接串行执行，切换与后续语句原子生效
      if (schema) return { sql: `SET search_path TO ${quoteIdent('postgres', schema)}` };
      return { sql: null };
    }
    if (!db) return { sql: null };
    if (kind === 'oracle') {
      // Oracle：db 下拉即 schema（owner），用 ALTER SESSION 切换当前 schema（oracledb 单连接串行执行）
      return { sql: `ALTER SESSION SET CURRENT_SCHEMA = ${quoteIdent('oracle', db)}` };
    }
    if (kind === 'mssql') {
      // 连接池逐请求换连接，独立 USE 会丢状态：改用与语句同批发送（见 run()）
      return { sql: `USE ${quoteIdent('mssql', db)}` };
    }
    // ClickHouse 的 USE 依赖会话（session_id 由 consoleId 派生）；无会话时不切换
    // （正常路径 ModuleContent 恒传 consoleId，此分支仅为组件被误用时兜底）
    if (kind === 'clickhouse' && !consoleId) return { sql: null };
    // MySQL / MariaDB / Doris / ClickHouse：会话内 USE（mysql/doris 单连接持久；clickhouse 依赖标签级 session_id）
    return { sql: `USE ${quoteIdent(kind, db)}` };
  }, [kind, dbSel, schemaSel, isRelational, conn, consoleId]);

  const run = async () => {
    if (loading) return;
    // Flux 无多语句 / 分号语义，整段脚本一次执行；
    // 且 splitSqlStatements 的 `#` 注释与双引号转义规则是 SQL 方言的，套在 Flux 上会误切
    const statements =
      kind === 'influxdb'
        ? [sqlDraft.trim()].filter((s) => s.length > 0)
        : splitSqlStatements(sqlDraft, kind);
    if (statements.length === 0) return;
    // 新一次执行：清掉上一轮可能残留的中断标记
    consoleCancelFlags.set(consoleKey, false);
    setLoading(true);
    setError(null);
    try {
      // 同连接串行执行：会话上下文切换与语句在同一队列内原子生效，防多控制台互相覆盖
      await enqueueConnectionRun(connectionId, async () => {
        const currentKind = kind;
        // ClickHouse：控制台持有稳定会话（USE 切库 + 后续语句在同一会话内生效）
        const sessionId =
          currentKind === 'clickhouse' && consoleId ? `yolen:console:${consoleId}` : undefined;
        const isMssql = currentKind === 'mssql';

        // 未连接则先自动连接（对齐双击表行为），失败给出明确错误而不是逐条报「未连接数据库」
        if (!isDbConnectedLocal(connectionId)) {
          setConnecting(true);
          try {
            const res = await ensureConnected(connectionId);
            if (!res.ok) {
              setError(`连接失败：${res.error ?? '未知错误'}`);
              return;
            }
          } catch (e) {
            setError(`连接失败：${messageOf(e)}`);
            return;
          } finally {
            setConnecting(false);
          }
        }

        const ctx = buildSwitch();
        if (ctx.blockReason) {
          setWarning(ctx.blockReason);
        } else {
          setWarning(null);
        }

        // 先静默切换会话上下文（mysql/pg/clickhouse）；mssql 因连接池逐请求换连接，与语句同批发送
        if (ctx.sql && !isMssql) {
          try {
            const res = await window.yolen.queryDb(connectionId, ctx.sql, undefined, {
              ...(sessionId ? { sessionId } : {}),
              cancelKey: queryOwner
            });
            // 被用户中断时不算「切换失败」：本次执行已作废，不再重复报错
            if (!res.ok) {
              if (!res.cancelled) setError(`切换数据库失败：${res.error ?? '未知错误'}`);
              return;
            }
          } catch (e) {
            setError(`切换数据库失败：${messageOf(e)}`);
            return;
          }
        }

        const next: ConsoleResult[] = [];
        for (const stmt of statements) {
          // 用户已点中断：不再派发后续语句（正在执行的那条已由主进程中断）
          if (consoleCancelFlags.get(consoleKey)) break;
          try {
            // mssql：USE 与语句同一请求（T-SQL 批内生效），规避连接池换连接导致切库丢失
            const exec = isMssql && ctx.sql ? `${ctx.sql};\n${stmt}` : stmt;
            const res = await window.yolen.queryDb(
              connectionId,
              exec,
              currentKind === 'redis' ? (conn?.databases?.[0] ?? '0') : undefined,
              { ...(sessionId ? { sessionId } : {}), cancelKey: queryOwner }
            );
            next.push({
              sql: stmt,
              result: res,
              // 中断结果与失败分开：cancelled 走中性提示，不占 error 通道（否则显示成红色报错）
              cancelled: res.cancelled === true,
              error: res.ok || res.cancelled ? undefined : (res.error ?? '执行失败')
            });
          } catch (e) {
            next.push({ sql: stmt, result: null, error: messageOf(e) });
          }
        }
        setResults(next);
      });
    } finally {
      // 队列任务内部已 try/catch 兜底，此处 finally 防意外抛出导致 loading 卡死
      setLoading(false);
      consoleCancelFlags.delete(consoleKey);
    }
  };

  /** 中断本次执行：主进程中断服务端当前语句，队列内后续语句由 run() 的标记检查停止派发 */
  const handleCancel = async () => {
    if (!loading) return;
    consoleCancelFlags.set(consoleKey, true);
    const res = await cancelQuery();
    if (!res.ok) showToast(res.error ?? '取消失败', 'error');
  };

  const okCount = results.filter((r) => r.result?.ok ?? !r.error).length;

  return (
    <div className="sql-console">
      {/* 工具栏：库 / schema 切换 + 执行 / 清空（连接固定为创建时的连接，不可切换） */}
      <Toolbar>
        <ToolbarGroup>
          {/* InfluxDB（Flux）：bucket 由脚本 from(bucket:) 指定，库选择器无切库语义，不展示 */}
          {isRelational && kind !== 'influxdb' && dbOptions.length > 0 && (
            <>
              <span className="setting-field-label">库</span>
              <select
                className="text-input sql-console-db"
                value={dbSel}
                onChange={(e) => {
                  setDbSel(e.target.value);
                  setSchemaSel('');
                  setResults([]);
                  setError(null);
                  setWarning(null);
                }}
              >
                <option value="">（默认库）</option>
                {dbOptions.map((d) => (
                  <option key={d} value={d}>
                    {d}
                  </option>
                ))}
              </select>
            </>
          )}
          {isRelational && schemaOptions.length > 0 && (
            <>
              <span className="setting-field-label">schema</span>
              <select
                className="text-input sql-console-db"
                value={schemaSel}
                onChange={(e) => {
                  setSchemaSel(e.target.value);
                  setResults([]);
                  setError(null);
                  setWarning(null);
                }}
              >
                <option value="">（默认）</option>
                {schemaOptions.map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </select>
            </>
          )}
        </ToolbarGroup>
        <span className="sql-console-hint">
          {kind === 'influxdb'
            ? '回车 执行 · Ctrl+Enter 换行 · 整段 Flux 脚本一次执行'
            : '回车 执行 · Ctrl+Enter 换行 · 多条语句用分号分隔'}
          {isRelational && kind !== 'influxdb' && dbSel
            ? ` · 当前库：${dbSel}${schemaSel ? ` / ${schemaSel}` : ''}`
            : ''}
        </span>
        <ToolbarSep />
        <ToolbarGroup>
          <ToolbarButton
            icon={SendIcon}
            variant="accent"
            title={loading ? '执行中…' : connecting ? '连接中…' : '执行（回车）'}
            disabled={loading || connecting || !sqlDraft.trim()}
            onClick={() => void run()}
          />
          {loading && canCancel && (
            <ToolbarButton
              icon={StopIcon}
              variant="danger"
              title="中断执行"
              onClick={() => void handleCancel()}
            />
          )}
          <ToolbarButton
            icon={CloseIcon}
            title="清空"
            disabled={!sqlDraft && results.length === 0}
            onClick={() => {
              setSqlDraft('');
              setResults([]);
              setError(null);
              setWarning(null);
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
            // InfluxDB（Flux）：不挂 SQL 语言扩展 —— sql() 的补全弹窗会在 Prec.highest 上
            // 吃掉回车（用户想执行却变成「接受 SELECT」），且 SQL 关键字补全对 Flux 全是噪音
            ...(kind === 'influxdb'
              ? [fluxLanguage]
              : [
                  sql({
                    dialect,
                    schema: completionSchema,
                    // 关键字补全：默认小写且 boost -1（排最末），体验差；改为大写 + 高优先级置顶
                    upperCaseKeywords: true,
                    keywordCompletion: (label, type) => ({ label, type, boost: 100 })
                  }),
                  // 函数补全（与关键字/表名补全合并展示，选中自动带左括号；按数据库类型分发）
                  dialect.language.data.of({ autocomplete: sqlFunctionCompletion(kind) })
                ]),
            // 自定义语法配色（纯黑/纯白底），覆盖 oneDark / 默认高亮
            consoleHighlight(resolved === 'dark'),
            // 回车执行、Ctrl+Enter / Shift+Enter 换行（用户习惯）。Prec.high 压过 basicSetup
            // 默认 keymap 的回车换行（同优先级按注册顺序先到先得）；补全弹窗的回车「接受补全」
            // 在 Prec.highest，弹窗打开时仍优先，未开弹窗时返回 false 落到本回车执行。
            Prec.high(
              keymap.of([
                {
                  key: 'Enter',
                  run: () => {
                    void run();
                    return true;
                  }
                },
                { key: 'Mod-Enter', run: insertNewlineAndIndent },
                { key: 'Shift-Enter', run: insertNewlineAndIndent }
              ])
            )
          ]}
          basicSetup={{
            lineNumbers: true,
            foldGutter: true,
            // 关闭当前行高亮：空编辑器首行默认带灰底，观感突兀
            highlightActiveLine: false,
            bracketMatching: true,
            autocompletion: true
          }}
          onChange={(value) => setSqlDraft(value)}
        />
      </div>

      {warning && <div className="sql-console-note">{warning}</div>}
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
              {item.cancelled ? (
                <div className="sql-console-note">
                  <span className="sql-result-stmt">
                    语句 {idx + 1}：{item.sql.length > 80 ? `${item.sql.slice(0, 80)}…` : item.sql}
                  </span>
                  <br />
                  已中断执行（服务端查询已取消）
                </div>
              ) : item.error ? (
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
                    <span className="sql-result-meta-right">
                      <span>
                        {item.result.rowCount} 行（{item.result.durationMs} ms）
                      </span>
                      <ToolbarButton
                        icon={DownloadIcon}
                        title="导出该结果（CSV / JSON）"
                        iconSize={16}
                        disabled={item.result.rows.length === 0}
                        onClick={() => setExportItem({ result: item.result!, index: idx })}
                      />
                    </span>
                  </div>
                  {item.result.hasMore && (
                    <div className="sql-console-note">
                      结果超过 1000 行，已截断显示前 {item.result.rowCount} 行（
                      {kind === 'influxdb'
                        ? '可在脚本中加 limit 或收窄 range 精确控制'
                        : '可在 SQL 中加 LIMIT 精确控制'}
                      ）
                    </div>
                  )}
                  <ResultTable
                    result={item.result}
                    widthKey={`console|${connectionId}|${stmtHash(item.sql)}`}
                  />
                </>
              ) : null}
            </div>
          ))}
        </div>
      )}

      {exportItem && (
        <ExportModal
          result={exportItem.result}
          database={dbSel}
          schema={schemaSel}
          table={`result-${exportItem.index + 1}`}
          title={`语句 ${exportItem.index + 1} 结果`}
          kind={kind ?? 'mysql'}
          // 时序库无 SQL INSERT 语义，不提供该格式
          formats={kind === 'influxdb' ? ['csv', 'json'] : undefined}
          onClose={() => setExportItem(null)}
        />
      )}
    </div>
  );
}
