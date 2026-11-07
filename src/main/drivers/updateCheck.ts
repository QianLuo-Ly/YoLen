import { mapWithLimit, messageOf } from '@shared/utils';
import type { DriverModule, DriverUpdateCheckResult, DriverUpdateInfo } from '@shared/types';
import { DB_DRIVERS, MQ_DRIVERS, type DriverSpec } from './registry';
import {
  bustPackumentCache,
  getPackument,
  installedVersionOf,
  pickVersion,
  resolveRegistry
} from './install';
import { classifyDriverError } from './driverErrors';
import { isUpdateAvailable } from './versionCheck';

/**
 * 驱动更新检查（设置页「驱动管理」的数据源）。
 *
 * 对 DB/MQ 每个驱动：读磁盘已装版本 + 拉 npm 元数据，算出「范围内最新版本」。
 * 只提示范围内（semver `^`）更新——跨大版本可能需要适配代码变更，随应用发版走；
 * dist-tags.latest 一并返回供 UI 提示「存在更新的 major，需升级 YoLen」。
 *
 * 单驱动失败（网络不通 / 该包元数据异常）只影响该条目的 error 字段，不拖垮整份清单；
 * 失败按 driverErrors 归类（network / other），渲染层据此把「整片连不上源」聚合成一条横幅，
 * 而不是 16 行重复同一句报错。
 *
 * 源：入参 registry（设置页显式传入）优先，缺省按环境变量 > 设置项解析。
 */

/** 检查清单条目：module + kind + 官方包规格（module/kind 供渲染层映射品牌图标与名称） */
interface CheckEntry {
  module: DriverModule;
  kind: string;
  spec: DriverSpec;
}

/** 检查并发上限：元数据请求体量小，比安装器（6）更激进也不会打爆源 */
const CHECK_CONCURRENCY = 10;

function buildEntries(): CheckEntry[] {
  return [
    ...(Object.entries(DB_DRIVERS) as Array<[string, DriverSpec]>).map(([kind, spec]) => ({
      module: 'db' as const,
      kind,
      spec
    })),
    ...(Object.entries(MQ_DRIVERS) as Array<[string, DriverSpec]>).map(([kind, spec]) => ({
      module: 'mq' as const,
      kind,
      spec
    }))
  ];
}

/** 单驱动检查：读磁盘版本 + 拉元数据；失败降级为该条目 error（installed 仍尽量回传） */
async function checkOne(entry: CheckEntry, registry: string): Promise<DriverUpdateInfo> {
  const { module, kind, spec } = entry;
  const installed = installedVersionOf(spec.package);
  const base = { module, kind, spec, package: spec.package, installed };
  try {
    const packument = await getPackument(spec.package, registry);
    const meta = pickVersion(packument, spec.version);
    return {
      ...base,
      latestInRange: meta.version,
      canUpdate: isUpdateAvailable(installed, meta.version),
      latestOverall: packument['dist-tags']?.latest
    };
  } catch (error) {
    const info = classifyDriverError(error);
    return {
      ...base,
      latestInRange: null,
      canUpdate: false,
      error: info.message,
      errorKind: info.kind,
      errorDetail: info.detail
    };
  }
}

/**
 * 检查全部 DB/MQ 驱动的更新状态（调用前清 packument 缓存，保证每次都是新鲜元数据）。
 * 返回的 registry 是本次实际使用的源地址，供界面展示「检查源」。
 */
export async function checkDriverUpdates(
  registryOverride?: string
): Promise<DriverUpdateCheckResult> {
  const registry = await resolveRegistry(registryOverride);
  try {
    bustPackumentCache();
    const drivers = await mapWithLimit(buildEntries(), CHECK_CONCURRENCY, (entry) =>
      checkOne(entry, registry)
    );
    return { ok: true, drivers, registry };
  } catch (error) {
    return { ok: false, drivers: [], registry, error: messageOf(error) };
  }
}
