import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DriverRegistryPreset, DriverUpdateInfo } from '@shared/types';
import { dbKindMeta, mqKindMeta, SettingKeys, type DbKind, type MqKind } from '@shared/types';
import { registryHostOf, registryLabelOf, registryUrlOf } from '@shared/driverRegistry';
import { Card } from '@/components/ui/Card';
import { SettingsHeader } from './SettingsHeader';
import { DbBrandIcon } from '@/components/ui/brand/DbBrandIcon';
import { MqBrandIcon } from '@/components/ui/brand/MqBrandIcon';
import { InfoIcon, RefreshIcon } from '@/components/icons';
import {
  notifyDriverDownloading,
  notifyDriverDownloadDone
} from '@/components/ui/driver/driverDownloadEvents';
import { OPEN_SETTINGS_ITEM_EVENT } from '@/features/types';
import { useSettings } from '@/providers/SettingsProvider';
import { showToast } from '@/utils/toast';

/** 清单行 key（module + kind 唯一定位一个驱动） */
const rowKey = (info: Pick<DriverUpdateInfo, 'module' | 'kind'>): string =>
  `${info.module}:${info.kind}`;

/** 行内展示名（渲染层唯一事实源：@shared/types 的 kind meta） */
function driverLabel(info: Pick<DriverUpdateInfo, 'module' | 'kind'>): string {
  return info.module === 'db'
    ? dbKindMeta(info.kind as DbKind).label
    : mqKindMeta(info.kind as MqKind).label;
}

/** 行内品牌 logo（db/mq 各自的官方品牌图标组件，深浅主题自动切换变体） */
function driverIcon(info: Pick<DriverUpdateInfo, 'module' | 'kind'>) {
  return info.module === 'db' ? (
    <DbBrandIcon kind={info.kind as DbKind} size={22} />
  ) : (
    <MqBrandIcon kind={info.kind as MqKind} size={22} />
  );
}

/** 取 semver major（仅用于「官方已发布更高 major」提示；解析失败返回 NaN 不提示） */
function majorOf(version: string): number {
  return Number(version.split('.')[0]);
}

/**
 * 组内排序：可更新置顶 → 已安装（最新）→ 未安装；组内保持 registry 顺序稳定。
 * 纯排序不改变原数组（检查结果按 db→mq registry 顺序返回）；分组在渲染层做。
 */
function sortDrivers(list: DriverUpdateInfo[]): DriverUpdateInfo[] {
  const rank = (info: DriverUpdateInfo): number =>
    info.canUpdate ? 0 : info.installed !== null ? 1 : 2;
  return [...list].sort((a, b) => rank(a) - rank(b));
}

/** 单行操作失败信息（短文案 + 原始错误，后者悬浮可见） */
interface RowError {
  text: string;
  detail?: string;
}

/**
 * 设置面板：驱动管理。
 * 挂载即检查（元数据请求很轻），清单带品牌 logo，可单个更新 / 全部更新 / 下载未装驱动。
 * 更新 = force 重装到源范围内最高版本；跨大版本更新随应用发版走（仅提示不操作）。
 *
 * 提示策略（避免「整片红」）：
 * - 连不上源（network）聚合成顶部一条横幅 + 一键换镜像/去配代理，行内只说「连接失败」
 * - 其它失败（包不存在等）行内给短句，原始错误进悬浮提示
 */
export function DriverSettings() {
  const { get, set } = useSettings();
  /** 当前下载源（official / mirror），持久化在 settings 里 */
  const registry = get<DriverRegistryPreset>(SettingKeys.DRIVER_REGISTRY, 'official');

  const [drivers, setDrivers] = useState<DriverUpdateInfo[] | null>(null);
  // 挂载即检查（元数据请求很轻），初值直接为 true；按钮重查时再置位
  const [checking, setChecking] = useState(true);
  const [checkError, setCheckError] = useState<string | null>(null);
  /** 本次实际使用的源地址（主进程回传，环境变量覆盖时与设置值不同）；
   *  初值按设置项估算（成功返回前 loading 文案与 tooltip 不至于错标成官方源） */
  const [activeRegistry, setActiveRegistry] = useState<string>(() => registryUrlOf(registry));
  /** 更新/下载进行中的行（key = module:kind） */
  const [busy, setBusy] = useState<Set<string>>(new Set());
  /** 单行更新/下载失败原因（成功后清除） */
  const [rowErrors, setRowErrors] = useState<Record<string, RowError>>({});
  /** 卸载后不再 setState（检查/更新是异步任务） */
  const aliveRef = useRef(true);
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const runCheck = useCallback(
    async (next?: DriverRegistryPreset) => {
      const target = next ?? registry;
      setChecking(true);
      setCheckError(null);
      try {
        const res = await window.yolen.checkDriverUpdates(target);
        if (!aliveRef.current) return;
        if (res.ok) {
          setDrivers(res.drivers);
          setActiveRegistry(res.registry);
          setRowErrors({});
        } else {
          setCheckError(res.error ?? '检查失败');
        }
      } catch (e) {
        if (aliveRef.current) setCheckError(e instanceof Error ? e.message : String(e));
      } finally {
        if (aliveRef.current) setChecking(false);
      }
    },
    [registry]
  );

  // 挂载时用的源：用 ref 固化首帧值，避免把 get 放进 effect 依赖（settings 一变就重查一遍）
  const initialRegistryRef = useRef<DriverRegistryPreset>(
    get<DriverRegistryPreset>(SettingKeys.DRIVER_REGISTRY, 'official')
  );

  // 挂载即检查：setState 全部发生在 promise 回调内（对齐 useDriverStatus 模式），
  // 避免在 effect 体内同步 setState 触发级联渲染
  useEffect(() => {
    let cancelled = false;
    window.yolen
      .checkDriverUpdates(initialRegistryRef.current)
      .then((res) => {
        if (cancelled || !aliveRef.current) return;
        if (res.ok) {
          setDrivers(res.drivers);
          setActiveRegistry(res.registry);
          setRowErrors({});
        } else {
          setCheckError(res.error ?? '检查失败');
        }
      })
      .catch((e: unknown) => {
        if (cancelled || !aliveRef.current) return;
        setCheckError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (cancelled || !aliveRef.current) return;
        setChecking(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const setRowBusy = useCallback((key: string, on: boolean) => {
    setBusy((prev) => {
      const next = new Set(prev);
      if (on) next.add(key);
      else next.delete(key);
      return next;
    });
  }, []);

  /** 行操作成功后的本地状态收敛：视为已装到 latestInRange（与主进程实际安装语义一致）。
   *  按 package 匹配而非 kind：mysql / mariadb / doris 三个 kind 共用同一个 mysql2 包，
   *  装完只收敛被点的行会让同行包的其它驱动显示过期状态（再次「更新」会重复整包下载） */
  const markInstalled = useCallback((info: DriverUpdateInfo) => {
    setDrivers((prev) => {
      if (!prev) return prev;
      return sortDrivers(
        prev.map((d) =>
          d.package === info.package && d.latestInRange
            ? { ...d, installed: d.latestInRange, canUpdate: false }
            : d
        )
      );
    });
  }, []);

  /** 更新（force 重装到源范围内最高）/ 下载（未安装）；两者成功后行状态就地收敛 */
  const runRow = useCallback(
    async (info: DriverUpdateInfo, force: boolean) => {
      const key = rowKey(info);
      const label = driverLabel(info);
      setRowErrors((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
      setRowBusy(key, true);
      notifyDriverDownloading(label);
      try {
        const res = force
          ? await window.yolen.updateDriver(info.module, info.kind, registry)
          : info.module === 'db'
            ? await window.yolen.ensureDbDriver(info.kind as DbKind)
            : await window.yolen.ensureMqDriver(info.kind as MqKind);
        if (!aliveRef.current) return;
        if (res.ok) {
          markInstalled(info);
          showToast(`${label} 驱动已${force ? '更新' : '就绪'}`);
        } else {
          // 更新通道额外回传原始错误（errorDetail）；下载通道（ensure*）没有该字段
          const detail = (res as { errorDetail?: string }).errorDetail;
          setRowErrors((prev) => ({
            ...prev,
            [key]: { text: res.error ?? '操作失败', detail }
          }));
          showToast(`${label} 驱动${force ? '更新' : '下载'}失败`);
        }
      } catch (e) {
        if (aliveRef.current) {
          const msg = e instanceof Error ? e.message : String(e);
          setRowErrors((prev) => ({ ...prev, [key]: { text: msg } }));
        }
      } finally {
        notifyDriverDownloadDone();
        if (aliveRef.current) setRowBusy(key, false);
      }
    },
    [markInstalled, registry, setRowBusy]
  );

  /** 全部更新：逐个执行（每个驱动各自清缓存与提示；任一失败不影响其余，结果按行展示）。
   *  同包去重（mysql/mariadb/doris → mysql2）：首个 kind 装完后 markInstalled 会把同包
   *  其余行就地收敛，不去重的话 force 更新会对同一包完整下载 3 次 */
  const updateAll = useCallback(async () => {
    if (!drivers) return;
    const seen = new Set<string>();
    const targets = drivers.filter((d) => {
      if (!d.canUpdate || seen.has(d.package)) return false;
      seen.add(d.package);
      return true;
    });
    for (const target of targets) {
      // 卸载后不再发起新的更新（已启动的按「下载在后台继续」语义在主进程完成）
      if (!aliveRef.current) return;
      await runRow(target, true);
    }
    if (aliveRef.current) showToast('全部驱动更新流程已执行完毕');
  }, [drivers, runRow]);

  /** 切换下载源并立即重查（不等设置落盘：源作为参数直接随请求下发） */
  const switchRegistry = useCallback(
    (next: DriverRegistryPreset) => {
      set(SettingKeys.DRIVER_REGISTRY, next);
      void runCheck(next);
    },
    [runCheck, set]
  );

  /**
   * 分组：数据库 / 消息队列分开列（组内仍按「可更新 → 已安装 → 未安装」排），
   * 避免两类驱动混在一张长表里，找某个驱动要肉眼扫全表。
   */
  const groups = useMemo(() => {
    if (!drivers) return null;
    const ordered = sortDrivers(drivers);
    return (['db', 'mq'] as const)
      .map((module) => {
        const items = ordered.filter((d) => d.module === module);
        return {
          module,
          label: module === 'db' ? '数据库' : '消息队列',
          items,
          updatable: items.filter((d) => d.canUpdate).length
        };
      })
      .filter((group) => group.items.length > 0);
  }, [drivers]);
  const updatableCount = useMemo(() => drivers?.filter((d) => d.canUpdate).length ?? 0, [drivers]);
  /** 可更新驱动涉及的官方包个数（共用包只算一个：mysql2 供 5 种 MySQL 系协议共用）。 */
  const updatablePackages = useMemo(
    () => new Set(drivers?.filter((d) => d.canUpdate).map((d) => d.package)).size,
    [drivers]
  );
  /**
   * 官方包 → 使用它的驱动名清单。多个 kind 映射到同一个 npm 包（mysql2 ← MySQL / MariaDB /
   * Doris / TiDB / OceanBase），磁盘与下载都只有一份；清单里给共用行加标记，
   * 避免「5 行都可更新」被理解成「要点 5 次、下 5 份」。
   */
  const packageUsers = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const d of drivers ?? []) {
      const names = map.get(d.package);
      if (names) names.push(driverLabel(d));
      else map.set(d.package, [driverLabel(d)]);
    }
    return map;
  }, [drivers]);
  const networkFailures = useMemo(
    () => drivers?.filter((d) => d.errorKind === 'network').length ?? 0,
    [drivers]
  );
  /** 第一条网络错误的原始信息（横幅里给出，便于判断是 DNS 还是超时/代理） */
  const firstNetworkDetail = useMemo(
    () => drivers?.find((d) => d.errorKind === 'network')?.errorDetail,
    [drivers]
  );
  /**
   * 源是否被环境变量锁定（企业部署用 YOLEN_NPM_REGISTRY 强制指定）：
   * 实际生效源与设置项推导出的源不一致时，说明界面切换无效，不显示换源按钮，避免点了没反应
   */
  const registryLocked = registryUrlOf(registry) !== activeRegistry;

  /** 单行渲染（数据库 / 消息队列两组共用） */
  const renderRow = (info: DriverUpdateInfo) => {
    const key = rowKey(info);
    const isBusy = busy.has(key);
    const rowError = rowErrors[key];
    /** 使用同一官方包的驱动名（>1 说明是共用包，更新任意一行等于更新整包） */
    const sharedUsers = packageUsers.get(info.package) ?? [];
    /** 已装且已是最新（与 is-latest 着色同条件）：行尾「最新」标记共用这个判断 */
    const isLatest = !info.error && !info.canUpdate && Boolean(info.installed);
    const newerMajor =
      info.latestOverall &&
      info.latestInRange &&
      majorOf(info.latestOverall) > majorOf(info.latestInRange)
        ? info.latestOverall
        : null;
    // 行内状态短句：网络类失败已由横幅统一解释，行里只标「连接失败」，
    // 其它失败给 classify 出的短文案；原始错误统一进 title。
    // 「已安装 x（最新）」压成纯版本号 + 行尾「最新」标记：双列网格下状态列只有 ~110px，
    // 原文案（9 个汉字）会换行把行高撑变，颜色与标记已经表达了「已装且最新」
    const statusText = info.error
      ? info.errorKind === 'network' && networkFailures > 0
        ? '连接失败'
        : info.error
      : info.canUpdate
        ? `${info.installed} → ${info.latestInRange}`
        : info.installed
          ? info.installed
          : '未安装';
    return (
      <div className="drvlist-row" key={key}>
        <span className="drvlist-row-icon">{driverIcon(info)}</span>
        <span className="drvlist-row-title">{driverLabel(info)}</span>
        <span
          className="drvlist-row-pkg"
          title={
            sharedUsers.length > 1
              ? `${info.package} —— ${sharedUsers.join(' / ')} 共用此包，更新一次即可`
              : info.package
          }
        >
          <span className="drvlist-row-pkg-name">{info.package}</span>
          {sharedUsers.length > 1 && (
            <span className="drvlist-share-tag">共用 {sharedUsers.length}</span>
          )}
        </span>
        <span
          className={`drvlist-row-status${
            info.error
              ? ' is-error'
              : info.canUpdate
                ? ' is-update'
                : info.installed
                  ? ' is-latest'
                  : ' is-missing'
          }`}
          title={info.errorDetail ?? info.package}
        >
          {statusText}
          {isLatest && <span className="drvlist-latest-tag">最新</span>}
          {newerMajor && (
            // 完整解释进 title：双列下状态列放不下整句，只留「官方 x.y」提示
            <span
              className="drvlist-major-hint"
              title={`官方已发布 ${newerMajor}，需升级 YoLen 后更新`}
            >
              官方 {newerMajor}
            </span>
          )}
          {rowError && (
            <span className="drvlist-major-hint" title={rowError.detail}>
              操作失败：{rowError.text}
            </span>
          )}
        </span>
        {info.canUpdate ? (
          <button
            className="update-check-btn"
            disabled={isBusy}
            onClick={() => void runRow(info, true)}
          >
            <RefreshIcon size={12} className={isBusy ? 'drvlist-spin' : undefined} />
            {isBusy ? '更新中…' : '更新'}
          </button>
        ) : info.installed ? null : (
          <button
            className="update-check-btn"
            disabled={isBusy || !info.latestInRange}
            onClick={() => void runRow(info, false)}
          >
            {isBusy ? '下载中…' : '下载'}
          </button>
        )}
      </div>
    );
  };

  return (
    <div className="settings-section drvlist-section">
      <SettingsHeader title="驱动管理" description="数据库 / 消息队列驱动的下载与更新" />

      <Card title="驱动清单">
        <div className="drvlist-head">
          <p className="settings-desc">
            {/* 用表达式承载文案：JSX 文本换行会被折叠成空格，中英混排处会出现多余间隙 */}
            {
              '更新检查覆盖全部已安装驱动：应用向 npm 源并发查询，并在版本约束范围内升级至可用的最高版本。多个协议共用同一个 npm 包时仅安装一份（如 MySQL 协议族共用 mysql2）；超出该约束的大版本更新随应用升级一并提供。'
            }
          </p>
          {/* 当前源：换镜像后这里立即反映（环境变量强制指定时不可切换，只作展示） */}
          <span
            className="drvlist-source"
            title={
              registryLocked
                ? `由环境变量 YOLEN_NPM_REGISTRY 指定：${activeRegistry}`
                : activeRegistry
            }
          >
            检查源：{registryHostOf(activeRegistry)}
            <span className="drvlist-source-tag">{registryLabelOf(activeRegistry)}</span>
            {!registryLocked && (
              <button
                className="drvlist-link-btn"
                disabled={checking}
                onClick={() => switchRegistry(registry === 'official' ? 'mirror' : 'official')}
              >
                {registry === 'official' ? '改用国内镜像' : '恢复官方源'}
              </button>
            )}
          </span>
        </div>

        <div className="drvlist-actions">
          <button className="update-check-btn" disabled={checking} onClick={() => void runCheck()}>
            <RefreshIcon size={14} className={checking ? 'drvlist-spin' : undefined} />
            {checking ? '检查中…' : '检查更新'}
          </button>
          {updatableCount > 0 && (
            <button
              className="update-download-btn"
              disabled={busy.size > 0}
              title={`${updatableCount} 个驱动可更新，涉及 ${updatablePackages} 个官方包（共用包只下载一次）`}
              onClick={() => void updateAll()}
            >
              全部更新（{updatableCount}）
            </button>
          )}
        </div>

        {/* 连不上源：所有行都是同一原因，聚合成一条横幅 + 可执行操作，不逐行重复报错 */}
        {networkFailures > 0 && (
          <div className="drvlist-banner">
            <span className="drvlist-banner-icon">
              <InfoIcon size={16} />
            </span>
            <div className="drvlist-banner-body">
              <span className="drvlist-banner-title">
                无法连接 {registryHostOf(activeRegistry)}
              </span>
              <span className="drvlist-banner-desc">
                {networkFailures} 个驱动检查失败，多因当前网络无法直连该源导致。
                {registry === 'official'
                  ? '可改用国内镜像（npmmirror）立即重试，或在「代理」中配置出网代理。'
                  : '请在「代理」中配置出网代理后重试，或恢复官方源。'}
              </span>
              {firstNetworkDetail && (
                <span className="drvlist-banner-detail" title={firstNetworkDetail}>
                  {firstNetworkDetail}
                </span>
              )}
            </div>
            <div className="drvlist-banner-actions">
              {registry === 'official' && !registryLocked && (
                <button
                  className="update-download-btn"
                  disabled={checking}
                  onClick={() => switchRegistry('mirror')}
                >
                  {checking ? '切换中…' : '改用国内镜像重试'}
                </button>
              )}
              <button
                className="update-check-btn"
                disabled={checking}
                onClick={() => void runCheck()}
              >
                重试
              </button>
              <button
                className="drvlist-link-btn"
                onClick={() =>
                  window.dispatchEvent(
                    new CustomEvent(OPEN_SETTINGS_ITEM_EVENT, { detail: 's-proxy' })
                  )
                }
              >
                配置代理
              </button>
            </div>
          </div>
        )}

        {checkError && (
          <div className="drvlist-banner is-error">
            <div className="drvlist-banner-body">
              <span className="drvlist-banner-title">检查失败</span>
              <span className="drvlist-banner-desc">{checkError}</span>
            </div>
            <div className="drvlist-banner-actions">
              <button className="update-check-btn" onClick={() => void runCheck()}>
                重试
              </button>
            </div>
          </div>
        )}

        {!groups && checking && (
          <p className="drvlist-loading">
            <span className="driver-spinner" />
            正在向 {registryHostOf(activeRegistry)} 并发查询版本信息…
          </p>
        )}

        {groups && (
          <div className="drvlist">
            {groups.map((group) => (
              <div className="drvlist-group" key={group.module}>
                {/* 分组头粘在滚动容器顶部：长清单滚到中段也知道当前是哪一类 */}
                <div className="drvlist-group-head">
                  <span className="drvlist-group-title">{group.label}</span>
                  <span className="drvlist-group-count">{group.items.length}</span>
                  {group.updatable > 0 && (
                    <span className="drvlist-group-update">{group.updatable} 个可更新</span>
                  )}
                </div>
                {group.items.map((info) => renderRow(info))}
              </div>
            ))}
          </div>
        )}
      </Card>
    </div>
  );
}
