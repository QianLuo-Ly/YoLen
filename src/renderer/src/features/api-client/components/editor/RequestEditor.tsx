import { useEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react';
import type {
  ApiAssertion,
  ApiAssertionResult,
  ApiAuth,
  ApiExtractRule,
  ApiRequestBody,
  ApiRequestData,
  ApiRequestItem,
  ApiResponseResult,
  HttpMethod,
  KeyValuePair
} from '@shared/types';
import { Select } from '@/components/ui/Select';
import { ToolButton } from '@/components/ui/Toolbar';
import { KeyValueTable } from './KeyValueTable';
import { BodyEditor } from './BodyEditor';
import { AuthPanel } from './AuthPanel';
import { TestsEditor } from './TestsEditor';
import { ScriptsEditor } from './ScriptsEditor';
import { ExtractEditor } from './ExtractEditor';
import { LoadTestModal } from '../modals/LoadTestModal';
import { CookieJarModal } from '../modals/CookieJarModal';
import { ResponseView } from '../views/ResponseView';
import { CodeGenModal } from '../modals/CodeGenModal';
import {
  CodeIcon,
  CookieIcon,
  CopyIcon,
  DownloadIcon,
  GaugeIcon,
  OpenApiIcon,
  TrashIcon,
  UploadIcon
} from '@/components/icons';
import { METHOD_COLOR, METHOD_OPTIONS } from '../../utils/methodColor';
import {
  createRequestId,
  deleteRequest,
  loadEnvVars,
  resolveEnvText,
  saveEnvVars,
  saveRequest,
  saveRequests,
  addHistory
} from '../../utils/store';
import { runAssertions } from '../../utils/tests';
import { mergeEnvVars, resolveExtractValues } from '../../utils/extract';
import { parseOpenApiText } from '../../utils/openapi';
import { showToast } from '@/utils/toast';
import { copyTextWithToast } from '@/utils/clipboard';
import { genCurl } from '../../utils/genCode';
import { OPEN_API_REQUEST_EVENT } from '@/features/types';
import {
  clampReqPanelHeight,
  getReqPanelHeight,
  setReqPanelHeight,
  subscribeReqPanelHeight
} from '../../utils/reqPanelHeight';
import { messageOf } from '@shared/utils';

interface Props {
  request: ApiRequestItem;
}

type EditorTab = 'params' | 'headers' | 'body' | 'auth' | 'tests' | 'scripts' | 'extract';

/** 拖动请求区高度时，响应区至少保留的高度，避免把响应区压没 */
const RESPONSE_MIN_VISIBLE = 120;

const TABS: { key: EditorTab; label: string }[] = [
  { key: 'params', label: 'Params' },
  { key: 'headers', label: 'Headers' },
  { key: 'body', label: 'Body' },
  { key: 'auth', label: 'Auth' },
  { key: 'tests', label: 'Tests' },
  { key: 'scripts', label: '脚本' },
  { key: 'extract', label: '提取' }
];

/** 断言的人类可读描述（结果展示用） */
function describeAssertion(a: ApiAssertion): string {
  switch (a.type) {
    case 'status':
      return `状态码等于 ${a.target}`;
    case 'jsonPathExists':
      return `JSON 字段 ${a.target} 存在`;
    case 'jsonPathEquals':
      return `JSON 字段 ${a.target} 等于 ${a.expected ?? ''}`;
    case 'bodyContains':
      return `Body 包含「${a.target}」`;
    case 'bodyMatches':
      return `Body 匹配 /${a.target}/`;
    default:
      return a.type;
  }
}

/** 请求编辑器：方法 / URL / 发送 + Params / Headers / Body + 保存删除 */
export function RequestEditor({ request }: Props) {
  const [name, setName] = useState(request.name);
  const [method, setMethod] = useState<HttpMethod>(request.method);
  const [url, setUrl] = useState(request.url);
  const [params, setParams] = useState<KeyValuePair[]>(request.params);
  const [headers, setHeaders] = useState<KeyValuePair[]>(request.headers);
  const [body, setBody] = useState<ApiRequestBody>(request.body);
  const [auth, setAuth] = useState<ApiAuth>(request.auth ?? { type: 'none' });
  const [tests, setTests] = useState<ApiAssertion[]>(request.tests ?? []);
  const [preScript, setPreScript] = useState(request.preScript ?? '');
  const [postScript, setPostScript] = useState(request.postScript ?? '');
  const [extract, setExtract] = useState<ApiExtractRule[]>(request.extract ?? []);
  const [assertionResults, setAssertionResults] = useState<ApiAssertionResult[]>([]);
  const [tab, setTab] = useState<EditorTab>('params');
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<ApiResponseResult | null>(null);
  const [codeOpen, setCodeOpen] = useState(false);
  const [loadTestOpen, setLoadTestOpen] = useState(false);
  const [cookieOpen, setCookieOpen] = useState(false);

  // ── 请求参数区高度：拖动与响应区之间的分隔条调整（跨标签共享 + 持久化） ──
  const reqPanelHeight = useSyncExternalStore(subscribeReqPanelHeight, getReqPanelHeight);
  const editorRef = useRef<HTMLDivElement | null>(null);
  const tabContentRef = useRef<HTMLDivElement | null>(null);
  const reqPanelHeightRef = useRef(reqPanelHeight);
  /** 拖拽清理函数：拖拽中切换标签/卸载组件时由 effect 收尾，避免 window 监听与 body class 泄漏 */
  const splitCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    reqPanelHeightRef.current = reqPanelHeight;
  }, [reqPanelHeight]);
  useEffect(
    () => () => {
      splitCleanupRef.current?.();
    },
    []
  );

  const startSplitResize = (e: React.MouseEvent) => {
    e.preventDefault();
    const container = editorRef.current;
    const content = tabContentRef.current;
    if (!container || !content) return;
    const startY = e.clientY;
    const startH = reqPanelHeightRef.current;
    // 上限：容器剩余空间给响应区至少留 RESPONSE_MIN_VISIBLE；不小于当前高度，避免初始就被压回
    const contentTop = content.getBoundingClientRect().top - container.getBoundingClientRect().top;
    const maxH = Math.max(startH, container.clientHeight - contentTop - RESPONSE_MIN_VISIBLE);
    // 连续 mousedown（或上一次拖拽未松手）时先收尾，避免叠加多组监听
    splitCleanupRef.current?.();
    document.body.classList.add('resizing-v');
    const onMove = (ev: MouseEvent) => {
      const next = clampReqPanelHeight(startH + (ev.clientY - startY), maxH);
      reqPanelHeightRef.current = next;
      // 拖动期间只改 CSS 变量：逐帧 setState 会让整块编辑区重渲染（对齐 App 侧栏拖动做法）
      container.style.setProperty('--req-panel-h', `${next}px`);
    };
    const cleanup = () => {
      document.body.classList.remove('resizing-v');
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      if (splitCleanupRef.current === cleanup) splitCleanupRef.current = null;
    };
    const onUp = () => {
      cleanup();
      // 松手才提交一次：同步到共享 store（其它已打开标签一起生效）并落盘
      setReqPanelHeight(reqPanelHeightRef.current);
    };
    splitCleanupRef.current = cleanup;
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  // 切换请求时同步本地状态（从历史记录/侧栏选中不同请求后编辑器需刷新）。
  // 采用 React 官方推荐的「render 期间调整状态」模式：比较 prop 引用，仅在变化时重置一次
  // （替代 effect 内 setState，避免触发 set-state-in-effect 规则与额外渲染）
  const [prevRequest, setPrevRequest] = useState(request);
  if (prevRequest !== request) {
    // 只有「切换到另一条请求」才重置编辑器与响应区。同一条请求的引用变化来自
    // saveRequest（persist 换掉 store 缓存对象）：照旧全量重置的话，用户点「保存」
    // 的瞬间刚拿到的响应与断言结果就被清空，表现为「保存一下结果就没了」。
    const switched = prevRequest.id !== request.id;
    setPrevRequest(request);
    if (switched) {
      setName(request.name);
      setMethod(request.method);
      setUrl(request.url);
      setParams(request.params);
      setHeaders(request.headers);
      setBody(request.body);
      setAuth(request.auth ?? { type: 'none' });
      setTests(request.tests ?? []);
      setPreScript(request.preScript ?? '');
      setPostScript(request.postScript ?? '');
      setExtract(request.extract ?? []);
      setResult(null);
      setAssertionResults([]);
    } else if (prevRequest.name !== request.name && name === prevRequest.name) {
      // 同一条请求被侧栏重命名：本地没有正在修改名称时才同步，避免打断输入
      setName(request.name);
    }
  }

  // 当前请求快照（供生成代码 / 导出 / 发送记录用）
  const currentRequest: ApiRequestItem = {
    id: request.id,
    name: name.trim() || '未命名请求',
    kind: request.kind,
    method,
    url,
    params,
    headers,
    body,
    auth,
    tests,
    preScript,
    postScript,
    extract
  };

  const copyAsCurl = () => copyTextWithToast(genCurl(currentRequest), 'curl 命令已复制');

  const handleExport = async () => {
    try {
      const res = await window.yolen.exportApiRequest(currentRequest);
      if (res.ok) {
        showToast(
          res.strippedCredentials
            ? `已导出到 ${res.path}（认证凭据已脱敏为 ***）`
            : `已导出到 ${res.path}`
        );
      } else showToast(res.error ?? '导出失败', 'error');
    } catch (err) {
      showToast(`导出失败：${messageOf(err)}`, 'error');
    }
  };

  /** 从 JSON 文件导入请求：重新生成 id（避免与已存请求冲突），保存后自动打开 */
  const handleImport = async () => {
    try {
      const res = await window.yolen.importApiRequest();
      if (!res.ok) {
        if (res.error) showToast(res.error, 'error');
        return;
      }
      // 重新生成 id 防止覆盖同名请求；name 加「（导入）」标记来源，方便辨识
      const req: ApiRequestItem = {
        ...res.data,
        id: createRequestId(),
        name: `${res.data.name || '未命名请求'}（导入）`
      };
      saveRequest(req);
      window.dispatchEvent(new CustomEvent(OPEN_API_REQUEST_EVENT, { detail: req.id }));
      showToast(`已导入「${res.data.name || '未命名请求'}」`);
    } catch (err) {
      showToast(`导入失败：${messageOf(err)}`, 'error');
    }
  };

  /** 从 OpenAPI / Swagger 文件批量导入接口（解析在渲染层，主进程只读文件文本） */
  const handleImportOpenApi = async () => {
    try {
      const file = await window.yolen.pickApiTextFile();
      if (!file.ok) {
        if (file.error) showToast(file.error, 'error');
        return;
      }
      const parsed = parseOpenApiText(file.text ?? '');
      if (!parsed.ok || !parsed.operations) {
        showToast(parsed.error ?? '导入失败', 'error');
        return;
      }
      const items: ApiRequestItem[] = parsed.operations.map((op) => ({
        id: createRequestId(),
        name: op.name || '未命名请求',
        kind: 'http',
        method: op.method,
        url: op.url,
        params: op.params,
        headers: op.headers,
        body: op.body,
        auth: op.auth ?? { type: 'none' },
        tests: []
      }));
      // 一次批量写入（避免逐条写盘放大）
      saveRequests(items);
      const suffix = parsed.truncated ? '（接口数超上限，已截断）' : '';
      showToast(`已从「${file.name ?? 'OpenAPI'}」导入 ${items.length} 个接口${suffix}`);
    } catch (err) {
      showToast(`导入失败：${messageOf(err)}`, 'error');
    }
  };

  // 已启用的参数 / 头数量（标签上显示彩色计数徽标）
  const activeHeadersCount = headers.filter((h) => h.enabled).length;
  const activeParamsCount = params.filter((p) => p.enabled).length;

  /** 构建发送用的请求：将 {{key}} 环境变量占位符替换为实际值（发送与压测共用） */
  const buildResolvedRequest = (): ApiRequestData => {
    const vars = loadEnvVars();
    const resolveAuth = (a: ApiAuth | undefined): ApiAuth | undefined => {
      if (!a) return undefined;
      return {
        ...a,
        basic: a.basic
          ? {
              username: resolveEnvText(a.basic.username, vars),
              password: resolveEnvText(a.basic.password, vars)
            }
          : undefined,
        bearer: a.bearer ? { token: resolveEnvText(a.bearer.token, vars) } : undefined,
        apikey: a.apikey
          ? {
              ...a.apikey,
              key: resolveEnvText(a.apikey.key, vars),
              value: resolveEnvText(a.apikey.value, vars)
            }
          : undefined
      };
    };
    return {
      method,
      url: resolveEnvText(url, vars),
      // key + value 全解析：header/param 的键名也可含 {{key}} 占位符
      params: params.map((p) => ({
        ...p,
        key: resolveEnvText(p.key, vars),
        value: resolveEnvText(p.value, vars)
      })),
      headers: headers.map((h) => ({
        ...h,
        key: resolveEnvText(h.key, vars),
        value: resolveEnvText(h.value, vars)
      })),
      body: {
        ...body,
        // 所有非 none 类型统一解析（含历史数据中的 form），保持 key+value 全解析一致
        content: body.type === 'none' ? body.content : resolveEnvText(body.content, vars)
      },
      auth: resolveAuth(auth)
    };
  };

  const handleSend = async () => {
    if (!url) return;
    setLoading(true);
    try {
      let resolved = buildResolvedRequest();

      // 前置脚本（主进程 node:vm 沙箱）：可读写变量、改写请求
      if (preScript.trim()) {
        try {
          const pre = await window.yolen.runApiScript({
            phase: 'pre',
            code: preScript,
            variables: loadEnvVars(),
            request: resolved
          });
          // 无论成功与否都回写变量（脚本可能已 set 了一部分）；
          // 失败且返回空表（如 IPC 层异常）不回写，防止覆盖式回写清空整份环境
          if (pre.ok || pre.variables.length > 0) saveEnvVars(pre.variables);
          if (pre.request) resolved = pre.request;
          if (!pre.ok) showToast(`前置脚本出错：${pre.error ?? '未知错误'}`, 'error');
        } catch (err) {
          showToast(`前置脚本执行失败：${messageOf(err)}`, 'error');
        }
      }

      const res = await window.yolen.sendApiRequest(resolved);
      setResult(res);
      // 发送完成后执行断言校验
      setAssertionResults(runAssertions(tests, res));

      // 成功后：后置脚本 + 声明式提取（均写回环境变量，供后续请求 {{变量名}} 引用）
      if (res.ok) {
        if (postScript.trim()) {
          try {
            const post = await window.yolen.runApiScript({
              phase: 'post',
              code: postScript,
              variables: loadEnvVars(),
              response: {
                status: res.status,
                statusText: res.statusText,
                headers: res.headers,
                bodyText: res.bodyText
              }
            });
            // 同上：失败且空表不回写
            if (post.ok || post.variables.length > 0) saveEnvVars(post.variables);
            if (!post.ok) showToast(`后置脚本出错：${post.error ?? '未知错误'}`, 'error');
          } catch (err) {
            showToast(`后置脚本执行失败：${messageOf(err)}`, 'error');
          }
        }
        if (extract.length > 0) {
          const values = resolveExtractValues(extract, res);
          if (values.length > 0) {
            saveEnvVars(mergeEnvVars(loadEnvVars(), values));
            showToast(`已提取 ${values.length} 个变量`);
          }
        }
      }

      // 成功响应记录历史；失败重试不受 5 秒去重窗口限制
      addHistory(currentRequest, res.ok);
    } catch (e) {
      // IPC 层拒绝/网络异常：错误落回结果区，避免 unhandled rejection 与旧结果残留
      setResult({
        ok: false,
        status: 0,
        statusText: '',
        headers: {},
        bodyText: '',
        sizeBytes: 0,
        error: messageOf(e),
        durationMs: 0
      });
      setAssertionResults([]);
      addHistory(currentRequest, false);
    } finally {
      setLoading(false);
    }
  };

  const handleSave = () => {
    // 展开原请求，保留本次未编辑的字段（集合归属、脚本、提取规则等不能被一次保存重置）
    saveRequest({
      ...request,
      name: name.trim() || '未命名请求',
      method,
      url,
      params,
      headers,
      body,
      auth,
      tests,
      preScript,
      postScript,
      extract
    });
  };

  const handleDelete = () => {
    deleteRequest(request.id);
  };

  return (
    <div
      ref={editorRef}
      className="request-editor"
      style={{ '--req-panel-h': `${reqPanelHeight}px` } as CSSProperties}
    >
      <div className="request-bar">
        <input
          className="request-name"
          value={name}
          placeholder="请求名称"
          onChange={(e) => setName(e.target.value)}
        />
        <div className="request-method" data-method={method}>
          <Select
            value={method}
            onChange={(v) => setMethod(v as HttpMethod)}
            options={METHOD_OPTIONS}
            optionColors={METHOD_COLOR}
            ariaLabel="请求方法"
          />
        </div>
        <input
          className="request-url"
          value={url}
          placeholder="https://api.example.com/path"
          spellCheck={false}
          onChange={(e) => setUrl(e.target.value)}
        />
        <button className="btn-send" disabled={loading || !url} onClick={handleSend}>
          {loading ? '发送中…' : '发送'}
        </button>
        <button className="btn-save" onClick={handleSave}>
          保存
        </button>
        <button className="btn-delete" title="删除请求" onClick={handleDelete}>
          删除
        </button>
      </div>

      {/* 工具行：URL 与 Headers 之间的一排扩展按钮 */}
      <div className="request-tools">
        <ToolButton
          icon={GaugeIcon}
          title="压测：并发请求性能测试"
          onClick={() => setLoadTestOpen(true)}
        >
          压测
        </ToolButton>
        <ToolButton icon={CopyIcon} title="复制为 curl 命令" onClick={copyAsCurl}>
          复制为 curl
        </ToolButton>
        <ToolButton icon={CodeIcon} title="生成代码片段" onClick={() => setCodeOpen(true)}>
          生成代码
        </ToolButton>
        <ToolButton
          icon={UploadIcon}
          title="从 JSON 文件导入请求"
          onClick={() => void handleImport()}
        >
          导入
        </ToolButton>
        <ToolButton icon={DownloadIcon} title="导出请求到 JSON 文件" onClick={handleExport}>
          导出
        </ToolButton>
        <ToolButton
          icon={OpenApiIcon}
          title="从 OpenAPI / Swagger 文件批量导入接口"
          onClick={() => void handleImportOpenApi()}
        >
          导入 OpenAPI
        </ToolButton>
        <ToolButton
          icon={CookieIcon}
          title="查看 / 清空 Cookie jar"
          onClick={() => setCookieOpen(true)}
        >
          Cookie
        </ToolButton>
        <ToolButton
          icon={TrashIcon}
          title="清空响应结果"
          onClick={() => {
            setResult(null);
            setAssertionResults([]);
            showToast('响应已清空');
          }}
        >
          清空响应
        </ToolButton>
      </div>

      <div className="request-tabs">
        {TABS.map((t) => (
          <button
            key={t.key}
            className={`request-tab${tab === t.key ? ' active' : ''}`}
            onClick={() => setTab(t.key)}
          >
            {t.label}
            {t.key === 'headers' && activeHeadersCount > 0 && (
              <span className="tab-count">{activeHeadersCount}</span>
            )}
            {t.key === 'params' && activeParamsCount > 0 && (
              <span className="tab-count">{activeParamsCount}</span>
            )}
          </button>
        ))}
      </div>

      <div className="request-tab-content" ref={tabContentRef}>
        {tab === 'params' && (
          <KeyValueTable
            pairs={params}
            onChange={setParams}
            keyPlaceholder="参数名"
            valuePlaceholder="值"
          />
        )}
        {tab === 'headers' && (
          <KeyValueTable
            pairs={headers}
            onChange={setHeaders}
            keyPlaceholder="Header 名"
            valuePlaceholder="值"
          />
        )}
        {tab === 'body' && <BodyEditor body={body} onChange={setBody} />}
        {tab === 'auth' && <AuthPanel auth={auth} onChange={setAuth} />}
        {tab === 'tests' && <TestsEditor tests={tests} onChange={setTests} />}
        {tab === 'scripts' && (
          <ScriptsEditor
            preScript={preScript}
            postScript={postScript}
            onPreChange={setPreScript}
            onPostChange={setPostScript}
          />
        )}
        {tab === 'extract' && <ExtractEditor rules={extract} onChange={setExtract} />}
      </div>

      {/* 请求区 ↔ 响应区水平分隔条：上下拖动调整参数区高度 */}
      <div
        className="api-vsplit"
        role="separator"
        aria-orientation="horizontal"
        title="上下拖动调整请求区与响应区高度"
        onMouseDown={startSplitResize}
      />

      <ResponseView result={result} loading={loading} />

      {/* 断言结果：发送后自动校验，展示通过/失败 */}
      {assertionResults.length > 0 && (
        <div className="assertion-results">
          {assertionResults.map((r) => (
            <div key={r.assertion.id} className={`assertion-row ${r.passed ? 'passed' : 'failed'}`}>
              <span className="assertion-mark">{r.passed ? '✓' : '✗'}</span>
              <span className="assertion-desc">{describeAssertion(r.assertion)}</span>
              <span className="assertion-actual">{r.error ?? `实际：${r.actual}`}</span>
            </div>
          ))}
        </div>
      )}

      {codeOpen && <CodeGenModal request={currentRequest} onClose={() => setCodeOpen(false)} />}
      {loadTestOpen && (
        <LoadTestModal request={buildResolvedRequest()} onClose={() => setLoadTestOpen(false)} />
      )}
      <CookieJarModal open={cookieOpen} onClose={() => setCookieOpen(false)} />
    </div>
  );
}
