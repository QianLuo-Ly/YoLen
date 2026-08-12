import type { DbFieldInfo } from '@shared/types';

interface Props {
  whereDraft: string;
  orderByDraft: string;
  filter: string;
  sqlOrderBy: string;
  sqlError: string | null;
  /** 表字段元数据（列名补全 datalist） */
  fieldsInfo: Record<string, DbFieldInfo>;
  onWhereChange: (v: string) => void;
  onOrderByChange: (v: string) => void;
  onSubmitWhere: () => void;
  onSubmitOrderBy: () => void;
  onWhereEscape: () => void;
  onOrderByEscape: () => void;
  onClearWhere: () => void;
  onClearOrderBy: () => void;
}

/**
 * 表数据视图筛选条：WHERE + ORDER BY 两段式输入（回车生效）+ 生效摘要 + 校验错误提示。
 * 仅限查询当前表数据（校验逻辑在父组件）。
 */
export function TableDataViewFilter({
  whereDraft,
  orderByDraft,
  filter,
  sqlOrderBy,
  sqlError,
  fieldsInfo,
  onWhereChange,
  onOrderByChange,
  onSubmitWhere,
  onSubmitOrderBy,
  onWhereEscape,
  onOrderByEscape,
  onClearWhere,
  onClearOrderBy
}: Props) {
  return (
    <>
      <div className="sql-filter-bar">
        <div className="sql-filter-seg">
          <span className="sql-filter-keyword">WHERE</span>
          <input
            className="table-filter"
            list="sql-where-cols"
            value={whereDraft}
            placeholder="条件，如 id = 1 或 name LIKE '%张%'（回车生效）"
            spellCheck={false}
            onChange={(e) => onWhereChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') onSubmitWhere();
              else if (e.key === 'Escape') onWhereEscape();
            }}
          />
        </div>
        <div className="sql-filter-seg">
          <span className="sql-filter-keyword">ORDER BY</span>
          <input
            className="table-filter"
            list="sql-order-cols"
            value={orderByDraft}
            placeholder="如 id DESC, created_at（回车生效）"
            spellCheck={false}
            onChange={(e) => onOrderByChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') onSubmitOrderBy();
              else if (e.key === 'Escape') onOrderByEscape();
            }}
          />
        </div>
        {/* 列名补全（基于当前表字段，DataGrip 风格轻提示） */}
        <datalist id="sql-where-cols">
          {Object.keys(fieldsInfo).map((c) => (
            <option key={c} value={c} />
          ))}
        </datalist>
        <datalist id="sql-order-cols">
          {Object.keys(fieldsInfo).map((c) => (
            <option key={c} value={c} />
          ))}
        </datalist>
      </div>

      {/* 生效中的筛选/排序摘要（可单独清除） */}
      {(filter || sqlOrderBy) && (
        <div className="sql-filter-active">
          {filter && (
            <span className="sql-filter-active-chip">
              WHERE {filter}
              <button className="sql-filter-clear" title="清除 WHERE 条件" onClick={onClearWhere}>
                ×
              </button>
            </span>
          )}
          {sqlOrderBy && (
            <span className="sql-filter-active-chip">
              ORDER BY {sqlOrderBy}
              <button className="sql-filter-clear" title="清除排序" onClick={onClearOrderBy}>
                ×
              </button>
            </span>
          )}
        </div>
      )}
      {sqlError && <div className="db-error">{sqlError}</div>}
    </>
  );
}
