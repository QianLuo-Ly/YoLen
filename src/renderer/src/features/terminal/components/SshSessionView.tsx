import { useEffect, useState } from 'react';
import type { SshReconnectState } from '@shared/types';
import { TerminalView } from './TerminalView';
import { SftpPanel } from './SftpPanel';
import { ServerMonitorPanel } from './ServerMonitorPanel';
import { ForwardPanel } from './ForwardPanel';
import {
  loadSshConnection,
  markSshConnected,
  markSshDisconnected,
  subscribeSshReconnected
} from '../store';
import { formatConnAddress } from '@/utils/connectionString';
import { subscribeSshEvent } from '@/utils/sshEventBus';
import { messageOf } from '@shared/utils';

interface Props {
  connId: string;
}

type SessionStatus = 'connecting' | 'connected' | 'reconnecting' | 'error' | 'disconnected';

/**
 * 解析自动重连事件负载（SshEvent.type='reconnecting' 时 data 为 SshReconnectState 的 JSON 串）。
 * 防御性解析：非法 / 缺失时返回 null，由调用方回退展示原始字符串。
 */
function parseReconnectState(data: string | undefined): SshReconnectState | null {
  if (!data) return null;
  try {
    const parsed = JSON.parse(data) as Partial<SshReconnectState>;
    if (typeof parsed?.attempt === 'number' && typeof parsed?.delayMs === 'number') {
      return { attempt: parsed.attempt, delayMs: parsed.delayMs };
    }
  } catch {
    // 非法 JSON：回退展示原始文本
  }
  return null;
}

/**
 * SSH 会话视图：进入时仅检查主进程连接状态（已连接则复用，不重新握手）；
 * 未连接显示「已断开」，由用户手动点「重新连接」发起连接。
 * 终端 / SFTP 面板切换（CSS 隐藏切换，TerminalView 实例常驻不重建）。
 */
export function SshSessionView({ connId }: Props) {
  const config = loadSshConnection(connId);
  const [status, setStatus] = useState<SessionStatus>('disconnected');
  const [error, setError] = useState<string | null>(null);
  // 自动重连提示（如「第 N 次重连尝试，X 秒后重试」），非空时在状态栏下方展示
  const [reconnectInfo, setReconnectInfo] = useState<string | null>(null);
  const [tab, setTab] = useState<'terminal' | 'files' | 'monitor' | 'forward'>('terminal');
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
            setReconnectInfo(null);
            return;
          }
          const res = await window.yolen.connectSsh(cfg0);
          if (cancelled) return;
          if (!res.ok) {
            setStatus('error');
            // || 而非 ??：主进程返回空文案时也要落到默认提示（空串会渲染成一条没有文字的错误条）
            setError(res.error || '连接失败');
            return;
          }
        }
        markSshConnected(connId);
        setStatus('connected');
        setError(null);
        setReconnectInfo(null);
        const shellRes = await window.yolen.startSshShell(connId);
        if (!shellRes.ok && !cancelled) {
          setStatus('error');
          setError(shellRes.error || 'shell 会话启动失败');
        }
      } catch (e) {
        if (!cancelled) {
          setStatus('error');
          setError(messageOf(e));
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
    setReconnectInfo(null);
  };

  const handleReconnect = () => {
    setError(null);
    setReconnectInfo(null);
    setStatus('connecting');
    setRetryTick((t) => t + 1);
  };

  // 断线状态同步：连接被服务端/网络断开（shell close → exit）或 shell 报错时，
  // 更新 UI 为「已断开」并显示重连入口（主进程只删 Map 不主动推送，需渲染层订阅）；
  // 同时消费主进程的自动重连事件（reconnecting / reconnected / reconnect-failed）
  useEffect(() => {
    return subscribeSshEvent(connId, (event) => {
      if (event.type === 'exit') {
        // 断线（shell close / 连接关闭）：置为已断开；不清空 error——
        // shell error 通常紧跟 exit，若先收到 error 需保留其错误信息
        markSshDisconnected(connId);
        setStatus('disconnected');
      } else if (event.type === 'error') {
        markSshDisconnected(connId);
        setStatus('disconnected');
        setError(event.data ?? '连接已断开');
      } else if (event.type === 'reconnecting') {
        // 自动重连已排期：明确告知「正在自愈」，不谎报已连接
        markSshDisconnected(connId);
        setStatus('reconnecting');
        const state = parseReconnectState(event.data);
        if (state) {
          setReconnectInfo(
            `第 ${state.attempt} 次重连尝试，${Math.max(1, Math.round(state.delayMs / 1000))} 秒后重试`
          );
        } else {
          setReconnectInfo(event.data ?? '正在重连…');
        }
      } else if (event.type === 'reconnected') {
        // SSH 客户端已恢复，但交互 shell / SFTP 通道随旧连接一并失效：
        // 复用 reconnectTick 机制重新校验连接状态并重启 shell（不重复实现连接逻辑）
        setStatus('connected');
        setError(null);
        setReconnectInfo(null);
        setReconnectTick((t) => t + 1);
      } else if (event.type === 'reconnect-failed') {
        // 达到重试上限已放弃：显示失败原因，保留「重新连接」按钮作为手动逃生口
        markSshDisconnected(connId);
        setStatus('disconnected');
        setReconnectInfo(null);
        setError(event.data ?? '自动重连失败，请手动重新连接');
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
              : status === 'reconnecting'
                ? '重连中…'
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
            <button
              role="tab"
              aria-selected={tab === 'forward'}
              className={`ssh-tab${tab === 'forward' ? ' active' : ''}`}
              onClick={() => setTab('forward')}
            >
              转发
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
      {reconnectInfo && <div className="ssh-reconnect-note">{reconnectInfo}</div>}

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
        <div className={`ssh-pane${tab === 'forward' ? ' active' : ''}`}>
          {tab === 'forward' && <ForwardPanel connId={connId} />}
        </div>
      </div>
    </div>
  );
}
