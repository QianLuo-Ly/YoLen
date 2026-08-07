import type { KeyValuePair } from '@shared/types';

interface Props {
  pairs: KeyValuePair[];
  onChange: (pairs: KeyValuePair[]) => void;
  keyPlaceholder?: string;
  valuePlaceholder?: string;
}

/** 通用键值对编辑表格（查询参数 / 请求头复用） */
export function KeyValueTable({
  pairs,
  onChange,
  keyPlaceholder = '键',
  valuePlaceholder = '值'
}: Props) {
  const update = (index: number, patch: Partial<KeyValuePair>) => {
    onChange(pairs.map((p, i) => (i === index ? { ...p, ...patch } : p)));
  };
  const remove = (index: number) => onChange(pairs.filter((_, i) => i !== index));
  const add = () => onChange([...pairs, { key: '', value: '', enabled: true }]);

  return (
    <div className="kv-table">
      <div className="kv-table-header">
        <span className="kv-col-enable" />
        <span className="kv-col-key">键</span>
        <span className="kv-col-value">值</span>
        <span className="kv-col-action" />
      </div>

      {pairs.length === 0 ? (
        <div className="kv-empty-state">
          <span>暂无内容，点击下方「添加」</span>
          <button className="kv-add" onClick={add}>
            + 添加
          </button>
        </div>
      ) : (
        <>
          {pairs.map((p, i) => (
            <div className="kv-row" key={i}>
              <input
                type="checkbox"
                className="kv-check"
                checked={p.enabled}
                title="启用/禁用"
                onChange={(e) => update(i, { enabled: e.target.checked })}
              />
              <input
                className="kv-input"
                value={p.key}
                placeholder={keyPlaceholder}
                onChange={(e) => update(i, { key: e.target.value })}
              />
              <input
                className="kv-input"
                value={p.value}
                placeholder={valuePlaceholder}
                onChange={(e) => update(i, { value: e.target.value })}
              />
              <button className="kv-remove" title="删除" onClick={() => remove(i)}>
                ×
              </button>
            </div>
          ))}
          <button className="kv-add" onClick={add}>
            + 添加
          </button>
        </>
      )}
    </div>
  );
}
