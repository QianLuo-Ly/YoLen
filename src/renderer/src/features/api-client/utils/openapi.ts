import { load as loadYaml } from 'js-yaml';
import type { ApiAuth, ApiRequestBody, HttpMethod, KeyValuePair } from '@shared/types';
import { messageOf } from '@shared/utils';

/**
 * 职责：OpenAPI 3.x / Swagger 2.0 导入（纯函数，无副作用，可单测）。一份描述文件通常含
 *       多个 operation → 批量生成多个请求条目。
 * 约束：
 * - 支持 JSON 与 YAML（先试 JSON.parse，失败走 js-yaml；YAML 是 JSON 超集）；
 * - 支持 $ref（#/components/schemas/…、#/definitions/…），带循环引用保护（深度上限 + 路径去重）；
 * - 路径参数转 {{param}} 占位符，复用渲染层既有的环境变量替换链路（store.resolveEnvText）；
 * - 请求体示例从 schema 生成（example → default → enum → 类型默认值）；
 * - auth 从 securitySchemes 映射（basic / bearer / apiKey / oauth2→bearer）。
 */

/** 输入文本长度上限（与主进程 pickApiTextFile 的 5MB 上限一致） */
export const MAX_OPENAPI_TEXT_LEN = 5 * 1024 * 1024;
/** 单份文件最多导入的 operation 数（防超大描述文件生成海量条目） */
export const MAX_OPERATIONS = 500;
/** $ref / schema 展开深度上限（防循环引用与超深嵌套） */
export const MAX_REF_DEPTH = 12;
/** 生成的请求名长度上限 */
const MAX_NAME_LEN = 120;
/** server 变量名长度上限（超长名字不参与字面量替换，防恶意文档放大替换开销） */
const MAX_SERVER_VARIABLE_NAME = 128;

/** 解析出的单个 operation（渲染层补 id/kind 后即为 ApiRequestItem） */
export interface ParsedOperation {
  name: string;
  method: HttpMethod;
  url: string;
  params: KeyValuePair[];
  headers: KeyValuePair[];
  body: ApiRequestBody;
  auth?: ApiAuth;
}

export interface OpenApiParseResult {
  ok: boolean;
  error?: string;
  title?: string;
  operations?: ParsedOperation[];
  /** operation 数超过上限被截断时为 true */
  truncated?: boolean;
}

type Json = unknown;

const HTTP_METHODS: HttpMethod[] = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS'];

function isObj(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/* ===================== 文档加载 ===================== */

/** 解析 JSON 或 YAML 文本为对象；失败返回错误信息 */
export function loadDocument(text: string): { ok: true; doc: Json } | { ok: false; error: string } {
  if (typeof text !== 'string' || text.trim() === '') return { ok: false, error: '文件内容为空' };
  if (text.length > MAX_OPENAPI_TEXT_LEN) return { ok: false, error: '文件过大，无法解析' };
  const trimmed = text.trimStart();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return { ok: true, doc: JSON.parse(text) as Json };
    } catch {
      // 回退 YAML（极少数以 { 开头但含注释的文档）
    }
  }
  try {
    return { ok: true, doc: loadYaml(text) as Json };
  } catch (error) {
    return { ok: false, error: `解析失败：${messageOf(error)}` };
  }
}

/* ===================== $ref 解析 ===================== */

/** 解析 JSON Pointer（`#/a/b/c`），兼容 ~0/~1 转义；失败返回 undefined */
export function resolvePointer(doc: Json, ref: string): Json {
  if (typeof ref !== 'string' || !ref.startsWith('#')) return undefined;
  const pointer = ref.slice(1);
  if (!pointer) return doc;
  const parts = pointer
    .split('/')
    .slice(1)
    .map((p) => p.replace(/~1/g, '/').replace(/~0/g, '~'));
  let cur: unknown = doc;
  for (const part of parts) {
    if (Array.isArray(cur) && /^\d+$/.test(part)) {
      cur = cur[Number(part)];
    } else if (isObj(cur) && part in cur) {
      cur = cur[part];
    } else {
      return undefined;
    }
  }
  return cur;
}

/** 沿 $ref 链解引用（限制层数防自引用死循环） */
function deref(doc: Json, schema: unknown): unknown {
  let cur = schema;
  let guard = 0;
  while (isObj(cur) && typeof cur.$ref === 'string' && guard < MAX_REF_DEPTH) {
    const target = resolvePointer(doc, cur.$ref as string);
    if (target === undefined) break;
    cur = target;
    guard++;
  }
  return cur;
}

/* ===================== schema → 示例值 ===================== */

function stringExample(schema: Record<string, unknown>): string {
  if (Array.isArray(schema.enum) && schema.enum.length > 0) return String(schema.enum[0]);
  switch (asString(schema.format)) {
    case 'date-time':
      return '2024-01-01T00:00:00Z';
    case 'date':
      return '2024-01-01';
    case 'email':
      return 'user@example.com';
    case 'uuid':
      return '00000000-0000-0000-0000-000000000000';
    case 'uri':
    case 'url':
      return 'https://example.com';
    default:
      return 'string';
  }
}

/**
 * 从 schema 生成示例值（用于请求体）。
 * 循环引用保护：`seen` 记录当前展开路径上的 schema 对象，重复出现即返回 undefined 截断（DAG 可重复）。
 */
function schemaExample(doc: Json, rawSchema: unknown, depth: number, seen: Set<object>): unknown {
  if (depth > MAX_REF_DEPTH) return undefined;
  const schema = deref(doc, rawSchema);
  if (!isObj(schema)) return undefined;
  if (seen.has(schema)) return undefined;
  seen.add(schema);
  try {
    if ('example' in schema) return schema.example;
    if ('default' in schema) return schema.default;
    if (Array.isArray(schema.enum) && schema.enum.length > 0) return schema.enum[0];

    if (Array.isArray(schema.allOf)) {
      const merged: Record<string, unknown> = {};
      for (const sub of schema.allOf) {
        const ex = schemaExample(doc, sub, depth + 1, seen);
        if (isObj(ex)) Object.assign(merged, ex);
      }
      return merged;
    }
    if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
      return schemaExample(doc, schema.oneOf[0], depth + 1, seen);
    }
    if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
      return schemaExample(doc, schema.anyOf[0], depth + 1, seen);
    }

    const type = asString(schema.type) ?? (isObj(schema.properties) ? 'object' : undefined);
    switch (type) {
      case 'object': {
        const out: Record<string, unknown> = {};
        const props = isObj(schema.properties) ? schema.properties : {};
        for (const [key, sub] of Object.entries(props)) {
          const ex = schemaExample(doc, sub, depth + 1, seen);
          out[key] = ex === undefined ? null : ex;
        }
        if (isObj(schema.additionalProperties) && Object.keys(out).length === 0) {
          const ex = schemaExample(doc, schema.additionalProperties, depth + 1, seen);
          out['key'] = ex === undefined ? null : ex;
        }
        return out;
      }
      case 'array': {
        const ex = schemaExample(doc, schema.items, depth + 1, seen);
        return ex === undefined ? [] : [ex];
      }
      case 'string':
        return stringExample(schema);
      case 'integer':
      case 'number':
        return 0;
      case 'boolean':
        return true;
      case 'null':
        return null;
      default:
        return undefined;
    }
  } finally {
    // 展开完成即移出：同一 schema 在兄弟节点重复引用不应被误判为循环
    seen.delete(schema);
  }
}

/* ===================== 参数 / 请求体 ===================== */

/**
 * 参数示例值：优先 example/default，其次按 schema 生成。
 * 兼容 Swagger 2.0 的「参数直接带 type」（无 schema 字段）写法。
 */
function paramExample(doc: Json, param: Record<string, unknown>): string {
  if (param.example !== undefined) return stringifyValue(param.example);
  // 3.x 用 param.schema；2.0 的 type/format/enum 直接挂在 param 上
  const schema = param.schema !== undefined ? deref(doc, param.schema) : param;
  if (isObj(schema) && schema.example !== undefined) return stringifyValue(schema.example);
  const generated = schemaExample(doc, schema, 0, new Set());
  if (generated !== undefined) return stringifyValue(generated);
  return '';
}

function stringifyValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined || value === null) return '';
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

/** 对象 → `a=1&b=2` 表单串 */
function toFormString(value: unknown): string {
  if (!isObj(value)) return '';
  return Object.entries(value)
    .map(([k, v]) => `${k}=${stringifyValue(v)}`)
    .join('&');
}

interface BodyResult {
  body: ApiRequestBody;
  contentType?: string;
}

/** 从 OpenAPI 3.x 的 content 映射选择媒体类型并生成请求体 */
function buildBodyFromContent(doc: Json, content: unknown): BodyResult {
  const none: BodyResult = { body: { type: 'none', content: '' } };
  if (!isObj(content)) return none;
  const keys = Object.keys(content);
  const jsonKey = keys.find((k) => k === 'application/json') ?? keys.find((k) => /json/i.test(k));
  if (jsonKey && isObj(content[jsonKey])) {
    const schema = deref(doc, (content[jsonKey] as Record<string, unknown>).schema);
    const example = schemaExample(doc, schema, 0, new Set());
    return {
      body: { type: 'json', content: JSON.stringify(example ?? {}, null, 2) },
      contentType: jsonKey
    };
  }
  const formKey = keys.find(
    (k) => k === 'application/x-www-form-urlencoded' || k === 'multipart/form-data'
  );
  if (formKey && isObj(content[formKey])) {
    const schema = deref(doc, (content[formKey] as Record<string, unknown>).schema);
    const example = schemaExample(doc, schema, 0, new Set());
    // multipart 不回填 Content-Type：带着 multipart 头却发 urlencoded 体（无 boundary）必 400。
    // 生成 form 体但不声明媒体类型，发送端按 urlencoded 处理；需要真正的 multipart（含文件字段）
    // 由用户在编辑器里手动切换 body 类型补齐
    return { body: { type: 'form', content: toFormString(example) } };
  }
  const textKey = keys.find((k) => k.startsWith('text/'));
  if (textKey) {
    return { body: { type: 'text', content: 'string' }, contentType: textKey };
  }
  return none;
}

/* ===================== 安全方案 → auth ===================== */

/** 把单个 securityScheme 映射为 ApiAuth（无法识别返回 undefined） */
function mapSecurityScheme(scheme: Record<string, unknown>): ApiAuth | undefined {
  const type = asString(scheme.type);
  switch (type) {
    case 'http': {
      const httpScheme = (asString(scheme.scheme) ?? '').toLowerCase();
      if (httpScheme === 'basic') return { type: 'basic', basic: { username: '', password: '' } };
      if (httpScheme === 'bearer' || httpScheme === 'digest') {
        return { type: 'bearer', bearer: { token: '' } };
      }
      return { type: 'bearer', bearer: { token: '' } };
    }
    case 'apiKey': {
      const key = asString(scheme.name) ?? '';
      if (!key) return undefined;
      return {
        type: 'apikey',
        apikey: { key, value: '', addTo: scheme.in === 'query' ? 'query' : 'header' }
      };
    }
    case 'oauth2':
    case 'openIdConnect':
      return { type: 'bearer', bearer: { token: '' } };
    case 'basic': // Swagger 2.0
      return { type: 'basic', basic: { username: '', password: '' } };
    default:
      return undefined;
  }
}

/** 从 operation.security / 根 security 解析 auth（取第一个引用的方案） */
function resolveAuth(
  doc: Json,
  operation: Record<string, unknown>,
  schemes: Record<string, unknown>
): ApiAuth | undefined {
  const security =
    (Array.isArray(operation.security) ? operation.security : undefined) ??
    (Array.isArray((doc as Record<string, unknown>).security)
      ? ((doc as Record<string, unknown>).security as unknown[])
      : undefined);
  if (!Array.isArray(security)) return undefined;
  for (const requirement of security) {
    if (!isObj(requirement)) continue;
    for (const schemeName of Object.keys(requirement)) {
      const scheme = deref(doc, schemes[schemeName]);
      if (isObj(scheme)) {
        const auth = mapSecurityScheme(scheme);
        if (auth) return auth;
      }
    }
  }
  return undefined;
}

/* ===================== 服务器 / URL ===================== */

/** 计算 base URL（3.x 取第一个 server；2.0 由 scheme/host/basePath 拼装） */
function resolveBaseUrl(doc: Record<string, unknown>): string {
  // OpenAPI 3.x
  if (Array.isArray(doc.servers) && doc.servers.length > 0) {
    const server = doc.servers[0];
    if (isObj(server) && typeof server.url === 'string') {
      let url = server.url;
      // server 变量用默认值替换。变量名来自外部文档，插进 RegExp 会让 bad( 抛 SyntaxError、
      // 恶意量词触发回溯；split/join 是纯字面量替换，默认值里的 $& 也不会被当替换模板解释
      if (isObj(server.variables)) {
        for (const [name, variable] of Object.entries(server.variables)) {
          if (name.length > MAX_SERVER_VARIABLE_NAME) continue;
          const def = isObj(variable) ? (asString(variable.default) ?? '') : '';
          url = url.split(`{${name}}`).join(def);
        }
      }
      return url.replace(/\/+$/, '');
    }
  }
  // Swagger 2.0
  const host = asString(doc.host);
  const basePath = asString(doc.basePath) ?? '';
  const scheme =
    Array.isArray(doc.schemes) && typeof doc.schemes[0] === 'string' ? doc.schemes[0] : 'https';
  if (host) return `${scheme}://${host}${basePath}`.replace(/\/+$/, '');
  return basePath.replace(/\/+$/, '');
}

/** 拼接 base + path，并把 `{param}` 路径参数转为 `{{param}}` 变量占位符 */
function buildUrl(base: string, path: string): string {
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  const withVars = normalizedPath.replace(/\{([^}]+)\}/g, '{{$1}}');
  return `${base}${withVars}`;
}

/* ===================== 主入口 ===================== */

/**
 * 解析 OpenAPI / Swagger 文本，返回可导入的 operation 列表。
 * 任何失败都返回 `{ ok:false, error }`，不抛异常。
 */
export function parseOpenApiText(text: string): OpenApiParseResult {
  const loaded = loadDocument(text);
  if (!loaded.ok) return { ok: false, error: loaded.error };
  const doc = loaded.doc;
  if (!isObj(doc)) return { ok: false, error: '文件不是有效的 OpenAPI / Swagger 文档' };

  const isV3 = typeof doc.openapi === 'string';
  const isV2 = doc.swagger === '2.0' || doc.swagger === '2';
  if (!isV3 && !isV2) {
    return { ok: false, error: '未识别到 openapi / swagger 版本字段' };
  }

  const paths = doc.paths;
  if (!isObj(paths) || Object.keys(paths).length === 0) {
    return { ok: false, error: '文档不含 paths（无可导入的接口）' };
  }

  const base = resolveBaseUrl(doc);
  const info = isObj(doc.info) ? doc.info : undefined;
  const title = info ? asString(info.title) : undefined;

  // 安全方案表
  const schemes: Record<string, unknown> = isV3
    ? isObj(doc.components) && isObj((doc.components as Record<string, unknown>).securitySchemes)
      ? ((doc.components as Record<string, unknown>).securitySchemes as Record<string, unknown>)
      : {}
    : isObj(doc.securityDefinitions)
      ? (doc.securityDefinitions as Record<string, unknown>)
      : {};

  const operations: ParsedOperation[] = [];
  let truncated = false;

  for (const [path, rawPathItem] of Object.entries(paths)) {
    if (truncated) break;
    const pathItem = deref(doc, rawPathItem);
    if (!isObj(pathItem)) continue;
    for (const method of HTTP_METHODS) {
      const opRaw = pathItem[method.toLowerCase()];
      if (!opRaw) continue;
      const operation = deref(doc, opRaw);
      if (!isObj(operation)) continue;
      if (operations.length >= MAX_OPERATIONS) {
        truncated = true;
        break;
      }
      operations.push(buildOperation(doc, { path, method, pathItem, operation, base, schemes }));
    }
  }

  if (operations.length === 0) return { ok: false, error: '文档不含可导入的接口（无 HTTP 操作）' };
  return { ok: true, title, operations, truncated };
}

interface BuildContext {
  path: string;
  method: HttpMethod;
  pathItem: Record<string, unknown>;
  operation: Record<string, unknown>;
  base: string;
  schemes: Record<string, unknown>;
}

/** 组装单个 operation 为请求条目 */
function buildOperation(doc: Json, ctx: BuildContext): ParsedOperation {
  const { path, method, operation } = ctx;
  const params: KeyValuePair[] = [];
  const headers: KeyValuePair[] = [];

  // 合并 pathItem 级与 operation 级参数，按 name+in 去重
  const rawParams = [
    ...(Array.isArray(ctx.pathItem.parameters) ? ctx.pathItem.parameters : []),
    ...(Array.isArray(operation.parameters) ? operation.parameters : [])
  ];
  const seenParam = new Set<string>();
  const formFields: Record<string, unknown> = {};
  let v2BodySchema: unknown;

  for (const rawParam of rawParams) {
    const param = deref(doc, rawParam);
    if (!isObj(param)) continue;
    const name = asString(param.name);
    const loc = asString(param.in);
    if (!name || !loc) continue;
    const dedupeKey = `${loc}:${name}`;
    if (seenParam.has(dedupeKey)) continue;
    seenParam.add(dedupeKey);

    if (loc === 'query') {
      params.push({ key: name, value: paramExample(doc, param), enabled: true });
    } else if (loc === 'header') {
      headers.push({ key: name, value: paramExample(doc, param), enabled: true });
    } else if (loc === 'body') {
      // Swagger 2.0 body 参数
      v2BodySchema = param.schema;
    } else if (loc === 'formData') {
      formFields[name] = paramExample(doc, param);
    }
    // path / cookie 不额外列出：path 已内联为 {{name}}，cookie 走 Cookie jar
  }

  // 请求体：3.x 用 requestBody，2.0 用 body/formData 参数
  let bodyResult: BodyResult = { body: { type: 'none', content: '' } };
  if (isObj(operation.requestBody)) {
    const requestBody = deref(doc, operation.requestBody);
    if (isObj(requestBody) && isObj(requestBody.content)) {
      bodyResult = buildBodyFromContent(doc, requestBody.content);
    }
  } else if (v2BodySchema !== undefined) {
    const schema = deref(doc, v2BodySchema);
    const example = schemaExample(doc, schema, 0, new Set());
    bodyResult = { body: { type: 'json', content: JSON.stringify(example ?? {}, null, 2) } };
  } else if (Object.keys(formFields).length > 0) {
    bodyResult = { body: { type: 'form', content: toFormString(formFields) } };
  }

  // Content-Type：优先请求体媒体类型，其次 2.0 consumes（multipart 同样不回填，
  // 避免无 boundary 的非法 multipart 请求，理由见 buildBodyFromContent 的 form 分支）
  let contentType = bodyResult.contentType;
  if (
    !contentType &&
    Array.isArray(operation.consumes) &&
    typeof operation.consumes[0] === 'string' &&
    operation.consumes[0] !== 'multipart/form-data'
  ) {
    contentType = operation.consumes[0];
  }
  if (contentType && !headers.some((h) => h.key.toLowerCase() === 'content-type')) {
    headers.push({ key: 'Content-Type', value: contentType, enabled: true });
  }

  const name = (
    asString(operation.summary) ??
    asString(operation.operationId) ??
    `${method} ${path}`
  )
    .trim()
    .slice(0, MAX_NAME_LEN);

  const auth = resolveAuth(doc, operation, ctx.schemes);

  return {
    name,
    method,
    url: buildUrl(ctx.base, path),
    params,
    headers,
    body: bodyResult.body,
    auth
  };
}
