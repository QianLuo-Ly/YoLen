import { useCallback, useEffect, useRef, useState } from 'react';
import type { MqConnectionConfig, MqDestination, MqMessage } from '@shared/types';
import { mqKindMeta } from '@shared/types';
import { detectJsonFormat } from '@shared/utils';
import {
  beginMqDisconnect,
  isMqConnectedLocal,
  markMqConnected,
  markMqDisconnected,
  subscribeMqState
} from '../store';
import { showToast } from '@/utils/toast';
import { copyText } from '@/utils/clipboard';
import { formatDateTime } from '@/utils/format';
import { EmptyState } from '@/components/ui/EmptyState';
import { ConfirmActionModal } from '@/components/ui/ConfirmActionModal';
import { MqBrandIcon } from '@/components/ui/brand/MqBrandIcon';
import { GaugeIcon, GroupIcon, MqIcon } from '@/components/icons';
import { MqDestList } from './MqDestList';
import { MqSendForm } from './MqSendForm';
import { MqBindingsPanel } from './MqBindingsPanel';
import { MqCreateDestModals } from './MqCreateDestModals';
import { MqConsumerGroups } from './MqConsumerGroups';
import { MqMetricsView } from './MqMetricsView';
import { MqMessageBody } from './MqMessageBody';
import { formatMessageBody } from './mqFormat';
import {
  removeMessage,
  shownMessages,
  type MqDisplayMessage,
  type MqMessageBatch
} from './mqMessages';
import { destKey, parseDestKey, resolveDestType } from '../destKey';
import { messageOf } from '@shared/utils';

interface Props {
  connection: MqConnectionConfig;
}

/** 消息展示列表上限（实时消息列表裁剪，防无限 append 的 state 数组） */
const MQ_MESSAGES_MAX = 1000;

/** 消息队列面板：目的地列表 + 消息收发（单页，无多标签） */
export function MqPanel({ connection }: Props) {
  const meta = mqKindMeta(connection.kind);
  // 连接状态取本地连接池镜像（与侧栏状态点同源，多连接可同时在线）。
  // 面板以连接 id 作 key，切换连接即重新挂载，惰性初值足以反映进入时的真实状态。
  const [connected, setConnected] = useState(() => isMqConnectedLocal(connection.id));
  const [connecting, setConnecting] = useState(false);
  const [destinations, setDestinations] = useState<MqDestination[]>([]);
  const [listError, setListError] = useState<string | null>(null);
  const [loadingList, setLoadingList] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  // 消息批次绑定来源目的地：切换目的地后旧消息不参与展示、删除与回显追加
  const [messages, setMessages] = useState<MqMessageBatch>({ key: '', items: [] });
  const [loadingTail, setLoadingTail] = useState(false);
  const [tailError, setTailError] = useState<string | null>(null);
  const [tailCount, setTailCount] = useState('20');
  // 选中目的地变化即清空消息与拉取提示：删除按「当前目的地 + 消息体内容」匹配，
  // 残留上一个目的地的消息会让用户按 A 的内容删掉 B 的消息。渲染期按前值调整状态，
  // 比 effect 里同步 setState 更早生效（同一次渲染即可给出正确的 visibleMessages）。
  const [prevSelected, setPrevSelected] = useState(selected);
  if (prevSelected !== selected) {
    setPrevSelected(selected);
    setMessages({ key: selected ?? '', items: [] });
    setTailError(null);
  }
  const visibleMessages = shownMessages(messages, selected);
  // 消息拉取代际号：快速切换目的地时丢弃过期响应，防旧结果覆盖新结果
  const tailSeqRef = useRef(0);
  // 目的地列表加载代际号：快速刷新/重连时丢弃过期响应（代际守卫）
  const listSeqRef = useRef(0);
  // 发送表单
  const [sendTarget, setSendTarget] = useState('');
  const [sendBody, setSendBody] = useState('');
  const [sendKey, setSendKey] = useState('');
  const [sendHeaders, setSendHeaders] = useState('');
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  // 持久化消息（deliveryMode=2；仅 RabbitMQ 显示勾选，broker 重启后保留）
  const [sendPersist, setSendPersist] = useState(false);
  // RocketMQ 延迟投递秒数（字符串兼容输入框中间态；空/0 = 立即投递）
  const [sendDelay, setSendDelay] = useState('');
  // 当前选中的目的地（复合键 `${type}:${name}`：队列与交换机允许同名，仅用 name 会误判类型）
  const selectedKey = parseDestKey(selected);
  const selectedDest = selectedKey
    ? destinations.find((d) => d.type === selectedKey.type && d.name === selectedKey.name)
    : undefined;
  // 清空队列确认弹窗目标（非 null 时显示）
  const [purgeTarget, setPurgeTarget] = useState<string | null>(null);
  // 队列/交换机生命周期管理（仅 RabbitMQ 支持：创建弹窗 + 删除确认）
  const [createDialog, setCreateDialog] = useState<'queue' | 'exchange' | null>(null);
  // 删除确认目标（队列/交换机，非 null 时显示确认弹窗）
  const [deleteTarget, setDeleteTarget] = useState<{
    type: 'queue' | 'exchange';
    name: string;
  } | null>(null);
  // 视图切换：消息收发 / 消费组（仅 Kafka）/ 监控指标
  const [view, setView] = useState<'messages' | 'consumers' | 'metrics'>('messages');

  // 连接状态以主进程连接池镜像为准：面板自己的「连接/断开」与外部断开（侧栏右键断开、
  // 另一个窗口断开、服务端掉线）都收敛到同一处刷新，避免侧栏已显示离线、面板仍停在
  // 「已连接」并允许发送（实际请求必然报「连接未建立」）
  useEffect(() => {
    /** 回到未连接态；message 为 null 表示主动断开（不提示错误） */
    const applyDisconnected = (message: string | null): void => {
      setConnected(false);
      setConnecting(false);
      setDestinations([]);
      setMessages({ key: '', items: [] });
      setSelected(null);
      setView('messages');
      setListError(message);
    };
    // 掉线的 UI 收尾统一交给下面的连接池订阅：markMqDisconnected 自己就会派发状态事件，
    // 两处都写文案会互相覆盖（closed 的具体文案被通用文案顶掉）
    const unsubEvent = window.yolen.onMqEvent((event) => {
      if (event?.type !== 'closed' || event.connectionId !== connection.id) return;
      markMqDisconnected(connection.id);
    });
    // 连接池镜像变化（含面板之外的断开路径）：只要不在池里就同步回未连接态。
    // 「是否用户主动断开」由 store 的意图标记随事件下发——不能在面板里用 ref 判断：
    // 侧栏右键断开走的是另一条调用栈，面板的 ref 拿不到那个意图
    const unsubState = subscribeMqState((change) => {
      if (change.id !== connection.id) return;
      if (isMqConnectedLocal(connection.id)) {
        setConnected(true);
        return;
      }
      applyDisconnected(
        change.intentional ? null : '连接已断开（服务端关闭或心跳超时），请重新连接'
      );
    });
    return () => {
      unsubEvent();
      unsubState();
    };
  }, [connection.id]);

  const loadDestinations = useCallback(async () => {
    const seq = ++listSeqRef.current;
    setLoadingList(true);
    setListError(null);
    try {
      const res = await window.yolen.listMqDestinations(connection.id);
      if (seq !== listSeqRef.current) return; // 已有更新的加载，丢弃过期响应
      setDestinations(res.destinations);
      if (res.error) setListError(res.error);
    } catch (e) {
      if (seq !== listSeqRef.current) return;
      setListError(messageOf(e));
    } finally {
      if (seq === listSeqRef.current) setLoadingList(false);
    }
  }, [connection.id]);

  // 连接建立后加载目的地列表（异步包装，避免 effect 内同步 setState 触发级联渲染）
  useEffect(() => {
    if (connected) {
      void (async () => {
        await Promise.resolve();
        await loadDestinations();
      })();
    }
  }, [connected, loadDestinations]);

  /** 拉取最近 N 条消息 */
  const handleTail = async (destination: string, type?: string) => {
    const seq = ++tailSeqRef.current;
    // 复合键：type 由调用方传入（队列/主题/交换机），避免队列与交换机同名时反查列表误判
    const key = destKey({ type: type ?? 'queue', name: destination });
    setSelected(key);
    setSendTarget(destination);
    setLoadingTail(true);
    setTailError(null);
    setSendError(null); // 拉取后旧的发送错误提示失效，一并清除
    try {
      const count = Math.max(1, Math.min(200, Number(tailCount) || 20));
      // destType 传给主进程（ActiveMQ 用它区分 topic（MULTICAST）与队列的 STOMP destination）
      const res = await window.yolen.tailMq(
        connection.id,
        destination,
        count,
        type === 'queue' || type === 'topic' ? type : undefined
      );
      if (seq !== tailSeqRef.current) return; // 已有更新的拉取，丢弃过期响应
      if (res.ok) {
        setMessages({ key, items: res.messages });
        if (res.truncated) {
          setTailError('消息体已达上限，结果已截断；可减小拉取条数或分批查看');
        } else if (res.messages.length === 0) {
          // RabbitMQ 为立即拉取（basic.get），不会等待新消息；Kafka/ActiveMQ 为订阅等待（最多 3s）。
          // ActiveMQ 主题（MULTICAST）消息广播后即被消费、不保留：投递后再次拉取必然为空，
          // 明确提示避免误解为 bug（如需消息保留请使用 ANYCAST 队列）。
          if (connection.kind === 'activemq' && type === 'topic') {
            setTailError(
              '主题（MULTICAST）消息广播后即被消费，无法重复拉取；如需消息保留请使用队列（ANYCAST）'
            );
          } else {
            setTailError(
              connection.kind === 'rabbitmq' ? '暂无消息' : '暂无消息（等待新消息，最多 3s）'
            );
          }
        }
      } else {
        setTailError(res.error ?? '拉取失败');
      }
    } catch (e) {
      if (seq !== tailSeqRef.current) return;
      setTailError(messageOf(e));
    } finally {
      if (seq === tailSeqRef.current) setLoadingTail(false);
    }
  };

  /** 发送消息 */
  const handlePublish = async () => {
    const dest = sendTarget.trim() || selectedDest?.name || '';
    if (!dest) {
      setSendError('请先选择或输入目标队列/主题');
      return;
    }
    if (!sendBody) {
      setSendError('请输入消息内容');
      return;
    }
    // headers 简化为 "k=v,k2=v2" 逗号分隔
    const headers: Record<string, string> = {};
    for (const part of sendHeaders.split(',')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const idx = trimmed.indexOf('=');
      if (idx > 0) headers[trimmed.slice(0, idx).trim()] = trimmed.slice(idx + 1).trim();
      else headers[trimmed] = '';
    }
    setSending(true);
    setSendError(null);
    setTailError(null); // 发送后旧的拉取提示（如“暂无消息”）失效，一并清除
    try {
      // 目标类型按复合键/选中态解析，禁止按 name 反查（队列与交换机允许同名）。
      // 同名歧义时交给主进程按默认队列处理；amq.* 内置交换机由前缀约定识别
      const destType = resolveDestType(destinations, dest, selected);
      const res = await window.yolen.publishMq(
        connection.id,
        dest,
        sendBody,
        Object.keys(headers).length > 0 ? headers : undefined,
        sendKey.trim() || undefined,
        destType,
        sendPersist,
        // 延迟投递：秒 → 毫秒（非法值/0 = 立即投递；主进程再钳 1~3 天）
        Number(sendDelay) > 0 ? Math.round(Number(sendDelay) * 1000) : undefined
      );
      if (res.ok) {
        showToast(`已发送到 ${dest}`);
        setSendBody('');
        setSendKey('');
        setSendDelay('');
        // 仅当发送目标就是当前查看的队列/主题时才本地回显；否则（发送到其他队列/交换机）
        // 回显会混入当前列表造成误导，只 toast 提示即可
        const echoTarget =
          selectedKey && selectedKey.type !== 'exchange' && selectedKey.name === dest
            ? selectedKey
            : null;
        if (echoTarget) {
          const fmt = detectJsonFormat(sendBody);
          const key = destKey(echoTarget);
          const echo: MqDisplayMessage = {
            body: sendBody,
            format: fmt,
            key: sendKey.trim() || undefined,
            headers: Object.keys(headers).length > 0 ? headers : undefined,
            timestamp: Date.now(),
            // 本地回显没有 broker id，按内容删除会误删真实消息，故禁止删除入口
            echo: true
          };
          setMessages((prev) => {
            if (prev.key !== key) return prev;
            // 回显追加裁剪到上限（列表设上限，防止持续发送不拉取时无限增长）
            return { key, items: [...prev.items, echo].slice(-MQ_MESSAGES_MAX) };
          });
        }
      } else {
        setSendError(res.error ?? '发送失败');
      }
    } catch (e) {
      setSendError(messageOf(e));
    } finally {
      setSending(false);
    }
  };

  /** 清空队列消息（purge；确认后执行，成功后清空消息区并刷新计数） */
  const handlePurge = async (): Promise<void> => {
    const target = purgeTarget;
    if (!target) return;
    const res = await window.yolen.purgeMq(connection.id, target);
    if (!res.ok) throw new Error(res.error ?? '清空失败');
    setMessages((prev) => ({ ...prev, items: [] }));
    setTailError(null);
    setPurgeTarget(null);
    showToast(`已清空 ${target}`);
    void loadDestinations();
  };

  /** 删除单条消息（内容匹配：主进程滚动遍历队列删除第一条匹配项） */
  const handleDeleteMessage = async (msg: MqDisplayMessage): Promise<void> => {
    // 仅队列可删消息；回显没有 broker id，按内容删会误删真实消息
    if (!selectedKey || selectedKey.type === 'exchange' || msg.echo) return;
    const key = destKey(selectedKey);
    try {
      const res = await window.yolen.deleteMqMessage(connection.id, selectedKey.name, msg.body);
      if (res.ok && res.deleted) {
        // 按对象引用移除：连续删除时列表已收缩，陈旧下标会指向别的消息
        setMessages((prev) =>
          prev.key === key ? { ...prev, items: removeMessage(prev.items, msg) } : prev
        );
        showToast('已删除该消息');
        void loadDestinations(); // 刷新消息计数
      } else if (res.ok) {
        // 未找到匹配（消息已被消费/已不在队列）：从展示区移除并提示
        setMessages((prev) =>
          prev.key === key ? { ...prev, items: removeMessage(prev.items, msg) } : prev
        );
        setTailError('队列中未找到匹配的消息（可能已被消费），已从列表移除');
      } else {
        setTailError(res.error ?? '删除失败');
      }
    } catch (e) {
      setTailError(messageOf(e));
    }
  };

  /** 复制消息体（JSON 消息复制格式化后的内容，便于粘贴到其他工具） */
  const handleCopyMessage = async (msg: MqMessage): Promise<void> => {
    const { content: text } = formatMessageBody(msg.body, msg.format);
    if (await copyText(text)) showToast('已复制消息内容');
    else setTailError('复制失败：剪贴板不可用');
  };

  /** 选中交换机（自动填入发送目标；绑定关系由 MqBindingsPanel 自行加载） */
  const selectExchange = useCallback((exchange: string) => {
    setSelected(destKey({ type: 'exchange', name: exchange }));
    setSendTarget(exchange);
    setTailError(null);
    setSendError(null);
  }, []);

  /** 从发送区下拉选择目的地：复合键解析出类型与名称后选中（不触发拉取，避免打断查看） */
  const handlePickDest = useCallback((key: string) => {
    const dest = parseDestKey(key);
    if (!dest) return;
    setSendTarget(dest.name);
    setSelected(key);
  }, []);

  /** 删除队列/交换机（确认后执行，成功后刷新列表并清除选中态） */
  const handleDeleteDest = async (): Promise<void> => {
    const target = deleteTarget;
    if (!target) return;
    const res =
      target.type === 'queue'
        ? await window.yolen.deleteMqQueue(connection.id, target.name)
        : await window.yolen.deleteMqExchange(connection.id, target.name);
    if (!res.ok) throw new Error(res.error ?? '删除失败');
    // 删除的是当前选中的目的地（复合键比较，区分同名队列/交换机）：清除选中态与相关展示
    if (selected === destKey(target)) {
      setSelected(null);
      setMessages({ key: '', items: [] });
    }
    setDeleteTarget(null);
    showToast(
      `已删除${
        connection.kind === 'kafka' ? '主题' : target.type === 'queue' ? '队列' : '交换机'
      } ${target.name}`
    );
    void loadDestinations();
  };

  const handleDisconnect = async () => {
    // 先登记主动断开意图（同步）：主进程的池变化广播可能早于 disconnectMq 的 reply
    beginMqDisconnect(connection.id);
    try {
      await window.yolen.disconnectMq(connection.id);
    } finally {
      // 连接已不成立，无论 IPC 是否报错都回到未连接态（避免残留「已连接」假象）
      setConnected(false);
      setDestinations([]);
      setMessages({ key: '', items: [] });
      setView('messages');
      markMqDisconnected(connection.id);
    }
  };

  /** 手动连接（首次进入 / 断线重连共用：不自动连接，由用户点击触发） */
  const handleConnect = async () => {
    setConnecting(true);
    setListError(null);
    try {
      const res = await window.yolen.connectMq(connection);
      if (res.ok) {
        setConnected(true);
        markMqConnected(connection.id);
        // 目的地列表由 useEffect([connected]) 统一加载，这里不再重复请求（此前多发一次）
      } else {
        setListError(`连接失败：${res.error ?? '未知错误'}`);
      }
    } catch (error) {
      // IPC 层异常（超时 / 校验拒绝等）：显示文案，按钮复位可重试
      setListError(`连接失败：${error instanceof Error ? error.message : '未知错误'}`);
    } finally {
      setConnecting(false);
    }
  };

  return (
    <div className="mq-panel">
      {/* 头部：连接信息 + 操作 */}
      <div className="mq-header">
        <div className="mq-title">
          <MqBrandIcon kind={connection.kind} size={22} />
          <span className="mq-kind">{meta.label}</span>
          <span className="mq-conn">
            {connection.name}（{connection.host}:{connection.port}）
          </span>
          <span className={`sidebar-status ${connected ? 'online' : 'offline'}`} />
          {connected ? '已连接' : '未连接'}
        </div>
        <div className="mq-header-actions">
          {!connected && !connecting && (
            <button className="btn-send" onClick={() => void handleConnect()}>
              连接
            </button>
          )}
          <button className="btn-cancel" onClick={() => void handleDisconnect()}>
            断开连接
          </button>
        </div>
      </div>

      {connecting && <div className="db-error info">正在连接 {connection.name}…</div>}
      {listError && <div className="db-error">{listError}</div>}

      {/* 视图切换：消息收发 / 消费组（仅 Kafka）/ 监控指标（各类型按能力降级） */}
      {connected && (
        <div className="mq-view-switch">
          <button
            className={view === 'messages' ? 'active' : ''}
            onClick={() => setView('messages')}
          >
            <MqIcon size={14} />
            消息
          </button>
          {connection.kind === 'kafka' && (
            <button
              className={view === 'consumers' ? 'active' : ''}
              onClick={() => setView('consumers')}
            >
              <GroupIcon size={14} />
              消费组
            </button>
          )}
          <button className={view === 'metrics' ? 'active' : ''} onClick={() => setView('metrics')}>
            <GaugeIcon size={14} />
            监控
          </button>
        </div>
      )}

      {/* 资源操作工具栏（与数据库表数据视图同风格：透明图标按钮 + hover 提示） */}
      {connected && view === 'messages' && (
        <MqDestList
          destinations={destinations}
          loadingList={loadingList}
          // 新建/删除目的地：RabbitMQ / ActiveMQ 为队列，Kafka 为主题（topic）；交换机管理仅 RabbitMQ
          canCreateQueue={
            connection.kind === 'rabbitmq' ||
            connection.kind === 'activemq' ||
            connection.kind === 'kafka'
          }
          canDeleteQueue={
            connection.kind === 'rabbitmq' ||
            connection.kind === 'activemq' ||
            connection.kind === 'kafka'
          }
          canManageExchange={connection.kind === 'rabbitmq'}
          selectedKey={selected}
          onRefresh={() => void loadDestinations()}
          onCreateQueue={() => setCreateDialog('queue')}
          onCreateExchange={() => setCreateDialog('exchange')}
          onSelectExchange={selectExchange}
          onTail={(name, type) => void handleTail(name, type)}
          onDelete={setDeleteTarget}
        />
      )}

      {/* 消费组视图（仅 Kafka） */}
      {connected && view === 'consumers' && connection.kind === 'kafka' && (
        <MqConsumerGroups connectionId={connection.id} />
      )}

      {/* 监控指标视图（各类型按 broker 能力降级，说明见 note） */}
      {connected && view === 'metrics' && <MqMetricsView connectionId={connection.id} />}

      {/* 消息区 */}
      {connected && view === 'messages' && (
        <div className="mq-body">
          <div className="mq-toolbar">
            <input
              className="text-input mq-tail-input"
              value={tailCount}
              inputMode="numeric"
              title="拉取条数"
              onChange={(e) => setTailCount(e.target.value)}
            />
            <button
              className="btn-send"
              disabled={loadingTail || !selected || selectedDest?.type === 'exchange'}
              title={
                selectedDest?.type === 'exchange'
                  ? '交换机不能拉取消息，请选择队列'
                  : '拉取消息（查看，消息保留在队列中，不会消费）'
              }
              onClick={() => selectedDest && void handleTail(selectedDest.name, selectedDest.type)}
            >
              {loadingTail ? '拉取中…' : '拉取消息'}
            </button>
            {/* 清空队列：仅 RabbitMQ / ActiveMQ 支持（Kafka 无此概念） */}
            {(connection.kind === 'rabbitmq' || connection.kind === 'activemq') && (
              <button
                className="btn-danger"
                disabled={!selected || selectedDest?.type === 'exchange' || loadingTail}
                title={
                  selectedDest?.type === 'exchange'
                    ? '交换机不能清空'
                    : '清空队列中的全部消息（不可恢复）'
                }
                onClick={() => selectedDest && setPurgeTarget(selectedDest.name)}
              >
                清空队列
              </button>
            )}
            {selectedDest && <span className="mq-selected-dest">当前：{selectedDest.name}</span>}
          </div>
          {tailError && <div className="db-error">{tailError}</div>}

          {/* 队列死信提示：选中队列且配置了 x-dead-letter-exchange 时展示死信去向 */}
          {selectedDest?.type === 'queue' && selectedDest.dlq && (
            <div className="mq-dlq-hint">
              <span>
                该队列配置了死信：消息被拒绝/过期后转发到交换机 <code>{selectedDest.dlq}</code>
                {selectedDest.dlqRoutingKey ? `（路由键 ${selectedDest.dlqRoutingKey}）` : ''}
              </span>
              <button className="btn-send" onClick={() => selectExchange(selectedDest.dlq!)}>
                查看死信队列
              </button>
            </div>
          )}

          {/* 死信队列提示：选中队列是死信落点（绑定到某死信交换机接收死信）时展示来源 */}
          {selectedDest?.type === 'queue' &&
            selectedDest.dlqFrom &&
            selectedDest.dlqFrom.length > 0 && (
              <div className="mq-dlq-target-hint">
                <span>
                  该队列是死信队列：接收来自交换机 <code>{selectedDest.dlqFrom.join('、')}</code>{' '}
                  转发的死信
                </span>
                <button
                  className="btn-send"
                  onClick={() => selectExchange(selectedDest.dlqFrom![0])}
                >
                  查看来源交换机
                </button>
              </div>
            )}

          {/* 交换机绑定面板：选中交换机时展示路由关系，可绑定/解除队列 */}
          {selectedDest?.type === 'exchange' && (
            <MqBindingsPanel
              connectionId={connection.id}
              exchange={selectedDest}
              queues={destinations.filter((d) => d.type === 'queue')}
            />
          )}
          <div className="mq-msgs">
            {visibleMessages.length === 0 && !loadingTail ? (
              <EmptyState variant="hint" title="选择一个队列/主题后点击「拉取消息」查看最近数据" />
            ) : (
              visibleMessages.map((m, i) => {
                // key 优先用 broker 侧消息 id（RabbitMQ messageId / Kafka partition:offset），
                // 无 id（ActiveMQ）时回退 timestamp + index 兜底：内容可重复，index 仅保证同列表内不撞 key
                const msgKey = m.id ?? `${m.timestamp ?? 't'}-${i}`;
                return (
                  <div key={msgKey} className="mq-msg">
                    <div className="mq-msg-meta">
                      {m.timestamp && <span>{formatDateTime(m.timestamp)}</span>}
                      {m.echo && <span className="mq-msg-key">本地回显（未从 broker 读取）</span>}
                      {m.key && <span className="mq-msg-key">key: {m.key}</span>}
                      {m.headers && Object.keys(m.headers).length > 0 && (
                        <span className="mq-msg-headers">
                          {Object.entries(m.headers)
                            .map(([k, v]) => `${k}: ${v}`)
                            .join(' · ')}
                        </span>
                      )}
                    </div>
                    <MqMessageBody body={m.body} format={m.format} />
                    <button
                      className="mq-msg-copy"
                      title="复制消息内容"
                      onClick={() => void handleCopyMessage(m)}
                    >
                      复制
                    </button>
                    {/* 删除单条消息：内容匹配删除仅 RabbitMQ 支持（ActiveMQ/Kafka 消息无位置 ID）；
                        本地回显无 broker id，禁止删除以免按内容删掉真实消息 */}
                    {connection.kind === 'rabbitmq' && !m.echo && (
                      <button
                        className="mq-msg-del"
                        title="删除这条消息（从队列中移除）"
                        onClick={() => void handleDeleteMessage(m)}
                      >
                        ×
                      </button>
                    )}
                  </div>
                );
              })
            )}
          </div>

          {/* 发送区 */}
          <MqSendForm
            isExchange={selectedDest?.type === 'exchange'}
            isRabbit={connection.kind === 'rabbitmq'}
            isRocket={connection.kind === 'rocketmq'}
            destinations={destinations}
            onPickDest={handlePickDest}
            sendTarget={sendTarget}
            sendKey={sendKey}
            sendBody={sendBody}
            sendHeaders={sendHeaders}
            sendPersist={sendPersist}
            sendDelay={sendDelay}
            sending={sending}
            sendError={sendError}
            onTargetChange={setSendTarget}
            onKeyChange={setSendKey}
            onBodyChange={setSendBody}
            onHeadersChange={setSendHeaders}
            onPersistChange={setSendPersist}
            onDelayChange={setSendDelay}
            onPublish={() => void handlePublish()}
          />
        </div>
      )}

      {purgeTarget && (
        <ConfirmActionModal
          title="清空队列"
          message={
            <>
              确定清空队列 <code>{purgeTarget}</code> 吗？队列中的全部消息将被删除且不可恢复。
            </>
          }
          confirmLabel="确认清空"
          onConfirm={() => handlePurge()}
          onClose={() => setPurgeTarget(null)}
        />
      )}

      {/* 队列/交换机创建弹窗（RabbitMQ 完整表单；ActiveMQ 简化仅队列名；创建成功后刷新目的地列表） */}
      <MqCreateDestModals
        connectionId={connection.id}
        kind={connection.kind}
        dialog={createDialog}
        onClose={() => setCreateDialog(null)}
        onCreated={() => void loadDestinations()}
      />

      {/* 删除队列/主题/交换机确认弹窗（不可恢复） */}
      {deleteTarget && (
        <ConfirmActionModal
          title={`删除${
            connection.kind === 'kafka' ? '主题' : deleteTarget.type === 'queue' ? '队列' : '交换机'
          }`}
          message={
            <>
              确定删除
              {connection.kind === 'kafka'
                ? '主题'
                : deleteTarget.type === 'queue'
                  ? '队列'
                  : '交换机'}{' '}
              <code>{deleteTarget.name}</code> 吗？该操作不可恢复
              {connection.kind === 'kafka'
                ? '，主题中的全部消息将丢失'
                : deleteTarget.type === 'queue'
                  ? '，队列中的全部消息将丢失'
                  : '，队列绑定将一并移除'}
              。
            </>
          }
          confirmLabel="确认删除"
          onConfirm={() => handleDeleteDest()}
          onClose={() => setDeleteTarget(null)}
        />
      )}
    </div>
  );
}
