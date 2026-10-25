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
const KIND_GROUP_ORDER = ['关系型', '非关系型', '分析型', '时序型'] as const;

/**
 * Beta 徽标（类型选择卡片上显示）：支持尚未达到「正式」标准的类型。
 * 判定基准 = 常见部署形态能否正常用：
 * - mongodb：TLS 完全缺失（连接 URI 写死 mongodb:// 无 ssl 参数），
 *   Atlas / 云托管实例（强制 TLS）直接连不上，仅本地无认证可裸连；
 * - es：TLS 无表单支持（需在 host 手打 https:// 前缀才走加密），
 *   且空用户名场景存在丢失凭据的已知缺陷；
 * - influxdb：数据只读预览（时序点不可编辑）、无 Bucket 管理、Flux 控制台无补全。
 *
 * 擦边但不挂的类型：redis（缺 TLS 但其余功能完整、取消属硬限制）、
 * oracle（缺 mTLS 证书通道，基本 TLS 可用）。补齐后从此处移除即可。
 */
const BETA_KINDS: Partial<Record<DbKind, string>> = {
  mongodb: 'Beta',
  es: 'Beta',
  influxdb: 'Beta'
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
      // 内容自然高度 ≈ 5 行卡片(175px) + 4 组头(88px) + 组间距/内边距(38px) ≈ 300px；
      // 上限 320 = 内容全展开无滚动条，且不触及下方表单区（面板为悬浮层不占布局）
      menuMaxHeight={320}
      onChange={onChange}
    />
  );
}
