import { useState } from 'react';
import type { MqExchangeType, MqKind } from '@shared/types';
import { FormModal } from '@/components/ui/FormModal';
import { FormField } from '@/components/ui/FormField';
import { showToast } from '@/utils/toast';
import { messageOf } from '@shared/utils';

interface Props {
  connectionId: string;
  /** 连接类型：ActiveMQ 只支持创建队列（简化表单），RabbitMQ 支持队列 + 交换机 */
  kind: MqKind;
  /** 当前打开的创建弹窗类型；null 表示全部关闭 */
  dialog: 'queue' | 'exchange' | null;
  onClose: () => void;
  /** 创建成功后回调（父组件刷新目的地列表） */
  onCreated: () => void;
}

/** 队列/交换机创建弹窗（RabbitMQ 完整能力；ActiveMQ 经管理 API 创建 ANYCAST 队列） */
export function MqCreateDestModals({ connectionId, kind, dialog, onClose, onCreated }: Props) {
  const [newQueueName, setNewQueueName] = useState('');
  const [newQueueDurable, setNewQueueDurable] = useState(false);
  const [newQueueArgs, setNewQueueArgs] = useState('');
  // ActiveMQ 目的地类型：队列（ANYCAST 点对点）/ 主题（MULTICAST 广播）
  const [newDestType, setNewDestType] = useState<'queue' | 'topic'>('queue');
  // Kafka 主题配置：分区数 / 副本数（文本输入，提交时钳制到 1~500）
  const [kafkaPartitions, setKafkaPartitions] = useState('1');
  const [kafkaReplication, setKafkaReplication] = useState('1');
  const [newExchangeName, setNewExchangeName] = useState('');
  const [newExchangeType, setNewExchangeType] = useState<MqExchangeType>('direct');
  const [newExchangeDurable, setNewExchangeDurable] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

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
    // 表单重置前固化本次创建的类型：提示文案不能依赖即将被 setNewDestType 重置的 state
    const createdType = newDestType;
    try {
      // ActiveMQ 走管理 API（ANYCAST 队列 / MULTICAST 主题），不支持 durable/扩展参数；RabbitMQ 传完整选项；
      // Kafka 创建主题（topic）：分区数/副本数钳制到 1~500（驱动侧同样钳制）
      const numPartitions = Math.min(Math.max(Math.floor(Number(kafkaPartitions) || 1), 1), 500);
      const replicationFactor = Math.min(
        Math.max(Math.floor(Number(kafkaReplication) || 1), 1),
        500
      );
      const res = await window.yolen.createMqQueue(
        connectionId,
        name,
        kind === 'rabbitmq'
          ? {
              durable: newQueueDurable,
              ...(args ? { args } : {})
            }
          : kind === 'activemq'
            ? { destType: createdType }
            : kind === 'kafka'
              ? { numPartitions, replicationFactor }
              : undefined
      );
      if (!res.ok) {
        setCreateError(res.error ?? '创建失败');
        return;
      }
      onClose();
      setNewQueueName('');
      setNewQueueArgs('');
      setNewQueueDurable(false);
      setNewDestType('queue');
      setKafkaPartitions('1');
      setKafkaReplication('1');
      showToast(`已创建${kind === 'kafka' || createdType === 'topic' ? '主题' : '队列'} ${name}`);
      onCreated();
    } catch (e) {
      setCreateError(messageOf(e));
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
      const res = await window.yolen.createMqExchange(connectionId, name, newExchangeType, {
        durable: newExchangeDurable
      });
      if (!res.ok) {
        setCreateError(res.error ?? '创建交换机失败');
        return;
      }
      onClose();
      setNewExchangeName('');
      setNewExchangeDurable(false);
      showToast(`已创建交换机 ${name}`);
      onCreated();
    } catch (e) {
      setCreateError(messageOf(e));
    } finally {
      setCreating(false);
    }
  };

  return (
    <>
      {/* 创建队列表单弹窗（RabbitMQ 含 durable/扩展参数；ActiveMQ 简化仅队列名） */}
      {dialog === 'queue' && (
        <FormModal
          title="创建队列"
          submitLabel="创建"
          busy={creating}
          error={createError}
          submitDisabled={!newQueueName.trim()}
          onSubmit={() => void handleCreateQueue()}
          onClose={() => {
            onClose();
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
          {kind === 'rabbitmq' && (
            <>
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
            </>
          )}
          {kind === 'activemq' && (
            <>
              <FormField label="类型">
                <select
                  className="text-input"
                  value={newDestType}
                  onChange={(e) => setNewDestType(e.target.value as 'queue' | 'topic')}
                >
                  <option value="queue">队列（ANYCAST 点对点）</option>
                  <option value="topic">主题（MULTICAST 广播）</option>
                </select>
              </FormField>
              <span className="settings-hint">
                通过管理 API 创建（Artemis createQueue；Classic
                addQueue/addTopic），需在连接配置中填写管理端口。 主题收发用专属前缀：Artemis 为
                jms.topic. 前缀、Classic 为 /topic/（列表探测后自动识别）。
              </span>
            </>
          )}
          {kind === 'kafka' && (
            <>
              <FormField label="分区数（默认 1）">
                <input
                  className="text-input"
                  value={kafkaPartitions}
                  inputMode="numeric"
                  spellCheck={false}
                  onChange={(e) => setKafkaPartitions(e.target.value)}
                />
              </FormField>
              <FormField label="副本数（默认 1）">
                <input
                  className="text-input"
                  value={kafkaReplication}
                  inputMode="numeric"
                  spellCheck={false}
                  onChange={(e) => setKafkaReplication(e.target.value)}
                />
              </FormField>
              <span className="settings-hint">
                创建 Kafka 主题（topic）。副本数须 ≤ 集群 broker 数；分区数影响并行度与存储分布，
                无特殊需求建议保持默认 1 分区。
              </span>
            </>
          )}
        </FormModal>
      )}

      {/* 创建交换机表单弹窗（仅 RabbitMQ） */}
      {dialog === 'exchange' && (
        <FormModal
          title="创建交换机"
          submitLabel="创建"
          busy={creating}
          error={createError}
          submitDisabled={!newExchangeName.trim()}
          onSubmit={() => void handleCreateExchange()}
          onClose={() => {
            onClose();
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
    </>
  );
}
