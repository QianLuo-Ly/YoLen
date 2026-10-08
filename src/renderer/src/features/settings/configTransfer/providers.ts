/**
 * 导入 provider：把不同来源的文本解析为统一的 `ImportPlan`（纯函数，不写盘、不访问 store）。
 *
 * 为什么 parse 只产出 plan 不落盘：UI 的导入是「先预览确认、再应用」两步（见 AGENTS.md §5.7
 * 危险操作需确认），因此解析与写回解耦——provider 只负责「文本 → 待写数据」，
 * 冲突合并与落盘统一由 registry 的 applyImport 完成（避免每个 provider 各写一份合并逻辑）。
 *
 * 纯函数约束：不抛异常（非法输入返回 error plan）、不读写 localStorage / store，
 * 便于在 node 环境直接单测。
 */

import type {
  ApiAuth,
  ApiBodyType,
  ApiRequestItem,
  ApiRequestBody,
  ConfigImportFormat,
  HttpMethod,
  KeyValuePair
} from '@shared/types';
import type { ApiCollection, ApiEnvironment } from '@/features/api-client/utils/store';

/** 一次导入的解析产物（纯数据，未落盘） */
export interface ImportPlan {
  format: ConfigImportFormat;
  /** 来源显示名 */
  label: string;
  /** 主进程存储键 → 该模块的待写数据（形状与 registry slice 一致） */
  data: Record<string, unknown>;
  /** 非致命问题（需在 UI 展示；解析失败时也可携带上下文） */
  warnings: string[];
  /** 解析失败原因（存在即视为失败） */
  error?: string;
}

export interface ConfigImportProvider {
  format: ConfigImportFormat;
  label: string;
  /** 严格格式识别：不确定时返回 false，交由用户显式选择 */
  matches(text: string): boolean;
  /** 纯解析：文本 → ImportPlan（不落盘、不抛异常） */
  parse(text: string): ImportPlan;
}

const HTTP_METHODS: ReadonlySet<string> = new Set([
  'GET',
  'POST',
  'PUT',
  'DELETE',
  'PATCH',
  'HEAD',
  'OPTIONS'
]);

/* ===================== 通用工具 ===================== */

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** 安全 JSON 解析（失败返回 null） */
function tryParseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function failed(format: ConfigImportFormat, label: string, error: string): ImportPlan {
  return { format, label, data: {}, warnings: [], error };
}

/* ===================== YoLen 配置包 ===================== */

/** YoLen 导出包 provider：校验外框后把 data 原样交给 registry 应用 */
export const yolenProvider: ConfigImportProvider = {
  format: 'yolen',
  label: 'YoLen 配置',
  matches(text) {
    const parsed = tryParseJson(text);
    return (
      isRecord(parsed) &&
      parsed.format === 'yolen-config' &&
      parsed.version === 1 &&
      isRecord(parsed.data)
    );
  },
  parse(text) {
    const parsed = tryParseJson(text);
    if (!isRecord(parsed)) {
      return failed('yolen', this.label, '文件不是有效的 JSON');
    }
    if (parsed.format !== 'yolen-config') {
      return failed('yolen', this.label, '不是 YoLen 配置导出文件（缺少格式标识）');
    }
    if (parsed.version !== 1) {
      return failed('yolen', this.label, `不支持的导出版本：${String(parsed.version)}`);
    }
    if (!isRecord(parsed.data)) {
      return failed('yolen', this.label, '导出数据内容不合法');
    }
    const warnings: string[] = [];
    if (parsed.containsSecrets === true) {
      // 导出方的警告到不了导入方（可能是另一台机器/另一个人），此处必须再次提示
      warnings.push(
        '该文件包含明文凭据（API 请求 / 环境变量等敏感数据），请确认来源可信；导入后请勿外传该文件。'
      );
    }
    return {
      format: 'yolen',
      label: this.label,
      data: { ...parsed.data },
      warnings
    };
  }
};

/* ===================== OpenSSH ssh_config ===================== */

/** ssh_config 中会被识别的指令（用于格式识别与解析） */
const SSH_KEYWORDS = ['hostname', 'user', 'port', 'identityfile', 'proxyjump'] as const;

/** 去除行内注释（# 之后；ssh_config 不支持转义 #） */
function stripSshComment(line: string): string {
  const hash = line.indexOf('#');
  return hash >= 0 ? line.slice(0, hash) : line;
}

/** 拆分一行指令为 [keyword, value]（支持 `Key Value` 与 `Key=Value`） */
function splitSshLine(line: string): [string, string] | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  const eq = trimmed.indexOf('=');
  const sep = eq >= 0 ? eq : trimmed.search(/\s/);
  if (sep < 0) return [trimmed.toLowerCase(), ''];
  return [trimmed.slice(0, sep).trim().toLowerCase(), trimmed.slice(sep + 1).trim()];
}

function parsePort(value: string | undefined, fallback: number): number {
  const port = Number(value);
  return Number.isFinite(port) && port >= 1 && port <= 65535 ? Math.round(port) : fallback;
}

/** `[user@]host[:port]` → 跳板机各字段 */
function parseProxyJump(value: string): { host: string; port: number; user: string } {
  let rest = value.trim();
  let user = '';
  const at = rest.lastIndexOf('@');
  if (at >= 0) {
    user = rest.slice(0, at);
    rest = rest.slice(at + 1);
  }
  let port = 22;
  const colon = rest.lastIndexOf(':');
  if (colon >= 0) {
    port = parsePort(rest.slice(colon + 1), 22);
    rest = rest.slice(0, colon);
  }
  return { host: rest, port, user };
}

interface SshBlock {
  patterns: string[];
  values: Map<string, string>;
}

/** 解析 ssh_config 为 Host 段列表（文档顺序） */
function parseSshBlocks(text: string): SshBlock[] {
  const blocks: SshBlock[] = [];
  let current: SshBlock | null = null;
  for (const rawLine of text.replace(/\r\n?/g, '\n').split('\n')) {
    const line = stripSshComment(rawLine);
    if (!line.trim()) continue;
    const pair = splitSshLine(line);
    if (!pair) continue;
    const [keyword, value] = pair;
    if (keyword === 'host') {
      current = { patterns: value.split(/\s+/).filter(Boolean), values: new Map() };
      blocks.push(current);
      continue;
    }
    // 首个 Host 段之前的全局指令（默认值）忽略；段内取「首次出现的值」（与 OpenSSH 语义一致）
    if (!current) continue;
    if ((SSH_KEYWORDS as readonly string[]).includes(keyword) && !current.values.has(keyword)) {
      current.values.set(keyword, value);
    }
  }
  return blocks;
}

/** OpenSSH ssh_config provider：Host 段 → SSH 连接；私钥/密码留空并提示补填 */
export const sshConfigProvider: ConfigImportProvider = {
  format: 'ssh-config',
  label: 'SSH 配置（ssh_config）',
  matches(text) {
    const trimmed = text.trim();
    // JSON 是 yolen/Postman 的地盘，明确排除，避免误判
    if (!trimmed || trimmed.startsWith('{') || trimmed.startsWith('[')) return false;
    const blocks = parseSshBlocks(text);
    if (blocks.length === 0) return false;
    // 至少含一个识别到的指令，降低「任意含 Host 一词的文本」被误判的概率
    return blocks.some((block) => block.values.size > 0);
  },
  parse(text) {
    const warnings: string[] = [];
    const blocks = parseSshBlocks(text);
    if (blocks.length === 0) {
      return failed('ssh-config', this.label, '未找到任何 Host 配置段');
    }

    const connections: Array<Record<string, unknown>> = [];
    const keyNeeded: string[] = [];
    const credentialNeeded: string[] = [];
    const jumpNeeded: string[] = [];

    for (const block of blocks) {
      // 通配 Host 段是默认规则集合，不是具体连接，跳过并提示
      if (block.patterns.some((pattern) => pattern.includes('*'))) {
        warnings.push(`已跳过通配 Host 段「${block.patterns.join(' ')}」（属于默认规则，非具体连接）`);
        continue;
      }
      const alias = block.patterns[0];
      if (!alias) continue;
      const hostName = block.values.get('hostname');
      const credential = block.values.get('identityfile');

      const config: Record<string, unknown> = {
        id: '',
        name: alias,
        host: hostName || alias,
        port: parsePort(block.values.get('port'), 22),
        // User 缺省回退应用默认（root），与新建连接表单一致；用户可导入后修改
        user: block.values.get('user') || 'root',
        authType: credential ? 'privateKey' : 'password',
        // 本应用保存的是私钥**内容**，ssh_config 里的 IdentityFile 是**路径**，不能假装就是内容
        privateKey: '',
        password: '',
        hostKeyPolicy: 'accept-new'
      };

      const proxyJump = block.values.get('proxyjump');
      if (proxyJump) {
        const jump = parseProxyJump(proxyJump);
        config.jump = {
          host: jump.host,
          port: jump.port,
          user: jump.user || 'root',
          authType: 'password',
          password: '',
          privateKey: ''
        };
        jumpNeeded.push(alias);
      }

      if (credential) {
        keyNeeded.push(alias);
      } else {
        credentialNeeded.push(alias);
      }
      connections.push(config);
    }

    if (connections.length === 0) {
      return failed(
        'ssh-config',
        this.label,
        '未解析出可导入的 SSH 连接（通配 Host 段会被跳过）'
      );
    }

    if (keyNeeded.length > 0) {
      warnings.push(
        `以下连接使用 IdentityFile 私钥文件，本应用保存的是私钥内容，请导入后手动选择私钥文件：${keyNeeded.join('、')}`
      );
    }
    if (credentialNeeded.length > 0) {
      warnings.push(`以下连接未包含密码，请导入后补填：${credentialNeeded.join('、')}`);
    }
    if (jumpNeeded.length > 0) {
      warnings.push(`以下连接使用 ProxyJump 跳板机，跳板机凭据需导入后补填：${jumpNeeded.join('、')}`);
    }

    return {
      format: 'ssh-config',
      label: this.label,
      data: { 'ssh.connections': connections },
      warnings
    };
  }
};

/* ===================== Postman 集合 v2.x ===================== */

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
        apikey: { key, value: fields.get('value') ?? '', addTo: fields.get('in') === 'query' ? 'query' : 'header' }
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

/** 全部导入 provider（注册表；检测时按此顺序尝试） */
export const CONFIG_IMPORT_PROVIDERS: ConfigImportProvider[] = [
  yolenProvider,
  postmanProvider,
  sshConfigProvider
];

/** 返回匹配给定文本的全部 provider（空数组 = 无法识别，交由用户显式选择） */
export function detectProviders(text: string): ConfigImportProvider[] {
  return CONFIG_IMPORT_PROVIDERS.filter((provider) => {
    try {
      return provider.matches(text);
    } catch {
      // matches 不应抛异常；防御性兜底，避免单个 provider 异常阻断整体识别
      return false;
    }
  });
}

/** 按 format 取 provider（未找到回退第一个） */
export function providerOf(format: ConfigImportFormat): ConfigImportProvider {
  return CONFIG_IMPORT_PROVIDERS.find((provider) => provider.format === format) ?? yolenProvider;
}
