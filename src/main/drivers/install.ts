import { app } from 'electron';
import { existsSync, readdirSync, readFileSync } from 'fs';
import { mkdir, rename, rm, writeFile } from 'fs/promises';
import { join } from 'path';
import { Module, createRequire } from 'module';
import { createHash, randomBytes } from 'crypto';
import { tmpdir } from 'os';
import { pathToFileURL } from 'url';
import { lazyRequire } from '../lazyRequire';
import { loadSemver } from '../semver';
import { proxyFetch } from '../proxy';
import { readStoreValue } from '../ipc/handlers/store';
import { messageOf, mapWithLimit } from '@shared/utils';
import { SettingKeys } from '@shared/types/settings';
import type { DriverSpec } from './registry';
import { OFFICIAL_REGISTRY, registryUrlOf } from '@shared/driverRegistry';

/**
 * 职责：驱动官方下载 / 安装器。递归安装官方包及其 dependencies 到
 *       userData/drivers/node_modules/，运行时经 createRequire / dynamic import 加载。
 * 约束：只从官方 npm registry（或用户选定的可信镜像）取包，YoLen 不维护任何驱动下载源；
 *       出网统一经 proxyFetch——设置页的 HTTP 代理是内网环境下载驱动的唯一通道。
 * 源优先级：环境变量 YOLEN_NPM_REGISTRY > 设置项 drivers.registry（官方源 / 国内镜像）> 官方源。
 *       国内直连 registry.npmjs.org 普遍超时，设置页可一键切镜像（见 registrySource.ts）。
 */
const ENV_REGISTRY = process.env.YOLEN_NPM_REGISTRY;

/** 下载源协议白名单：仅允许 https（镜像/环境变量重定向时拒绝明文降级，防中间人劫持） */
function assertHttpsUrl(url: string, label: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`${label}地址非法：${url}`);
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`${label}仅支持 https 协议（当前 ${parsed.protocol}//），已拒绝：${url}`);
  }
}

// 启动即校验环境变量注入源的协议（必须 https）
if (ENV_REGISTRY) assertHttpsUrl(ENV_REGISTRY, 'npm 源');

/** 设置读取结果缓存（毫秒）：一次检查会发起几十次元数据请求，不必每次都读一遍存储文件 */
const REGISTRY_CACHE_TTL_MS = 1_000;
let registryCache: { at: number; url: string } | null = null;

/**
 * 当前生效的源地址：环境变量 > 设置项 drivers.registry > 官方源。
 * 设置值经 registryUrlOf 校验（只接受 https），非法值回落官方源而不报错。
 */
export async function activeRegistryUrl(): Promise<string> {
  if (ENV_REGISTRY) return ENV_REGISTRY;
  const now = Date.now();
  if (registryCache && now - registryCache.at < REGISTRY_CACHE_TTL_MS) return registryCache.url;
  let url = OFFICIAL_REGISTRY;
  try {
    const settings = await readStoreValue('settings');
    if (settings && typeof settings === 'object' && !Array.isArray(settings)) {
      url = registryUrlOf((settings as Record<string, unknown>)[SettingKeys.DRIVER_REGISTRY]);
    }
  } catch {
    // 存储读失败按官方源处理：不阻断安装，真实错误会在实际请求时暴露
  }
  registryCache = { at: now, url };
  return url;
}

/**
 * 解析本次请求实际使用的源：环境变量（企业强制配置）优先级最高，
 * 其次调用方显式传入（设置页刚切源），最后按设置项解析。
 * 统一在 getPackument 与 updateCheck 使用，保证「界面显示源」与「实际请求源」永远一致。
 */
export async function resolveRegistry(override?: string): Promise<string> {
  if (ENV_REGISTRY) return ENV_REGISTRY;
  return override ?? (await activeRegistryUrl());
}

/** npm 官方包名合法性（防路径穿越：包名不可含 ../ 或绝对路径） */
const PACKAGE_NAME_RE = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;

function assertPackageName(name: string): void {
  if (!PACKAGE_NAME_RE.test(name)) {
    throw new Error(`非法包名：${name}`);
  }
}

/** npm 官方缩略元数据（install-v1）中的单版本信息 */
interface NpmVersionMeta {
  version: string;
  dependencies?: Record<string, string>;
  /** 平台可选依赖（如 @node-rs/* 的各平台原生绑定）声明不兼容时按 npm 语义跳过 */
  optionalDependencies?: Record<string, string>;
  /** 支持的操作系统（npm 语义：支持 ! 前缀取反，如 ["!win32"]） */
  os?: string[];
  /** 支持的 CPU 架构（同 os 的取反语义） */
  cpu?: string[];
  dist?: { tarball?: string; integrity?: string };
}

interface NpmPackument {
  name: string;
  versions: Record<string, NpmVersionMeta>;
  /** dist-tags（检查驱动更新时取 latest 展示「需升级 YoLen 才能跨大版本」的提示） */
  'dist-tags'?: { latest?: string };
}

/** 并发上限：避免同时打爆官方源触发限流（限流表现为 tarball 下载超时） */
const MAX_CONCURRENCY = 6;
/** npm 元数据大小上限：20MB（缩略 install-v1 元数据应为 MB 级，防恶意巨包撑爆内存） */
const MAX_PACKUMENT_BYTES = 20 * 1024 * 1024;
/** 驱动 tarball 大小上限：200MB（含原生绑定的大包也远小于此） */
const MAX_TARBALL_BYTES = 200 * 1024 * 1024;

/** 响应体超限错误：不重试（换多少次都还是超限） */
export class ResponseLimitError extends Error {
  constructor(label: string, maxBytes: number) {
    super(`${label}超过 ${Math.round(maxBytes / 1024 / 1024)}MB 上限，已拒绝下载`);
    this.name = 'ResponseLimitError';
  }
}

/**
 * 流式读取响应体并累计字节数；超限即 abort 并抛 ResponseLimitError。
 * @param response fetch 响应（body 为空视为异常）
 * @param maxBytes 允许的最大累计字节数
 * @param label 错误文案中的资源名
 * @returns 完整字节缓冲
 */
export async function readResponseWithLimit(
  response: Response,
  maxBytes: number,
  label: string
): Promise<Buffer> {
  if (!response.body) throw new Error(`${label}响应体为空`);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new ResponseLimitError(label, maxBytes);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}

/**
 * 仅网络错误 / 5xx 重试；4xx 与体积超限重试无意义
 * @param error 捕获到的异常
 * @returns 是否值得重试
 */
export function isRetryableFetchError(error: unknown): boolean {
  if (error instanceof ResponseLimitError) return false;
  const status = (error as { status?: unknown }).status;
  if (typeof status === 'number') return status >= 500;
  return true;
}

/** 驱动统一管理目录：userData/drivers（旧版单文件产物 *.cjs 会被清理） */
function driversDir(): string {
  return join(app.getPath('userData'), 'drivers');
}

function nodeModulesDir(): string {
  return join(driversDir(), 'node_modules');
}

/**
 * 驱动 node_modules 目录（绝对路径）。
 *
 * 供 **worker 线程** 使用：worker 不是 Electron 的主进程/渲染进程，
 * 里面 `require('electron')` 拿到的是可执行文件路径字符串，`app.getPath()` 直接抛错。
 * 所以驱动目录必须由主线程算好、经 workerData 传进去。
 */
export function driversNodeModulesDir(): string {
  return nodeModulesDir();
}

/** 已安装的官方包名 → 版本（会话内缓存，避免重复读盘） */
const installedVersions = new Map<string, string>();

/** 官方包是否已安装，返回磁盘上的版本（未安装返回 null）。导出供 updateCheck 读取展示 */
export function installedVersionOf(name: string): string | null {
  const pkgJson = join(nodeModulesDir(), name, 'package.json');
  if (!existsSync(pkgJson)) return null;
  try {
    const version = JSON.parse(readFileSync(pkgJson, 'utf8')).version as string;
    return typeof version === 'string' ? version : null;
  } catch {
    return null;
  }
}

/** 官方包是否已安装且版本满足范围 */
function isSatisfied(name: string, range: string): boolean {
  const loadSatisfied = (version: string): boolean =>
    loadSemver().satisfies(version, range) &&
    existsSync(join(nodeModulesDir(), name, 'package.json'));
  // 会话缓存命中也要核对磁盘：安装中断留下的残缺目录（package.json 未写出）
  // 会被误判为已安装，运行时报难懂的模块加载错误
  const cached = installedVersions.get(name);
  if (cached && loadSatisfied(cached)) return true;
  const installed = installedVersionOf(name);
  if (installed && loadSatisfied(installed)) {
    installedVersions.set(name, installed);
    return true;
  }
  return false;
}

/** 官方 registry 元数据（install-v1 缩略格式，包与依赖递归共用；会话内缓存） */
const packumentCache = new Map<string, Promise<NpmPackument>>();

/**
 * 清空 packument 会话缓存（检查驱动更新前必须调用）：
 * 缓存是启动到当前的永久快照，不清空则第二次检查永远拿到旧元数据，「检查更新」变成摆设。
 */
export function bustPackumentCache(): void {
  packumentCache.clear();
}

/**
 * 拉取 registry 元数据（install-v1 缩略格式；导出供 updateCheck 复用同一出网路径与缓存）。
 * `registryOverride` 由设置页检查/更新显式传入（用户刚点「换镜像」时不必等存储落盘）；
 * 缺省时按 activeRegistryUrl 解析。缓存键含源地址：换源后不会命中旧源的快照。
 */
export async function getPackument(name: string, registryOverride?: string): Promise<NpmPackument> {
  const registry = await resolveRegistry(registryOverride);
  const cacheKey = `${registry}|${name}`;
  let pending = packumentCache.get(cacheKey);
  if (!pending) {
    pending = (async () => {
      const url = `${registry}/${name}`;
      assertHttpsUrl(url, 'npm 源');
      // 统一出网入口：启用代理时经配置的 HTTP 代理拉取元数据（内网强制出网场景必需）
      const response = await proxyFetch(url, {
        headers: { Accept: 'application/vnd.npm.install-v1+json' },
        signal: AbortSignal.timeout(30_000)
      });
      if (!response.ok) {
        throw new Error(`npm 源请求失败：HTTP ${response.status}（${url}）`);
      }
      const bytes = await readResponseWithLimit(response, MAX_PACKUMENT_BYTES, 'npm 元数据');
      return JSON.parse(bytes.toString('utf8')) as NpmPackument;
    })();
    // 失败不缓存：一次网络抖动 / 限流不能让该包在会话内永远装不上
    pending.catch(() => packumentCache.delete(cacheKey));
    packumentCache.set(cacheKey, pending);
  }
  return pending;
}

/** 在官方元数据中挑选满足范围的最新版本（导出供 updateCheck 计算可更新版本） */
export function pickVersion(packument: NpmPackument, range: string): NpmVersionMeta {
  const versions = Object.keys(packument.versions).filter((v) => loadSemver().valid(v));
  const picked = loadSemver().maxSatisfying(versions, range);
  if (!picked) {
    throw new Error(`官方 npm 源中未找到满足版本范围 ${range} 的 ${packument.name}`);
  }
  return packument.versions[picked];
}

/** tarball 完整性校验（强制 sha512：缺失或算法不符一律拒绝安装，防供应链篡改） */
function verifyIntegrity(buffer: Buffer, integrity?: string): void {
  const match = /^sha512-([A-Za-z0-9+/=]+)$/.exec(integrity ?? '');
  if (!match) {
    throw new Error('官方包缺少 sha512 完整性信息，已拒绝安装（来源不可信）');
  }
  const digest = createHash('sha512').update(buffer).digest('base64');
  if (digest !== match[1]) {
    throw new Error('官方包完整性校验失败（sha512 不匹配，来源可能被篡改）');
  }
}

/** 下载官方 tarball（仅网络错误 / 5xx 重试；流式累计字节，超限即 abort） */
async function fetchTarball(url: string): Promise<Buffer> {
  for (let attempt = 0; ; attempt++) {
    try {
      // 统一出网入口（驱动包体积大，内网走代理是常态）
      const response = await proxyFetch(url, {
        headers: { Accept: 'application/octet-stream' },
        signal: AbortSignal.timeout(300_000)
      });
      if (!response.ok) {
        const error = new Error(`官方包下载失败：HTTP ${response.status}（${url}）`) as Error & {
          status?: number;
        };
        error.status = response.status;
        throw error;
      }
      return await readResponseWithLimit(response, MAX_TARBALL_BYTES, '官方驱动包');
    } catch (error) {
      if (attempt >= 2 || !isRetryableFetchError(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
  }
}

/** 下载并解压单个官方包到 node_modules/<name>（覆盖式安装；解压到临时目录成功后原子替换） */
async function installOne(packument: NpmPackument, meta: NpmVersionMeta): Promise<void> {
  if (!meta.dist?.tarball) {
    throw new Error(`官方包 ${packument.name}@${meta.version} 缺少下载地址`);
  }
  assertPackageName(packument.name);
  assertHttpsUrl(meta.dist.tarball, '驱动包下载');
  const buffer = await fetchTarball(meta.dist.tarball);
  verifyIntegrity(buffer, meta.dist.integrity);
  // 解压到临时目录，成功后整体替换目标目录：中途失败（进程被杀 / tar 抛错）
  // 不再留下半截目标目录，旧版本安装保持完好
  const target = join(nodeModulesDir(), packument.name);
  const staging = `${target}.staging-${randomBytes(6).toString('hex')}`;
  await mkdir(staging, { recursive: true });
  // tarball 顶层为 package/，strip 1 去掉；临时文件承载 tar 流（tar.x 类型仅支持 file 路径）
  // tar 延迟加载：仅实际解压驱动包时才 require（不随主进程启动加载）
  const tar = lazyRequire<typeof import('tar')>('tar');
  const tmpFile = join(tmpdir(), `yolen-driver-${randomBytes(8).toString('hex')}.tgz`);
  await writeFile(tmpFile, buffer);
  // 旧目录先改名备份、新目录就位后再删备份：任何一步失败都能把旧版本换回去。
  // 此前是先 rm(target) 再 rename(staging)——Windows 上目标里的 .node 被占用时
  // rm 可能删掉一半才抛 EPERM，旧驱动残缺、新版又没就位（「旧版本保持完好」的承诺因此失效）。
  const backup = `${target}.old-${randomBytes(4).toString('hex')}`;
  let movedOld = false;
  try {
    await tar.x({ file: tmpFile, cwd: staging, strip: 1 });
    if (existsSync(target)) {
      await rename(target, backup);
      movedOld = true;
    }
    try {
      await rename(staging, target);
    } catch (error) {
      // 新目录未就位：把旧目录换回原位，避免留下「驱动目录不存在」的中间态
      if (movedOld) await rename(backup, target).catch(() => undefined);
      throw error;
    }
    // 新版本已生效，删除备份（失败仅残留备份目录，不影响本次安装）
    if (movedOld) await rm(backup, { recursive: true, force: true }).catch(() => undefined);
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  } finally {
    await rm(tmpFile, { force: true });
  }
  installedVersions.set(packument.name, meta.version);
}

/**
 * 平台兼容判定（对齐 npm os/cpu 语义）：空/缺省视为兼容；含正向条目时须命中其一；
 * `!` 前缀条目命中当前平台即不兼容（取反优先于正向命中）。
 * 导出仅为单测：安装器其余逻辑依赖 electron 不可直测。
 */
export function platformCompatible(
  meta: Pick<NpmVersionMeta, 'os' | 'cpu'>,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): boolean {
  const check = (list: string[] | undefined, value: string): boolean => {
    if (!list || list.length === 0) return true;
    let matched = false;
    let negated = false;
    let hasPositive = false;
    for (const entry of list) {
      if (entry === `!${value}`) negated = true;
      else if (entry === value) matched = true;
      if (!entry.startsWith('!')) hasPositive = true;
    }
    if (negated) return false;
    return hasPositive ? matched : true;
  };
  return check(meta.os, platform) && check(meta.cpu, arch);
}

/**
 * 递归安装：主包 + dependencies + optionalDependencies。
 *
 * optionalDependencies 必须装：@node-rs/crc32（rocketmq-client-nodejs 依赖）的平台绑定
 * @node-rs/crc32-win32-x64-msvc 就是 optionalDependency——跳过会在运行时报
 * "Cannot find native binding"。防裸金属编译的风险靠两点：platformCompatible 按
 * npm 语义过滤掉异平台包（不下载、不构建）；单个可选依赖安装失败不致命（对齐 npm：
 * optional 失败仅警告，主流程继续）。
 *
 * 已满足版本的包也继续下钻依赖树（仅元数据请求，子包满足时不下载）：修复历史安装
 * 缺平台绑定的缺口——v1 安装器跳过 optionalDeps 留下的坏装，靠重跑一次「下载驱动」即可自愈。
 *
 * 并发去重按包名：同一包可能被多个依赖以不同 range 请求，同包只安装一次（复用任务），
 * 避免并发 rm/写同一目录冲突；重装语义：磁盘版本不在范围内即重装（pickVersion 取范围内最高，
 * 天然只升不降；registry 范围回退后磁盘版本高于范围也会重新对齐）。
 * ancestors 防环：「已装包也递归」让循环依赖（A→B→A）可达，祖先集合命中即跳过该环边，
 * 否则互相 await 对方的 inflight promise 死锁。
 */
const installing = new Map<string, Promise<void>>();

async function installTree(
  name: string,
  range: string,
  optional = false,
  ancestors: ReadonlySet<string> = new Set(),
  /** 仅根调用生效：跳过「已满足即跳过」直接重装范围内最高版本（用户点「更新驱动」） */
  force = false,
  /** 本次安装使用的源（设置页显式传入；缺省按设置/环境变量解析）。子依赖沿用同一源 */
  registry?: string
): Promise<void> {
  // 环边直接剪断（祖先正在处理中），先于 inflight 检查：await 祖先任务会形成等待环
  if (ancestors.has(name)) return;
  assertPackageName(name);
  const inflight = installing.get(name);
  if (inflight) {
    // 同包已有安装在进行，不能无条件复用：
    // - force（用户点「更新驱动」）若搭上普通 ensureDriver 的便车，会返回 ok 但版本没变；
    // - 两个父包对同一依赖要求不同 range 时，首个任务装的版本可能不满足本次 range。
    // 等它结算后再按本次参数判断一次（此时 installing 已清空，递归会真正执行安装）。
    await inflight.catch(() => undefined);
    const current = installedVersionOf(name);
    if (force || current === null || !loadSemver().satisfies(current, range)) {
      return installTree(name, range, optional, ancestors, force, registry);
    }
    return;
  }
  const childAncestors = new Set(ancestors);
  childAncestors.add(name);
  const task = (async () => {
    const packument = await getPackument(name, registry);
    const meta = pickVersion(packument, range);
    if (!platformCompatible(meta)) {
      if (optional) return; // 异平台可选绑定：npm 同款跳过语义
      throw new Error(
        `官方包 ${name}@${meta.version} 不支持当前平台` +
          `（os=${(meta.os ?? []).join(',') || '任意'}，cpu=${(meta.cpu ?? []).join(',') || '任意'}）`
      );
    }
    const current = installedVersionOf(name);
    // 磁盘版本不在范围内即重装：覆盖「磁盘版本高于范围内最高」（registry 范围回退后旧驱动
    // 判定为未安装但 ensureDriver 每次都 ok 不装、UI 显示「下载驱动」永远无效）的缺陷；
    // pickVersion 已保证取下范围内最高版本，满足范围内时不会降级。
    // force（用户显式点更新）同样重装：磁盘版本满足范围但落后于范围内最高时完成「范围内升级」
    if (force || current === null || !loadSemver().satisfies(current, range)) {
      await installOne(packument, meta);
    }
    const required = Object.entries(meta.dependencies ?? {}).map(
      ([dep, depRange]) =>
        () =>
          // 子依赖不透传 force：只升级用户点的那棵树的根包，依赖仍按需补齐（不整树重下）
          installTree(dep, depRange, false, childAncestors, false, registry)
    );
    const optionalDeps = Object.entries(meta.optionalDependencies ?? {}).map(
      ([dep, depRange]) =>
        () =>
          // 可选依赖子树整体尽力而为：任何一层失败（含网络抖动）都不拖垮主安装
          installTree(dep, depRange, true, childAncestors, false, registry).catch(() => undefined)
    );
    await mapWithLimit([...required, ...optionalDeps], MAX_CONCURRENCY, (run) => run());
  })();
  installing.set(name, task);
  try {
    await task;
  } finally {
    installing.delete(name);
  }
}

/** 清理 Node 模块缓存中驱动目录下的条目（重装升级后使新代码生效） */
function invalidateDriverModuleCache(): void {
  const cache = (Module as unknown as { _cache: Record<string, unknown> })._cache;
  for (const key of Object.keys(cache)) {
    if (key.startsWith(nodeModulesDir())) {
      delete cache[key];
    }
  }
}

/** 清理旧版单文件驱动（esbuild 产物 *.cjs，与"官方包直装"机制不兼容的残留） */
async function cleanLegacyDrivers(): Promise<void> {
  const dir = driversDir();
  if (!existsSync(dir)) return;
  for (const file of readdirSync(dir)) {
    if (file.endsWith('.cjs')) {
      await rm(join(dir, file), { force: true });
    }
  }
}

export interface DriverState {
  ok: boolean;
  error?: string;
}

/**
 * 用户点击「下载驱动」：从 npm 源安装驱动包及依赖。
 * 幂等：已装且版本满足直接成功（不发起网络请求）；重装/升级后清理模块缓存使新驱动生效。
 * options.force=true 跳过「已满足」短路，重装到范围内最高版本（设置页「更新驱动」用）。
 * options.registry 由设置页显式传入（刚切换源时不等存储落盘）；缺省按设置解析。
 */
export async function ensureDriver(
  spec: DriverSpec,
  options: { force?: boolean; registry?: string } = {}
): Promise<DriverState> {
  try {
    if (!options.force && isDriverInstalled(spec)) return { ok: true };
    await cleanLegacyDrivers();
    await installTree(
      spec.package,
      spec.version,
      false,
      new Set(),
      options.force === true,
      options.registry
    );
    invalidateDriverModuleCache();
    return { ok: true };
  } catch (error) {
    return { ok: false, error: messageOf(error) };
  }
}

/** 驱动是否已安装（供表单/面板展示） */
export function isDriverInstalled(spec: DriverSpec): boolean {
  return isSatisfied(spec.package, spec.version);
}

/** 同步加载 CJS 官方驱动（依赖在 <drivers>/node_modules 扁平安装，Node 沿父级解析） */
export function loadDriverCjs(spec: DriverSpec): unknown {
  const req = createRequire(join(nodeModulesDir(), '__yolen_require.cjs'));
  // entry 可覆盖主入口（如 mysql2 需加载 mysql2/promise）
  return req(spec.entry ?? spec.package);
}

/** 异步加载 ESM 官方驱动（读官方包 package.json 的 main 入口，dynamic import 官方文件） */
export async function importDriverEsm(spec: DriverSpec): Promise<unknown> {
  assertPackageName(spec.package);
  const pkgDir = join(nodeModulesDir(), spec.package);
  const pkgJson = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')) as {
    main?: string;
    version?: string;
  };
  const entry = pathToFileURL(join(pkgDir, pkgJson.main ?? 'index.js')).href;
  // 时间戳查询串：每次加载 URL 都不同 → 强制绕过 ESM import 缓存；
  // 仅用版本号时同版本重装（如修复损坏安装）缓存不会刷新，时间戳彻底消除该问题
  return import(`${entry}?t=${Date.now()}`);
}
