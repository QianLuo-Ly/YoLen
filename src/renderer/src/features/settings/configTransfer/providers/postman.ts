/**
 * Postman 集合（v2.x）provider：展平嵌套文件夹（文件夹路径作集合名），映射请求 / 认证 / 请求体。
 *
 * 不支持的特性（脚本、文件字段、GraphQL、继承式认证）逐项进 warnings——
 * 静默丢弃比报错更难排查，用户需要知道「哪些东西没搬过来」。
 */

import type {
  ApiAuth,
  ApiBodyType,
  ApiRequestItem,
  ApiRequestBody,
  HttpMethod,
  KeyValuePair
} from '@shared/types';
import type { ApiCollection, ApiEnvironment } from '@/features/api-client/utils/store';
import { HTTP_METHODS } from '../validate';
import {
  asArray,
  asString,
  failed,
  isRecord,
  tryParseJson,
  type ConfigImportProvider
} from './common';

/** 判断是否为 Postman 集合（info.schema 指向 getpostman.com 且含 item[]） */
function looksLikePostmanCollection(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const info = value.info;
  if (!isRecord(info)) return false;
  const schema = asString(info.schema) ?? '';
  if (!/getpostman\.com|v2\.(?:0|1)\.0/i.test(schema)) return false;
  return Array.isArray(value.item);
}

/** Postman 的 [ {key,value,disabled?} ] → 应用 KeyValuePair[] */
function mapKeyValues(value: unknown): KeyValuePair[] {
  return asArray(value)
    .map((entry) => {
      if (!isRecord(entry)) return null;
      const key = asString(entry.key) ?? '';
      if (!key) return null;
      return { key, value: asString(entry.value) ?? '', enabled: entry.disabled !== true };
    })
    .filter((item): item is KeyValuePair => item !== null);
}

/** Postman url → { raw, params }（raw 含查询串时不重复解析 params，避免发送时双份参数） */
function mapPostmanUrl(url: unknown): { raw: string; params: KeyValuePair[] } {
  if (typeof url === 'string') return { raw: url, params: [] };
  if (!isRecord(url)) return { raw: '', params: [] };
  const raw = asString(url.raw) ?? '';
  if (raw) return { raw, params: [] };
  const protocol = asString(url.protocol) ?? 'http';
  const hostArr = asArray(url.host).map((part) => asString(part) ?? '');
  const host = hostArr.join('.') || (asString(url.host) ?? '');
  const pathArr = asArray(url.path).map((part) => asString(part) ?? '');
  const path = pathArr.join('/');
  const port = asString(url.port);
  const base = `${protocol}://${host}${port ? `:${port}` : ''}/${path}`;
  return { raw: base, params: mapKeyValues(url.query) };
}

/** Postman auth → 应用 ApiAuth（无法映射返回 undefined） */
function mapPostmanAuth(auth: unknown): { auth?: ApiAuth; unsupported?: string } {
  if (!isRecord(auth)) return {};
  const type = asString(auth.type) ?? '';
  const fields = new Map<string, string>();
  for (const entry of asArray(auth[type])) {
    if (!isRecord(entry)) continue;
    const key = asString(entry.key);
    if (key) fields.set(key, asString(entry.value) ?? '');
  }
  if (type === 'basic') {
    return {
      auth: {
        type: 'basic',
        basic: { username: fields.get('username') ?? '', password: fields.get('password') ?? '' }
      }
    };
  }
  if (type === 'bearer') {
    return { auth: { type: 'bearer', bearer: { token: fields.get('token') ?? '' } } };
  }
  if (type === 'apikey') {
    const key = fields.get('key') ?? '';
    if (!key) return { unsupported: 'API Key（缺少 key）' };
    return {
      auth: {
        type: 'apikey',
        apikey: {
          key,
          value: fields.get('value') ?? '',
          addTo: fields.get('in') === 'query' ? 'query' : 'header'
        }
      }
    };
  }
  if (type === 'noauth') return { auth: { type: 'none' } };
  return { unsupported: `认证方式「${type || '未指定'}」` };
}

/** Postman body → 应用 ApiRequestBody（无法映射返回 undefined 并给出说明） */
function mapPostmanBody(body: unknown): { body?: ApiRequestBody; unsupported?: string } {
  if (!isRecord(body)) return {};
  const mode = asString(body.mode) ?? '';
  if (mode === 'raw') {
    const raw = asString(body.raw) ?? '';
    const options = isRecord(body.options) ? body.options : {};
    const rawOptions = isRecord(options.raw) ? options.raw : {};
    const language = asString(rawOptions.language) ?? '';
    const type: ApiBodyType = language === 'json' ? 'json' : 'text';
    return { body: { type, content: raw } };
  }
  if (mode === 'urlencoded' || mode === 'formdata') {
    const entries = asArray(body[mode])
      .map((entry) => {
        if (!isRecord(entry) || entry.disabled === true) return null;
        const key = asString(entry.key);
        if (!key) return null;
        return { key, value: asString(entry.value) ?? '' };
      })
      .filter((entry): entry is { key: string; value: string } => entry !== null);
    const content = entries.map((entry) => `${entry.key}=${entry.value}`).join('&');
    const fileFields = asArray(body[mode]).filter(
      (entry) => isRecord(entry) && asString(entry.type) === 'file'
    );
    return {
      body: { type: 'form', content },
      unsupported: fileFields.length > 0 ? '表单中的文件字段' : undefined
    };
  }
  if (mode === 'file') return { unsupported: '文件请求体' };
  if (mode === 'graphql') return { unsupported: 'GraphQL 请求体' };
  return {};
}

interface PostmanContext {
  warnings: Set<string>;
  collections: ApiCollection[];
  requests: ApiRequestItem[];
}

/** 递归展平 Postman item[]：文件夹 → 集合，请求 → api.requests */
function walkPostmanItems(items: unknown[], folderPath: string[], ctx: PostmanContext): void {
  // 文件夹 → 集合（用完整文件夹路径作分组名，避免同名子文件夹混淆）
  let collectionId: string | undefined;
  if (folderPath.length > 0) {
    collectionId = `postman_col_${crypto.randomUUID()}`;
    ctx.collections.push({ id: collectionId, name: folderPath.join(' / ') });
  }

  for (const rawItem of items) {
    if (!isRecord(rawItem)) continue;
    const name = asString(rawItem.name) ?? '未命名';
    // 嵌套文件夹：继续下钻
    if (Array.isArray(rawItem.item)) {
      walkPostmanItems(rawItem.item, [...folderPath, name], ctx);
      continue;
    }
    const request = rawItem.request;
    if (!isRecord(request)) continue;

    const rawMethod = (asString(request.method) ?? 'GET').toUpperCase();
    const method = (HTTP_METHODS.has(rawMethod) ? rawMethod : 'GET') as HttpMethod;
    if (!HTTP_METHODS.has(rawMethod)) {
      ctx.warnings.add(`请求「${name}」的方法 ${rawMethod} 不受支持，已回退为 GET`);
    }
    const { raw: url, params } = mapPostmanUrl(request.url);

    // Postman 在 item/集合层可写 pre-request / test 脚本，本应用脚本沙箱为自有 API，无法直接搬运
    if (Array.isArray(rawItem.event) && rawItem.event.length > 0) {
      ctx.warnings.add('已跳过请求的前置 / 测试脚本（与 Postman 的脚本 API 不兼容）');
    }

    const authResult = mapPostmanAuth(request.auth);
    if (authResult.unsupported) {
      ctx.warnings.add(`请求「${name}」的${authResult.unsupported}已跳过`);
    }
    const bodyResult = mapPostmanBody(request.body);
    if (bodyResult.unsupported) {
      ctx.warnings.add(`请求「${name}」的${bodyResult.unsupported}已跳过`);
    }

    ctx.requests.push({
      id: '',
      name,
      kind: 'http',
      method,
      url,
      params,
      headers: mapKeyValues(request.header),
      body: bodyResult.body ?? { type: 'none', content: '' },
      auth: authResult.auth ?? { type: 'none' },
      collectionId
    });
  }
}

/** Postman 集合 provider：展平嵌套文件夹（文件夹路径作集合名），映射请求；不支持的特性逐项提示 */
export const postmanProvider: ConfigImportProvider = {
  format: 'postman',
  label: 'Postman 集合',
  matches(text) {
    return looksLikePostmanCollection(tryParseJson(text));
  },
  parse(text) {
    const parsed = tryParseJson(text);
    if (!looksLikePostmanCollection(parsed)) {
      return failed('postman', this.label, '不是有效的 Postman 集合（v2.x）文件');
    }
    const info = isRecord(parsed.info) ? parsed.info : {};
    const collectionName = asString(info.name) ?? 'Postman 集合';

    const ctx: PostmanContext = {
      warnings: new Set<string>(),
      collections: [],
      requests: []
    };

    // 集合级认证为「继承」语义，本应用无继承概念 → 提示
    if (isRecord(parsed.auth)) {
      ctx.warnings.add('集合级认证（auth 继承）不受支持，已跳过，请为各请求单独配置认证');
    }

    walkPostmanItems(asArray(parsed.item), [], ctx);

    const data: Record<string, unknown> = { 'api.requests': ctx.requests };
    if (ctx.collections.length > 0) data['api.collections'] = ctx.collections;

    // 集合变量 → 一个环境（api.env 为旧版键、读取时才迁移，故直接落到 api.environments）
    const variables = asArray(parsed.variable)
      .map((entry) => {
        if (!isRecord(entry)) return null;
        const key = asString(entry.key);
        if (!key) return null;
        return { key, value: asString(entry.value) ?? '' };
      })
      .filter((entry): entry is { key: string; value: string } => entry !== null);
    if (variables.length > 0) {
      const env: ApiEnvironment = {
        id: `env_${crypto.randomUUID()}`,
        name: `${collectionName}（Postman 变量）`,
        vars: variables
      };
      data['api.environments'] = [env];
      ctx.warnings.add(`集合变量已导入为一个环境「${env.name}」`);
    }

    return {
      format: 'postman',
      label: this.label,
      data,
      warnings: [...ctx.warnings]
    };
  }
};
