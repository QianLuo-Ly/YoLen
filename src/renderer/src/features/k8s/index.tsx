import { lazy } from 'react';
import type { ModuleMeta } from '@/features/types';
import { K8sIcon } from '@/components/icons';
import { ViewSuspense } from '@/components/ui/ViewSuspense';

// 重组件懒加载：集群面板仅在进入模块时下载代码
const K8sPanel = lazy(() => import('./components/K8sPanel').then((m) => ({ default: m.K8sPanel })));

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
    return (
      <ViewSuspense>
        <K8sPanel key="k8s-panel" />
      </ViewSuspense>
    );
  },
  contextMenuItems: () => []
};
