import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  MqBinding,
  MqConnectionConfig,
  MqDestination,
  MqExchangeType,
  MqMessage
} from '@shared/types';
import { mqKindMeta } from '@shared/types';
import { setCurrentConnectionId, getCurrentConnectionId } from '../store';
import { showToast } from '@/utils/toast';
import { ExchangeIcon, QueueIcon, RefreshIcon, SendIcon } from '@/components/icons';
import { Toolbar, ToolbarButton, ToolbarGroup } from '@/components/ui/Toolbar';
import { formatDateTime } from '@/utils/format';
import { EmptyState } from '@/components/ui/EmptyState';
import { ConfirmActionModal } from '@/components/ui/ConfirmActionModal';
import { FormModal } from '@/components/ui/FormModal';
import { FormField } from '@/components/ui/FormField';
import { MqBrandIcon } from './MqBrandIcon';

interface Props {
  connection: MqConnectionConfig;
}

/** 消息体展示格式化：JSON 格式化或原文本（计算与 JSX 分离，避免 try 内构造 JSX） */
function formatMessageBody(body: string, format?: 'json' | 'text'): string {
  if (format === 'json') {
    try {
      return JSON.stringify(JSON.parse(body), null, 2);
    } catch {
      // JSON 解析失败回退文本
    }
  }
  return body;
}

/** 消息体渲染：JSON 格式化或纯文本 */
function MessageBody({ body, format }: { body: string; format?: 'json' | 'text' }) {
  let content = body;
  let isJson = false;
  if (format === 'json') {
    try {
      content = JSON.stringify(JSON.parse(body), null, 2);
      isJson = true;
    } catch {
      // JSON 解析失败回退文本
    }
  }
  return <pre className={`mq-msg-body${isJson ? ' mq-msg-json' : ''}`}>{content}</pre>;
}

/** 消息队列面板：目的地列表 + 消息收发（单页，无多标签） */
export function MqPanel({ connection }: Props) {
  const meta = mqKindMeta(connection.kind);
  const [connected, setConnected] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [destinations, setDestinations] = useState<MqDestination[]>([]);
  const [listError, setListError] = useState<string | null>(null);
  const [loadingList, setLoadingList] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [messages, setMessages] = useState<MqMessage[]>([]);
  const [loadingTail, setLoadingTail] = useState(false);
  const [tailError, setTailError] = useState<string | null>(null);
  const [tailCount, setTailCount] = useState('20');
  // 消息拉取代际号：快速切换目的地时丢弃过期响应，防旧结果覆盖新结果
  const tailSeqRef = useRef(0);
  // 发送表单
  const [sendTarget, setSendTarget] = useState('');
  const [sendBody, setSendBody] = useState('');
  const [sendKey, setSendKey] = useState('');
  const [sendHeaders, setSendHeaders] = useState('');
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  // 持久化消息（deliveryMode=2；仅 RabbitMQ 显示勾选，broker 重启后保留）
  const [sendPersist, setSendPersist] = useState(false);
  // 当前选中的目的地（复合键 `${type}:${name}`：队列与交换机允许同名，仅用 name 会误判类型）
  const selectedDest = destinations.find((d) => `${d.type}:${d.name}` === selected);
  /** 复合键辅助：目的地类型 + 名称 */
  const destKey = (d: { type: string; name: string }): string => `${d.type}:${d.name}`;
  // 分组展示：队列/主题（消息落点）与交换机（路由节点）语义不同，分开更清晰
  const queueDests = destinations.filter((d) => d.type !== 'exchange');
  const exchangeDests = destinations.filter((d) => d.type === 'exchange');
  // 清空队列确认弹窗目标（非 null 时显示）
  const [purgeTarget, setPurgeTarget] = useState<string | null>(null);
  // 交换机绑定管理（选中交换机时展示）
  const [bindings, setBindings] = useState<MqBinding[]>([]);
  const [bindError, setBindError] = useState<string | null>(null);
  const [showBindModal, setShowBindModal] = useState(false);
  const [bindQueueName, setBindQueueName] = useState('');
  const [bindRoutingKey, setBindRoutingKey] = useState('');
  const [binding, setBinding] = useState(false);
  // 队列/交换机生命周期管理（仅 RabbitMQ 支持：创建弹窗 + 删除确认）
  const [showCreateQueue, setShowCreateQueue] = useState(false);
  const [showCreateExchange, setShowCreateExchange] = useState(false);
  const [newQueueName, setNewQueueName] = useState('');
  const [newQueueDurable, setNewQueueDurable] = useState(false);
  const [newQueueArgs, setNewQueueArgs] = useState('');
  const [newExchangeName, setNewExchangeName] = useState('');
  const [newExchangeType, setNewExchangeType] = useState<MqExchangeType>('direct');
  const [newExchangeDurable, setNewExchangeDurable] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  // 删除确认目标（队列/交换机，非 null 时显示确认弹窗）
  const [deleteTarget, setDeleteTarget] = useState<{
    type: 'queue' | 'exchange';
    name: string;
  } | null>(null);

  /** 自动连接（进入面板时；已连接则跳过）。依赖用 connection.id 而非整个对象，避免父级每次渲染新建引用导致 effect 重跑/重复连接 */
  useEffect(() => {
    let cancelled = false;
    // cancelled 标志：StrictMode 下 effect 执行两次时，第一次的异步结果会被丢弃，不会重复 connectMq
    void window.yolen.isMqConnected(connection.id).then(async (is) => {
      if (cancelled) return;
      if (is) {
        setConnected(true);
        return;
      }
      setConnecting(true);
      const res = await window.yolen.connectMq(connection);
      if (cancelled) return;
      setConnecting(false);
      if (res.ok) {
        setConnected(true);
        setCurrentConnectionId(connection.id);
      } else {
        setListError(`连接失败：${res.error ?? '未知错误'}`);
      }
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 仅依赖 id：connection 对象仅首次进入面板时读取
  }, [connection.id]);

  // 订阅主进程断线推送：服务端关闭/心跳超时后连接已死，同步刷新 UI（此前“假活”导致发送无反应）
  useEffect(() => {
    const unsub = window.yolen.onMqEvent((event) => {
      if (event?.type === 'closed' && event.connectionId === connection.id) {
        setConnected(false);
        setConnecting(false);
        setDestinations([]);
        setSelected(null);
        setListError('连接已断开（服务端关闭/心跳超时），请重新连接');
        if (getCurrentConnectionId() === connection.id) setCurrentConnectionId(null);
      }
    });
    return unsub;
  }, [connection.id]);

  const loadDestinations = useCallback(async () => {
    setLoadingList(true);
    setListError(null);
    try {
      const res = await window.yolen.listMqDestinations(connection.id);
      setDestinations(res.destinations);
      if (res.error) setListError(res.error);
    } catch (e) {
      setListError(String(e));
    } finally {
      setLoadingList(false);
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
    // 复合键：type 由调用方传入（队列/主题），避免队列与交换机同名时反查列表误判
    setSelected(`${type && type !== 'exchange' ? type : 'queue'}:${destination}`);
    setSendTarget(destination);
    setLoadingTail(true);
    setTailError(null);
    setSendError(null); // 拉取后旧的发送错误提示失效，一并清除
    try {
      const count = Math.max(1, Math.min(200, Number(tailCount) || 20));
      const res = await window.yolen.tailMq(connection.id, destination, count);
      if (seq !== tailSeqRef.current) return; // 已有更新的拉取，丢弃过期响应
      if (res.ok) {
        setMessages(res.messages);
        if (res.messages.length === 0) {
          // RabbitMQ 为立即拉取（basic.get），不会等待新消息；Kafka/ActiveMQ 为订阅等待（最多 8s）
          setTailError(
            connection.kind === 'rabbitmq' ? '暂无消息' : '暂无消息（等待新消息，最多 8s）'
          );
        }
      } else {
        setTailError(res.error ?? '拉取失败');
      }
    } catch (e) {
      if (seq !== tailSeqRef.current) return;
      setTailError(String(e));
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
      // 目标类型：从已加载的 destination 列表推断（RabbitMQ 区分交换机/队列）；
      // 手动输入 amq.* 保留前缀时按交换机处理（内置交换机，声明为队列会 403 断连）
      const destMeta = destinations.find((d) => d.name === dest);
      const destType =
        destMeta && destMeta.type !== 'topic'
          ? destMeta.type
          : dest.startsWith('amq.')
            ? 'exchange'
            : undefined;
      const res = await window.yolen.publishMq(
        connection.id,
        dest,
        sendBody,
        Object.keys(headers).length > 0 ? headers : undefined,
        sendKey.trim() || undefined,
        destType,
        sendPersist
      );
      if (res.ok) {
        showToast(`已发送到 ${dest}`);
        setSendBody('');
        setSendKey('');
        // 仅当发送目标就是当前查看的队列/主题时才本地回显；否则（发送到其他队列/交换机）
        // 回显会混入当前列表造成误导，只 toast 提示即可
        const echoTarget =
          selectedDest && selectedDest.type !== 'exchange' && selectedDest.name === dest;
        if (echoTarget) {
          const trimmed = sendBody.trim();
          const fmt = trimmed.startsWith('{') || trimmed.startsWith('[') ? 'json' : 'text';
          setMessages((prev) => [
            ...prev,
            {
              body: sendBody,
              format: fmt,
              key: sendKey.trim() || undefined,
              headers: Object.keys(headers).length > 0 ? headers : undefined,
              timestamp: Date.now()
            }
          ]);
        }
      } else {
        setSendError(res.error ?? '发送失败');
      }
    } catch (e) {
      setSendError(String(e));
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
    setMessages([]);
    setTailError(null);
    setPurgeTarget(null);
    showToast(`已清空 ${target}`);
    void loadDestinations();
  };

  /** 删除单条消息（内容匹配：主进程滚动遍历队列删除第一条匹配项） */
  const handleDeleteMessage = async (index: number, msg: MqMessage): Promise<void> => {
    // 仅队列可删消息（交换机无消息实体）；selectedDest 按复合键取，避免同名交换机误判
    if (!selectedDest || selectedDest.type === 'exchange') return;
    try {
      const res = await window.yolen.deleteMqMessage(connection.id, selectedDest.name, msg.body);
      if (res.ok && res.deleted) {
        setMessages((prev) => prev.filter((_, i) => i !== index));
        showToast('已删除该消息');
        void loadDestinations(); // 刷新消息计数
      } else if (res.ok) {
        // 未找到匹配（消息已被消费/已不在队列）：从展示区移除并提示
        setMessages((prev) => prev.filter((_, i) => i !== index));
        setTailError('队列中未找到匹配的消息（可能已被消费），已从列表移除');
      } else {
        setTailError(res.error ?? '删除失败');
      }
    } catch (e) {
      setTailError(String(e));
    }
  };

  /** 复制消息体（JSON 消息复制格式化后的内容，便于粘贴到其他工具） */
  const handleCopyMessage = async (msg: MqMessage): Promise<void> => {
    const text = formatMessageBody(msg.body, msg.format);
    try {
      await navigator.clipboard.writeText(text);
      showToast('已复制消息内容');
    } catch {
      setTailError('复制失败：剪贴板不可用');
    }
  };

  /** 加载选中交换机的绑定列表 */
  const loadBindings = useCallback(
    async (exchange: string) => {
      setBindError(null);
      try {
        const res = await window.yolen.listMqBindings(connection.id, exchange);
        if (res.ok && res.bindings) setBindings(res.bindings);
        else setBindError(res.error ?? '读取绑定失败');
      } catch (e) {
        setBindError(String(e));
      }
    },
    [connection.id]
  );

  /** 选中交换机（自动填入发送目标 + 加载绑定关系） */
  const selectExchange = useCallback(
    (exchange: string) => {
      setSelected(`exchange:${exchange}`);
      setSendTarget(exchange);
      setTailError(null);
      setSendError(null);
      void loadBindings(exchange);
    },
    [loadBindings]
  );

  /** 执行绑定（表单弹窗确认） */
  const handleBind = async (): Promise<void> => {
    if (!selectedDest || !bindQueueName) return;
    setBinding(true);
    setBindError(null);
    try {
      const key = bindRoutingKey.trim() || bindQueueName; // 路由键缺省用队列名（direct 语义）
      const res = await window.yolen.bindMqQueue(
        connection.id,
        selectedDest.name,
        bindQueueName,
        key
      );
      if (!res.ok) {
        setBindError(res.error ?? '绑定失败');
        return;
      }
      setShowBindModal(false);
      setBindRoutingKey('');
      showToast(`已绑定 ${bindQueueName} → ${selectedDest.name}`);
      await loadBindings(selectedDest.name);
    } catch (e) {
      setBindError(String(e));
    } finally {
      setBinding(false);
    }
  };

  /** 解除绑定 */
  const handleUnbind = async (b: MqBinding): Promise<void> => {
    setBindError(null);
    try {
      const res = await window.yolen.unbindMqQueue(
        connection.id,
        b.exchange,
        b.queue,
        b.routingKey
      );
      if (!res.ok) {
        setBindError(res.error ?? '解除绑定失败');
        return;
      }
      setBindings((prev) =>
        prev.filter((x) => !(x.queue === b.queue && x.routingKey === b.routingKey))
      );
      showToast(`已解除 ${b.queue} 的绑定`);
    } catch (e) {
      setBindError(String(e));
    }
  };

  /** 创建队列（durable + 扩展参数 arguments，支持 x-message-ttl / x-dead-letter-* 等） */
  const handleCreateQueue = async (): Promise<void> => {
    const name = newQueueName.trim();
    if (!name) {
      setCreateError('请输入队列名称');
      return;
    }
    // 扩展参数为可选 JSON 对象（留空不传）；解析失败时阻止提交
    let args: Record<string, unknown> | undefined;
    const argsText = newQueueArgs.trim();
    if (argsText) {
      try {
        const parsed: unknown = JSON.parse(argsText);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          args = parsed as Record<string, unknown>;
        } else {
          setCreateError('扩展参数需为 JSON 对象，如 {"x-message-ttl": 60000}');
          return;
        }
      } catch {
        setCreateError('扩展参数 JSON 解析失败，请检查格式');
        return;
      }
    }
    setCreating(true);
    setCreateError(null);
    try {
      const res = await window.yolen.createMqQueue(connection.id, name, {
        durable: newQueueDurable,
        ...(args ? { args } : {})
      });
      if (!res.ok) {
        setCreateError(res.error ?? '创建队列失败');
        return;
      }
      setShowCreateQueue(false);
      setNewQueueName('');
      setNewQueueArgs('');
      setNewQueueDurable(false);
      showToast(`已创建队列 ${name}`);
      void loadDestinations();
    } catch (e) {
      setCreateError(String(e));
    } finally {
      setCreating(false);
    }
  };

  /** 创建交换机（类型 direct/fanout/topic/headers + durable） */
  const handleCreateExchange = async (): Promise<void> => {
    const name = newExchangeName.trim();
    if (!name) {
      setCreateError('请输入交换机名称');
      return;
    }
    setCreating(true);
    setCreateError(null);
    try {
      const res = await window.yolen.createMqExchange(connection.id, name, newExchangeType, {
        durable: newExchangeDurable
      });
      if (!res.ok) {
        setCreateError(res.error ?? '创建交换机失败');
        return;
      }
      setShowCreateExchange(false);
      setNewExchangeName('');
      setNewExchangeDurable(false);
      showToast(`已创建交换机 ${name}`);
      void loadDestinations();
    } catch (e) {
      setCreateError(String(e));
    } finally {
      setCreating(false);
    }
  };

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
    if (selected === `${target.type}:${target.name}`) {
      setSelected(null);
      setMessages([]);
      setBindings([]);
    }
    setDeleteTarget(null);
    showToast(`已删除${target.type === 'queue' ? '队列' : '交换机'} ${target.name}`);
    void loadDestinations();
  };

  const handleDisconnect = async () => {
    await window.yolen.disconnectMq(connection.id);
    setConnected(false);
    setCurrentConnectionId(null);
    setDestinations([]);
    setMessages([]);
  };

  /** 断线后手动重连（连接被服务端关闭时面板停留在未连接态） */
  const handleReconnect = async () => {
    setConnecting(true);
    setListError(null);
    const res = await window.yolen.connectMq(connection);
    setConnecting(false);
    if (res.ok) {
      setConnected(true);
      setCurrentConnectionId(connection.id);
      void loadDestinations();
    } else {
      setListError(`连接失败：${res.error ?? '未知错误'}`);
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
            <button className="btn-send" onClick={() => void handleReconnect()}>
              重新连接
            </button>
          )}
          <button className="btn-cancel" onClick={() => void handleDisconnect()}>
            断开连接
          </button>
        </div>
      </div>

      {connecting && <div className="db-error info">正在连接 {connection.name}…</div>}
      {listError && <div className="db-error">{listError}</div>}

      {/* 资源操作工具栏（与数据库表数据视图同风格：透明图标按钮 + hover 提示） */}
      {connected && (
        <Toolbar>
          <ToolbarGroup>
            <ToolbarButton
              icon={RefreshIcon}
              title="刷新队列/主题列表"
              disabled={loadingList}
              onClick={() => void loadDestinations()}
            />
            {connection.kind === 'rabbitmq' && (
              <>
                <ToolbarButton
                  icon={QueueIcon}
                  title="新建队列"
                  onClick={() => setShowCreateQueue(true)}
                />
                <ToolbarButton
                  icon={ExchangeIcon}
                  title="新建交换机"
                  onClick={() => setShowCreateExchange(true)}
                />
              </>
            )}
          </ToolbarGroup>
        </Toolbar>
      )}

      {/* 目的地列表：队列/主题与交换机分组展示 */}
      {connected && (
        <div className="mq-dest-list">
          {destinations.length === 0 && !loadingList && (
            <EmptyState variant="hint" title="暂无队列/主题，可在下方输入名称直接收发" />
          )}
          {exchangeDests.length > 0 && (
            <div className="mq-dest-group">
              <span className="mq-dest-group-title">交换机</span>
              <div className="mq-dest-chips">
                {exchangeDests.map((d) => (
                  <div
                    key={destKey(d)}
                    role="button"
                    tabIndex={0}
                    className={`mq-dest-chip${selected === destKey(d) ? ' active' : ''}`}
                    onClick={() => selectExchange(d.name)}
                    onKeyDown={(e) => {
                      // 内嵌按钮（删除/DLQ）自身的键盘事件不交给外层处理，避免误选中
                      if (e.target !== e.currentTarget) return;
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        selectExchange(d.name);
                      }
                    }}
                    aria-pressed={selected === destKey(d)}
                    title={`交换机：${d.name}（点击选中，可向交换机发送消息）`}
                  >
                    <span className="mq-dest-type">X</span>
                    <span className="mq-dest-name">{d.name}</span>
                    {d.exchangeType && (
                      <span className="mq-dest-xtype" title={`交换机类型：${d.exchangeType}`}>
                        {d.exchangeType}
                      </span>
                    )}
                    {d.name.startsWith('amq.') && (
                      <span className="mq-dest-builtin" title="RabbitMQ 内置交换机，不可删除">
                        内置
                      </span>
                    )}
                    {connection.kind === 'rabbitmq' && !d.name.startsWith('amq.') && (
                      <button
                        className="mq-dest-del"
                        title={`删除交换机 ${d.name}（不可恢复）`}
                        onClick={(e) => {
                          e.stopPropagation(); // 阻止 chip 的选中行为
                          setDeleteTarget({ type: 'exchange', name: d.name });
                        }}
                      >
                        ×
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
          {queueDests.length > 0 && (
            <div className="mq-dest-group">
              <span className="mq-dest-group-title">
                {queueDests.some((d) => d.type === 'topic')
                  ? queueDests.some((d) => d.type === 'queue')
                    ? '队列 / 主题'
                    : '主题'
                  : '队列'}
              </span>
              <div className="mq-dest-chips">
                {queueDests.map((d) => (
                  <div
                    key={destKey(d)}
                    role="button"
                    tabIndex={0}
                    className={`mq-dest-chip${selected === destKey(d) ? ' active' : ''}`}
                    onClick={() => void handleTail(d.name, d.type)}
                    onKeyDown={(e) => {
                      // 内嵌按钮（删除/DLQ）自身的键盘事件不交给外层处理，避免误选中
                      if (e.target !== e.currentTarget) return;
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        void handleTail(d.name, d.type);
                      }
                    }}
                    aria-pressed={selected === destKey(d)}
                    title={`${d.type === 'queue' ? '队列' : '主题'}：${d.name}（点击拉取消息）`}
                  >
                    <span className="mq-dest-type">{d.type === 'queue' ? 'Q' : 'T'}</span>
                    <span className="mq-dest-name">{d.name}</span>
                    {d.messageCount !== undefined && (
                      <span className="mq-dest-count">{d.messageCount}</span>
                    )}
                    {d.dlq && (
                      <button
                        className="mq-dest-dlq"
                        title={`死信：被拒/过期消息转发到交换机 ${d.dlq}${d.dlqRoutingKey ? `（路由键 ${d.dlqRoutingKey}）` : ''}，点击查看死信交换机`}
                        onClick={(e) => {
                          e.stopPropagation(); // 阻止 chip 的拉取行为
                          selectExchange(d.dlq!);
                        }}
                      >
                        DLQ
                      </button>
                    )}
                    {connection.kind === 'rabbitmq' && (
                      <button
                        className="mq-dest-del"
                        title={`删除队列 ${d.name}（不可恢复）`}
                        onClick={(e) => {
                          e.stopPropagation(); // 阻止 chip 的拉取行为
                          setDeleteTarget({ type: 'queue', name: d.name });
                        }}
                      >
                        ×
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* 消息区 */}
      {connected && (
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

          {/* 交换机绑定面板：选中交换机时展示路由关系，可绑定/解除队列 */}
          {selectedDest?.type === 'exchange' && (
            <div className="mq-bindings">
              <div className="mq-bindings-header">
                <span>交换机绑定（消息按路由键转发到这些队列）</span>
                <button className="btn-send" onClick={() => setShowBindModal(true)}>
                  绑定队列
                </button>
              </div>
              {bindError && <div className="db-error">{bindError}</div>}
              {bindings.length === 0 ? (
                <div className="mq-bindings-empty">
                  暂无绑定：发到该交换机的消息不会被路由（将被丢弃）
                </div>
              ) : (
                bindings.map((b, i) => (
                  <div key={`${b.queue}|${b.routingKey}|${i}`} className="mq-binding-row">
                    <span className="mq-binding-queue">{b.queue}</span>
                    <span className="mq-binding-rk">key: {b.routingKey || '(空)'}</span>
                    <button
                      className="mq-msg-del"
                      title="解除绑定"
                      onClick={() => void handleUnbind(b)}
                    >
                      ×
                    </button>
                  </div>
                ))
              )}
            </div>
          )}
          <div className="mq-msgs">
            {messages.length === 0 && !loadingTail ? (
              <EmptyState variant="hint" title="选择一个队列/主题后点击「拉取消息」查看最近数据" />
            ) : (
              messages.map((m, i) => (
                // key = 时间戳 + index 兜底：消息无唯一 id、内容可重复，index 仅保证同列表内不撞 key
                <div key={`${m.timestamp ?? 't'}-${i}`} className="mq-msg">
                  <div className="mq-msg-meta">
                    {m.timestamp && <span>{formatDateTime(m.timestamp)}</span>}
                    {m.key && <span className="mq-msg-key">key: {m.key}</span>}
                    {m.headers && Object.keys(m.headers).length > 0 && (
                      <span className="mq-msg-headers">
                        {Object.entries(m.headers)
                          .map(([k, v]) => `${k}: ${v}`)
                          .join(' · ')}
                      </span>
                    )}
                  </div>
                  <MessageBody body={m.body} format={m.format} />
                  <button
                    className="mq-msg-copy"
                    title="复制消息内容"
                    onClick={() => void handleCopyMessage(m)}
                  >
                    复制
                  </button>
                  <button
                    className="mq-msg-del"
                    title="删除这条消息（从队列中移除）"
                    onClick={() => void handleDeleteMessage(i, m)}
                  >
                    ×
                  </button>
                </div>
              ))
            )}
          </div>

          {/* 发送区 */}
          <div className="mq-send">
            <div className="mq-send-row">
              <input
                className="text-input mq-send-target"
                value={sendTarget}
                placeholder="目标队列/主题名"
                spellCheck={false}
                onChange={(e) => setSendTarget(e.target.value)}
              />{' '}
              <input
                className="text-input mq-send-key"
                value={sendKey}
                placeholder="key（可选）"
                spellCheck={false}
                onChange={(e) => setSendKey(e.target.value)}
              />
            </div>
            {selectedDest?.type === 'exchange' && (
              <div className="mq-send-hint">
                目标为交换机：消息按 key（路由键）转发，需队列已绑定该交换机，否则会被丢弃
              </div>
            )}
            <textarea
              className="mq-send-body"
              value={sendBody}
              placeholder={'消息内容（JSON 或文本）'}
              spellCheck={false}
              onChange={(e) => setSendBody(e.target.value)}
            />
            <div className="mq-send-row">
              {connection.kind === 'rabbitmq' && (
                <label
                  className="mq-send-persist"
                  title="持久化消息在 broker 重启后保留（需目标队列为 durable）"
                >
                  <input
                    type="checkbox"
                    checked={sendPersist}
                    onChange={(e) => setSendPersist(e.target.checked)}
                  />
                  持久化
                </label>
              )}
              <input
                className="text-input mq-send-headers"
                value={sendHeaders}
                placeholder="自定义头，如 priority=high,source=yolen（可选）"
                spellCheck={false}
                onChange={(e) => setSendHeaders(e.target.value)}
              />
              <button
                className="btn-send accent"
                disabled={sending}
                onClick={() => void handlePublish()}
              >
                <SendIcon size={14} /> {sending ? '发送中…' : '发送'}
              </button>
            </div>
            {sendError && <div className="db-error">{sendError}</div>}
          </div>
        </div>
      )}

      {/* 清空队列确认弹窗 */}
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

      {/* 绑定队列表单弹窗 */}
      {showBindModal && selectedDest && (
        <FormModal
          title={`绑定队列到 ${selectedDest.name}`}
          submitLabel="绑定"
          busy={binding}
          error={bindError}
          submitDisabled={!bindQueueName}
          onSubmit={() => void handleBind()}
          onClose={() => setShowBindModal(false)}
          compact
        >
          <FormField label="队列">
            <select
              className="text-input"
              value={bindQueueName}
              onChange={(e) => setBindQueueName(e.target.value)}
            >
              <option value="">请选择队列</option>
              {destinations
                .filter((d) => d.type === 'queue')
                .map((q) => (
                  <option key={q.name} value={q.name}>
                    {q.name}
                  </option>
                ))}
            </select>
          </FormField>
          <FormField label="路由键（缺省用队列名）">
            <input
              className="text-input"
              value={bindRoutingKey}
              placeholder="例如 test"
              spellCheck={false}
              onChange={(e) => setBindRoutingKey(e.target.value)}
            />
          </FormField>
        </FormModal>
      )}

      {/* 创建队列表单弹窗（仅 RabbitMQ） */}
      {showCreateQueue && (
        <FormModal
          title="创建队列"
          submitLabel="创建"
          busy={creating}
          error={createError}
          submitDisabled={!newQueueName.trim()}
          onSubmit={() => void handleCreateQueue()}
          onClose={() => {
            setShowCreateQueue(false);
            setCreateError(null);
          }}
          compact
        >
          <FormField label="队列名称">
            <input
              className="text-input"
              value={newQueueName}
              placeholder="例如 order.queue"
              spellCheck={false}
              autoFocus
              onChange={(e) => setNewQueueName(e.target.value)}
            />
          </FormField>
          <FormField label="持久化（durable）">
            <label className="mq-form-check">
              <input
                type="checkbox"
                checked={newQueueDurable}
                onChange={(e) => setNewQueueDurable(e.target.checked)}
              />
              <span>broker 重启后队列保留（消息持久化需发布时配合）</span>
            </label>
          </FormField>
          <FormField label="扩展参数（可选，JSON 对象）">
            <textarea
              className="text-input mq-form-args"
              value={newQueueArgs}
              placeholder={'{"x-message-ttl": 60000, "x-dead-letter-exchange": "dlx"}'}
              spellCheck={false}
              rows={3}
              onChange={(e) => setNewQueueArgs(e.target.value)}
            />
          </FormField>
        </FormModal>
      )}

      {/* 创建交换机表单弹窗（仅 RabbitMQ） */}
      {showCreateExchange && (
        <FormModal
          title="创建交换机"
          submitLabel="创建"
          busy={creating}
          error={createError}
          submitDisabled={!newExchangeName.trim()}
          onSubmit={() => void handleCreateExchange()}
          onClose={() => {
            setShowCreateExchange(false);
            setCreateError(null);
          }}
          compact
        >
          <FormField label="交换机名称">
            <input
              className="text-input"
              value={newExchangeName}
              placeholder="例如 order.exchange"
              spellCheck={false}
              autoFocus
              onChange={(e) => setNewExchangeName(e.target.value)}
            />
          </FormField>
          <FormField label="类型">
            <select
              className="text-input"
              value={newExchangeType}
              onChange={(e) => setNewExchangeType(e.target.value as MqExchangeType)}
            >
              <option value="direct">direct（按完整路由键精确匹配）</option>
              <option value="fanout">fanout（广播给全部绑定队列）</option>
              <option value="topic">topic（按路由键模式匹配，如 a.*.b）</option>
              <option value="headers">headers（按消息头匹配）</option>
            </select>
          </FormField>
          <FormField label="持久化（durable）">
            <label className="mq-form-check">
              <input
                type="checkbox"
                checked={newExchangeDurable}
                onChange={(e) => setNewExchangeDurable(e.target.checked)}
              />
              <span>broker 重启后交换机保留</span>
            </label>
          </FormField>
        </FormModal>
      )}

      {/* 删除队列/交换机确认弹窗（不可恢复） */}
      {deleteTarget && (
        <ConfirmActionModal
          title={`删除${deleteTarget.type === 'queue' ? '队列' : '交换机'}`}
          message={
            <>
              确定删除{deleteTarget.type === 'queue' ? '队列' : '交换机'}{' '}
              <code>{deleteTarget.name}</code> 吗？该操作不可恢复
              {deleteTarget.type === 'queue' ? '，队列中的全部消息将丢失' : '，队列绑定将一并移除'}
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
