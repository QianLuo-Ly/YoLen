import { SendIcon } from '@/components/icons';

interface Props {
  /** 目标类型为交换机：提示消息按 key（路由键）转发 */
  isExchange: boolean;
  /** RabbitMQ 才显示「持久化」勾选 */
  isRabbit: boolean;
  sendTarget: string;
  sendKey: string;
  sendBody: string;
  sendHeaders: string;
  sendPersist: boolean;
  sending: boolean;
  sendError: string | null;
  onTargetChange: (v: string) => void;
  onKeyChange: (v: string) => void;
  onBodyChange: (v: string) => void;
  onHeadersChange: (v: string) => void;
  onPersistChange: (v: boolean) => void;
  onPublish: () => void;
}

/** 消息发送区：目标名 + key + 消息体 + 自定义头 + 发送按钮 */
export function MqSendForm({
  isExchange,
  isRabbit,
  sendTarget,
  sendKey,
  sendBody,
  sendHeaders,
  sendPersist,
  sending,
  sendError,
  onTargetChange,
  onKeyChange,
  onBodyChange,
  onHeadersChange,
  onPersistChange,
  onPublish
}: Props) {
  return (
    <div className="mq-send">
      <div className="mq-send-row">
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
