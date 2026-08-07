import { useEffect, useState } from 'react';
import { TerminalView } from './TerminalView';
import { SftpPanel } from './SftpPanel';
import { getCurrentSshId, loadSshConnection, resolveSshConfig, setCurrentSshId } from '../store';

interface Props {
  connId: string;
}

type SessionStatus = 'connecting' | 'connected' | 'error' | 'disconnected';

/**
 * SSH 会话视图：自动连接（幂等，已连接直接复用）→ 启动 shell →
 * 终端 / SFTP 面板切换（CSS 隐藏切换，TerminalView 实例常驻不重建）。
 */
export function SshSessionView({ connId }: Props) {
  const config = loadSshConnection(connId);
  const [status, setStatus] = useState<SessionStatus>('connecting');
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<'terminal' | 'files'>('terminal');
  // 重连触发：递增后 effect 重新执行自动连接
  const [retryTick, setRetryTick] = useState(0);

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
        // 重启后密码/私钥为 enc: 加密态，连接前先解密为明文
        const cfg = await resolveSshConfig(cfg0);
        const connected = await window.yolen.isSshConnected(connId);
        if (cancelled) return;
        if (!connected) {
          const res = await window.yolen.connectSsh(cfg);
          if (cancelled) return;
          if (!res.ok) {
            setStatus('error');
            setError(res.error ?? '连接失败');
            return;
          }
        }
        setCurrentSshId(connId);
        setStatus('connected');
        setError(null);
        const shellRes = await window.yolen.startSshShell(connId);
        if (!shellRes.ok && !cancelled) {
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
  }, [connId, retryTick]);

  const handleDisconnect = async () => {
    await window.yolen.disconnectSsh(connId);
    if (getCurrentSshId() === connId) setCurrentSshId(null);
    setStatus('disconnected');
    setError(null);
  };

  const handleReconnect = () => {
    setError(null);
    setStatus('connecting');
    setRetryTick((t) => t + 1);
  };

  return (
    <div className="ssh-session">
      <header className="ssh-session-header">
        <span className="ssh-session-title">
          {config?.name || 'SSH 会话'}
          {config && (
            <span className="ssh-session-sub">{`${config.user}@${config.host}:${config.port}`}</span>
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
      </div>
    </div>
  );
}
