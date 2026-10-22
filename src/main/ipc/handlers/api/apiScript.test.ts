import { describe, expect, it, vi } from 'vitest';

// apiScript.ts 顶部 import electron（ipcMain），单测环境用 stub 隔离；仅测执行核心（runApiScript）。
vi.mock('electron', () => ({ ipcMain: { handle: () => undefined } }));

import type { ApiRequestData, ApiScriptInput } from '@shared/types';
import {
  checkApiScriptInput,
  formatScriptLogArgs,
  runApiScript,
  MAX_SCRIPT_LEN,
  SCRIPT_TIMEOUT_MS
} from './apiScript';

const REQUEST: ApiRequestData = {
  method: 'GET',
  url: 'https://api.example.com/v1/users',
  params: [{ key: 'page', value: '1', enabled: true }],
  headers: [{ key: 'Accept', value: 'application/json', enabled: true }],
  body: { type: 'none', content: '' }
};

function preInput(code: string, over: Partial<ApiScriptInput> = {}): ApiScriptInput {
  return { phase: 'pre', code, variables: [], request: REQUEST, ...over };
}

function postInput(code: string, over: Partial<ApiScriptInput> = {}): ApiScriptInput {
  return {
    phase: 'post',
    code,
    variables: [],
    response: {
      status: 200,
      statusText: 'OK',
      headers: { 'x-token': 'abc' },
      bodyText: '{"id":7}'
    },
    ...over
  };
}

describe('checkApiScriptInput（§5.2 校验）', () => {
  it('合法 pre / post 入参通过', () => {
    expect(checkApiScriptInput(preInput(''))).toBeNull();
    expect(checkApiScriptInput(postInput(''))).toBeNull();
  });

  it('非法阶段 / 非字符串源码 / 超长源码被拒', () => {
    expect(checkApiScriptInput({ ...preInput(''), phase: 'x' })).toBeTruthy();
    expect(checkApiScriptInput(preInput(123 as unknown as string))).toBeTruthy();
    expect(checkApiScriptInput(preInput('a'.repeat(MAX_SCRIPT_LEN + 1)))).toBeTruthy();
  });

  it('pre 缺请求快照 / post 缺响应快照被拒', () => {
    expect(checkApiScriptInput({ phase: 'pre', code: '', variables: [] })).toBeTruthy();
    expect(checkApiScriptInput({ phase: 'post', code: '', variables: [] })).toBeTruthy();
  });

  it('变量数组形状与条数上限被校验', () => {
    expect(checkApiScriptInput(preInput('', { variables: 'x' as never }))).toBeTruthy();
    expect(checkApiScriptInput(preInput('', { variables: [{ key: 'a', value: 'b' }] }))).toBeNull();
    expect(
      checkApiScriptInput(preInput('', { variables: [{ key: 1 as never, value: 'b' }] }))
    ).toBeTruthy();
  });
});

describe('runApiScript - pre 阶段', () => {
  it('改写 method / url / headers 后返回新请求', () => {
    const res = runApiScript(
      preInput(
        'pm.request.method = "POST"; pm.request.url = "https://api.example.com/v2"; pm.request.headers.push({key:"X-Trace",value:"1",enabled:true});'
      )
    );
    expect(res.ok).toBe(true);
    expect(res.request?.method).toBe('POST');
    expect(res.request?.url).toBe('https://api.example.com/v2');
    expect(res.request?.headers).toHaveLength(2);
    // 未改动字段保留
    expect(res.request?.params).toEqual(REQUEST.params);
  });

  it('无改动时不返回 request', () => {
    const res = runApiScript(preInput('var x = 1;'));
    expect(res.ok).toBe(true);
    expect(res.request).toBeUndefined();
  });

  it('非法改写被回退（method 白名单 / 结构校验）', () => {
    const res = runApiScript(preInput('pm.request.method = "FLY"; pm.request.params = "oops";'));
    // method 非法 → 回退原值，params 非数组 → 回退原值；整体无改动 → 不返回
    expect(res.request).toBeUndefined();
  });
});

describe('runApiScript - pm.variables', () => {
  it('set / get / unset 生效并回传变量集合', () => {
    const res = runApiScript(
      preInput(
        'pm.variables.set("token","abc"); console.log(pm.variables.get("token")); pm.variables.set("tmp","1"); pm.variables.unset("tmp");'
      )
    );
    expect(res.ok).toBe(true);
    expect(res.variables).toEqual([{ key: 'token', value: 'abc' }]);
    expect(res.logs).toEqual(['abc']);
  });

  it('初始变量可读，set 覆盖同名', () => {
    const res = runApiScript(
      preInput('pm.variables.set("a", pm.variables.get("a") + "!");', {
        variables: [{ key: 'a', value: 'x' }]
      })
    );
    expect(res.variables).toEqual([{ key: 'a', value: 'x!' }]);
  });
});

describe('runApiScript - post 阶段', () => {
  it('读取只读响应并把字段写入变量', () => {
    const res = runApiScript(
      postInput(
        'pm.variables.set("token", pm.response.headers["x-token"]); console.log(pm.response.status);'
      )
    );
    expect(res.ok).toBe(true);
    expect(res.variables).toEqual([{ key: 'token', value: 'abc' }]);
    expect(res.logs).toEqual(['200']);
  });

  it('尝试修改 pm.response 不抛错（冻结，静默失败）', () => {
    const res = runApiScript(
      postInput('pm.response.status = 500; pm.variables.set("s", pm.response.status);')
    );
    expect(res.ok).toBe(true);
    expect(res.variables).toEqual([{ key: 's', value: '200' }]);
  });
});

describe('runApiScript - 安全边界', () => {
  it('沙箱内不暴露 require / process / global / module / fetch', () => {
    const res = runApiScript(
      preInput(
        'pm.variables.set("r", typeof require); pm.variables.set("p", typeof process); pm.variables.set("g", typeof global); pm.variables.set("m", typeof module); pm.variables.set("f", typeof fetch);'
      )
    );
    const map = Object.fromEntries(res.variables.map((v) => [v.key, v.value]));
    expect(map).toEqual({
      r: 'undefined',
      p: 'undefined',
      g: 'undefined',
      m: 'undefined',
      f: 'undefined'
    });
  });

  it('禁用 eval / new Function（codeGeneration strings:false）', () => {
    const res = runApiScript(
      preInput(
        'try { eval("1+1"); pm.variables.set("ev","ok"); } catch(e) { pm.variables.set("ev","blocked"); } try { new Function("return 1")(); pm.variables.set("fn","ok"); } catch(e) { pm.variables.set("fn","blocked"); }'
      )
    );
    const map = Object.fromEntries(res.variables.map((v) => [v.key, v.value]));
    expect(map).toEqual({ ev: 'blocked', fn: 'blocked' });
  });

  it('constructor 逃逸拿不到 process（null 原型沙箱 + 禁用代码生成）', () => {
    const res = runApiScript(
      preInput(
        'try { pm.variables.set("esc", String(globalThis.constructor.constructor("return typeof process")())); } catch(e) { pm.variables.set("esc","blocked"); }'
      )
    );
    expect(res.variables[0]?.value).toBe('blocked');
  });

  /**
   * 逃逸面逐个断言。
   *
   * 教训：此前只测了 `globalThis.constructor.constructor` 这**一条**路径，
   * 于是「测试全绿但沙箱可逃逸」——`pm` / `console` 是宿主对象，它们的 `constructor`
   * 指向宿主 realm 的 Function，而 codeGeneration 只管沙箱自身 realm，实测可直接拿到宿主 process。
   * 因此这里把每条已知路径都钉住：任何一条回退，都必须让本组用例失败。
   */
  const ESCAPE_VECTORS: Array<[string, string]> = [
    ['globalThis.constructor', 'globalThis.constructor.constructor("return typeof process")()'],
    ['this.constructor', 'this.constructor.constructor("return typeof process")()'],
    ['空对象原型链', '({}).constructor.constructor("return typeof process")()'],
    ['pm 自身', 'pm.constructor.constructor("return typeof process")()'],
    ['pm.variables', 'pm.variables.constructor.constructor("return typeof process")()'],
    [
      'pm.variables.get 函数',
      'pm.variables.get.constructor.constructor("return typeof process")()'
    ],
    ['console 自身', 'console.constructor.constructor("return typeof process")()'],
    ['console.log 函数', 'console.log.constructor.constructor("return typeof process")()'],
    [
      '沿 pm 原型链上溯',
      'Object.getPrototypeOf(pm).constructor.constructor("return typeof process")()'
    ],
    ['直接调用沙箱内 Function', 'pm.variables.get.constructor("return typeof process")()']
  ];

  it.each(ESCAPE_VECTORS)('逃逸向量被拒：%s', (_label, expr) => {
    // 表达式被拦下时脚本会抛错，因此统一捕获后回写 blocked；
    // 若某条路径真能逃逸，变量里出现的将是宿主 process 的类型（object / function）
    const res = runApiScript(
      preInput(
        `try { pm.variables.set("leak", String(${expr})); } catch (e) { pm.variables.set("leak", "blocked"); }`
      )
    );
    const leak = res.variables.find((v) => v.key === 'leak')?.value;
    expect(leak).not.toBe('object');
    expect(leak).not.toBe('function');
    expect(leak).toBe('blocked');
  });

  it('沙箱内 pm / console 均为沙箱 realm 对象（constructor 不是宿主 Function）', () => {
    const res = runApiScript(
      preInput(
        'pm.variables.set("pmCtor", pm.constructor === Object); pm.variables.set("cCtor", console.constructor === Object);'
      )
    );
    const map = Object.fromEntries(res.variables.map((v) => [v.key, v.value]));
    // 若 pm/console 由宿主侧字面量注入，其 constructor 会是宿主 Object → 两个断言都会是 false
    expect(map).toEqual({ pmCtor: 'true', cCtor: 'true' });
  });

  it('引导期的桥对象在脚本运行前已被删除', () => {
    const res = runApiScript(
      preInput(
        'pm.variables.set("b", String(typeof globalThis.__bridge)); pm.variables.set("r", String(typeof globalThis.__requestJson));'
      )
    );
    const map = Object.fromEntries(res.variables.map((v) => [v.key, v.value]));
    expect(map).toEqual({ b: 'undefined', r: 'undefined' });
  });

  it('微任务不能逃出 timeout（Promise 里死循环同样被终止）', () => {
    // 若 microtaskMode 未生效，本用例会挂起而不是失败（该选项的作用就是让微任务纳入超时窗口）
    const res = runApiScript(preInput('Promise.resolve().then(function () { for (;;) {} });'));
    expect(res.ok).toBe(false);
    expect(res.error).toContain('超时');
  });

  /**
   * 「读回」阶段的挂起（本轮新增的回归钉）。
   *
   * 逃逸向量全被拦住，但把结果从沙箱搬回宿主这一步曾经发生在 runInContext **之外**：
   * 宿主直接读 `pm.request` 并逐字段取值，那些都是沙箱对象的属性求值（getter / Proxy trap），
   * 此时 timeout 与 microtaskMode 全部失效 —— 脚本装一个死循环 getter 就能把主进程永久挂死。
   * 现在读回改为「沙箱内 JSON.stringify → 宿主只拿字符串」，因此本用例必须在有限时间内返回。
   */
  it('请求字段的死循环 getter 不能挂死主进程（读回受 timeout 约束）', () => {
    const started = Date.now();
    const res = runApiScript(
      preInput(
        `Object.defineProperty(pm.request, 'url', { get: function () { while (true) {} } });`
      )
    );
    const elapsed = Date.now() - started;
    expect(res.ok).toBe(false);
    // 被 timeout 掐断即可；给慢机器留足余量，但绝不允许真的挂住
    expect(elapsed).toBeLessThan(SCRIPT_TIMEOUT_MS * 3);
  });
});

describe('runApiScript - 异常与超时', () => {
  it('脚本抛错转为 ok:false 且不抛出', () => {
    const res = runApiScript(preInput('throw new Error("boom");'));
    expect(res.ok).toBe(false);
    expect(res.error).toContain('boom');
  });

  it('语法错误转为 ok:false', () => {
    const res = runApiScript(preInput('this is not js('));
    expect(res.ok).toBe(false);
    expect(res.error).toBeTruthy();
  });

  it('死循环被 timeout 终止（转为 ok:false）', () => {
    const res = runApiScript(preInput('while (true) {}'));
    expect(res.ok).toBe(false);
    expect(res.error).toContain('超时');
  }, 8000);
});

describe('formatScriptLogArgs', () => {
  it('字符串原样、对象转 JSON、循环引用安全', () => {
    expect(formatScriptLogArgs(['a', 1, true, null, undefined])).toBe('a 1 true null undefined');
    expect(formatScriptLogArgs([{ a: 1 }])).toBe('{"a":1}');
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(formatScriptLogArgs([circular])).toContain('[Circular]');
  });

  it('超长输出截断', () => {
    expect(formatScriptLogArgs(['x'.repeat(10000)]).length).toBeLessThanOrEqual(4096);
  });
});
