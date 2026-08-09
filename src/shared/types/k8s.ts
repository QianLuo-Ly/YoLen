/** Kubernetes 集群上下文（来自本机 kubeconfig） */
export interface K8sContext {
  name: string;
  cluster: string;
  user: string;
  current: boolean;
}

/** 集群概览信息 */
export interface K8sClusterInfo {
  context: string;
  server: string;
  /** 服务端版本（如 v1.30.0） */
  version: string;
}

/** Pod 摘要 */
export interface K8sPodSummary {
  name: string;
  namespace: string;
  /** 运行阶段（Running/Pending/Succeeded/Failed…） */
  phase: string;
  /** 就绪状态（如 "1/1"） */
  ready: string;
  /** 重启次数 */
  restarts: number;
  /** 运行时长（人类可读，如 "3d2h"） */
  age: string;
  node: string;
}

/** Deployment 摘要 */
export interface K8sDeploymentSummary {
  name: string;
  namespace: string;
  /** 就绪副本（如 "2/3"） */
  ready: string;
  /** 副本数（期望/当前/更新/可用，如 "3/3/3/3"） */
  replicas: string;
  age: string;
}

/** Service 摘要 */
export interface K8sServiceSummary {
  name: string;
  namespace: string;
  type: string;
  clusterIp: string;
  /** 端口描述（如 "80/TCP, 443/TCP"） */
  ports: string;
  age: string;
}

/** 操作结果（删除 Pod 等） */
export interface K8sActionResult {
  ok: boolean;
  error?: string;
}
