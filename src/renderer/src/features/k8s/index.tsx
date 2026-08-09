import type { ModuleMeta } from '@/features/types';
import { K8sIcon } from '@/components/icons';
import { K8sPanel } from './components/K8sPanel';

/**
 * Kubernetes 模块注册（静态单条目，面板内做 context / namespace 选择与资源浏览）。
 * kubeconfig 读取本机默认配置；驱动由用户点击「下载驱动」从维护链接获取。
 */
export const k8sModule: ModuleMeta = {
  key: 'k8s',
  label: 'Kubernetes',
  description: '集群资源可视化浏览（Pod / Deployment / Service / 日志）',
  icon: <K8sIcon />,
  items: [{ id: 'k8s-cluster', name: 'Kubernetes', description: '集群资源浏览' }],
  renderItem: (item) => {
    if (!item) return null;
    return <K8sPanel key="k8s-panel" />;
  },
  contextMenuItems: () => []
};
