import { DB_KINDS, type DbKind } from '@shared/types';
import { DbBrandIcon } from '@/components/ui/brand/DbBrandIcon';
import {
  BrandKindSelect,
  type BrandKindGroup
} from '@/components/ui/brand/BrandKindSelect';

interface Props {
  value: DbKind;
  onChange: (kind: DbKind) => void;
}

/** 分组标签顺序 = 菜单展示顺序（全部为中文文字标签） */
const KIND_GROUP_ORDER = ['关系型', '分析型', '非关系型', '时序型'] as const;

/**
 * kind → 分组标签。Record 约束保证穷尽性：新增 DbKind 漏登记时编译期报错，
 * 不会出现「新类型在下拉里消失」的静默回归。标签必须是 KIND_GROUP_ORDER 的成员。
 */
const KIND_GROUP_LABEL: Record<DbKind, (typeof KIND_GROUP_ORDER)[number]> = {
  mysql: '关系型',
  mariadb: '关系型',
  postgres: '关系型',
  oracle: '关系型',
  mssql: '关系型',
  sqlite: '关系型',
  doris: '分析型',
  clickhouse: '分析型',
  redis: '非关系型',
  mongodb: '非关系型',
  es: '非关系型',
  influxdb: '时序型'
};

/** 分组菜单数据（组内保持 DB_KINDS 登记顺序；卡片 title 提示端口 / 文件型） */
const GROUPS: BrandKindGroup<DbKind>[] = KIND_GROUP_ORDER.map((label) => ({
  label,
  options: DB_KINDS.filter((m) => KIND_GROUP_LABEL[m.kind] === label).map((m) => ({
    kind: m.kind,
    label: m.label,
    description: m.description
  }))
}));

/**
 * 数据库类型选择：收起时一行（当前类型 logo + 名称 + 端口），
 * 点击展开悬浮分组面板——组头标签 + 一行 4 个卡片，按
 * 「关系型 / 分析型 / 非关系型 / 时序型」分区。悬浮层绝对定位，
 * 不占弹窗布局空间，表单不会被推挤。
 */
export function KindSelect({ value, onChange }: Props) {
  return (
    <BrandKindSelect
      value={value}
      groups={GROUPS}
      renderIcon={(kind, size) => <DbBrandIcon kind={kind} size={size} />}
      // 5 行卡片 + 4 个组头约 260px，超出默认 6 行可视高度，调高减少滚动（超出仍滚动）
      menuMaxHeight={288}
      onChange={onChange}
    />
  );
}
