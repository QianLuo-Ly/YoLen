import type { ApiBodyType, ApiRequestBody } from '@shared/types';
import { Select, type SelectOption } from '@/components/ui/Select';

interface Props {
  body: ApiRequestBody;
  onChange: (body: ApiRequestBody) => void;
}

const BODY_TYPE_OPTIONS: SelectOption[] = [
  { value: 'none', label: '无' },
  { value: 'json', label: 'JSON' },
  { value: 'text', label: '文本' }
];

/** 请求体编辑器：类型选择 + 内容编辑 */
export function BodyEditor({ body, onChange }: Props) {
  const handleType = (value: string) => {
    onChange({ type: value as ApiBodyType, content: '' });
  };

  return (
    <div className="body-editor">
      <Select
        value={body.type}
        onChange={handleType}
        options={BODY_TYPE_OPTIONS}
        ariaLabel="请求体类型"
      />
      {body.type === 'none' ? (
        <div className="kv-empty body-empty">该请求无请求体</div>
      ) : (
        <textarea
          className="body-textarea"
          value={body.content}
          placeholder={body.type === 'json' ? '{\n  "key": "value"\n}' : '输入请求体内容'}
          spellCheck={false}
          onChange={(e) => onChange({ ...body, content: e.target.value })}
        />
      )}
    </div>
  );
}
