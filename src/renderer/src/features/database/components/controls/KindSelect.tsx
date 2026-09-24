import { DB_KINDS, type DbKind } from '@shared/types';
import { BrandKindSelect } from '@/components/ui/brand/BrandKindSelect';
import { DbBrandIcon } from '@/components/ui/brand/DbBrandIcon';

interface Props {
  value: DbKind;
  onChange: (kind: DbKind) => void;
}

/** 数据库类型选择下拉：薄包装共享 BrandKindSelect（数据与图标来自模块） */
export function KindSelect({ value, onChange }: Props) {
  return (
    <BrandKindSelect
      value={value}
      options={DB_KINDS}
      renderIcon={(kind, size) => <DbBrandIcon kind={kind} size={size} />}
      onChange={onChange}
    />
  );
}
