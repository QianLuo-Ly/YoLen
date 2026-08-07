import type { DbKind } from '@shared/types';
import mssqlLogo from '@/assets/db-logos/mssql.svg';
import mysqlLogo from '@/assets/db-logos/mysql.svg';
import postgresqlLogo from '@/assets/db-logos/postgresql.svg';
import redisLogo from '@/assets/db-logos/redis.svg';
import mongodbLogo from '@/assets/db-logos/mongodb.svg';
import elasticLogo from '@/assets/db-logos/elastic.svg';

/** 官方彩色 logo（devicon / simple-icons，透明背景，商标归各自所有者） */
const LOGOS: Record<DbKind, string> = {
  mssql: mssqlLogo,
  mysql: mysqlLogo,
  postgres: postgresqlLogo,
  redis: redisLogo,
  mongodb: mongodbLogo,
  es: elasticLogo
};

interface Props {
  kind: DbKind;
  size?: number;
}

/** 数据库官方品牌图标：官方彩色矢量（透明背景，无底色块），尺寸按 size 等比缩放 */
export function DbBrandIcon({ kind, size = 18 }: Props) {
  return (
    <img
      src={LOGOS[kind]}
      alt={kind}
      className="db-brand-img"
      style={{ width: size, height: size }}
      draggable={false}
    />
  );
}
