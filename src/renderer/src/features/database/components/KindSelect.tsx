import { useEffect, useState } from 'react';
import { DB_KINDS, dbKindMeta, type DbKind } from '@shared/types';
import { DbBrandIcon } from './DbBrandIcon';

interface Props {
  value: DbKind;
  onChange: (kind: DbKind) => void;
}

/** 数据库类型选择下拉：当前类型显示 logo + 名称，点击展开全部类型（带 logo/端口），避免卡片流滚动 */
export function KindSelect({ value, onChange }: Props) {
  const [open, setOpen] = useState(false);
  const meta = dbKindMeta(value);

  // 点击外部 / Esc 关闭下拉
  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('click', close);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div className="kind-select">
      <button
        className="kind-select-trigger"
        onClick={(e) => {
          e.stopPropagation();
          setOpen((o) => !o);
        }}
        aria-haspopup="listbox"
        aria-expanded={open}
      >
        <span className="kind-select-icon">
          <DbBrandIcon kind={value} size={20} />
        </span>
        <span className="kind-select-label">{meta.label}</span>
        <span className="kind-select-desc">{meta.description}</span>
        <span className="kind-select-arrow">{open ? '▴' : '▾'}</span>
      </button>
      {open && (
        <div className="kind-select-menu" role="listbox">
          {DB_KINDS.map((k) => (
            <button
              key={k.kind}
              role="option"
              aria-selected={k.kind === value}
              className={`kind-select-item${k.kind === value ? ' active' : ''}`}
              onClick={(e) => {
                e.stopPropagation();
                onChange(k.kind);
                setOpen(false);
              }}
            >
              <span className="kind-select-icon">
                <DbBrandIcon kind={k.kind} size={18} />
              </span>
              <span className="kind-select-item-label">{k.label}</span>
              <span className="kind-select-item-desc">{k.description}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
