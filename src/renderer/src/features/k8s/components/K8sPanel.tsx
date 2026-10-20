import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  K8sContext,
  K8sDeploymentSummary,
  K8sPodSummary,
  K8sServiceSummary
} from '@shared/types';
import { showToast } from '@/utils/toast';
import { useDriverStatus } from '@/hooks/useDriverStatus';
import { RefreshIcon, TrashIcon } from '@/components/icons';
import { ToolButton } from '@/components/ui/Toolbar';
import { Modal } from '@/components/ui/Modal';
import { Select } from '@/components/ui/Select';
import { ConfirmActionModal } from '@/components/ui/ConfirmActionModal';
import { messageOf } from '@shared/utils';

type ResourceTab = 'pods' | 'deployments' | 'services';

/** Kubernetes 面板：驱动下载 → context 选择 → namespace → 资源浏览（Pod 日志/删除） */
export function K8sPanel() {
  // 驱动安装状态（与 database/mq 共用 useDriverStatus；K8s 为单驱动）
  const driver = useDriverStatus<'k8s'>({
    listDrivers: async () => [{ kind: 'k8s', installed: await window.yolen.isK8sDriverReady() }],
    ensureDriver: async () => window.yolen.ensureK8sDriver(),
    onInstalled: () => showToast('Kubernetes 驱动已就绪')
  });
  const driverReady = driver.isReady('k8s');
  const [contexts, setContexts] = useState<K8sContext[]>([]);
  const [context, setContext] = useState('');
  const [server, setServer] = useState('');
  const [version, setVersion] = useState('');
  const [namespaces, setNamespaces] = useState<string[]>([]);
  const [namespace, setNamespace] = useState('');
  const [tab, setTab] = useState<ResourceTab>('pods');
  const [pods, setPods] = useState<K8sPodSummary[]>([]);
  const [deployments, setDeployments] = useState<K8sDeploymentSummary[]>([]);
  const [services, setServices] = useState<K8sServiceSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // 日志弹窗
  const [logTarget, setLogTarget] = useState<{ ns: string; pod: string } | null>(null);
  const [logs, setLogs] = useState('');
  const [logsLoading, setLogsLoading] = useState(false);
  const [logError, setLogError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  // 删除确认弹窗（sandbox 下 window.confirm 不可用，用应用内确认框）
  const [confirmDelete, setConfirmDelete] = useState<{ ns: string; pod: string } | null>(null);
  // 请求代际号：快速切换 context/namespace 时丢弃过期响应，防旧结果覆盖新结果
  const reqSeqRef = useRef(0);

  const loadContexts = useCallback(async () => {
    setError(null);
    try {
      const res = await window.yolen.listK8sContexts();
      if ('error' in res) {
        setError(res.error);
        return;
      }
      setContexts(res);
      const current = res.find((c) => c.current)?.name ?? res[0]?.name ?? '';
      setContext(current);
      if (current) {
        const info = await window.yolen.getK8sClusterInfo();
        setServer(info.server);
        setVersion(info.version);
      }
    } catch (e) {
      setError(messageOf(e));
    }
  }, []);

  // 驱动就绪后加载上下文（异步包装，避免 effect 内同步 setState）
  useEffect(() => {
    if (driverReady) {
      void (async () => {
        await Promise.resolve();
        await loadContexts();
      })();
    }
  }, [driverReady, loadContexts]);

  const loadNamespaces = useCallback(async (ctx: string) => {
    // 代际号：切换 context 后旧请求的 setState 全部丢弃
    const seq = ++reqSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      if (ctx) await window.yolen.setK8sContext(ctx);
      const ns = await window.yolen.listK8sNamespaces();
      if (seq !== reqSeqRef.current) return;
      setNamespaces(ns);
      const defaultNs = ns.includes('default') ? 'default' : (ns[0] ?? '');
      setNamespace(defaultNs);
      const info = await window.yolen.getK8sClusterInfo();
      if (seq !== reqSeqRef.current) return;
      setServer(info.server);
      setVersion(info.version);
    } catch (e) {
      if (seq !== reqSeqRef.current) return;
      setError(messageOf(e));
    } finally {
      if (seq === reqSeqRef.current) setLoading(false);
    }
  }, []);

  // context 变化后加载命名空间（异步包装）
  useEffect(() => {
    if (driverReady && context) {
      void (async () => {
        await Promise.resolve();
        await loadNamespaces(context);
      })();
    }
  }, [driverReady, context, loadNamespaces]);

  const loadResource = useCallback(async () => {
    if (!namespace) return;
    const seq = ++reqSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      let rows: K8sPodSummary[] | K8sDeploymentSummary[] | K8sServiceSummary[];
      if (tab === 'pods') rows = await window.yolen.listK8sPods(namespace);
      else if (tab === 'deployments') rows = await window.yolen.listK8sDeployments(namespace);
      else rows = await window.yolen.listK8sServices(namespace);
      if (seq !== reqSeqRef.current) return;
      if (tab === 'pods') setPods(rows as K8sPodSummary[]);
      else if (tab === 'deployments') setDeployments(rows as K8sDeploymentSummary[]);
      else setServices(rows as K8sServiceSummary[]);
    } catch (e) {
      if (seq !== reqSeqRef.current) return;
      setError(messageOf(e));
    } finally {
      if (seq === reqSeqRef.current) setLoading(false);
    }
  }, [namespace, tab]);

  // namespace / tab 变化后加载资源
  useEffect(() => {
    if (driverReady && namespace) {
      void (async () => {
        await Promise.resolve();
        await loadResource();
      })();
    }
  }, [driverReady, namespace, tab, loadResource]);

  /** 打开 Pod 日志 */
  const handleLogs = async (ns: string, pod: string) => {
    const seq = ++reqSeqRef.current;
    setLogTarget({ ns, pod });
    setLogs('');
    setLogError(null);
    setLogsLoading(true);
    try {
      const res = await window.yolen.getK8sPodLogs(ns, pod, 200);
      if (seq !== reqSeqRef.current) return;
      if (res.ok) setLogs(res.logs ?? '');
      else setLogError(res.error ?? '日志获取失败');
    } catch (e) {
      if (seq !== reqSeqRef.current) return;
      setLogError(messageOf(e));
    } finally {
      if (seq === reqSeqRef.current) setLogsLoading(false);
    }
  };

  /** 删除 Pod（滚动重启）：先弹确认框（sandbox 渲染层不可用 window.confirm） */
  const handleDeletePod = async (ns: string, pod: string) => {
    setConfirmDelete({ ns, pod });
  };

  /** 确认删除后真正执行 */
  const doDeletePod = async () => {
    if (!confirmDelete) return;
    const { ns, pod } = confirmDelete;
    setConfirmDelete(null);
    setDeleting(pod);
    setError(null);
    try {
      const res = await window.yolen.deleteK8sPod(ns, pod);
      if (res.ok) {
        showToast(`Pod「${pod}」已删除`);
        void loadResource();
      } else {
        setError(res.error ?? '删除失败');
      }
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setDeleting(null);
    }
  };

  // ── 驱动未安装：引导下载 ──
  if (!driverReady) {
    return (
      <div className="k8s-panel">
        <div className="k8s-download">
          <p>Kubernetes 驱动尚未下载。</p>
          <p className="k8s-download-hint">
            驱动仅从维护的下载链接获取，需点击下方按钮手动下载（约 14MB）。
          </p>
          <button
            className="btn-save"
            disabled={driver.downloading}
            onClick={() => void driver.handleDownload('k8s')}
          >
            {driver.downloading ? '下载中…' : '下载驱动'}
          </button>
          {driver.downloadError && <div className="db-error">{driver.downloadError}</div>}
          {error && <div className="db-error">{error}</div>}
        </div>
      </div>
    );
  }

  return (
    <div className="k8s-panel">
      {/* 顶部：context 选择 + 集群信息 */}
      <div className="k8s-header">
        <div className="k8s-title">Kubernetes</div>
        <Select
          className="k8s-select"
          value={context}
          onChange={setContext}
          options={contexts.map((c) => ({
            value: c.name,
            label: c.current ? `${c.name}（当前）` : c.name
          }))}
          ariaLabel="Kubernetes 上下文"
        />
        <div className="k8s-meta">
          {server && <span className="k8s-server">{server}</span>}
          {version && <span className="k8s-version">v{version.replace(/^v/, '')}</span>}
        </div>
        <ToolButton
          icon={RefreshIcon}
          title="刷新上下文"
          disabled={loading}
          onClick={() => void loadContexts()}
        />
      </div>

      {error && <div className="db-error">{error}</div>}

      {/* 命名空间 + 资源 tabs */}
      {context && (
        <div className="k8s-toolbar">
          <span className="k8s-label">Namespace</span>
          <Select
            className="k8s-select"
            value={namespace}
            onChange={setNamespace}
            options={namespaces.map((ns) => ({ value: ns, label: ns }))}
            ariaLabel="命名空间"
          />
          <div className="k8s-tabs">
            {(['pods', 'deployments', 'services'] as ResourceTab[]).map((t) => (
              <button
                key={t}
                className={`k8s-tab${tab === t ? ' active' : ''}`}
                onClick={() => setTab(t)}
              >
                {t === 'pods' ? 'Pod' : t === 'deployments' ? 'Deployment' : 'Service'}
              </button>
            ))}
          </div>
          <ToolButton
            icon={RefreshIcon}
            title="刷新"
            disabled={loading}
            onClick={() => void loadResource()}
          />
        </div>
      )}

      {/* 资源列表 */}
      <div className="k8s-content">
        {loading && <div className="k8s-loading">加载中…</div>}
        {!loading && tab === 'pods' && (
          <table className="k8s-table">
            <thead>
              <tr>
                <th>名称</th>
                <th>状态</th>
                <th>就绪</th>
                <th>重启</th>
                <th>节点</th>
                <th>时长</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {pods.map((p) => (
                <tr key={p.name}>
                  <td className="k8s-name">{p.name}</td>
                  <td>
                    <span className={`k8s-phase ${p.phase.toLowerCase()}`}>{p.phase}</span>
                  </td>
                  <td>{p.ready}</td>
                  <td>{p.restarts}</td>
                  <td>{p.node}</td>
                  <td>{p.age}</td>
                  <td className="k8s-actions">
                    <ToolButton
                      title="查看日志"
                      onClick={() => void handleLogs(p.namespace, p.name)}
                    >
                      日志
                    </ToolButton>
                    <ToolButton
                      icon={TrashIcon}
                      variant="danger"
                      title="删除 Pod（滚动重启）"
                      disabled={deleting === p.name}
                      onClick={() => void handleDeletePod(p.namespace, p.name)}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {!loading && tab === 'deployments' && (
          <table className="k8s-table">
            <thead>
              <tr>
                <th>名称</th>
                <th>就绪</th>
                <th>副本（期望/更新/可用）</th>
                <th>时长</th>
              </tr>
            </thead>
            <tbody>
              {deployments.map((d) => (
                <tr key={d.name}>
                  <td className="k8s-name">{d.name}</td>
                  <td>{d.ready}</td>
                  <td>{d.replicas}</td>
                  <td>{d.age}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {!loading && tab === 'services' && (
          <table className="k8s-table">
            <thead>
              <tr>
                <th>名称</th>
                <th>类型</th>
                <th>ClusterIP</th>
                <th>端口</th>
                <th>时长</th>
              </tr>
            </thead>
            <tbody>
              {services.map((s) => (
                <tr key={s.name}>
                  <td className="k8s-name">{s.name}</td>
                  <td>{s.type}</td>
                  <td>{s.clusterIp}</td>
                  <td>{s.ports}</td>
                  <td>{s.age}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {/* 日志弹窗 */}
      <Modal
        open={logTarget !== null}
        title={logTarget ? `日志：${logTarget.pod}` : ''}
        width={760}
        onClose={() => setLogTarget(null)}
      >
        <div className="k8s-logs">
          {logsLoading && <div className="k8s-loading">加载日志…</div>}
          {logError && <div className="db-error">{logError}</div>}
          {!logsLoading && !logError && (
            <pre className="k8s-logs-pre">{logs || '（无日志输出）'}</pre>
          )}
        </div>
      </Modal>

      {/* 删除确认弹窗（sandbox 渲染层无 window.confirm） */}
      {confirmDelete && (
        <ConfirmActionModal
          title="删除 Pod"
          message={`删除 Pod「${confirmDelete.pod}」？对应工作负载将按策略重建。`}
          confirmLabel="确认删除"
          onConfirm={doDeletePod}
          onClose={() => setConfirmDelete(null)}
        />
      )}
    </div>
  );
}
