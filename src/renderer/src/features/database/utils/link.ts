import { dbKindCapabilities, type DbConnectionConfig } from '@shared/types';
import {
  OPEN_SQL_CONSOLE_EVENT,
  QUERY_DB_FROM_LOG_EVENT,
  type OpenSqlConsolePayload,
  type QueryDbFromLogPayload
} from '@/features/types';
import { showToast } from '@/utils/toast';
import { isDbConnectedLocal, loadConnections } from '../store';

/** 定位值上限（事件可由任意代码派发，消费侧再守一次长度边界） */
const MAX_VALUE_LEN = 256;
/** 起步 SQL 注释里保留的日志原文上限 */
const MAX_SOURCE_LEN = 200;
/** 起步 SQL 中嵌入的定位值上限（值本身已由 extractLogValues 限长，此处为防御性再限） */
const MAX_SQL_VALUE_LEN = 200;

/** 控制字符 / 换行清洗：正则由构造器生成，规避 ESLint no-control-regex 对字面控制字符的禁用 */
const CONTROL_CHARS_RE = new RegExp(
  `[${String.fromCharCode(0)}-${String.fromCharCode(31)}${String.fromCharCode(127)}]`,
  'g'
);

/** 把任意文本压成单行、去掉控制字符、折叠空白，供嵌入 SQL 注释（防止换行/控制字符破坏语句） */
function toSingleLine(text: string): string {
  return text.replace(CONTROL_CHARS_RE, ' ').replace(/\s+/g, ' ').trim();
}

/** 只保留可执行 SQL 的连接（Redis / Mongo / ES 等无法承载「查库」） */
function sqlConnections(connections: DbConnectionConfig[]): DbConnectionConfig[] {
  return connections.filter((c) => dbKindCapabilities(c.kind).canSqlConsole);
}

/**
 * 依据日志所在 SSH 主机与连接状态，从候选连接中选出查库目标；无法唯一确定返回 null。
 * 规则按可信度降序：
 * 1. 已连接且 host 命中 sshHost —— 用户正在该主机上排查日志，指向同一主机的库几乎必然是目标；
 * 2. 仅一个连接处于已连接状态 —— 大概率就是用户当前在用的那个；
 * 3. 仅配置了一个可 SQL 的连接 —— 别无选择，直接用；
 * 4. 其余情况（多个可用连接且无法判断）返回 null，由调用方提示用户先手动选中。
 * 非 SQL 连接先剔除：否则「只有一个连接」的兜底会选中一个根本跑不了 SQL 的连接。
 * 纯函数（不依赖 React / IPC），便于单测覆盖四条分支。
 */
export function pickConnectionForLog(
  connections: DbConnectionConfig[],
  connectedIds: ReadonlySet<string>,
  sshHost?: string
): DbConnectionConfig | null {
  const candidates = sqlConnections(connections);
  if (candidates.length === 0) return null;

  if (sshHost) {
    const sameHost = candidates.find((c) => connectedIds.has(c.id) && c.host === sshHost);
    if (sameHost) return sameHost;
  }

  const connected = candidates.filter((c) => connectedIds.has(c.id));
  if (connected.length === 1) return connected[0];

  if (candidates.length === 1) return candidates[0];

  return null;
}

/**
 * 构造用于定位的起步 SQL（值转义后嵌入，表名/列名留占位符由用户补全）。
 * 值中的单引号翻倍转义（' → ''），保证语句不会被日志内容截断或注入。
 * 表名 / 列名 留占位符是刻意的：本应用无法得知用户 schema，
 * 宁可让模板显式报错，也不能猜错表名而静默查到错误数据。
 */
export function buildLookupSql(value: string, source?: string): string {
  const safeValue = toSingleLine(value).slice(0, MAX_SQL_VALUE_LEN);
  const escaped = safeValue.replace(/'/g, "''");
  const lines: string[] = [];

  const src = toSingleLine(source ?? '');
  if (src) {
    lines.push(`-- 来自终端日志：${src.slice(0, MAX_SOURCE_LEN)}`);
  }
  lines.push(`-- 定位值：'${escaped}'`);
  lines.push('-- 补全表名与列名后执行');
  lines.push(`SELECT * FROM 表名 WHERE 列名 = '${escaped}' LIMIT 100;`);
  return lines.join('\n');
}

/**
 * 跨模块联动注册：监听终端日志「用该值查库」事件，
 * 选连接 → 构造起步 SQL → 复用数据库模块的 OPEN_SQL_CONSOLE_EVENT 开启路径
 * （模块切换与标签创建收在 App/openConsoleTab 一处，不复制其标签逻辑）。
 * 终端模块只负责派发事件，消费逻辑收在数据库模块内，符合模块边界。
 */
export function registerDatabaseModuleLinks(): () => void {
  const onQueryDbFromLog = (e: Event) => {
    const payload = (e as CustomEvent<QueryDbFromLogPayload>).detail;
    // 事件可能由任意代码派发：先守输入边界（结构 + 类型 + 长度）
    if (!payload || typeof payload.value !== 'string') return;
    const value = payload.value.trim();
    if (!value || value.length > MAX_VALUE_LEN) return;

    const conns = loadConnections();
    const connectedIds = new Set(conns.filter((c) => isDbConnectedLocal(c.id)).map((c) => c.id));
    const target = pickConnectionForLog(conns, connectedIds, payload.sshHost);

    if (!target) {
      const count = sqlConnections(conns).length;
      showToast(`有 ${count} 个数据库连接，请先在数据库模块选中一个连接再试`, 'error');
      return;
    }

    const detail: OpenSqlConsolePayload = {
      connId: target.id,
      initialSql: buildLookupSql(value, payload.source)
    };
    window.dispatchEvent(
      new CustomEvent<OpenSqlConsolePayload>(OPEN_SQL_CONSOLE_EVENT, { detail })
    );
  };

  window.addEventListener(QUERY_DB_FROM_LOG_EVENT, onQueryDbFromLog);
  return () => window.removeEventListener(QUERY_DB_FROM_LOG_EVENT, onQueryDbFromLog);
}
