import { useEffect, useState } from 'react';
import { TerminalView } from './TerminalView';
import { SftpPanel } from './SftpPanel';
import { ServerMonitorPanel } from './ServerMonitorPanel';
import {
  loadSshConnection,
  markSshConnected,
  markSshDisconnected,
  subscribeSshReconnected
} from '../store';
import { formatConnAddress } from '@/utils/connectionString';

interface Props {
  connId: string;
}

type SessionStatus = 'connecting' | 'connected' | 'error' | 'disconnected';

/**
 * SSH 会话视图：进入时仅检查主进程连接状态（已连接则复用，不重新握手）；
 * 未连接显示「已断开」，由用户手动点「重新连接」发起连接。
 * 终端 / SFTP 面板切换（CSS 隐藏切换，TerminalView 实例常驻不重建）。
 */
export function SshSessionView({ connId }: Props) {
  const config = loadSshConnection(connId);
  const [status, setStatus] = useState<SessionStatus>('disconnected');
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<'terminal' | 'files' | 'monitor'>('terminal');
  // 重连触发：递增后 effect 重新执行自动连接
  const [retryTick, setRetryTick] = useState(0);
  // 编辑保存后的重连触发：递增后 effect 重新校验连接状态并重启 shell
  const [reconnectTick, setReconnectTick] = useState(0);

  // 编辑连接保存后（主进程重建连接、旧 shell 已静默销毁）：重新校验状态——
  // 已连接 → 重启 shell；未连接 → 显示「已断开」（防「显示已连接但终端假死」）
  useEffect(() => {
    return subscribeSshReconnected((id) => {
      if (id === connId) setReconnectTick((t) => t + 1);
    });
  }, [connId]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const cfg0 = loadSshConnection(connId);
      if (!cfg0) {
        if (!cancelled) {
          setStatus('error');
          setError('连接配置不存在，请先创建 SSH 连接');
        }
        return;
      }
      try {
        // 密码/私钥为 enc: 加密态，主进程建立连接时统一解密（渲染层不接触明文）
        const connected = await window.yolen.isSshConnected(connId);
        if (cancelled) return;
        if (!connected) {
          // 首次进入不自动连接：显示「已断开」，等用户手动点「重新连接」（retryTick>0 表示手动触发）
          if (retryTick === 0) {
            setStatus('disconnected');
            setError(null);
            return;
          }
          const res = await window.yolen.connectSsh(cfg0);
          if (cancelled) return;
          if (!res.ok) {
            setStatus('error');
            setError(res.error ?? '连接失败');
            return;
          }
        }
        markSshConnected(connId);
        setStatus('connected');
        setError(null);
        const shellRes = await window.yolen.startSshShell(connId);
        if (!shellRes.ok && !cancelled) {
          setStatus('error');
          setError(shellRes.error ?? 'shell 会话启动失败');
        }
      } catch (e) {
        if (!cancelled) {
          setStatus('error');
          setError(String(e));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [connId, retryTick, reconnectTick]);

  const handleDisconnect = async () => {
    await window.yolen.disconnectSsh(connId);
    markSshDisconnected(connId);
    setStatus('disconnected');
    setError(null);
  };

  const handleReconnect = () => {
    setError(null);
    setStatus('connecting');
    setRetryTick((t) => t + 1);
  };

  // 断线状态同步：连接被服务端/网络断开（shell close → exit）或 shell 报错时，
  // 更新 UI 为「已断开」并显示重连入口（主进程只删 Map 不主动推送，需渲染层订阅）
  useEffect(() => {
    return window.yolen.onSshEvent((event) => {
      if (event.connId !== connId) return;
      if (event.type === 'exit') {
        // 断线（shell close / 连接关闭）：置为已断开；不清空 error——
        // shell error 通常紧跟 exit，若先收到 error 需保留其错误信息
        markSshDisconnected(connId);
        setStatus('disconnected');
      } else if (event.type === 'error') {
        markSshDisconnected(connId);
        setStatus('disconnected');
        setError(event.data ?? '连接已断开');
      }
    });
  }, [connId]);

  return (
    <div className="ssh-session">
      <header className="ssh-session-header">
        <span className="ssh-session-title">
          {config?.name || 'SSH 会话'}
          {config && (
            <span className="ssh-session-sub">
              {formatConnAddress(config.host, config.port, config.user)}
            </span>
          )}
        </span>
        <span className={`ssh-status-pill ${status}`}>
          {status === 'connected'
            ? '已连接'
            : status === 'connecting'
              ? '连接中…'
              : status === 'error'
                ? '连接失败'
                : '已断开'}
        </span>
        {status === 'connected' && (
          <div className="ssh-tabs" role="tablist">
            <button
              role="tab"
              aria-selected={tab === 'terminal'}
              className={`ssh-tab${tab === 'terminal' ? ' active' : ''}`}
              onClick={() => setTab('terminal')}
            >
              终端
            </button>
            <button
              role="tab"
              aria-selected={tab === 'files'}
              className={`ssh-tab${tab === 'files' ? ' active' : ''}`}
              onClick={() => setTab('files')}
            >
              文件
            </button>
            <button
              role="tab"
              aria-selected={tab === 'monitor'}
              className={`ssh-tab${tab === 'monitor' ? ' active' : ''}`}
              onClick={() => setTab('monitor')}
            >
              监控
            </button>
          </div>
        )}
        <span className="ssh-session-actions">
          {status === 'connected' && (
            <button className="btn-cancel" onClick={() => void handleDisconnect()}>
              断开
            </button>
          )}
          {(status === 'error' || status === 'disconnected') && (
            <button className="btn-save" onClick={handleReconnect}>
              重新连接
            </button>
          )}
        </span>
      </header>

      {error && <div className="db-error">{error}</div>}

      <div className="ssh-body">
        {/* 两个面板常驻，CSS 切换显示；避免 xterm 重建导致终端内容丢失 */}
        <div className={`ssh-pane${tab === 'terminal' ? ' active' : ''}`}>
          <TerminalView connId={connId} />
        </div>
        <div className={`ssh-pane${tab === 'files' ? ' active' : ''}`}>
          <SftpPanel connId={connId} />
        </div>
        <div className={`ssh-pane${tab === 'monitor' ? ' active' : ''}`}>
          {tab === 'monitor' && <ServerMonitorPanel connId={connId} />}
        </div>
      </div>
    </div>
  );
}
