import type { ApiAssertion, ApiAssertionType } from '@shared/types';
import { Select, type SelectOption } from '@/components/ui/Select';
import { EmptyState } from '@/components/ui/EmptyState';
import { TrashIcon } from '@/components/icons';

interface Props {
  tests: ApiAssertion[];
  onChange: (tests: ApiAssertion[]) => void;
}

const TYPE_OPTIONS: SelectOption[] = [
  { value: 'status', label: '状态码等于' },
  { value: 'jsonPathExists', label: 'JSON 字段存在' },
  { value: 'jsonPathEquals', label: 'JSON 字段等于' },
  { value: 'bodyContains', label: 'Body 包含文本' },
  { value: 'bodyMatches', label: 'Body 匹配正则' }
];

const TARGET_PLACEHOLDER: Record<ApiAssertionType, string> = {
  status: '200',
  jsonPathExists: 'data.user.id',
  jsonPathEquals: 'data.user.name',
  bodyContains: 'success',
  bodyMatches: '"token":"[a-f0-9]{32}"'
};

/** 断言编辑器：增删改断言列表（发送后自动校验） */
export function TestsEditor({ tests, onChange }: Props) {
  const update = (i: number, patch: Partial<ApiAssertion>) =>
    onChange(tests.map((t, idx) => (idx === i ? { ...t, ...patch } : t)));

  const remove = (i: number) => onChange(tests.filter((_, idx) => idx !== i));

  const add = () => {
    onChange([
      ...tests,
      { id: `test_${crypto.randomUUID()}`, type: 'status', target: '200', enabled: true }
    ]);
  };

  return (
    <div className="tests-editor">
      {tests.length === 0 && (
        <EmptyState variant="hint" title="暂无断言。添加后发送请求会自动校验并在响应区显示结果。" />
      )}
      {tests.map((t, i) => (
        <div className="test-row" key={t.id}>
          <label className="test-enabled" title={t.enabled ? '启用中' : '已停用'}>
            <input
              type="checkbox"
              checked={t.enabled}
              onChange={(e) => update(i, { enabled: e.target.checked })}
            />
          </label>
          <Select
            value={t.type}
            onChange={(v) => update(i, { type: v as ApiAssertionType })}
            options={TYPE_OPTIONS}
            ariaLabel="断言类型"
          />
          <input
            className="text-input"
            value={t.target}
            placeholder={TARGET_PLACEHOLDER[t.type]}
            spellCheck={false}
            onChange={(e) => update(i, { target: e.target.value })}
          />
          {t.type === 'jsonPathEquals' && (
            <>
              <span className="test-eq">=</span>
              <input
                className="text-input"
                value={t.expected ?? ''}
                placeholder="期望值"
                spellCheck={false}
                onChange={(e) => update(i, { expected: e.target.value })}
              />
            </>
          )}
          <button className="btn-icon danger" title="删除断言" onClick={() => remove(i)}>
            <TrashIcon size={13} />
          </button>
        </div>
      ))}
      <button className="btn-save" onClick={add}>
        + 添加断言
      </button>
    </div>
  );
}
