import { formatMessageBody } from './mqFormat';

/** 消息体渲染：JSON 格式化或纯文本 */
export function MqMessageBody({ body, format }: { body: string; format?: 'json' | 'text' }) {
  const content = formatMessageBody(body, format);
  // 仅当 JSON 解析并格式化成功时加 json 样式（解析失败回退文本，不加样式）
  const isJson = format === 'json' && content !== body;
  return <pre className={`mq-msg-body${isJson ? ' mq-msg-json' : ''}`}>{content}</pre>;
}
