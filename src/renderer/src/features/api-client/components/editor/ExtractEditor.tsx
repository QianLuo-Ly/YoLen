import type { ApiExtractRule } from '@shared/types';
import { Select, type SelectOption } from '@/components/ui/Select';
import { EmptyState } from '@/components/ui/EmptyState';
import { TrashIcon } from '@/components/icons';

interface Props {
  rules: ApiExtractRule[];
  onChange: (rules: ApiExtractRule[]) => void;
}

const SOURCE_OPTIONS: SelectOption[] = [
  { value: 'body', label: 'Body（点号路径）' },
  { value: 'header', label: 'Header' }
];

/**
 * 响应变量提取编辑器（声明式，与后置脚本互补）。
 * 每条规则从响应取值后写入环境变量，后续请求可用 `{{变量名}}` 引用。
 */
export function ExtractEditor({ rules, onChange }: Props) {
  const update = (i: number, patch: Partial<ApiExtractRule>) =>
    onChange(rules.map((r, idx) => (idx === i ? { ...r, ...patch } : r)));

  const remove = (i: number) => onChange(rules.filter((_, idx) => idx !== i));

  const add = () => {
    onChange([
      ...rules,
      { id: `ex_${crypto.randomUUID()}`, source: 'body', path: '', variable: '', enabled: true }
    ]);
  };

  return (
    <div className="extract-editor">
      {rules.length === 0 && (
        <EmptyState
          variant="hint"
          title="暂无提取规则。添加后每次收到响应会自动取值写入环境变量。"
        />
      )}
      {rules.length > 0 && (
        <div className="extract-header">
          <span />
          <span>来源</span>
          <span>路径 / 头名</span>
          <span>变量名</span>
          <span />
        </div>
      )}
      {rules.map((r, i) => (
        <div className="extract-row" key={r.id}>
          <label className="test-enabled" title={r.enabled ? '启用中' : '已停用'}>
            <input
              type="checkbox"
              checked={r.enabled}
              onChange={(e) => update(i, { enabled: e.target.checked })}
            />
          </label>
          <Select
            value={r.source}
            onChange={(v) => update(i, { source: v as ApiExtractRule['source'] })}
            options={SOURCE_OPTIONS}
            ariaLabel="提取来源"
          />
          <input
            className="text-input"
            value={r.path}
            placeholder={r.source === 'header' ? 'X-Token' : 'data.token'}
            spellCheck={false}
            onChange={(e) => update(i, { path: e.target.value })}
          />
          <input
            className="text-input"
            value={r.variable}
            placeholder="变量名，如 token"
            spellCheck={false}
            onChange={(e) => update(i, { variable: e.target.value })}
          />
          <button className="btn-icon danger" title="删除规则" onClick={() => remove(i)}>
            <TrashIcon size={13} />
          </button>
        </div>
      ))}
      <button className="btn-save" onClick={add}>
        + 添加提取规则
      </button>
    </div>
  );
}
