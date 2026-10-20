import { useCallback, useEffect, useRef, useState } from 'react';
import type { MqBinding, MqDestination } from '@shared/types';
import { FormModal } from '@/components/ui/FormModal';
import { FormField } from '@/components/ui/FormField';
import { showToast } from '@/utils/toast';
import { messageOf } from '@shared/utils';

interface Props {
  connectionId: string;
  /** 当前选中的交换机（仅交换机选中时渲染本面板） */
  exchange: MqDestination;
  /** 可绑定队列列表（弹窗下拉选择） */
  queues: MqDestination[];
}

/**
 * 交换机绑定面板：展示路由关系，支持绑定/解除队列（仅 RabbitMQ 交换机展示）。
 * 切换交换机时按 exchange.name 自动重新加载绑定。
 */
export function MqBindingsPanel({ connectionId, exchange, queues }: Props) {
  const [bindings, setBindings] = useState<MqBinding[]>([]);
  const [bindError, setBindError] = useState<string | null>(null);
  const [showBindModal, setShowBindModal] = useState(false);
  const [bindQueueName, setBindQueueName] = useState('');
  const [bindRoutingKey, setBindRoutingKey] = useState('');
  const [binding, setBinding] = useState(false);
  // 绑定加载代际号：快速切换交换机时丢弃过期响应，防旧绑定覆盖新交换机（§5.4 代际守卫）
  const bindSeqRef = useRef(0);

  /** 加载选中交换机的绑定列表 */
  const loadBindings = useCallback(
    async (exchangeName: string) => {
      const seq = ++bindSeqRef.current;
      setBindError(null);
      try {
        const res = await window.yolen.listMqBindings(connectionId, exchangeName);
        if (seq !== bindSeqRef.current) return; // 已有更新的加载，丢弃过期响应
        if (res.ok && res.bindings) setBindings(res.bindings);
        else setBindError(res.error ?? '读取绑定失败');
      } catch (e) {
        if (seq !== bindSeqRef.current) return;
        setBindError(messageOf(e));
      }
    },
    [connectionId]
  );

  useEffect(() => {
    void (async () => {
      // 微任务包装：避免 effect 同步阶段 setState（StrictMode 下可省略重复渲染）
      await Promise.resolve();
      await loadBindings(exchange.name);
    })();
  }, [exchange.name, loadBindings]);

  /** 执行绑定（表单弹窗确认） */
  const handleBind = async (): Promise<void> => {
    if (!bindQueueName) return;
    setBinding(true);
    setBindError(null);
    try {
      const key = bindRoutingKey.trim() || bindQueueName; // 路由键缺省用队列名（direct 语义）
      const res = await window.yolen.bindMqQueue(connectionId, exchange.name, bindQueueName, key);
      if (!res.ok) {
        setBindError(res.error ?? '绑定失败');
        return;
      }
      setShowBindModal(false);
      setBindRoutingKey('');
      showToast(`已绑定 ${bindQueueName} → ${exchange.name}`);
      await loadBindings(exchange.name);
    } catch (e) {
      setBindError(messageOf(e));
    } finally {
      setBinding(false);
    }
  };

  /** 解除绑定 */
  const handleUnbind = async (b: MqBinding): Promise<void> => {
    setBindError(null);
    try {
      const res = await window.yolen.unbindMqQueue(connectionId, b.exchange, b.queue, b.routingKey);
      if (!res.ok) {
        setBindError(res.error ?? '解除绑定失败');
        return;
      }
      setBindings((prev) =>
        prev.filter((x) => !(x.queue === b.queue && x.routingKey === b.routingKey))
      );
      showToast(`已解除 ${b.queue} 的绑定`);
    } catch (e) {
      setBindError(messageOf(e));
    }
  };

  return (
    <div className="mq-bindings">
      <div className="mq-bindings-header">
        <span>交换机绑定（消息按路由键转发到这些队列）</span>
        <button className="btn-send" onClick={() => setShowBindModal(true)}>
          绑定队列
        </button>
      </div>
      {bindError && <div className="db-error">{bindError}</div>}
      {bindings.length === 0 ? (
        <div className="mq-bindings-empty">暂无绑定：发到该交换机的消息不会被路由（将被丢弃）</div>
      ) : (
        bindings.map((b, i) => (
          <div key={`${b.queue}|${b.routingKey}|${i}`} className="mq-binding-row">
            <span className="mq-binding-queue">{b.queue}</span>
            <span className="mq-binding-rk">key: {b.routingKey || '(空)'}</span>
            <button className="mq-msg-del" title="解除绑定" onClick={() => void handleUnbind(b)}>
              ×
            </button>
          </div>
        ))
      )}

      {/* 绑定队列表单弹窗 */}
      {showBindModal && (
        <FormModal
          title={`绑定队列到 ${exchange.name}`}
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
              {queues.map((q) => (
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
    </div>
  );
}
