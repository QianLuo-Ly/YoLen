import type { MqDestination } from '@shared/types';
import { destKey } from '../destKey';
import { SendIcon } from '@/components/icons';
import { Select } from '@/components/ui/Select';

interface Props {
  /** 目标类型为交换机：提示消息按 key（路由键）转发 */
  isExchange: boolean;
  /** RabbitMQ 才显示「持久化」勾选 */
  isRabbit: boolean;
  /** RocketMQ：提示 key → keys、tag 头 → 消息 Tag 的映射约定 */
  isRocket: boolean;
  /** 已加载的队列/主题列表（发送区下拉选择用；仅列消息落点，不含交换机） */
  destinations: MqDestination[];
  /** 从下拉选择目的地：填入目标名并选中（不触发拉取）；值为 `type:name` 复合键 */
  onPickDest: (key: string) => void;
  sendTarget: string;
  sendKey: string;
  sendBody: string;
  sendHeaders: string;
  sendPersist: boolean;
  /** 延迟投递秒数（字符串以兼容输入框中间态；仅 RocketMQ 显示） */
  sendDelay: string;
  sending: boolean;
  sendError: string | null;
  onTargetChange: (v: string) => void;
  onKeyChange: (v: string) => void;
  onBodyChange: (v: string) => void;
  onHeadersChange: (v: string) => void;
  onPersistChange: (v: boolean) => void;
  onDelayChange: (v: string) => void;
  onPublish: () => void;
}

/** 消息发送区：目的地下拉 + 目标名 + key + 消息体 + 自定义头 + 发送按钮 */
export function MqSendForm({
  isExchange,
  isRabbit,
  isRocket,
  destinations,
  onPickDest,
  sendTarget,
  sendKey,
  sendBody,
  sendHeaders,
  sendPersist,
  sendDelay,
  sending,
  sendError,
  onTargetChange,
  onKeyChange,
  onBodyChange,
  onHeadersChange,
  onPersistChange,
  onDelayChange,
  onPublish
}: Props) {
  // 下拉仅列消息落点（队列/主题，不含交换机）；同名歧义时不回显，避免选中态指向错误类型
  const pickableDests = destinations.filter((d) => d.type !== 'exchange');
  const sameName = pickableDests.filter((d) => d.name === sendTarget);
  const pickValue = sameName.length === 1 ? destKey(sameName[0]) : '';
  return (
    <div className="mq-send">
      <div className="mq-send-row">
        <Select
          ariaLabel="选择队列/主题"
          className="mq-send-dest-select"
          value={pickValue}
          onChange={onPickDest}
          options={[
            { value: '', label: '选择队列/主题…' },
            ...pickableDests.map((d) => ({ value: destKey(d), label: d.name }))
          ]}
        />
        <input
          className="text-input mq-send-target"
          value={sendTarget}
          placeholder="目标队列/主题名"
          spellCheck={false}
          onChange={(e) => onTargetChange(e.target.value)}
        />{' '}
        <input
          className="text-input mq-send-key"
          value={sendKey}
          placeholder="key（可选）"
          spellCheck={false}
          onChange={(e) => onKeyChange(e.target.value)}
        />
      </div>
      {isExchange && (
        <div className="mq-send-hint">
          目标为交换机：消息按 key（路由键）转发，需队列已绑定该交换机，否则会被丢弃
        </div>
      )}
      {isRocket && (
        <div className="mq-send-hint">
          RocketMQ：key 作为消息 keys；自定义头中可用 tag=xxx 指定消息
          Tag（消费过滤用），其余头进入消息属性
        </div>
      )}
      <textarea
        className="mq-send-body"
        value={sendBody}
        placeholder={'消息内容（JSON 或文本）'}
        spellCheck={false}
        onChange={(e) => onBodyChange(e.target.value)}
      />
      <div className="mq-send-row">
        {isRabbit && (
          <label
            className="mq-send-persist"
            title="持久化消息在 broker 重启后保留（需目标队列为 durable）"
          >
            <input
              type="checkbox"
              checked={sendPersist}
              onChange={(e) => onPersistChange(e.target.checked)}
            />
            持久化
          </label>
        )}
        {isRocket && (
          <input
            className="text-input mq-send-delay"
            value={sendDelay}
            inputMode="numeric"
            placeholder="延迟秒数（可选，定时投递）"
            title="大于 0 时按定时消息投递（deliveryTimestamp），broker 到点才对消费者可见；上限 3 天。要求主题为定时/延时（DELAY）类型，普通主题会拒发"
            spellCheck={false}
            onChange={(e) => onDelayChange(e.target.value)}
          />
        )}
        <input
          className="text-input mq-send-headers"
          value={sendHeaders}
          placeholder="自定义头，如 priority=high,source=yolen（可选）"
          spellCheck={false}
          onChange={(e) => onHeadersChange(e.target.value)}
        />
        <button className="btn-send accent" disabled={sending} onClick={onPublish}>
          <SendIcon size={14} /> {sending ? '发送中…' : '发送'}
        </button>
      </div>
      {sendError && <div className="db-error">{sendError}</div>}
    </div>
  );
}
