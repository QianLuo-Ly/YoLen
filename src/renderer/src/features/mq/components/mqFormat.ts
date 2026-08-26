/** 消息体格式化结果：content 为展示文本（JSON 已格式化），isJson 为 JSON.parse 是否成功 */
export interface FormattedMessageBody {
  content: string;
  isJson: boolean;
}

/**
 * 消息体展示格式化：JSON 格式化或原文本（计算与 JSX 分离，避免 try 内构造 JSX）。
 * isJson 以 JSON.parse 成功为准（而非「重新格式化后文本是否变化」）：
 * 源消息本身是格式化 JSON 时 content === body，但仍是 JSON，应加样式展示。
 */
export function formatMessageBody(body: string, format?: 'json' | 'text'): FormattedMessageBody {
  if (format === 'json') {
    try {
      return { content: JSON.stringify(JSON.parse(body), null, 2), isJson: true };
    } catch {
      // JSON 解析失败回退文本（不加 JSON 样式）
    }
  }
  return { content: body, isJson: false };
}
