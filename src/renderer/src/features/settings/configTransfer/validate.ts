/**
 * 职责：导入数据的字段级校验（纯函数，无 store / DOM 依赖，可在 node 环境单测）。
 * 约束：配置文件可能被手工编辑或来自旧版本，**不能信任内容**。只判「是不是对象」会让
 *       `{}` 或 `{"id":"db_1"}` 被当作合法连接写入 store——用户看到「已导入 1 条」，
 *       点开侧栏即崩在 `dbKindMeta(undefined).defaultPort`，且坏条目已落盘。
 * 策略（按「缺了会不会崩」定，不照 interface 逐字段搬）：
 * - **必填**：参与分发 / 渲染键运算、缺失即抛异常的字段（kind / id / port 等）；
 * - **可选容忍**：有安全默认值、缺失只退化成空串的字段（password / vhost / schemas），
 *   不因旧配置少一个空字段就整条拒收。
 */

import {
  DB_KINDS,
  MQ_KINDS,
  type ApiRequestItem,
  type DbConnectionConfig,
  type MqConnectionConfig,
  type SshConnectionConfig
} from '@shared/types';
import type { ApiCollection, ApiEnvironment } from '@/features/api-client/utils/store';
import type { ConnectionGroup } from '@/utils/connectionGroups';

/** 支持的 HTTP 方法（Postman 解析与导入校验共用，避免两份清单漂移） */
export const HTTP_METHODS: ReadonlySet<string> = new Set([
  'GET',
  'POST',
  'PUT',
  'DELETE',
  'PATCH',
  'HEAD',
  'OPTIONS'
]);

/** API 条目类型枚举（与 shared/types/api.ts 的 ApiItemKind 对齐） */
const API_ITEM_KINDS: ReadonlySet<string> = new Set([
  'http',
  'websocket',
  'sse',
  'graphql',
  'socketio'
]);

const DB_KIND_SET: ReadonlySet<string> = new Set(DB_KINDS.map((meta) => meta.kind));
const MQ_KIND_SET: ReadonlySet<string> = new Set(MQ_KINDS.map((meta) => meta.kind));

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isStr(value: unknown): value is string {
  return typeof value === 'string';
}

function isPort(value: unknown): value is number {
  // 与主进程 ssh/validate.ts 的端点校验对齐：整数且 1-65535（0 端口连接必然失败，
  // 之前 >=0 放行 0，坏条目落盘后只报一句笼统的「无效的连接配置」）
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535;
}

/** 可选字符串字段：缺失（undefined）合法，存在则必须是字符串 */
function isOptionalStr(value: unknown): boolean {
  return value === undefined || typeof value === 'string';
}

/** KeyValuePair[]：每一项都必须是 { key, value } 均为字符串的对象 */
function isKeyValuePairs(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.every((entry) => isRecord(entry) && isStr(entry.key) && isStr(entry.value))
  );
}

/** 非空字符串（host/user 这类连接必需字段；空串连接必然失败，导入时就该拒收） */
function isNonEmptyStr(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/** SSH 端口公钥策略白名单（与主进程 HOST_KEY_POLICIES 对齐，未设置合法 = accept-new） */
const SSH_HOST_KEY_POLICIES: ReadonlySet<string> = new Set(['accept-new', 'off']);

/** SSH 跳板机配置（存在时逐字段校验；`jump` 内层缺失凭据是允许的，导入后再补填） */
function isSshJump(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return (
    isNonEmptyStr(value.host) &&
    isPort(value.port) &&
    isNonEmptyStr(value.user) &&
    (value.authType === 'password' || value.authType === 'privateKey') &&
    isOptionalStr(value.password) &&
    isOptionalStr(value.privateKey)
  );
}

/** 数据库连接：`kind` 缺失或非法会直接崩在 dbKindMeta()，故必须命中枚举 */
export function isDbConnectionConfig(value: unknown): value is DbConnectionConfig {
  if (!isRecord(value)) return false;
  return (
    // id 允许为空串：ssh_config / Postman 导入的条目本就没有 id，由 mergeEntries 现分配
    isStr(value.id) &&
    isStr(value.name) &&
    isStr(value.kind) &&
    DB_KIND_SET.has(value.kind) &&
    isStr(value.host) &&
    isPort(value.port) &&
    // databases 缺失由 store 的 normalizeConnections 兜底（旧版单值 database 迁移同处），故只校验类型
    (value.databases === undefined ||
      (Array.isArray(value.databases) && value.databases.every(isStr)))
  );
}

/** 消息队列连接：同数据库，`kind` 必须命中枚举（决定驱动按需加载走哪条链路） */
export function isMqConnectionConfig(value: unknown): value is MqConnectionConfig {
  if (!isRecord(value)) return false;
  return (
    // id 允许为空串：ssh_config / Postman 导入的条目本就没有 id，由 mergeEntries 现分配
    isStr(value.id) &&
    isStr(value.name) &&
    isStr(value.kind) &&
    MQ_KIND_SET.has(value.kind) &&
    isStr(value.host) &&
    isPort(value.port)
  );
}

/** SSH 连接：`authType` 决定用密码还是私钥，非法值会让连接逻辑两头都不匹配 */
export function isSshConnectionConfig(value: unknown): value is SshConnectionConfig {
  if (!isRecord(value)) return false;
  if (!isStr(value.id) || !isStr(value.name)) return false;
  // host/user/port 与主进程 isValidEndpoint 对齐：导入时就把必然连接失败的条目拒收，
  // 不让坏条目落盘后只在连接时报一句笼统错误
  if (!isNonEmptyStr(value.host) || !isNonEmptyStr(value.user)) return false;
  if (!isPort(value.port)) return false;
  if (value.authType !== 'password' && value.authType !== 'privateKey') return false;
  if (!isOptionalStr(value.password) || !isOptionalStr(value.privateKey)) return false;
  // hostKeyPolicy / autoReconnect：与主进程 isValidSshConfig 同规则（未设置合法，设置须合法值）
  if (
    value.hostKeyPolicy !== undefined &&
    value.hostKeyPolicy !== null &&
    !SSH_HOST_KEY_POLICIES.has(String(value.hostKeyPolicy))
  ) {
    return false;
  }
  if (value.autoReconnect !== undefined && typeof value.autoReconnect !== 'boolean') return false;
  if (value.jump !== undefined && !isSshJump(value.jump)) return false;
  return true;
}

/**
 * API 请求条目。
 * http 条目要参与发送（params/headers/body 会被逐项遍历），字段缺失直接崩在发送前；
 * websocket / sse / socketio 只用 url，故对它们只校验 kind 与 url，不因旧版少字段而拒收。
 */
export function isApiRequestItem(value: unknown): value is ApiRequestItem {
  if (!isRecord(value)) return false;
  if (!isStr(value.id)) return false;
  if (!isStr(value.name) || !isStr(value.kind) || !API_ITEM_KINDS.has(value.kind)) return false;
  if (!isStr(value.url)) return false;
  if (value.collectionId !== undefined && !isStr(value.collectionId)) return false;

  if (value.kind !== 'http') return true;

  if (!isStr(value.method) || !HTTP_METHODS.has(value.method)) return false;
  if (!isKeyValuePairs(value.params) || !isKeyValuePairs(value.headers)) return false;
  if (!isRecord(value.body) || !isStr(value.body.type)) return false;
  return true;
}

/** API 环境：`vars` 会被 {{变量}} 替换逐项遍历，必须是合法数组 */
export function isApiEnvironment(value: unknown): value is ApiEnvironment {
  if (!isRecord(value)) return false;
  return (
    // id 允许为空串：ssh_config / Postman 导入的条目本就没有 id，由 mergeEntries 现分配
    isStr(value.id) &&
    isStr(value.name) &&
    Array.isArray(value.vars) &&
    value.vars.every((entry) => isRecord(entry) && isStr(entry.key) && isStr(entry.value))
  );
}

/** API 集合：只有 id/name，但仍要防 `{}` 之类的空条目污染分组列表 */
export function isApiCollection(value: unknown): value is ApiCollection {
  if (!isRecord(value)) return false;
  return isStr(value.id) && isStr(value.name);
}

/** 连接侧栏分组（db / mq / ssh 共用）：只有 id/name，同样要防空条目 */
export function isConnectionGroup(value: unknown): value is ConnectionGroup {
  if (!isRecord(value)) return false;
  return isStr(value.id) && isStr(value.name);
}

/** 应用设置：必须是纯对象（数组/标量写进 settings 会让所有读取方崩） */
export function isSettingsRecord(value: unknown): value is Record<string, unknown> {
  return isRecord(value);
}

/** 从被拒条目里取一个可读标识（便于用户回原文件定位坏数据） */
export function describeRejected(value: unknown): string {
  if (!isRecord(value))
    return typeof value === 'string' ? `"${value.slice(0, 20)}"` : String(value);
  const id = isStr(value.id) ? value.id : '';
  if (id) return id;
  const name = isStr(value.name) ? value.name : '';
  return name || '（无 id / name）';
}
