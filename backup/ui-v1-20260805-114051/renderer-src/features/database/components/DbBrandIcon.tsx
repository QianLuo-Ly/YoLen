import { siMysql, siPostgresql } from 'simple-icons';
import type { DbKind } from '@shared/types';

/** 官方品牌矢量路径与识别色（simple-icons，商标归各自所有者） */
const BRAND: Record<DbKind, { path: string; color: string }> = {
  mysql: { path: siMysql.path, color: `#${siMysql.hex}` },
  postgres: { path: siPostgresql.path, color: `#${siPostgresql.hex}` }
};

interface Props {
  kind: DbKind;
  size?: number;
}

/** 数据库官方品牌图标（MySQL 海豚 / PostgreSQL 大象） */
export function DbBrandIcon({ kind, size = 18 }: Props) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} role="img" aria-label={kind}>
      <path d={BRAND[kind].path} fill={BRAND[kind].color} />
    </svg>
  );
}
