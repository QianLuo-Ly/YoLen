import { DB_KINDS, type DbKind } from '@shared/types';
import { DbBrandIcon } from '@/components/ui/brand/DbBrandIcon';

interface Props {
  value: DbKind;
  onChange: (kind: DbKind) => void;
}

/**
 * 数据库类型选择：一行 4 个的卡片网格（logo + 名称，选中态高亮）。
 *
 * 为什么不用下拉：类型已达 11 种，下拉展开后要滚动才能看全，
 * 摊开成网格可一眼扫到全部类型，少一次点击。
 * 描述（端口 / 文件型）放 title 提示，避免卡片内换行撑高。
 */
export function KindSelect({ value, onChange }: Props) {
  return (
    <div className="kind-grid" role="radiogroup" aria-label="数据库类型">
      {DB_KINDS.map((meta) => {
        const active = meta.kind === value;
        return (
          <button
            key={meta.kind}
            type="button"
            role="radio"
            aria-checked={active}
            title={meta.description}
            className={`kind-grid-item${active ? ' active' : ''}`}
            onClick={() => onChange(meta.kind)}
          >
            <DbBrandIcon kind={meta.kind} size={20} />
            <span className="kind-grid-label">{meta.label}</span>
          </button>
        );
      })}
    </div>
  );
}
