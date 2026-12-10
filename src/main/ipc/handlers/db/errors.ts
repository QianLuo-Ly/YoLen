import { messageOf } from '@shared/utils';
import type { DbKind } from '@shared/types';

/**
 * 数据库错误处理纯函数（无 electron 依赖，可 vitest 直接单测）：
 * 错误脱敏 / 类型特化提示 / 已存在判定。
 */

/** 连接错误信息美化：驱动原始信息 → 可操作提示（含认证失败的常见场景指引） */
export function friendlyDbError(error: unknown, kind: DbKind): string {
  let msg = messageOf(error);
  // 脱敏：剥离 URL 式凭据（如 mongodb://user:pass@host），避免错误信息泄漏用户名/密码
  msg = msg.replace(/\/\/[^/@\s]+@/g, '//***@');
  // Oracle 特有连接类错误：service name 无法解析（ORA-12505/12514）优先于认证判断
  if (kind === 'oracle' && /ORA-12505|ORA-12514/i.test(msg)) {
    return `连接失败：Service Name 无法解析（${msg}）。请确认「数据库」字段填写的服务名正确（如 XE / ORCLPDB1）`;
  }
  // InfluxDB：官方客户端 HttpError 携带 statusCode（json message 可能不含状态码数字），
  // 401/403/404 的常见原因各不相同，须在通用认证分支前特化
  if (kind === 'influxdb') {
    const status = (error as { statusCode?: unknown } | undefined)?.statusCode;
    const code = typeof status === 'number' ? status : 0;
    if (code === 401) {
      return '认证失败：API Token 无效或未提供（Token 填在「密码」栏，org 填在「用户名」栏）';
    }
    if (code === 403) {
      return '权限不足：该 Token 缺少所需权限（Custom Token 只能访问被授权的 Bucket；列举 Bucket 需 read-buckets 权限，可直接用 Flux 控制台按已知 Bucket 名查询）';
    }
    if (code === 404) {
      return '未找到资源（404）：通常为 org（组织名）填写错误；也可能对端不是 InfluxDB 2.x（1.x 无 Flux API，暂不支持）';
    }
    if (/ECONNREFUSED|ETIMEDOUT|ENOTFOUND|socket hang up|timed out/i.test(msg)) {
      return `${msg}（请确认使用 InfluxDB HTTP API 端口，默认 8086；仅支持 InfluxDB 2.x）`;
    }
  }
  // 达梦：错误码以 [-nnnn] 前缀返回，且认证失败文案是中文——通用分支的
  // "access denied / authentication failed" 正则一个都匹配不上，必须在通用认证判断**之前**特化
  if (kind === 'dm') {
    if (/\[-2501\]|用户名或密码错误/.test(msg)) {
      return '认证失败：用户名或密码错误（默认管理员为 SYSDBA，密码是安装达梦时设置的口令）';
    }
    // 自增列被手动赋值：DM 要求先 SET IDENTITY_INSERT ON，UI 新增行时应留空该列。
    // 非 DBA 账号读不到 SYSCOLUMNS，无法在字段列表里标注自增列，这条提示是唯一指引
    if (/\[-2723\]/.test(msg)) {
      return '新增失败：该列为自增列，不能手动赋值（达梦需 SET IDENTITY_INSERT ON 才允许显式写入）。请清空该列后重试';
    }
    if (/ECONNREFUSED|ETIMEDOUT|ENOTFOUND|\[6001\]|socket hang up|timed out/i.test(msg)) {
      return `${msg}（请确认达梦实例已启动、端口为默认 5236；[-6001]/[6001] 网络通信异常通常是服务未起或端口不对）`;
    }
  }
  // security_exception / not authorized：Elasticsearch 认证失败时错误 message 即 error.type（如 security_exception）
  // access denied：MySQL 协议族（mysql2 / TiDB / OceanBase）真实报错为
  // "Access denied for user 'x'@'y'"，不含 "authentication failed"，漏了这个词会退化成英文原文
  if (
    /authentication failed|auth failed|access denied|unauthorized|security_exception|not authorized|ORA-01017/i.test(
      msg
    )
  ) {
    if (kind === 'mongodb') {
      return '认证失败：本地 MongoDB 默认无认证，请清空用户名和密码后重试；若服务器开启了认证，请确认用户名/密码正确';
    }
    if (kind === 'oceanbase') {
      return '认证失败：请检查用户名/密码；多租户集群连接业务租户时用户名需带 @tenant 后缀';
    }
    return `认证失败：请检查用户名/密码是否正确（${kind}）`;
  }
  // ClickHouse：官方 JS 客户端仅支持 HTTP 接口（默认 8123），连接被拒/超时最常见是配了原生 TCP 9000 端口
  if (
    kind === 'clickhouse' &&
    /ECONNREFUSED|ETIMEDOUT|ENOTFOUND|socket hang up|timed out/i.test(msg)
  ) {
    return `${msg}（请确认使用 ClickHouse HTTP 端口，默认 8123；原生 TCP 9000 不在驱动支持范围）`;
  }
  // Doris：走 MySQL 协议（FE query 端口 9030），连接被拒/超时最常见是配成 HTTP 管理端口 8030 或 BE 端口
  if (kind === 'doris' && /ECONNREFUSED|ETIMEDOUT|ENOTFOUND|socket hang up|timed out/i.test(msg)) {
    return `${msg}（请确认使用 Doris FE 查询端口，默认 9030（MySQL 协议）；HTTP 管理端口 8030 不支持数据库连接）`;
  }
  // TiDB：SQL 端口 4000；2379 是 PD、10080 是 status 端口，都连不上 SQL
  if (kind === 'tidb' && /ECONNREFUSED|ETIMEDOUT|ENOTFOUND|socket hang up|timed out/i.test(msg)) {
    return `${msg}（请确认使用 TiDB SQL 端口，默认 4000；2379 为 PD、10080 为状态端口，均不支持数据库连接）`;
  }
  // OceanBase：MySQL 模式 SQL 端口 2881；2883 是 RPC/OBProxy 端口
  if (
    kind === 'oceanbase' &&
    /ECONNREFUSED|ETIMEDOUT|ENOTFOUND|socket hang up|timed out/i.test(msg)
  ) {
    return `${msg}（请确认使用 OceanBase SQL 端口，默认 2881（MySQL 模式）；2883 为 RPC/OBProxy 端口。多租户集群连接业务租户时用户名需带 @tenant 后缀）`;
  }
  return msg;
}

/** MongoDB 集合/库已存在（NamespaceExists，错误码 48）判定，用于把原生错转成友好提示 */
export function isNamespaceExists(error: unknown): boolean {
  const e = error as { code?: unknown; codeName?: unknown };
  return e?.code === 48 || e?.codeName === 'NamespaceExists';
}

/** Elasticsearch 索引已存在（resource_already_exists_exception）判定 */
export function isEsAlreadyExists(error: unknown): boolean {
  const e = error as { meta?: { body?: { error?: { type?: string } } } };
  return e?.meta?.body?.error?.type === 'resource_already_exists_exception';
}
