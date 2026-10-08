import { dbKindMeta, type DbKind } from '@shared/types';
import { DB_DRIVERS } from '../../../drivers/registry';
import { checkTlsFields } from '../../tlsValidate';

/**
 * 数据库 IPC 参数校验助手（AGENTS.md §5.2 五项：类型 / 长度 / 数值范围 / 白名单 / 结构）。
 * 约定：每个校验函数返回错误信息字符串（合法返回 null），handler 层按各自结果形状
 * 返回结构化 { ok: false, error }（与 db 模块既有约定一致，不抛错）。
 */

/** 标识符类参数上限（连接名 / 库名 / 表名 / schema / 索引 / 集合 / Key，对齐 §5.2 模板 253） */
const NAME_MAX = 253;
/** 连接 id 上限 */
const ID_MAX = 253;
/** SQL 上限（§5.2 速查：SQL 5MB） */
const SQL_MAX = 5 * 1024 * 1024;
/** 普通字符串上限（查询上下文 context 等，§5.2 速查：普通字符串 1MB） */
const STRING_MAX = 1024 * 1024;
/** 密码上限（明文 1MB 的 base64 密文对应 1.4MB，对齐 SECURITY_DECRYPT_SECRET 上限） */
const PASSWORD_MAX = 1_400_000;
/** 数据库列表元素个数上限（连接配置可选库多选） */
const DATABASES_MAX = 64;
/** 文件路径上限（SQLite filePath；Windows 长路径场景留足余量） */
const FILE_PATH_MAX = 4096;
/** 分页 offset 上限（防异常大值打爆主进程内存） */
const OFFSET_MAX = 10_000_000;

/** 单次导入行数上限（渲染层已解析，主进程只做写入；防一次请求打爆内存/事务） */
export const IMPORT_ROWS_MAX = 50_000;
/** 单次导入单元格总字节上限（粗略按字符数计；防超大字符串经 IPC 灌入主进程） */
export const IMPORT_BYTES_MAX = 32 * 1024 * 1024;
/** 导入列数上限（映射条数） */
export const IMPORT_COLUMNS_MAX = 500;
/** 单个单元格长度上限（对齐 §5.2 普通字符串 1MB） */
export const IMPORT_CELL_MAX = 1024 * 1024;
/**
 * SQLite 单次导入行数上限（显著低于其余类型）：
 * sql.js 为同步 WASM 执行且全内存运行，写操作后还要把整个库 export 并原子落盘，
 * 大批量写入会长时间独占主进程事件循环并反复整库导出——故收紧上限，必要时分批导入。
 */
export const SQLITE_IMPORT_ROWS_MAX = 5_000;

/** 导入模式白名单 */
const IMPORT_MODES = new Set(['append', 'truncate']);

/** 名称类参数校验（非空 + 长度上限） */
export function checkName(value: unknown, field: string, max = NAME_MAX): string | null {
  if (typeof value !== 'string') return `${field}类型不合法`;
  if (!value.trim()) return `${field}不能为空`;
  if (value.length > max) return `${field}超长（上限 ${max} 字符）`;
  return null;
}

/** 连接 id 校验 */
export function checkId(value: unknown): string | null {
  return checkName(value, '连接 id', ID_MAX);
}

/** 可选字符串参数校验（undefined / null / 空串合法） */
export function checkOptionalString(
  value: unknown,
  field: string,
  max = STRING_MAX
): string | null {
  if (value === undefined || value === null || value === '') return null;
  return checkName(value, field, max);
}

/** SQL 语句校验（类型 + 5MB 上限） */
export function checkSql(value: unknown): string | null {
  if (typeof value !== 'string') return 'SQL 类型不合法';
  if (value.length > SQL_MAX) return `SQL 超长（上限 ${SQL_MAX / 1024 / 1024}MB）`;
  return null;
}

/** 端口校验（1-65535；allowZero：文件型数据库（SQLite）port 恒为 0） */
export function checkPort(value: unknown, allowZero = false): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '端口不合法';
  if (allowZero && value === 0) return null;
  if (value < 1 || value > 65535) return '端口超出范围（1-65535）';
  return null;
}

/** 分页 offset 校验（缺省合法；非负 + 上限） */
export function checkOffset(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return '分页 offset 不合法';
  }
  if (value > OFFSET_MAX) return '分页 offset 超出范围';
  return null;
}

/** 是否为普通对象（非 null / 非数组） */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * DB_CONNECT / DB_TEST 连接配置校验（结构 + kind 白名单 + 字段类型/长度 + 端口范围）。
 * 文件型数据库（SQLite）无 host/port，校验 filePath；其余类型校验 host/port/user。
 */
export function checkConnectConfig(config: unknown): string | null {
  if (!isPlainObject(config)) return '连接配置不合法';
  const c = config as Record<string, unknown>;
  // 结构：id 必填
  const idError = checkId(c['id']);
  if (idError) return idError;
  // 白名单：kind 必须是已登记驱动类型
  if (typeof c['kind'] !== 'string' || !(c['kind'] in DB_DRIVERS)) {
    return `不支持的数据库类型：${String(c['kind'])}`;
  }
  const meta = dbKindMeta(c['kind'] as DbKind);
  // 名称（可为空串，保存时回退占位符）
  if (typeof c['name'] !== 'string' || c['name'].length > NAME_MAX) return '连接名不合法';
  if (meta.fileBased) {
    // 文件型（SQLite）：host/port 无意义，校验文件路径
    if (c['filePath'] !== undefined && c['filePath'] !== null) {
      if (typeof c['filePath'] !== 'string') return '文件路径类型不合法';
      if (c['filePath'].length > FILE_PATH_MAX) return '文件路径超长';
    }
  } else {
    if (typeof c['host'] !== 'string' || c['host'].length > NAME_MAX) return '主机不合法';
    const portError = checkPort(c['port']);
    if (portError) return portError;
    if (typeof c['user'] !== 'string' || c['user'].length > NAME_MAX) return '用户名不合法';
  }
  // 密码（可为空；加密密文上限 1.4MB，对齐解密通道）
  if (typeof c['password'] !== 'string') return '密码类型不合法';
  if (c['password'].length > PASSWORD_MAX) return '密码超长';
  // 已选库列表（可空数组；元素为字符串且有上限）
  if (c['databases'] !== undefined && c['databases'] !== null) {
    if (!Array.isArray(c['databases'])) return '数据库列表不合法';
    if (c['databases'].length > DATABASES_MAX) return '数据库列表超长';
    for (const d of c['databases']) {
      const err = checkName(d, '数据库名');
      if (err) return err;
    }
  }
  if (c['ssl'] !== undefined && typeof c['ssl'] !== 'boolean') return 'SSL 配置类型不合法';
  // SSH 隧道选择（可选；存 SSH 连接 id，不内联凭据）：类型 + 长度校验
  const sshError = checkOptionalString(c['sshConnId'], 'SSH 连接 id', ID_MAX);
  if (sshError) return sshError;
  // TLS 扩展字段（校验策略 + CA / 客户端证书 / 客户端私钥）：与 MQ 侧共用同一份判定实现。
  // 对所有类型统一校验（而非仅 ssl 支持的类型）：结构与长度问题应在入口拦截，与是否生效无关
  const tlsError = checkTlsFields(c);
  if (tlsError) return tlsError;
  return null;
}

/**
 * DB_IMPORT_ROWS 入参校验（§5.2 五项：类型 / 长度 / 数值范围 / 白名单 / 结构）。
 * 行数据量上限见上方常量；batchSize 不在此拒绝（由 handler clamp 到安全范围）。
 */
export function checkImportRequest(request: unknown): string | null {
  if (!isPlainObject(request)) return '导入请求不合法';
  const r = request as Record<string, unknown>;
  const base =
    checkId(r['connectionId']) ??
    checkOptionalString(r['database'], '数据库名') ??
    checkOptionalString(r['schema'], 'schema 名') ??
    checkName(r['table'], '表名');
  if (base) return base;
  // 白名单：mode
  if (typeof r['mode'] !== 'string' || !IMPORT_MODES.has(r['mode'])) {
    return `不支持的导入模式：${String(r['mode'])}`;
  }
  // 结构：mappings 数组
  const mappings = r['mappings'];
  if (!Array.isArray(mappings)) return '列映射不合法';
  if (mappings.length === 0) return '列映射不能为空';
  if (mappings.length > IMPORT_COLUMNS_MAX) return `列映射过多（上限 ${IMPORT_COLUMNS_MAX} 列）`;
  const targets = new Set<string>();
  let hasTarget = false;
  for (const m of mappings) {
    if (!isPlainObject(m)) return '列映射项不合法';
    if (typeof m['source'] !== 'string' || m['source'].length > NAME_MAX) {
      return '列映射源列名不合法';
    }
    if (typeof m['target'] !== 'string' || m['target'].length > NAME_MAX) {
      return '列映射目标列名不合法';
    }
    const target = m['target'].trim();
    if (target) {
      hasTarget = true;
      if (targets.has(target)) return `目标列重复：${target}`;
      targets.add(target);
    }
  }
  if (!hasTarget) return '至少需要映射一列';
  // 结构 + 长度：rows 数组、单元格为字符串（可空）
  const rows = r['rows'];
  if (!Array.isArray(rows)) return '行数据不合法';
  if (rows.length > IMPORT_ROWS_MAX) {
    return `单次导入行数超限（上限 ${IMPORT_ROWS_MAX} 行，请分批导入）`;
  }
  let bytes = 0;
  for (const row of rows) {
    if (!Array.isArray(row)) return '行数据不合法（每行必须是数组）';
    if (row.length > mappings.length) return '行数据的列数超过映射数量';
    for (const cell of row) {
      if (cell === null || cell === undefined) continue;
      if (typeof cell !== 'string') return '单元格值类型不合法';
      if (cell.length > IMPORT_CELL_MAX) return '存在超长单元格（上限 1MB）';
      bytes += cell.length;
      if (bytes > IMPORT_BYTES_MAX) return '导入数据总大小超限，请分批导入';
    }
  }
  return null;
}

/** MongoDB 文档写载荷结构校验（insert=整文档；update={_id,doc}；delete={_id}；集合/库管理=null） */
export function checkMongoPayload(op: string, payload: unknown): string | null {
  if (op === 'createCollection' || op === 'dropCollection' || op === 'dropDatabase') return null;
  if (op === 'insert') return isPlainObject(payload) ? null : '插入载荷不合法（需 JSON 对象）';
  if (op === 'update') {
    const p = payload as { _id?: unknown; doc?: unknown };
    return isPlainObject(p) && '_id' in p && isPlainObject(p.doc)
      ? null
      : '更新载荷不合法（需 { _id, doc }）';
  }
  if (op === 'delete') {
    const p = payload as { _id?: unknown };
    return isPlainObject(p) && '_id' in p ? null : '删除载荷不合法（需 { _id }）';
  }
  return null; // 未知 op 由 handler 的白名单校验先行拦截
}

/** Elasticsearch 文档写载荷结构校验（_id 恒为 string；deleteIndex=null） */
export function checkEsPayload(op: string, payload: unknown): string | null {
  if (op === 'deleteIndex') return null;
  if (op === 'insert') return isPlainObject(payload) ? null : '插入载荷不合法（需 JSON 对象）';
  if (op === 'update') {
    const p = payload as { _id?: unknown; doc?: unknown };
    return isPlainObject(p) && typeof p['_id'] === 'string' && isPlainObject(p.doc)
      ? null
      : '更新载荷不合法（需 { _id: string, doc }）';
  }
  if (op === 'delete') {
    const p = payload as { _id?: unknown };
    return isPlainObject(p) && typeof p['_id'] === 'string'
      ? null
      : '删除载荷不合法（需 { _id: string }）';
  }
  return null; // 未知 op 由 handler 的白名单校验先行拦截
}
