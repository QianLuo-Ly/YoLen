import { ipcMain } from 'electron';
import vm from 'node:vm';
import {
  IpcChannels,
  type ApiRequestBody,
  type ApiRequestData,
  type ApiScriptInput,
  type ApiScriptResult,
  type EnvVar,
  type HttpMethod,
  type KeyValuePair
} from '@shared/types';
import { messageOf } from '@shared/utils';
import { isTrustedSender } from '../../security/trust';
import {
  MAX_PAIR_KEY_LEN,
  MAX_PAIR_VALUE_LEN,
  MAX_PAIRS,
  MAX_REQUEST_BODY_LEN,
  MAX_URL_LEN
} from './apiValidate';

/**
 * 前置 / 后置脚本执行（主进程 node:vm 沙箱）。
 *
 * 为什么在主进程跑：渲染层受 CSP 禁止 eval / new Function（AGENTS.md §5.3），脚本能力只能在主进程沙箱内提供。
 * 脚本面向 Postman 的常用子集：`pm.variables.get/set/unset`、`pm.request`（仅 pre 可改）、
 * `pm.response`（仅 post 只读）、`console.log`。够用即止，不做完整 Postman 沙箱。
 *
 * 安全边界（对齐 §5.2 / §5.3）：
 * - `vm.createContext` 只注入 `console` / `pm`，**不暴露** require / process / module / global / fetch；
 * - `codeGeneration: { strings:false, wasm:false }` 关掉沙箱内的 eval 与 Function 构造器
 *   （封死 `this.constructor.constructor('return process')()` 这类逃逸）；
 * - `timeout` 限制单次执行时长（防死循环冻结主进程）；
 * - 脚本源码 / 变量条数 / 单值长度 / console 行数均有上限（防被攻陷渲染层灌爆内存）；
 * - 异常一律转为 `{ ok:false, error }`，绝不把裸异常抛给渲染层。
 */

/** 脚本源码长度上限（字符） */
export const MAX_SCRIPT_LEN = 64 * 1024;
/** 变量条数上限 */
export const MAX_VARIABLES = 200;
/** 变量名单条长度上限 */
export const MAX_VAR_KEY_LEN = 256;
/** 变量值单条长度上限 */
export const MAX_VAR_VALUE_LEN = 64 * 1024;
/** 单次执行超时（ms） */
export const SCRIPT_TIMEOUT_MS = 2000;
/** console 输出最大行数 */
export const MAX_LOGS = 500;
/** 单行 console 输出长度上限 */
export const MAX_LOG_LINE_LEN = 4096;

const PHASE_SET = new Set<string>(['pre', 'post']);
const METHOD_SET = new Set<string>([
  'GET',
  'POST',
  'PUT',
  'DELETE',
  'PATCH',
  'HEAD',
  'OPTIONS'
] satisfies HttpMethod[]);
const BODY_TYPE_SET = new Set<string>(['none', 'json', 'text', 'form']);

/* ===================== 纯函数：校验与格式化 ===================== */

/**
 * 校验脚本执行入参（§5.2 五项：类型 / 长度上限 / 数值范围 / 白名单 / 结构）。
 * 返回 null 表示通过，否则返回可直接展示的失败原因。
 */
export function checkApiScriptInput(data: unknown): string | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return '脚本入参不合法';
  const input = data as Partial<ApiScriptInput>;
  if (typeof input.phase !== 'string' || !PHASE_SET.has(input.phase)) {
    return '脚本阶段不合法';
  }
  if (typeof input.code !== 'string') return '脚本源码不合法';
  if (input.code.length > MAX_SCRIPT_LEN) {
    return `脚本过长（上限 ${MAX_SCRIPT_LEN / 1024}KB）`;
  }
  if (!Array.isArray(input.variables)) return '变量集合不合法';
  if (input.variables.length > MAX_VARIABLES) return `变量数量不能超过 ${MAX_VARIABLES} 条`;
  for (const v of input.variables) {
    if (!v || typeof v !== 'object') return '变量项不合法';
    const { key, value } = v as Partial<EnvVar>;
    if (typeof key !== 'string' || key.length > MAX_VAR_KEY_LEN) return '变量名不合法';
    if (typeof value !== 'string' || value.length > MAX_VAR_VALUE_LEN) return '变量值不合法';
  }
  if (input.phase === 'pre') {
    if (!input.request || typeof input.request !== 'object' || Array.isArray(input.request)) {
      return '前置脚本缺少请求快照';
    }
  }
  if (input.phase === 'post') {
    if (!input.response || typeof input.response !== 'object' || Array.isArray(input.response)) {
      return '后置脚本缺少响应快照';
    }
  }
  return null;
}

/** 把单个值格式化为日志字符串（字符串原样；对象做带去重的 JSON；其它用 String） */
function formatLogArg(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  if (typeof value === 'function') {
    return `[Function ${(value as { name?: string }).name || 'anonymous'}]`;
  }
  try {
    const seen = new WeakSet<object>();
    const json = JSON.stringify(value, (_key, val: unknown) => {
      if (typeof val === 'object' && val !== null) {
        if (seen.has(val)) return '[Circular]';
        seen.add(val);
      }
      return val;
    });
    return json ?? String(value);
  } catch {
    return String(value);
  }
}

/** 拼接 console 多参数为单行日志（超长截断） */
export function formatScriptLogArgs(args: unknown[]): string {
  return args
    .map((a) => formatLogArg(a))
    .join(' ')
    .slice(0, MAX_LOG_LINE_LEN);
}

/** 变量值统一转字符串（Postman 语义：变量一律为字符串） */
function toVarString(value: unknown): string {
  if (typeof value === 'string') return value.slice(0, MAX_VAR_VALUE_LEN);
  if (value === undefined || value === null) return '';
  try {
    return formatLogArg(value).slice(0, MAX_VAR_VALUE_LEN);
  } catch {
    return String(value).slice(0, MAX_VAR_VALUE_LEN);
  }
}

/** 键值对数组归一化（截断长度、丢弃非法项、限制条数） */
function normalizePairs(raw: unknown, fallback: KeyValuePair[]): KeyValuePair[] {
  if (!Array.isArray(raw)) return fallback;
  const out: KeyValuePair[] = [];
  for (const item of raw.slice(0, MAX_PAIRS)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const { key, value, enabled } = item as Partial<KeyValuePair>;
    if (typeof key !== 'string') continue;
    out.push({
      key: key.slice(0, MAX_PAIR_KEY_LEN),
      value: typeof value === 'string' ? value.slice(0, MAX_PAIR_VALUE_LEN) : '',
      enabled: enabled !== false
    });
  }
  return out;
}

/** 请求体归一化（类型白名单 + 内容截断） */
function normalizeBody(raw: unknown, fallback: ApiRequestBody): ApiRequestBody {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fallback;
  const { type, content } = raw as Partial<ApiRequestBody>;
  if (typeof type !== 'string' || !BODY_TYPE_SET.has(type)) return fallback;
  if (typeof content !== 'string') return fallback;
  return { type: type as ApiRequestBody['type'], content: content.slice(0, MAX_REQUEST_BODY_LEN) };
}

/**
 * 把脚本改写后的 `pm.request` 归一化成合法的 ApiRequestData。
 * 非法/缺失字段一律回退到原始值（auth 不从脚本取，始终沿用原始配置）。
 */
export function normalizeScriptRequest(raw: unknown, base: ApiRequestData): ApiRequestData {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  const r = raw as Partial<ApiRequestData>;
  const method =
    typeof r.method === 'string' && METHOD_SET.has(r.method)
      ? (r.method as HttpMethod)
      : base.method;
  const url = typeof r.url === 'string' ? r.url.slice(0, MAX_URL_LEN) : base.url;
  return {
    method,
    url,
    params: normalizePairs(r.params, base.params),
    headers: normalizePairs(r.headers, base.headers),
    body: normalizeBody(r.body, base.body),
    auth: base.auth
  };
}

/** 克隆请求快照给沙箱（去 auth，脚本无需感知认证配置） */
function cloneRequestForSandbox(base: ApiRequestData): Omit<ApiRequestData, 'auth'> {
  return {
    method: base.method,
    url: base.url,
    params: base.params.map((p) => ({ ...p })),
    headers: base.headers.map((h) => ({ ...h })),
    body: { ...base.body }
  };
}

/* ===================== 沙箱引导（安全关键，改动前先读注释） ===================== */

/**
 * 请求快照导出的规模上限（字符）。
 *
 * 诚实边界（改动前必读）：`vm` **没有**内存配额，脚本自身写 `'x'.repeat(5e8)` 那一步
 * 就已经在主进程堆里分配了内存，宿主侧任何检查都拦不住第一个副本。本上限能做到的是
 * 不给它第二次机会——若不做预检，`JSON.stringify` 会再复制一份（大对象还要额外拼装中间
 * 字符串，峰值 2~3 倍）。所以这里在**序列化之前**先走一遍结构累加长度，超限直接放弃导出，
 * 用一次廉价的遍历换掉一次灾难性的复制。
 */
const MAX_EXPORT_CHARS = 8 * 1024 * 1024;

/** 导出预检的遍历深度上限：请求快照正常只有 4 层（request → body → content），8 层足够宽松 */
const MAX_EXPORT_DEPTH = 8;

/**
 * 沙箱引导脚本：在**沙箱 realm 内部**创建 `pm` 与 `console`，宿主只通过一个无原型的桥对象传函数。
 *
 * 为什么必须绕这一圈（本模块最关键、且曾经实际可逃逸的细节）：
 * `vm` 的 `codeGeneration` 只约束**沙箱自身 realm** 的代码生成，管不到宿主 realm 的 `Function`。
 * 若把宿主侧创建的 `pm` / `console` 字面量直接注入沙箱，脚本沿原型链即可取到宿主 `Function`：
 *
 *     pm.constructor.constructor('return process')()
 *
 * 实测该表达式返回的是宿主 `process`（据此可 require('fs') 读写文件、执行任意命令）——
 * 而脚本内容可能来自导入的 Postman 集合，等同于「打开一个共享集合就被执行任意代码」。
 * 把这两个对象改成在沙箱内创建，其 `constructor` 便落回沙箱 realm，被 codeGeneration 封死；
 * 桥对象与桥函数一律去掉原型（见下方 setPrototypeOf），`fn.constructor` / `fn.call` 均不可达。
 *
 * 回归用例见 apiScript.test.ts 的「安全边界」一节：逐个向量断言，而不是只测 globalThis。
 */
const SANDBOX_BOOTSTRAP = `
(function () {
  'use strict';
  var bridge = globalThis.__bridge;
  var slice = Array.prototype.slice;
  var freeze = function (v) {
    if (v && typeof v === 'object' && !Object.isFrozen(v)) {
      Object.freeze(v);
      Object.keys(v).forEach(function (k) { freeze(v[k]); });
    }
    return v;
  };
  // 注意：桥函数无原型，不能用 .apply / .call，只能直接调用
  var mk = function () { bridge.log(slice.call(arguments)); };
  globalThis.console = { log: mk, info: mk, warn: mk, error: mk, debug: mk };
  globalThis.pm = {
    variables: {
      get: function (key) { return bridge.getVar(key); },
      set: function (key, value) { bridge.setVar(key, value); },
      unset: function (key) { bridge.unsetVar(key); }
    }
  };
  // 请求 / 响应快照以 JSON 字符串传入，在沙箱内解析 → 得到纯沙箱对象，宿主对象零暴露
  if (globalThis.__requestJson) { globalThis.pm.request = JSON.parse(globalThis.__requestJson); }
  if (globalThis.__responseJson) {
    globalThis.pm.response = freeze(JSON.parse(globalThis.__responseJson));
  }
  // 结果导出：由**沙箱自己**序列化成字符串，宿主只接收纯文本。
  // 若改由宿主侧读 pm.request 再逐字段取值，那些都是沙箱对象的属性求值（getter / Proxy trap），
  // 而此刻 runInContext 已返回、timeout 与 microtaskMode 全部失效 ——
  // 脚本装一个 get(){while(1){}} 就能把主进程永久挂死（codeGeneration 只管代码生成，不管属性求值）。
  //
  // 序列化前先走一遍规模预检（总字符数 + 嵌套深度）：超限返回哨兵，不做 stringify。
  // 预检本身也在 timeout 窗口内，故 Proxy trap 死循环同样会被掐断。
  globalThis.__yolen_export = function () {
    try {
      var req = globalThis.pm ? globalThis.pm.request : undefined;
      var total = 0;
      var over = false;
      var walk = function (v, depth) {
        if (over) return;
        if (depth > ${MAX_EXPORT_DEPTH}) {
          over = true;
          return;
        }
        var t = typeof v;
        if (t === 'string') {
          total += v.length;
          if (total > ${MAX_EXPORT_CHARS}) over = true;
          return;
        }
        if (v && t === 'object') {
          var keys = Object.keys(v);
          for (var i = 0; i < keys.length; i++) walk(v[keys[i]], depth + 1);
        }
      };
      walk(req, 0);
      if (over) return '{"__exportSkipped":true}';
      return JSON.stringify({ request: req });
    } catch (e) {
      return JSON.stringify({ error: String((e && e.message) || e) });
    }
  };
  // 桥只在引导期需要：用完即删，脚本运行时不存在任何指向宿主对象的引用
  delete globalThis.__bridge;
  delete globalThis.__requestJson;
  delete globalThis.__responseJson;
})();
`;

/**
 * 读回执行后的请求快照 —— **必须让沙箱自己序列化**。
 *
 * 曾经的写法是在宿主侧直接读 `context.pm.request` 再逐字段取值：这些都是对沙箱对象的
 * 属性求值（getter / Proxy trap），执行时 `runInContext` 早已返回，timeout 与
 * microtaskMode 都已失效。脚本只要定义一个返回死循环的 getter，主进程就会 100% CPU 永久卡死
 * —— 与本文件「timeout 防死循环冻结主进程」的承诺正好相反（沙箱逃逸防住了，读回这一步漏了）。
 *
 * 现在：在沙箱内先做规模预检、再 JSON.stringify 成字符串（两步都受 timeout 与 microtaskMode
 * 约束），宿主只拿字符串，再用宿主自己的 JSON.parse 重建结构 —— 之后所有字段访问都是宿主对象，
 * 顺带也修掉了「沙箱改写 Array.prototype.slice 影响 normalizePairs」这类隐患。
 *
 * 预检超限时沙箱返回 `{__exportSkipped:true}`（没有 request 字段）→ 本函数返回 undefined，
 * 调用方按「脚本未改写请求」处理并保留原始请求 —— 宁可丢一次改写，也不让主进程为它复制一份巨型结构。
 */
function readSandboxRequest(context: vm.Context): unknown {
  const raw: unknown = vm.runInContext('__yolen_export()', context, {
    timeout: SCRIPT_TIMEOUT_MS,
    filename: 'api-script-export.js'
  });
  // 长度兜底：预检已在上游拦截，这里防的是预检漏判（如宿主侧 typeof 与沙箱不一致的极端情况）
  if (typeof raw !== 'string' || raw.length > MAX_EXPORT_CHARS) return undefined;
  try {
    return (JSON.parse(raw) as { request?: unknown }).request;
  } catch {
    return undefined;
  }
}

/* ===================== 执行核心（无 electron 依赖，可直接单测） ===================== */

/**
 * 在 node:vm 沙箱中执行脚本，返回执行后的变量与（pre 阶段可能改写的）请求。
 * 任何异常都转为 `{ ok:false, error }`，绝不抛出。
 */
export function runApiScript(data: unknown): ApiScriptResult {
  const invalid = checkApiScriptInput(data);
  if (invalid) {
    // 校验失败 = 脚本一行未执行：原样回传输入中可解析的变量。
    // 返回空表会让渲染层把整份环境变量清空（回写是覆盖式），数据丢失不可接受
    const rawVariables = (data as ApiScriptInput | undefined)?.variables;
    const echoVariables = Array.isArray(rawVariables)
      ? rawVariables.filter(
          (v): v is EnvVar => !!v && typeof v === 'object' && typeof v.key === 'string'
        )
      : [];
    return { ok: false, variables: echoVariables, logs: [], error: invalid };
  }
  const input = data as ApiScriptInput;

  // 变量表（脚本可增删改）
  const vars = new Map<string, string>();
  for (const v of input.variables.slice(0, MAX_VARIABLES)) vars.set(v.key, v.value);

  const logs: string[] = [];
  const pushLog = (args: unknown[]): void => {
    if (logs.length >= MAX_LOGS) return;
    logs.push(formatScriptLogArgs(args));
  };

  const currentVars = (): EnvVar[] =>
    [...vars.entries()].slice(0, MAX_VARIABLES).map(([key, value]) => ({ key, value }));

  try {
    // 桥接层：只暴露「调用」，不暴露任何宿主对象的引用。
    // 四个函数在严格模式模块内定义（无 caller / arguments），去原型后没有任何回流宿主的路径。
    const bridge = Object.assign(Object.create(null), {
      log: (args: unknown[]): void => pushLog(Array.isArray(args) ? args : [args]),
      getVar: (key: unknown): string | undefined =>
        typeof key === 'string' && vars.has(key) ? vars.get(key) : undefined,
      setVar: (key: unknown, value: unknown): void => {
        if (typeof key !== 'string' || !key || key.length > MAX_VAR_KEY_LEN) return;
        vars.set(key, toVarString(value));
      },
      unsetVar: (key: unknown): void => {
        if (typeof key === 'string') vars.delete(key);
      }
    });
    for (const fn of Object.values(bridge)) {
      Object.setPrototypeOf(fn, null);
    }

    const context = vm.createContext(
      Object.assign(Object.create(null), {
        __bridge: bridge,
        // 快照走 JSON 文本：宿主对象（含原型链）一概不进沙箱
        __requestJson:
          input.phase === 'pre' && input.request
            ? JSON.stringify(cloneRequestForSandbox(input.request))
            : undefined,
        __responseJson:
          input.phase === 'post' && input.response
            ? JSON.stringify({
                status: input.response.status,
                statusText: input.response.statusText,
                headers: { ...input.response.headers },
                bodyText: input.response.bodyText
              })
            : undefined
      }),
      {
        codeGeneration: { strings: false, wasm: false },
        // 微任务不得逃出 timeout：否则 `Promise.resolve().then(死循环)` 会在 runInContext
        // 返回之后、主进程事件循环里空转，timeout 形同虚设（AGENTS.md §5.4 防挂起）。
        // afterEvaluate 把微任务纳入本次求值的超时窗口内。
        microtaskMode: 'afterEvaluate'
      }
    );

    vm.runInContext(SANDBOX_BOOTSTRAP, context, {
      timeout: SCRIPT_TIMEOUT_MS,
      filename: 'api-sandbox.js'
    });
    vm.runInContext(input.code, context, {
      timeout: SCRIPT_TIMEOUT_MS,
      filename: 'api-script.js'
    });

    const result: ApiScriptResult = { ok: true, variables: currentVars(), logs };

    if (input.phase === 'pre' && input.request) {
      const rewritten = normalizeScriptRequest(readSandboxRequest(context), input.request);
      // 仅在确有改动时返回请求（避免渲染层无谓地重建对象）
      if (JSON.stringify(rewritten) !== JSON.stringify(input.request)) {
        result.request = rewritten;
      }
    }
    return result;
  } catch (error) {
    // 脚本抛错 / 超时 / 语法错误：返回当前变量与已产生的日志，标记失败
    return {
      ok: false,
      variables: currentVars(),
      logs,
      error: normalizeScriptError(error)
    };
  }
}

/** 把沙箱异常转成用户可读文案 */
function normalizeScriptError(error: unknown): string {
  const raw = messageOf(error);
  if (/Script execution timed out/i.test(raw)) {
    return `脚本执行超时（上限 ${SCRIPT_TIMEOUT_MS}ms），已终止`;
  }
  // vm 的 SyntaxError 会带长文件名前缀，去掉便于阅读
  return raw.replace(/^api-script\.js:\d+\s*/, '').slice(0, 500);
}

/* ===================== IPC handler ===================== */

/** 注册脚本执行 IPC 通道（可信来源双重校验；任何失败都返回结构化结果，不抛异常） */
export function registerApiScriptHandlers(): void {
  ipcMain.handle(IpcChannels.API_RUN_SCRIPT, (event, input: unknown): ApiScriptResult => {
    if (!isTrustedSender(event)) {
      return { ok: false, variables: [], logs: [], error: 'IPC 调用来源不可信' };
    }
    return runApiScript(input);
  });
}
