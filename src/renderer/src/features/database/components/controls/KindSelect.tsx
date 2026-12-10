import { DB_KINDS, type DbKind } from '@shared/types';
import { DbBrandIcon } from '@/components/ui/brand/DbBrandIcon';
import { BrandKindSelect, type BrandKindGroup } from '@/components/ui/brand/BrandKindSelect';

interface Props {
  value: DbKind;
  onChange: (kind: DbKind) => void;
}

/** 分组标签顺序 = 菜单展示顺序（全部为中文文字标签） */
const KIND_GROUP_ORDER = ['关系型', '非关系型', '分析型', '时序型'] as const;

/**
 * Beta 徽标（类型选择卡片）：标注新接入、仅验证过基础部署形态的类型。
 * 约束：摘标前需完成连接 / 元数据 / 读写 / 取消的真实例验证。
 * 限制：仅反映验证覆盖度，不等同于功能完整度清单。
 */
const BETA_KINDS: Partial<Record<DbKind, string>> = {
  tidb: 'Beta',
  oceanbase: 'Beta',
  // 达梦：连接/元数据/读写/导入已对真实例验证，尚缺取消与 SSL 两条通道（驱动能力上限）
  dm: 'Beta'
};

/**
 * kind → 分组标签。Record 约束保证穷尽性：新增 DbKind 漏登记时编译期报错，
 * 不会出现「新类型在下拉里消失」的静默回归。标签必须是 KIND_GROUP_ORDER 的成员。
 */
const KIND_GROUP_LABEL: Record<DbKind, (typeof KIND_GROUP_ORDER)[number]> = {
  mysql: '关系型',
  mariadb: '关系型',
  postgres: '关系型',
  oracle: '关系型',
  // 达梦 DM8：国产关系型（Oracle 语法族），已对真实例验证连接/元数据/读写
  dm: '关系型',
  mssql: '关系型',
  sqlite: '关系型',
  // TiDB（HTAP）/ OceanBase（OLTP）主用途仍是事务型，与 Doris/ClickHouse 的纯分析定位不同
  tidb: '关系型',
  oceanbase: '关系型',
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
    description: m.description,
    badge: BETA_KINDS[m.kind]
  }))
}));

/**
 * 数据库类型选择：收起时一行（当前类型 logo + 名称 + 端口），
 * 点击展开悬浮分组面板——组头标签 + 一行 3 个卡片，按
 * 「关系型 / 分析型 / 非关系型 / 时序型」分区。悬浮层绝对定位，
 * 不占弹窗布局空间，表单不会被推挤。
 */
export function KindSelect({ value, onChange }: Props) {
  return (
    <BrandKindSelect
      value={value}
      groups={GROUPS}
      renderIcon={(kind, size) => <DbBrandIcon kind={kind} size={size} />}
      // 无头浏览器实测内容自然高度 336px（6 行卡片 + 4 组头 + 组间距/内边距）；
      // 上限 360 留 24px 余量应对字体渲染差异，保证全展开无滚动条。
      // 关系型增至 8 项后为 3 行，TiDB / OceanBase 落在第 3 行，320 时需滚动才看得见。
      // 面板为悬浮层不占布局空间，不会推挤下方表单
      menuMaxHeight={360}
      onChange={onChange}
    />
  );
}
