import { ipcMain } from 'electron';
import { join } from 'path';
import { homedir } from 'os';
import {
  IpcChannels,
  type K8sActionResult,
  type K8sClusterInfo,
  type K8sContext,
  type K8sDeploymentSummary,
  type K8sPodSummary,
  type K8sServiceSummary
} from '@shared/types';
// @kubernetes/client-node 为 ESM 包，CJS 消费方需显式指定解析模式（类型导入）
import type * as K8s from '@kubernetes/client-node' with { 'resolution-mode': 'import' };
import { K8S_DRIVER } from '../../drivers/registry';
import { ensureDriver, importDriverEsm, isDriverInstalled } from '../../drivers/install';
import { messageOf } from '@shared/utils';

/**
 * Kubernetes 模块。
 * 驱动统一管理（见 src/main/drivers/）：点击「下载驱动」→ 从官方 npm registry 安装官方包
 * @kubernetes/client-node（ESM 包，运行时 dynamic import 加载）；
 * kubeconfig 读取本机默认配置（KUBECONFIG 环境变量优先，否则 ~/.kube/config）。
 */

/** 用户点击下载驱动：从官方 npm 源安装官方驱动包；重装/升级后必须失效模块缓存，
 *  否则新版本驱动要到重启才生效（重装修复损坏安装的场景同样修不回来） */
async function ensureK8sDriver(): Promise<{ ok: boolean; error?: string }> {
  const result = await ensureDriver(K8S_DRIVER);
  if (result.ok) driverCache = null;
  return result;
}

let driverCache: typeof K8s | null = null;

/** 加载官方驱动（ESM 包 → dynamic import；未安装时给出可操作提示） */
async function loadK8sDriver(): Promise<typeof K8s> {
  if (driverCache) return driverCache;
  if (!isDriverInstalled(K8S_DRIVER)) {
    throw new Error('Kubernetes 驱动未安装，请先点击「下载驱动」');
  }
  driverCache = (await importDriverEsm(K8S_DRIVER)) as typeof K8s;
  return driverCache;
}

function kubeconfigPath(): string {
  return process.env.KUBECONFIG || join(homedir(), '.kube', 'config');
}

/** 会话内当前上下文（用户切换后跨 IPC 调用保持） */
let selectedContext: string | null = null;

/** 构建客户端（每次调用按当前 kubeconfig + 会话上下文） */
async function makeClients(): Promise<{
  kc: K8s.KubeConfig;
  core: K8s.CoreV1Api;
  apps: K8s.AppsV1Api;
}> {
  const k8s = await loadK8sDriver();
  const kc = new k8s.KubeConfig();
  try {
    kc.loadFromFile(kubeconfigPath());
  } catch {
    // 配置文件缺失时尝试默认路径，避免错误信息不清晰
    kc.loadFromDefault();
  }
  if (selectedContext) kc.setCurrentContext(selectedContext);
  return {
    kc,
    core: kc.makeApiClient(k8s.CoreV1Api),
    apps: kc.makeApiClient(k8s.AppsV1Api)
  };
}

function safeStr(v: unknown): string {
  return v === null || v === undefined ? '' : String(v);
}

/** k8s 资源名校验：非空字符串、≤253 字符（RFC 1123 上限）、无路径分隔/控制字符（防非法参数注入 API 调用） */
function assertResourceName(name: unknown, label: string): void {
  if (typeof name !== 'string' || name.trim() === '') {
    throw new Error(`${label}不合法`);
  }
  if (name.length > 253) {
    throw new Error(`${label}超长`);
  }
  for (const ch of name) {
    const code = ch.charCodeAt(0);
    if (ch === '/' || ch === '\\' || code < 0x20) {
      throw new Error(`${label}不合法`);
    }
  }
}

/** tailLines 钳制：1-5000 行（防超大值触发主进程内存压力） */
function clampTailLines(v: unknown): number {
  const n = typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : 100;
  return Math.min(5000, Math.max(1, n));
}

/** 人类可读的存活时长 */
function ageOf(ts?: Date | string): string {
  if (!ts) return '';
  const diff = Date.now() - new Date(ts).getTime();
  if (diff < 0) return '0s';
  const s = Math.floor(diff / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  const d = Math.floor(h / 24);
  return `${d}d${h % 24}h`;
}

function listContexts(): Promise<K8sContext[]> {
  return makeClients().then(({ kc }) => {
    const current = kc.getCurrentContext();
    return kc.getContexts().map((c) => ({
      name: c.name,
      cluster: c.cluster,
      user: c.user,
      current: c.name === current
    }));
  });
}

async function setContext(name: string): Promise<{ ok: boolean; error?: string }> {
  const { kc } = await makeClients();
  const exists = kc.getContexts().some((c) => c.name === name);
  if (!exists) return { ok: false, error: `上下文不存在：${name}` };
  selectedContext = name;
  return { ok: true };
}

async function clusterInfo(): Promise<K8sClusterInfo> {
  const { kc } = await makeClients();
  const k8s = await loadK8sDriver();
  const cluster = kc.getCurrentCluster();
  const versionApi = kc.makeApiClient(k8s.VersionApi);
  let version = '';
  try {
    const info = await versionApi.getCode({});
    version = info.gitVersion ?? '';
  } catch {
    // 版本接口失败不阻断
  }
  return { context: kc.getCurrentContext(), server: cluster?.server ?? '', version };
}

async function listNamespaces(): Promise<string[]> {
  const { core } = await makeClients();
  const res = await core.listNamespace({});
  return res.items
    .map((ns) => ns.metadata?.name ?? '')
    .filter(Boolean)
    .sort();
}

async function listPods(namespace: string): Promise<K8sPodSummary[]> {
  const { core } = await makeClients();
  const res = await core.listNamespacedPod({ namespace });
  return res.items.map((pod) => {
    const statuses = pod.status?.containerStatuses ?? [];
    const ready = `${statuses.filter((s) => s.ready).length}/${statuses.length}`;
    const restarts = statuses.reduce((sum, s) => sum + (s.restartCount ?? 0), 0);
    return {
      name: pod.metadata?.name ?? '',
      namespace,
      phase: safeStr(pod.status?.phase),
      ready,
      restarts,
      age: ageOf(pod.metadata?.creationTimestamp),
      node: safeStr(pod.spec?.nodeName)
    };
  });
}

async function listDeployments(namespace: string): Promise<K8sDeploymentSummary[]> {
  const { apps } = await makeClients();
  const res = await apps.listNamespacedDeployment({ namespace });
  return res.items.map((d) => {
    const st = d.status;
    return {
      name: d.metadata?.name ?? '',
      namespace,
      ready: `${st?.readyReplicas ?? 0}/${st?.replicas ?? 0}`,
      replicas: `${st?.replicas ?? 0}/${st?.updatedReplicas ?? 0}/${st?.availableReplicas ?? 0}`,
      age: ageOf(d.metadata?.creationTimestamp)
    };
  });
}

async function listServices(namespace: string): Promise<K8sServiceSummary[]> {
  const { core } = await makeClients();
  const res = await core.listNamespacedService({ namespace });
  return res.items.map((svc) => ({
    name: svc.metadata?.name ?? '',
    namespace,
    type: safeStr(svc.spec?.type),
    clusterIp: safeStr(svc.spec?.clusterIP),
    ports: (svc.spec?.ports ?? []).map((p) => `${p.port}/${p.protocol ?? 'TCP'}`).join(', '),
    age: ageOf(svc.metadata?.creationTimestamp)
  }));
}

async function podLogs(
  namespace: string,
  pod: string,
  tailLines: number
): Promise<{ ok: boolean; logs?: string; error?: string }> {
  try {
    const { core } = await makeClients();
    const logs = await core.readNamespacedPodLog({ name: pod, namespace, tailLines });
    return { ok: true, logs };
  } catch (error) {
    const err = error as { response?: { body?: { message?: string } }; message?: string };
    return { ok: false, error: err.response?.body?.message ?? err.message ?? messageOf(error) };
  }
}

async function deletePod(namespace: string, pod: string): Promise<K8sActionResult> {
  try {
    const { core } = await makeClients();
    await core.deleteNamespacedPod({ name: pod, namespace });
    return { ok: true };
  } catch (error) {
    const err = error as { response?: { body?: { message?: string } }; message?: string };
    return { ok: false, error: err.response?.body?.message ?? err.message ?? messageOf(error) };
  }
}

export function registerK8sHandlers(): void {
  ipcMain.handle(IpcChannels.K8S_ENSURE_DRIVER, async () => {
    const res = await ensureK8sDriver();
    // 重新下载后使已缓存的旧驱动模块失效（升级后加载新版本）
    if (res.ok) driverCache = null;
    return res;
  });
  ipcMain.handle(IpcChannels.K8S_DRIVER_READY, () => isDriverInstalled(K8S_DRIVER));
  ipcMain.handle(IpcChannels.K8S_LIST_CONTEXTS, async () => {
    try {
      return await listContexts();
    } catch (error) {
      return { error: safeStr(error instanceof Error ? error.message : error) };
    }
  });
  ipcMain.handle(IpcChannels.K8S_SET_CONTEXT, (_e, name: string) => setContext(name));
  ipcMain.handle(IpcChannels.K8S_CLUSTER_INFO, () => clusterInfo());
  ipcMain.handle(IpcChannels.K8S_LIST_NAMESPACES, () => listNamespaces());
  ipcMain.handle(IpcChannels.K8S_LIST_PODS, (_e, ns: string) => {
    assertResourceName(ns, '命名空间');
    return listPods(ns);
  });
  ipcMain.handle(IpcChannels.K8S_LIST_DEPLOYMENTS, (_e, ns: string) => {
    assertResourceName(ns, '命名空间');
    return listDeployments(ns);
  });
  ipcMain.handle(IpcChannels.K8S_LIST_SERVICES, (_e, ns: string) => {
    assertResourceName(ns, '命名空间');
    return listServices(ns);
  });
  ipcMain.handle(IpcChannels.K8S_POD_LOGS, (_e, ns: string, pod: string, tailLines: number) => {
    assertResourceName(ns, '命名空间');
    assertResourceName(pod, 'Pod 名称');
    return podLogs(ns, pod, clampTailLines(tailLines));
  });
  ipcMain.handle(IpcChannels.K8S_DELETE_POD, (_e, ns: string, pod: string) => {
    assertResourceName(ns, '命名空间');
    assertResourceName(pod, 'Pod 名称');
    return deletePod(ns, pod);
  });
}
