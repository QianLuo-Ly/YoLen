import type { DbKind } from '@shared/types';
import { useTheme } from '@/providers/ThemeProvider';
import sqlServerLogo from '@/assets/brand/db/sqlServer.svg';
import elasticLogo from '@/assets/brand/db/elasticsearch.svg';
import mariadbLogo from '@/assets/brand/db/mariadb.svg';
import mariadbDarkLogo from '@/assets/brand/db/mariadb_dark.svg';
import mysqlLogo from '@/assets/brand/db/mysql.svg';
import mysqlDarkLogo from '@/assets/brand/db/mysql_dark.svg';
import dorisLogo from '@/assets/brand/db/doris.svg';
import postgresqlLogo from '@/assets/brand/db/postgresql.svg';
import postgresqlDarkLogo from '@/assets/brand/db/postgresql_dark.svg';
import redisLogo from '@/assets/brand/db/redis.svg';
import redisDarkLogo from '@/assets/brand/db/redis_dark.svg';
import mongoLogo from '@/assets/brand/db/mongoDB.svg';
import clickHouseLogo from '@/assets/brand/db/clickHouse.svg';
import influxDbLogo from '@/assets/brand/db/influxDB.svg';
import influxDbDarkLogo from '@/assets/brand/db/influxDB_dark.svg';
import sqliteLogo from '@/assets/brand/db/sqlite.svg';
import sqliteDarkLogo from '@/assets/brand/db/sqlite_dark.svg';
import oracleLogo from '@/assets/brand/db/oracle.svg';
import dmLogo from '@/assets/brand/db/dm.png';
import dmDarkLogo from '@/assets/brand/db/dm_dark.png';
import tidbLogo from '@/assets/brand/db/tidb.svg';
import oceanbaseLogo from '@/assets/brand/db/oceanbase.svg';

/**
 * 数据库品牌图标（DataGrip providers 图标集，正式采用）
 *
 * 来源：DataGrip 2026.2.3 安装目录 lib/intellij.platform.ide.jar → providers/*.svg。
 * 该 jar 属 IntelliJ Platform（Apache-2.0 开源），各 SVG 文件头均带
 * "Copyright ... JetBrains s.r.o. and contributors ... Apache 2.0 license" 声明，已原样保留；
 * 切勿从 DatabaseTools 插件 jar（商业闭源）取资源。
 *
 * 例外：`dm.png` 是官方成品位图（用户提供的达梦官方 PNG，128×128 白底 → 白底转透明后按内容
 * 裁切为 118×118，品牌色 #192780 / #DE1A1B 原样保留，未重绘）。该图标无开源图标集收录，
 * 也无官方 SVG，位图直用保真——**不要再手工矢量化**，手绘版与官方差异明显。
 * `dm_dark.png` 是同一张位图的深色主题变体：只把两种品牌色整体提亮
 * （#192780→#4D63E0、#DE1A1B→#E8483A），形状与 alpha 一个像素都没动——
 * 藏青在深色底上几乎看不见，只剩红色一团，与 mysql_dark / influxDB_dark 的做法一致。
 */
const LOGOS: Record<DbKind, string> = {
  mssql: sqlServerLogo,
  mysql: mysqlLogo,
  mariadb: mariadbLogo,
  doris: dorisLogo,
  tidb: tidbLogo,
  oceanbase: oceanbaseLogo,
  postgres: postgresqlLogo,
  oracle: oracleLogo,
  dm: dmLogo,
  redis: redisLogo,
  mongodb: mongoLogo,
  es: elasticLogo,
  clickhouse: clickHouseLogo,
  influxdb: influxDbLogo,
  sqlite: sqliteLogo
};

/** 深色主题变体（mysql / mariadb / postgresql / redis / sqlite / influxdb / dm 有 _dark 图标，其余固定品牌色两种主题通用） */
const DARK_LOGOS: Partial<Record<DbKind, string>> = {
  mysql: mysqlDarkLogo,
  mariadb: mariadbDarkLogo,
  postgres: postgresqlDarkLogo,
  redis: redisDarkLogo,
  sqlite: sqliteDarkLogo,
  influxdb: influxDbDarkLogo,
  dm: dmDarkLogo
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
