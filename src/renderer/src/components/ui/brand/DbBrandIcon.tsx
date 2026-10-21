import type { DbKind } from '@shared/types';
import { useTheme } from '@/providers/ThemeProvider';
import sqlServerLogo from '@/assets/db-logos/sqlServer.svg';
import elasticLogo from '@/assets/db-logos/elasticsearch.svg';
import mariadbLogo from '@/assets/db-logos/mariadb.svg';
import mariadbDarkLogo from '@/assets/db-logos/mariadb_dark.svg';
import mysqlLogo from '@/assets/db-logos/mysql.svg';
import mysqlDarkLogo from '@/assets/db-logos/mysql_dark.svg';
import dorisLogo from '@/assets/db-logos/doris.svg';
import postgresqlLogo from '@/assets/db-logos/postgresql.svg';
import postgresqlDarkLogo from '@/assets/db-logos/postgresql_dark.svg';
import redisLogo from '@/assets/db-logos/redis.svg';
import redisDarkLogo from '@/assets/db-logos/redis_dark.svg';
import mongoLogo from '@/assets/db-logos/mongoDB.svg';
import clickHouseLogo from '@/assets/db-logos/clickHouse.svg';
import influxDbLogo from '@/assets/db-logos/influxDB.svg';
import influxDbDarkLogo from '@/assets/db-logos/influxDB_dark.svg';
import sqliteLogo from '@/assets/db-logos/sqlite.svg';
import sqliteDarkLogo from '@/assets/db-logos/sqlite_dark.svg';
import oracleLogo from '@/assets/db-logos/oracle.svg';

/**
 * 数据库品牌图标（DataGrip providers 图标集，正式采用）
 *
 * 来源：DataGrip 2026.2.3 安装目录 lib/intellij.platform.ide.jar → providers/*.svg。
 * 该 jar 属 IntelliJ Platform（Apache-2.0 开源），各 SVG 文件头均带
 * "Copyright ... JetBrains s.r.o. and contributors ... Apache 2.0 license" 声明，已原样保留；
 * 切勿从 DatabaseTools 插件 jar（商业闭源）取资源。
 */
const LOGOS: Record<DbKind, string> = {
  mssql: sqlServerLogo,
  mysql: mysqlLogo,
  mariadb: mariadbLogo,
  doris: dorisLogo,
  postgres: postgresqlLogo,
  oracle: oracleLogo,
  redis: redisLogo,
  mongodb: mongoLogo,
  es: elasticLogo,
  clickhouse: clickHouseLogo,
  influxdb: influxDbLogo,
  sqlite: sqliteLogo
};

/** 深色主题变体（仅 mysql / mariadb / postgresql / redis / sqlite / influxdb 有 _dark 图标，其余固定品牌色两种主题通用） */
const DARK_LOGOS: Partial<Record<DbKind, string>> = {
  mysql: mysqlDarkLogo,
  mariadb: mariadbDarkLogo,
  postgres: postgresqlDarkLogo,
  redis: redisDarkLogo,
  sqlite: sqliteDarkLogo,
  influxdb: influxDbDarkLogo
};

interface Props {
  kind: DbKind;
  size?: number;
}

/** 数据库官方品牌图标：官方彩色矢量（透明背景，无底色块），尺寸按 size 等比缩放，深色主题自动切换 _dark 变体 */
export function DbBrandIcon({ kind, size = 18 }: Props) {
  const { resolved } = useTheme();
  const src = (resolved === 'dark' ? DARK_LOGOS[kind] : undefined) ?? LOGOS[kind];
  return (
    <img
      src={src}
      alt={kind}
      className="db-brand-img"
      style={{ width: size, height: size }}
      draggable={false}
    />
  );
}
